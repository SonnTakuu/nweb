"""Fake NWEB collab PM backend for the nweb-pm tests (standard library only).

It records every request and answers from canned routes.  The inbox route
implements long polling, take/lease, and "a new listener supersedes the old one".
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs

PREFIX = "/api/collab/pm"


# ---- request-body field check, mirrors the real backend (routes/collab-pm.mjs `schemas`, 2026-11-18 rework):
# PM write routes answer 400 bad_field {field: <nested path>} for any field they do not know.
def F(names, nested=None):
    return {"names": set(names.split()), "nested": nested or {}}


_TRY = F("do expect")
_LOOK = F("text path link label report images", {"link": F("url channel query hash"), "images": [F("fileId caption")]})
_PARTS = {"see": _LOOK, "try": F("steps none", {"steps": [_TRY]}),
          "reply": F("mode items options", {"items": [F("key q rec")], "options": [F("key title sub rec")]}),
          "after": F("ok fix", {"ok": F("step"), "fix": F("step")})}
_TCREATE = "project type title said understanding added flow state fromIdea fromInbox asks result"
_CCREATE = "ticket kind notify advance todo ifNot see try reply more after"
SCHEMAS = [
    ("POST", r"/projects", F("opId id name note sort")),
    ("PATCH", r"/projects/[^/]+", F("opId name note sort archived convUid")),
    ("POST", r"/tickets", F("opId " + _TCREATE)),
    ("PATCH", r"/tickets/[^/]+", F("opId ifRev title type project understanding said added nextNote waitingOn dependsOn state askAdd askMark result",
                                    {"waitingOn": F("who note"), "askMark": [F("n state note")]})),
    ("POST", r"/tickets/[^/]+/step", F("opId ifRev done to skip unskip close", {"done": F("key by summary")})),
    ("PUT", r"/tickets/[^/]+/steps", F("opId steps", {"steps": [F("key name owners")]})),
    ("PUT", r"/tickets/[^/]+/reach/[^/]+", F("opId state version look howto lock", {"look": _LOOK, "howto": [_TRY]})),
    ("PUT", r"/tickets/[^/]+/lanes/[^/]+", F("opId kind ref title assignee state note deliverable")),
    ("POST", r"/ideas", F("opId title text said project fromInbox")),
    ("PATCH", r"/ideas/[^/]+", F("opId ifRev title text said project state")),
    ("POST", r"/ideas/[^/]+/convert", F("opId tickets", {"tickets": [F(_TCREATE)]})),
    ("POST", r"/cards", F("opId " + _CCREATE, _PARTS)),
    ("PATCH", r"/cards/[^/]+", F("opId ifRev todo ifNot see try reply more after", _PARTS)),
    ("POST", r"/cards/[^/]+/withdraw", F("opId reason")),
    ("POST", r"/messages", F("opId kind ticket project text advance")),
    ("POST", r"/messages/[^/]+/retract", F("opId")),
    ("POST", r"/say", F("opId text replyTo ctx", {"ctx": F("kind id")})),
    ("PUT", r"/channels/[^/]+", F("opId name what base addr note empty")),
    ("POST", r"/inbox/ack", F("seqs result", {"result": F("tickets ideas cards messages note")})),
    ("POST", r"/inbox/release", F("seqs")),
]


def _check(value, schema, prefix=""):
    if not isinstance(value, dict):
        return None
    for k, v in value.items():
        path = prefix + "." + k if prefix else k
        if k not in schema["names"]:
            return path
        child = schema["nested"].get(k)
        if isinstance(child, list) and isinstance(v, list):
            for i, e in enumerate(v):
                bad = _check(e, child[0], "%s[%d]" % (path, i))
                if bad:
                    return bad
        elif isinstance(child, dict):
            bad = _check(v, child, path)
            if bad:
                return bad
    return None


def unknown_field(method, path, body):
    import re
    for m, pat, sch in SCHEMAS:
        if m == method and re.fullmatch(pat, path):
            return _check(body, sch)
    return None


class Inbox(object):
    def __init__(self):
        self.cond = threading.Condition()
        self.items = []
        self.listener = None
        self.sup_info = None
        self.seq = 100
        self.leases = 600

    def add(self, **fields):
        with self.cond:
            self.seq += 1
            it = {"seq": self.seq, "kind": "say", "state": "new", "attempts": 0, "leaseUntil": None,
                  "takenBy": None}
            it.update(fields)
            self.items.append(it)
            self.cond.notify_all()
            return it

    def _avail(self):
        now = time.time()
        return [i for i in self.items if i["state"] == "new" or
                (i["state"] == "taken" and i["leaseUntil"] is not None and i["leaseUntil"] < now)]

    def poll(self, params, now_ts):
        wait = int(params.get("wait", "0"))
        take = params.get("take") == "1"
        consumer = params.get("consumer", "?")
        limit = int(params.get("limit", "20"))
        lease = int(params.get("lease", str(self.leases)))
        with self.cond:
            me = None
            if wait > 0:
                me = object()
                if self.listener is not None:
                    self.sup_info = {"consumer": consumer, "at": "2026-11-18T01:20:15.000Z"}
                self.listener = me
                self.cond.notify_all()
            deadline = time.time() + wait
            while True:
                if me is not None and self.listener is not me:
                    return {"items": [], "closed": "superseded", "supersededBy": self.sup_info}
                avail = self._avail()
                if avail:
                    out = avail[:limit]
                    if take:
                        for it in out:
                            if it["state"] == "taken":
                                it["attempts"] += 1
                            it["state"] = "taken"
                            it["takenBy"] = consumer
                            it["leaseUntil"] = time.time() + lease
                    return {"items": [dict(i) for i in out], "pending": len(avail) - len(out),
                            "nextDeliverAt": None, "closed": None}
                rem = deadline - time.time()
                if wait == 0 or rem <= 0:
                    if me is not None and self.listener is me:
                        self.listener = None
                    return {"items": [], "pending": 0, "nextDeliverAt": None, "closed": None}
                self.cond.wait(min(rem, 0.2))


class Req(object):
    def __init__(self, method, path, query, headers, raw):
        self.method, self.path, self.query, self.headers, self.raw = method, path, query, headers, raw
        try:
            self.json = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            self.json = None


class _H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _go(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        u = urlsplit(self.path)
        query = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
        path = u.path[len(PREFIX):] if u.path.startswith(PREFIX) else u.path
        hdrs = {k.lower(): v for k, v in self.headers.items()}
        req = Req(self.command, path, query, hdrs, raw)
        self.server.handle(self, req)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _go


class FakeBackend(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, token, port=0):
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", port), _H)
        self.token = token
        self.requests = []
        self.lock = threading.Lock()
        self.routes = {}      # (method, path) -> list of responses (last repeats) or callable
        self.inbox = Inbox()
        self.thread = None

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.server_address[1]

    def start(self):
        self.thread = threading.Thread(target=lambda: self.serve_forever(poll_interval=0.02), daemon=True)
        self.thread.start()
        return self

    def stop(self):
        self.shutdown()
        self.server_close()

    def route(self, method, path, *responses):
        """responses: (status, obj[, headers]) or the string 'drop' (close without answering)."""
        self.routes[(method, path)] = list(responses)

    def reqs(self, method=None, path=None):
        with self.lock:
            return [r for r in self.requests
                    if (method is None or r.method == method) and (path is None or r.path == path)]

    # ---- dispatch
    def _send(self, h, status, obj, headers=None):
        body = b"" if obj is None else json.dumps(obj, ensure_ascii=False).encode("utf-8")
        h.send_response(status)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            h.send_header(k, v)
        h.end_headers()
        h.wfile.write(body)

    def handle(self, h, req):
        with self.lock:
            self.requests.append(req)
        auth = req.headers.get("authorization", "")
        if auth != "Bearer " + self.token:
            self._send(h, 401, {"error": {"code": "bad_token", "message": "bad token (got %s)" % auth}})
            return
        bad = unknown_field(req.method, req.path, req.json)
        if bad:
            self._send(h, 400, {"error": {"code": "bad_field", "message": "字段不合规", "field": bad,
                                          "reason": "不认识的字段"}})
            return
        key = (req.method, req.path)
        if key in self.routes:
            lst = self.routes[key]
            with self.lock:
                resp = lst[0] if len(lst) == 1 else lst.pop(0)
            if resp == "drop":
                h.close_connection = True
                h.connection.close()
                return
            status, obj = resp[0], resp[1]
            self._send(h, status, obj, resp[2] if len(resp) > 2 else None)
            return
        if req.method == "GET" and req.path == "/inbox":
            self._send(h, 200, self.inbox.poll(req.query, time.time()))
            return
        if req.method == "GET" and req.path.startswith("/inbox/") and "/files/" in req.path:
            data = b"\x89PNG-fake-bytes"
            h.send_response(200)
            h.send_header("Content-Type", "image/png")
            h.send_header("Content-Length", str(len(data)))
            h.end_headers()
            h.wfile.write(data)
            return
        if req.method == "GET" and req.path == "/channels":
            self._send(h, 200, {"channels": []})   # real backend: wrapped object, not a bare array
            return
        self._send(h, 200, {"ok": True, "path": req.path})
