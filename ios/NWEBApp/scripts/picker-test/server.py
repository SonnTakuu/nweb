import http.server, json, sys, os, urllib.parse
HERE = os.path.dirname(os.path.abspath(__file__))
BASE = ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "worker-src 'self'", "object-src 'none'"]
def csp(mode):
    extra = " nweb-offline:" if mode == "new" else ""
    return "; ".join(BASE + [f"img-src 'self' data: blob:{extra}", f"media-src 'self' blob:{extra}", f"connect-src 'self'{extra}"])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query)
        if u.path in ("/", "/index.html"):
            body = open(os.path.join(HERE, "page.html"), "rb").read()
            self.send_response(200); self.send_header("Content-Type", "text/html; charset=utf-8")
            mode = q.get("csp", ["old"])[0]
            if mode != "none": self.send_header("Content-Security-Policy", csp(mode))
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0)); d = self.rfile.read(n)
        with open(os.path.join(HERE, "report.jsonl"), "ab") as f: f.write(d + b"\n")
        self.send_response(204); self.end_headers()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
