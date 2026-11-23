#!/usr/bin/env python3
"""Two local hosts, one resumable store. No real credentials or remote traffic."""
import http.server
import json
import socket
import subprocess
import sys
import threading

uploads = {}
events = []
mode = 'up'
lock = threading.Lock()

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *args): pass
    def reply(self, code, headers=None, body=b''):
        self.send_response(code)
        for k, v in (headers or {}).items(): self.send_header(k, str(v))
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD': self.wfile.write(body)
    def do_GET(self):
        global mode
        if self.path.startswith('/mode/'):
            mode = self.path.split('/')[-1]
            self.reply(200)
        elif self.path == '/api/config':
            self.reply(200, body=json.dumps({'directBase': direct}).encode())
        else: self.reply(404)
    def do_HEAD(self):
        if self.path == '/api/health': return self.reply(200 if mode != 'down' else 503)
        with lock:
            data = uploads.get(self.path)
            if data is None: return self.reply(404)
            self.reply(204, {'Upload-Offset': len(data), 'Upload-Complete': '?0'})
    def do_POST(self):
        assert self.headers.get('Cookie') == 'fake=test-only'
        assert self.headers.get('Upload-Complete') == '?0'
        assert self.headers.get('Content-Length') == '0'
        with lock:
            path = '/api/photos/backup/uploads/' + str(len(uploads) + 1).zfill(20)
            uploads[path] = bytearray()
        # Canonical proxy in Location: client must retain its selected host.
        self.reply(201, {'Location': proxy + path, 'Upload-Offset': 0, 'Upload-Complete': '?0'})
    def do_PATCH(self):
        assert self.headers.get('Cookie') == 'fake=test-only'
        off = int(self.headers['Upload-Offset'])
        count = int(self.headers['Content-Length'])
        if self.server.is_direct and mode == 'cut':
            count = min(count, 8192)
            data = self.rfile.read(count)
            with lock:
                assert len(uploads[self.path]) == off
                uploads[self.path].extend(data)
                events.append(('cut', off, len(data)))
            self.close_connection = True
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()
            return
        data = self.rfile.read(count)
        with lock:
            if len(uploads[self.path]) != off: return self.reply(409)
            uploads[self.path].extend(data)
            events.append(('direct' if self.server.is_direct else 'proxy', off, len(data)))
        complete = self.headers.get('Upload-Complete')
        self.reply(201 if complete == '?1' else 204, {'Upload-Complete': complete, 'x-nweb-asset-id': 'fake-asset'})

servers = []
for is_direct in [False, True]:
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.is_direct = is_direct
    servers.append(server)
proxy, direct = ['http://localhost:' + str(s.server_port) for s in servers]
for s in servers: threading.Thread(target=s.serve_forever, daemon=True).start()
try:
    result = subprocess.run([sys.argv[1], proxy, direct], check=False)
    if result.returncode: raise SystemExit(result.returncode)
    assert any(e[0] == 'direct' for e in events), events
    assert any(e[0] == 'cut' and e[2] == 8192 for e in events), events
    assert any(e[0] == 'proxy' and e[1] == 8192 for e in events), events
    # Three files completed byte-exactly, not just matching offsets.
    expected = bytes(i % 251 for i in range(200000))
    assert len(uploads) == 3, len(uploads)
    assert all(bytes(data) == expected for data in uploads.values())
    print('PASS fake servers: unreachable -> proxy; reachable -> direct; cut at 8192 -> proxy resume; 3 byte-exact files')
    print('Events:', events)
finally:
    for s in servers: s.shutdown(); s.server_close()
