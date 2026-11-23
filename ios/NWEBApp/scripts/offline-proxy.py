#!/usr/bin/env python3
"""套图离线验证用的小转发器（只在本机测试用）：监听 <端口>，原样转给测试后端 <上游>。
图片请求（路径以 /image 结尾）按控制文件里的毫秒数拖慢，好让「下载进行到一半」的状态看得见。
用法：offline-proxy.py <端口> <上游，如 http://127.0.0.1:9053> <控制文件>
控制文件第一行是一个整数：每张图片拖多少毫秒（没有或读不出来 = 0）。"""
import http.client, sys, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, UP, CTL = int(sys.argv[1]), urllib.parse.urlparse(sys.argv[2]), sys.argv[3]
HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade"}

def delay_ms():
    try: return int(open(CTL).read().split()[0])
    except Exception: return 0

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, f, *a):
        sys.stdout.write("%s %s\n" % (time.strftime("%H:%M:%S"), f % a)); sys.stdout.flush()
    def do(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else None
        path = urllib.parse.urlparse(self.path).path
        if path.endswith("/image"):
            d = delay_ms()
            if d: time.sleep(d / 1000)
        c = http.client.HTTPConnection(UP.hostname, UP.port, timeout=600)
        hs = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        try:
            c.request(self.command, self.path, body=body, headers=hs)
            r = c.getresponse()
        except Exception as e:
            self.send_error(502, str(e)); return
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k.lower() not in HOP: self.send_header(k, v)
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while True:
                b = r.read1(65536)
                if not b: break
                self.wfile.write(b); self.wfile.flush()
        except Exception:
            pass
        finally:
            c.close(); self.close_connection = True
    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do

ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
