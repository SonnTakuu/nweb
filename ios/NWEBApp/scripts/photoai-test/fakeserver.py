#!/usr/bin/env python3
"""照片智能（I7）的本机假后端（只给模拟器用；不碰任何通道、不用任何真实账号）。

  GET  /                 测试页：每 0.7 秒向 /__next 取命令、调 NWEB_NATIVE_CALL，结果和 photoai.* / backup.* 事件 POST 到 /__log
  POST /__push {t,p}     追加一条命令；GET /__logs 全部回报（jsonl）；GET /__state 服务器收到了什么；GET /__ctl?slow=ms&intel=404
  备份（够引擎走完）：GET /api/photos/backup/config、POST …/check、POST …/assets（记下 X-NWEB-Priority / X-NWEB-Intel / X-NWEB-Local-Id）
  照片智能（PHOTO-AI.md §3.4–3.5）：POST /api/photos/intel、POST /api/photos/cards/sync、POST /api/photos/preview（multipart）
用法：fakeserver.py [端口，默认 9287] [状态目录]
"""
import hashlib, json, os, re, sys, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 9287
DIR = sys.argv[2] if len(sys.argv) > 2 else '/tmp/nweb-i7-fake'
os.makedirs(DIR, exist_ok=True)
LOGF = os.path.join(DIR, 'logs.jsonl')
COOKIE = 'nweb_sid=fake-i7'
lock = threading.Lock()
cmds = []
state = {'uploads': [], 'intel': {}, 'intelBatches': 0, 'cards': {}, 'previews': [], 'checks': 0}
ctl = {'slow': 0, 'intel': 200}

PAGE = r'''<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>I7 test</title>
<body style="font:13px -apple-system;padding:60px 12px"><h3>NWEB I7 photo AI test page</h3><pre id=o></pre><script>
var o=document.getElementById('o');function L(x){try{fetch('/__log',{method:'POST',body:JSON.stringify(x)})}catch(e){}o.textContent=(JSON.stringify(x).slice(0,240)+'\n'+o.textContent).slice(0,3500)}
var lastS=0;addEventListener('nwebnative',function(e){var d=e.detail||{};if(!d.type)return;
 if(d.type==='photoai.status'){if(Date.now()-lastS>1500||d.payload.phase==='idle'){lastS=Date.now();L({ev:d.type,p:d.payload})}}
 else if(d.type.indexOf('photoai.')===0||d.type==='backup.item')L({ev:d.type,p:d.payload})});
function run(c){var t0=Date.now();return Promise.resolve(window.NWEB_NATIVE_CALL(c.t,c.p||{})).then(function(r){L({call:c.t,tag:c.tag,ok:true,ms:Date.now()-t0,r:r})},function(e){L({call:c.t,tag:c.tag,ok:false,err:String(e&&e.message||e)})})}
function poll(){fetch('/__next').then(function(r){return r.json()}).then(function(a){a.forEach(run)}).catch(function(){}).then(function(){setTimeout(poll,700)})}
L({ev:'page',caps:window.NWEB_NATIVE&&NWEB_NATIVE.caps&&NWEB_NATIVE.caps.photoAI});poll();
</script>'''


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *a):
        sys.stdout.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % a)); sys.stdout.flush()

    def send(self, code, body=b'', ctype='application/json', extra=None):
        if isinstance(body, (dict, list)): body = json.dumps(body, ensure_ascii=False).encode()
        if isinstance(body, str): body = body.encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def authed(self): return COOKIE in (self.headers.get('Cookie') or '')

    def do_GET(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path == '/':
            return self.send(200, PAGE, 'text/html; charset=utf-8', {'Set-Cookie': COOKIE + '; Path=/; HttpOnly'})
        if u.path == '/__next':
            with lock: a = cmds[:]; cmds.clear()
            return self.send(200, a)
        if u.path == '/__logs':
            return self.send(200, open(LOGF).read() if os.path.exists(LOGF) else '', 'text/plain')
        if u.path == '/__state':
            with lock: return self.send(200, state)
        if u.path == '/__ctl':
            if 'slow' in q: ctl['slow'] = int(q['slow'][0])
            if 'intel' in q: ctl['intel'] = int(q['intel'][0])
            if 'reset' in q:
                with lock:
                    for k in ('uploads', 'previews'): state[k] = []
                    state['intel'] = {}; state['cards'] = {}; state['intelBatches'] = 0
            return self.send(200, ctl)
        if not self.authed(): return self.send(401, {'error': {'code': 'unauthorized'}})
        if u.path == '/api/photos/backup/config':
            return self.send(200, {'enabled': True, 'accountId': 'acc-i7', 'accountName': 'fake', 'maxCheck': 200, 'maxConcurrent': 2, 'resumable': False})
        self.send(404, {'error': {'code': 'not_found'}})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == '/__push':
            with lock: cmds.append(json.loads(self.body() or b'{}'))
            return self.send(200, {'ok': True})
        if u.path == '/__log':
            b = self.body()
            with lock, open(LOGF, 'a') as f: f.write(json.dumps({'at': time.time(), 'x': json.loads(b or b'{}')}, ensure_ascii=False) + '\n')
            return self.send(204, b'')
        if not self.authed(): return self.send(401, {'error': {'code': 'unauthorized'}})
        if u.path == '/api/photos/backup/check':
            b = json.loads(self.body() or b'{}')
            with lock: state['checks'] += 1
            return self.send(200, {'results': [{'id': it['id'], 'action': 'upload'} for it in b.get('items', [])]})
        if u.path == '/api/photos/backup/assets':
            if ctl['slow']: time.sleep(ctl['slow'] / 1000)
            data = self.body()
            lid = self.headers.get('X-NWEB-Local-Id') or ''
            aid = 'asset-' + hashlib.sha1(data).hexdigest()[:12]
            rec = {'at': time.time(), 'localId': lid, 'resource': self.headers.get('X-NWEB-Resource'), 'bytes': len(data),
                   'priority': self.headers.get('X-NWEB-Priority'), 'intel': self.headers.get('X-NWEB-Intel'), 'assetId': aid,
                   'sha1ok': hashlib.sha1(data).hexdigest() == self.headers.get('X-NWEB-Sha1')}
            with lock: state['uploads'].append(rec)
            self.log_message('UPLOAD %s prio=%s intel=%s %d bytes', lid[:12], rec['priority'], rec['intel'], len(data))
            return self.send(201, {'assetId': aid}, extra={'x-nweb-asset-id': aid, 'x-nweb-status': 'created'})
        if u.path == '/api/photos/intel':
            if ctl['intel'] != 200: return self.send(ctl['intel'], {'error': {'code': 'not_found'}})
            b = json.loads(self.body() or b'{}')
            items = b.get('items', [])
            bad = [it.get('localId') for it in items if not all(k in it for k in ('localId', 'takenAt', 'rev', 'aes', 'fp', 'faces', 'labels'))]
            with lock:
                state['intelBatches'] += 1
                for it in items:
                    slim = {k: v for k, v in it.items() if k != 'fp'}
                    slim['fpBytes'] = len(it.get('fp') or '') * 3 // 4
                    state['intel'][it['localId']] = slim
                uploaded = {u['localId']: u['assetId'] for u in state['uploads']}
            self.log_message('INTEL %d items (deviceId %s, v %s, missing fields %d)', len(items), str(b.get('deviceId'))[:8], b.get('v'), len(bad))
            return self.send(200, {'accepted': len(items) - len(bad), 'rejected': bad,
                                   'bound': [{'localId': l, 'assetId': uploaded[l]} for l in (it.get('localId') for it in items) if l in uploaded]})
        if u.path == '/api/photos/cards/sync':
            b = json.loads(self.body() or b'{}')
            with lock:
                for c in b.get('cards', []): state['cards'][c['id']] = c
            self.log_message('CARDS %d', len(b.get('cards', [])))
            return self.send(204, b'')
        if u.path == '/api/photos/preview':
            data = self.body()
            m = re.search(rb'name="localId"\r\n\r\n([^\r]*)\r\n', data)
            jpeg = data.find(b'\xff\xd8\xff')
            att = 'att-' + uuid.uuid4().hex[:10]
            with lock: state['previews'].append({'localId': (m.group(1).decode() if m else None), 'bytes': len(data), 'jpeg': jpeg >= 0, 'attachmentId': att})
            self.log_message('PREVIEW %s %d bytes', m.group(1).decode()[:12] if m else '?', len(data))
            return self.send(201, {'attachmentId': att})
        self.send(404, {'error': {'code': 'not_found'}})


open(LOGF, 'w').close()
print('I7 fake backend on http://127.0.0.1:%d (state %s)' % (PORT, DIR)); sys.stdout.flush()
ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
