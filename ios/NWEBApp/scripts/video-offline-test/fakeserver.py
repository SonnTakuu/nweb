#!/usr/bin/env python3
"""视频离线（I5）的本机假后端：只给模拟器验证用，不连任何真实服务器、不用任何真实账号。

用法：python3 fakeserver.py <媒体目录> [端口，默认 9262]
媒体目录里要有 movie.mp4 ep1–ep4.mp4 big.mp4 small.mkv thumb.jpg（scripts/video-offline-sim-test.sh media 生成）。

提供（形状照 nweb-backend app-076 的接口）：
  GET  /                               测试页：轮询 /__next 拿命令、调 NWEB_NATIVE_CALL、把结果和事件 POST 到 /__log
  GET  /api/auth/me                    {user:{id:"u1"}}
  GET  /api/videos/item/<id>           详情（media、playback.direct）
  GET  /api/videos/item/<id>/stream    原文件，支持 Range、ETag；可限速
  GET  /api/videos/item/<id>/image/*   封面
  GET  /api/videos/series/<id>         季与集
  GET  /api/videos/reco/offline        智能缓存片单（按 p 排、按预算截断，同后端）
  POST /api/videos/item/<id>/progress  记下来（看完的不再出现在片单里）
控制（测试脚本用）：
  POST /__push   追加一条命令 {t, p}       GET /__next  测试页取命令
  POST /__log    测试页回报                GET /__logs  看全部回报（jsonl）
  GET  /__ctl?rate=<字节/秒，0 不限>&down=0|1&addep=1&corrupt=<id>&reset=1
所有 /api/* 都要 Cookie nweb_sid=fake-video（原生用 -NWEBBackupTestCookie 给），否则 401。
"""
import json, os, re, sys, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

MEDIA = sys.argv[1] if len(sys.argv) > 1 else '.'
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 9262
LOGF = os.path.join(MEDIA, 'server-log.jsonl')
lock = threading.Lock()
cmds = []
ctl = {'rate': 0, 'down': False, 'corrupt': set(), 'extra_ep': False}
played = set()
progress = []

def fsize(f): return os.path.getsize(os.path.join(MEDIA, f))

# id → (文件, 种类, 标题, 片长秒, 额外)
CAT = {
    'mv1': ('movie.mp4', 'movie', 'Movie One', 60, {}),
    'mkv1': ('small.mkv', 'movie', 'Old MKV Movie', 10, {'container': 'mkv'}),
    'bad1': ('movie.mp4', 'movie', 'Broken File', 60, {}),
    'e11': ('ep1.mp4', 'episode', 'Pilot', 30, {'seriesId': 'sr1', 'seriesName': 'Test Show', 'season': 1, 'episode': 1, 'seasonId': 'ss1'}),
    'e12': ('ep2.mp4', 'episode', 'Second', 30, {'seriesId': 'sr1', 'seriesName': 'Test Show', 'season': 1, 'episode': 2, 'seasonId': 'ss1'}),
    'e21': ('ep3.mp4', 'episode', 'Third', 30, {'seriesId': 'sr1', 'seriesName': 'Test Show', 'season': 2, 'episode': 1, 'seasonId': 'ss2'}),
    'e22': ('ep4.mp4', 'episode', 'New One', 30, {'seriesId': 'sr1', 'seriesName': 'Test Show', 'season': 2, 'episode': 2, 'seasonId': 'ss2'}),
    'sm1': ('big.mp4', 'movie', 'Smart Big', 90, {}),
    'sm2': ('movie.mp4', 'movie', 'Smart Movie', 60, {}),
    'sm3': ('big.mp4', 'movie', 'Smart Low', 90, {}),
    'f1': ('ep1.mp4', 'episode', 'Next 1', 30, {'seriesId': 'sr2', 'seriesName': 'Followed Show', 'season': 3, 'episode': 4}),
    'f2': ('ep2.mp4', 'episode', 'Next 2', 30, {'seriesId': 'sr2', 'seriesName': 'Followed Show', 'season': 3, 'episode': 5}),
    'f3': ('ep3.mp4', 'episode', 'Next 3', 30, {'seriesId': 'sr2', 'seriesName': 'Followed Show', 'season': 3, 'episode': 6}),
}
RECO = [('sm1', .9, None, None), ('sm2', .8, None, None), ('f1', .7, 'sr2', 0), ('f2', .6, 'sr2', 1), ('f3', .5, 'sr2', 2), ('sm3', .4, None, None)]

def present(i):
    f, kind, title, dur, x = CAT[i]
    o = {'id': i, 'kind': kind, 'title': title, 'durationSec': dur, 'thumb': f'/api/videos/item/{i}/image/Primary', 'played': i in played,
         'positionSec': 0, 'progress': None, 'fav': False}
    for k in ('seriesId', 'seriesName', 'season', 'episode'):
        if k in x: o[k] = x[k]
    return o

def detail(i):
    f, kind, title, dur, x = CAT[i]
    o = present(i)
    o['media'] = {'sourceId': 'src' + i, 'container': x.get('container', 'mov,mp4,m4a,3gp,3g2,mj2'), 'bitrate': int(fsize(f) * 8 / dur),
                  'videoCodec': 'h264', 'audioCodec': 'aac', 'audio': [], 'subtitles': []}
    o['playback'] = {'direct': f'/api/videos/item/{i}/stream?mode=direct', 'hls': f'/api/videos/item/{i}/hls/master.m3u8', 'directPlayable': 'container' not in x,
                     'auto': f'/api/videos/item/{i}/stream'}
    return o

PAGE = r'''<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>I5 test</title>
<body style="font:14px -apple-system;padding:60px 16px"><h3>NWEB I5 video offline test page</h3><pre id=o></pre><script>
var o=document.getElementById('o');function L(x){try{fetch('/__log',{method:'POST',body:JSON.stringify(x)})}catch(e){}o.textContent=(JSON.stringify(x).slice(0,300)+'\n'+o.textContent).slice(0,4000)}
var lastP=0;addEventListener('nwebnative',function(e){var d=e.detail||{};if(d.type==='video.state')L({ev:'video.state',p:d.payload});
 else if(d.type==='video.offline.progress'&&Date.now()-lastP>2500){lastP=Date.now();L({ev:'progress',p:d.payload})}});
function run(c){return Promise.resolve(window.NWEB_NATIVE_CALL(c.t,c.p||{})).then(function(r){L({call:c.t,ok:true,r:r})},function(e){L({call:c.t,ok:false,err:String(e&&e.message||e)})})}
function poll(){fetch('/__next').then(function(r){return r.json()}).then(function(a){a.forEach(run)}).catch(function(){}).then(function(){setTimeout(poll,700)})}
L({ev:'page',native:!!window.NWEB_NATIVE,caps:window.NWEB_NATIVE&&NWEB_NATIVE.caps&&NWEB_NATIVE.caps.videoOffline});poll();
</script>'''

class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, fmt, *a):
        sys.stdout.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % a)); sys.stdout.flush()

    def send(self, code, body=b'', ctype='application/json', extra=None):
        if isinstance(body, (dict, list)): body = json.dumps(body).encode()
        if isinstance(body, str): body = body.encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD': self.wfile.write(body)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def authed(self): return 'nweb_sid=fake-video' in (self.headers.get('Cookie') or '')

    def api_down(self):
        if ctl['down'] and self.path.startswith('/api/'):
            self.close_connection = True
            try: self.connection.shutdown(2)
            except Exception: pass
            return True
        return False

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == '/__push':
            with lock: cmds.append(json.loads(self.body() or b'{}'))
            return self.send(200, {'ok': True})
        if u.path == '/__log':
            b = self.body()
            with lock:
                with open(LOGF, 'a') as f: f.write(json.dumps({'at': time.time(), 'x': json.loads(b or b'{}')}) + '\n')
            return self.send(204, b'')
        if self.api_down(): return
        if not self.authed(): return self.send(401, {'error': {'code': 'unauthorized'}})
        m = re.match(r'^/api/videos/item/([\w-]+)/progress$', u.path)
        if m:
            b = json.loads(self.body() or b'{}')
            progress.append({'id': m.group(1), **b})
            if b.get('ended'): played.add(m.group(1))
            self.log_message('PROGRESS %s %s', m.group(1), json.dumps(b))
            return self.send(200, {'recorded': True})
        self.send(404, {'error': {'code': 'not_found'}})

    def do_GET(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path == '/':
            return self.send(200, PAGE, 'text/html; charset=utf-8', {'Set-Cookie': 'nweb_sid=fake-video; Path=/; HttpOnly'})
        if u.path == '/__next':
            with lock: a = cmds[:]; cmds.clear()
            return self.send(200, a)
        if u.path == '/__logs':
            return self.send(200, open(LOGF).read() if os.path.exists(LOGF) else '', 'text/plain')
        if u.path == '/__progress':
            return self.send(200, progress)
        if u.path == '/__ctl':
            if 'rate' in q: ctl['rate'] = int(q['rate'][0])
            if 'down' in q: ctl['down'] = q['down'][0] == '1'
            if 'addep' in q: ctl['extra_ep'] = q['addep'][0] == '1'
            if 'corrupt' in q: ctl['corrupt'].add(q['corrupt'][0])
            if 'reset' in q: played.clear(); progress.clear(); ctl['corrupt'] = {'bad1'}; ctl['extra_ep'] = False
            return self.send(200, {k: (list(v) if isinstance(v, set) else v) for k, v in ctl.items()})
        if self.api_down(): return
        if not u.path.startswith('/api/'): return self.send(404, 'nf', 'text/plain')
        if not self.authed(): return self.send(401, {'error': {'code': 'unauthorized'}})
        if u.path == '/api/auth/me': return self.send(200, {'user': {'id': 'u1', 'username': 'tester'}})
        m = re.match(r'^/api/videos/item/([\w-]+)$', u.path)
        if m:
            i = m.group(1)
            return self.send(200, detail(i)) if i in CAT else self.send(404, {'error': {'code': 'media_not_found'}})
        m = re.match(r'^/api/videos/item/([\w-]+)/image/\w+$', u.path)
        if m:
            return self.send(200, open(os.path.join(MEDIA, 'thumb.jpg'), 'rb').read(), 'image/jpeg')
        m = re.match(r'^/api/videos/series/([\w-]+)$', u.path)
        if m and m.group(1) == 'sr1':
            eps = [i for i in ('e11', 'e12', 'e21', 'e22') if i != 'e22' or ctl['extra_ep']]
            seasons = []
            for sid, idx in (('ss1', 1), ('ss2', 2)):
                seasons.append({'id': sid, 'name': f'Season {idx}', 'index': idx, 'poster': None, 'played': False,
                                'episodes': [present(i) for i in eps if CAT[i][4].get('seasonId') == sid]})
            return self.send(200, {'series': {'id': 'sr1', 'kind': 'series', 'title': 'Test Show'}, 'seasons': seasons})
        if u.path == '/api/videos/reco/offline':
            budget = int(q.get('budgetMb', ['2048'])[0]) * 1024 * 1024
            used, out = 0, []
            for i, p, b, bi in RECO:
                if i in played: continue
                s = fsize(CAT[i][0])
                if used + s > budget: continue
                used += s
                e = present(i); e.update({'sizeBytes': s, 'sizeEstimated': False, 'p': p, 'reasons': [{'code': 'test'}], 'source': 'test',
                                          'bundle': {'id': b, 'index': bi} if b else None})
                e.pop('thumb', None)
                out.append(e)
            return self.send(200, {'generatedAt': int(time.time() * 1000), 'budgetBytes': budget, 'usedBytes': used, 'entries': out})
        m = re.match(r'^/api/videos/item/([\w-]+)/stream$', u.path)
        if m and m.group(1) in CAT:
            return self.stream(m.group(1))
        self.send(404, {'error': {'code': 'not_found'}})

    def stream(self, i):
        path = os.path.join(MEDIA, CAT[i][0]); size = os.path.getsize(path)
        etag = '"%s-%d"' % (i, size)
        rng = self.headers.get('Range'); start, end = 0, size - 1; code = 200
        if rng:
            mm = re.match(r'bytes=(\d*)-(\d*)', rng)
            if mm:
                if mm.group(1): start = int(mm.group(1))
                if mm.group(2): end = min(int(mm.group(2)), size - 1)
                code = 206
            if start >= size: return self.send(416, b'', 'text/plain', {'Content-Range': f'bytes */{size}'})
        self.log_message('STREAM %s range=%s if-range=%s rate=%s', i, rng, self.headers.get('If-Range'), ctl['rate'])
        self.send_response(code)
        self.send_header('Content-Type', 'video/mp4'); self.send_header('Accept-Ranges', 'bytes'); self.send_header('ETag', etag)
        self.send_header('Content-Length', str(end - start + 1))
        if code == 206: self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        corrupt = i in ctl['corrupt']
        with open(path, 'rb') as f:
            f.seek(start); left = end - start + 1; sent = 0; t0 = time.time()
            try:
                while left > 0:
                    chunk = f.read(min(262144, left))
                    if corrupt: chunk = bytes((b ^ 0x5A) for b in chunk[:4096]) + chunk[4096:]
                    self.wfile.write(chunk); left -= len(chunk); sent += len(chunk)
                    r = ctl['rate']
                    if r > 0:
                        ahead = sent / r - (time.time() - t0)
                        if ahead > 0: time.sleep(ahead)
            except (BrokenPipeError, ConnectionResetError):
                self.log_message('STREAM %s client went away after %d bytes', i, sent)

ctl['corrupt'] = {'bad1'}
print(f'I5 fake server on http://localhost:{PORT} media={MEDIA}', flush=True)
ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
