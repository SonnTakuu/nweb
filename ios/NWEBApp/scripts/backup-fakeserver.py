#!/usr/bin/env python3
"""照片备份的本机假后端（只给模拟器用；不碰任何通道、不用任何真实账号）。

实现 nweb-backend/docs/13-Immich接入-架构与接口约定.md §6.7 的备份接口（够引擎在模拟器上走完全流程）：
  GET  /                              一个替身网页：种一个假的会话 Cookie，并通过桥打开备份（相当于网页里的备份页）
  GET  /api/photos/backup/config      {enabled, accountId, accountName, maxCheck, maxConcurrent, resumable}
  POST /api/photos/backup/check       按 SHA-1 去重
  POST /api/photos/backup/assets      请求体 = 原件字节；201 新建 / 200 重复；结果同时放在响应头 x-nweb-asset-id / x-nweb-status
  OPTIONS /api/photos/backup/assets   默认 501（不支持续传）；--resumable 时 200 + Upload-Limit（只为看探测，续传本身没实现）
  POST /api/photos/backup/devices     发一把假的设备令牌；DELETE /api/photos/backup/devices/<id> 吊销
  POST /api/photos/backup/report      204
  GET  /fake/state                    测试断言用：收到的文件、请求记录（不含 Cookie / 令牌的值）
  POST /fake/control                  {"slowMs":N,"account":"acc-2","fail":"507"} 调行为

用法：scripts/backup-fakeserver.py [端口，默认 9161] [状态目录，默认 /tmp/nweb-backup-fake] [--resumable]
"""
import hashlib, http.server, json, os, sys, threading, time, uuid

PORT = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 9161
DIR = next((a for a in sys.argv[1:] if a.startswith('/')), '/tmp/nweb-backup-fake')
RESUMABLE = '--resumable' in sys.argv
COOKIE = 'nweb_session=fake-backup-session'
os.makedirs(os.path.join(DIR, 'files'), exist_ok=True)
LOCK = threading.Lock()
STATE = {'assets': {}, 'requests': [], 'devices': {}, 'reports': 0}
CTRL = {'slowMs': 0, 'account': 'acc-1', 'fail': None}

PAGE = """<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>backup fake</title>
<body style="font:15px -apple-system;padding:20px"><h3>NWEB 备份 · 本机假后端</h3><pre id=s>waiting…</pre>
<script>
function show(x){document.getElementById('s').textContent=JSON.stringify(x,null,1).slice(0,1800)}
addEventListener('nwebnative',function(e){if(e.detail&&e.detail.type==='backup.status')show(e.detail.payload)});
function go(){if(!window.NWEB_NATIVE_CALL)return setTimeout(go,300);
 NWEB_NATIVE_CALL('backup.permission.request',{}).then(function(){return NWEB_NATIVE_CALL('backup.configure',{enabled:true,network:{wifiOnly:false,photosCellular:true,videosCellular:true}})}).then(show).catch(function(e){show({error:String(e)})})}
if(location.search.indexOf('idle')<0)go();  /* ?idle=1: the page only waits, so a cold launch can be checked for an unprompted permission dialog */
</script></body>"""


def log_req(h, extra=None):
    hdrs = {k: v for k, v in h.headers.items() if k.lower() not in ('cookie', 'authorization')}
    rec = {'t': time.time(), 'method': h.command, 'path': h.path, 'headers': hdrs,
           'cookie': bool(h.headers.get('Cookie')), 'bearer': bool((h.headers.get('Authorization') or '').startswith('Bearer '))}
    if extra:
        rec.update(extra)
    with LOCK:
        STATE['requests'].append(rec)
        STATE['requests'] = STATE['requests'][-500:]


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def authed(self):
        c = self.headers.get('Cookie') or ''
        b = self.headers.get('Authorization') or ''
        if COOKIE in c:
            return True
        if b.startswith('Bearer ') and b[7:] in {d['token'] for d in STATE['devices'].values()}:
            return True
        return False

    def send_json(self, code, obj, headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def do_GET(self):
        if self.path == '/' or self.path.startswith('/?'):
            body = PAGE.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Set-Cookie', COOKIE + '; Path=/; HttpOnly')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == '/fake/state':
            with LOCK:
                s = {'assets': list(STATE['assets'].values()), 'requests': STATE['requests'][-80:], 'devices': len(STATE['devices']),
                     'reports': STATE['reports'], 'ctrl': CTRL}
            return self.send_json(200, s)
        if self.path.startswith('/api/photos/backup/config'):
            log_req(self)
            if not self.authed():
                return self.send_json(401, {'error': 'not_logged_in'})
            return self.send_json(200, {'enabled': True, 'accountId': CTRL['account'], 'accountName': 'Test Owner', 'maxCheck': 200,
                                        'maxConcurrent': 4, 'resumable': RESUMABLE,
                                        'supported': {'image': ['image/heic', 'image/jpeg', 'image/png'], 'video': ['video/quicktime', 'video/mp4']},
                                        'quota': None, 'serverTime': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())})
        if self.path.startswith('/api/health'):
            return self.send_json(200, {'ok': True})
        self.send_json(404, {'error': 'not_found'})

    def do_OPTIONS(self):
        log_req(self)
        if self.path.startswith('/api/photos/backup/assets'):
            if RESUMABLE:
                self.send_response(200); self.send_header('Upload-Limit', 'max-size=107374182400'); self.send_header('Content-Length', '0'); self.end_headers()
            else:
                self.send_response(501); self.send_header('Content-Length', '0'); self.end_headers()
            return
        self.send_response(204); self.send_header('Content-Length', '0'); self.end_headers()

    def do_DELETE(self):
        log_req(self)
        if self.path.startswith('/api/photos/backup/devices/'):
            with LOCK:
                STATE['devices'].pop(self.path.rsplit('/', 1)[-1], None)
            self.send_response(204); self.send_header('Content-Length', '0'); self.end_headers(); return
        self.send_json(404, {'error': 'not_found'})

    def do_POST(self):
        if self.path == '/fake/control':
            CTRL.update(json.loads(self.read_body() or b'{}'))
            return self.send_json(200, CTRL)
        if not self.path.startswith('/api/'):
            return self.send_json(404, {'error': 'not_found'})
        if not self.authed():
            log_req(self); self.read_body()
            return self.send_json(401, {'error': 'not_logged_in'})
        if self.path.startswith('/api/photos/backup/check'):
            req = json.loads(self.read_body() or b'{}')
            out = []
            with LOCK:
                by_sha = {a['sha1']: a for a in STATE['assets'].values()}
            for it in req.get('items', []):
                a = by_sha.get((it.get('sha1') or '').lower())
                out.append({'id': it.get('id'), 'action': 'skip', 'assetId': a['id'], 'reason': 'duplicate'} if a else {'id': it.get('id'), 'action': 'upload'})
            log_req(self, {'checkItems': len(out), 'skips': sum(1 for o in out if o['action'] == 'skip')})
            return self.send_json(200, {'results': out})
        if self.path.startswith('/api/photos/backup/assets'):
            acct = self.headers.get('X-NWEB-Account')
            if acct and acct != CTRL['account']:
                self.read_body(); log_req(self, {'result': 'account_changed'})
                return self.send_json(409, {'error': 'account_changed'})
            if CTRL.get('fail'):
                self.read_body(); log_req(self, {'result': 'forced_' + str(CTRL['fail'])})
                return self.send_json(int(CTRL['fail']), {'error': 'forced'})
            if CTRL['slowMs']:
                time.sleep(CTRL['slowMs'] / 1000)
            data = self.read_body()
            sha = hashlib.sha1(data).hexdigest()
            claimed = (self.headers.get('X-NWEB-Sha1') or '').lower()
            with LOCK:
                existing = next((a for a in STATE['assets'].values() if a['sha1'] == sha), None)
                if existing:
                    aid, status, code = existing['id'], 'duplicate', 200
                else:
                    aid = str(uuid.uuid4()); status, code = 'created', 201
                    name = self.headers.get('X-NWEB-Filename') or 'file'
                    with open(os.path.join(DIR, 'files', sha + '-' + name.replace('/', '_')), 'wb') as f:
                        f.write(data)
                    STATE['assets'][aid] = {'id': aid, 'sha1': sha, 'size': len(data), 'name': name,
                                            'resource': self.headers.get('X-NWEB-Resource'), 'live': self.headers.get('X-NWEB-Live'),
                                            'localId': self.headers.get('X-NWEB-Local-Id'), 'created': self.headers.get('X-NWEB-Created'),
                                            'contentType': self.headers.get('Content-Type'), 'shaMatchesClaim': (claimed == sha) if claimed else None,
                                            'via': 'bearer' if (self.headers.get('Authorization') or '').startswith('Bearer ') else 'cookie'}
            log_req(self, {'result': status, 'size': len(data), 'sha1': sha})
            return self.send_json(code, {'assetId': aid, 'status': status}, {'x-nweb-asset-id': aid, 'x-nweb-status': status})
        if self.path.startswith('/api/photos/backup/devices'):
            body = json.loads(self.read_body() or b'{}')
            did, tok = str(uuid.uuid4()), uuid.uuid4().hex + uuid.uuid4().hex
            with LOCK:
                STATE['devices'][did] = {'id': did, 'token': tok, 'name': body.get('deviceName')}
            log_req(self, {'result': 'device_token_issued'})
            return self.send_json(201, {'id': did, 'token': tok, 'accountId': CTRL['account']})
        if self.path.startswith('/api/photos/backup/report'):
            self.read_body()
            with LOCK:
                STATE['reports'] += 1
            self.send_response(204); self.send_header('Content-Length', '0'); self.end_headers(); return
        self.send_json(404, {'error': 'not_found'})


if __name__ == '__main__':
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), H)
    print(f'backup fake server on http://localhost:{PORT} (dir {DIR}, resumable={RESUMABLE})', flush=True)
    srv.serve_forever()
