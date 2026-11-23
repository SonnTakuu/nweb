#!/usr/bin/env python3
"""nweb-pm: command line client for the NWEB collaboration PM interface
(docs/30 sections 3.2 and 4).  No model, no state, standard library only.
Runs on Python >= 3.9.
"""
import argparse
import json
import math
import os
import re
import signal
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

VERSION = "0.1.0"

EXIT_OK, EXIT_USAGE, EXIT_REJECTED, EXIT_TIMEOUT, EXIT_NETWORK, EXIT_CONFIG, EXIT_SUPERSEDED = 0, 1, 2, 3, 4, 5, 6
EXIT_INTERRUPT = 130

OPID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
CONSUMER_RE = re.compile(r"^[A-Za-z0-9-]{1,32}$")
IMG_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}


class CliError(Exception):
    def __init__(self, exit_code, code, message, status=None, field=None, extra=None):
        Exception.__init__(self, message)
        self.exit_code = exit_code
        self.code = code
        self.message = message
        self.status = status
        self.field = field
        self.extra = extra or {}


class NetError(Exception):
    """Network failure or 5xx; retried by callers."""

    def __init__(self, message, status=None, body=None):
        Exception.__init__(self, message)
        self.status = status
        self.body = body


def usage(msg):
    return CliError(EXIT_USAGE, "usage", msg)


# ----------------------------------------------------------------- config

def parse_simple_toml(text):
    out = {}
    for n, line in enumerate(text.splitlines(), 1):
        s = line.strip()
        if not s or s.startswith("#") or (s.startswith("[") and s.endswith("]")):
            continue
        m = re.match(r'^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$', s)
        if not m:
            raise CliError(EXIT_CONFIG, "bad_config", "config file line %d is not 'key = value'" % n)
        key, val = m.group(1), m.group(2).strip()
        if val.startswith('"'):
            end = val.find('"', 1)
            if end < 0:
                raise CliError(EXIT_CONFIG, "bad_config", "config file line %d: unterminated string" % n)
            out[key] = val[1:end]
        elif val.startswith("'"):
            end = val.find("'", 1)
            if end < 0:
                raise CliError(EXIT_CONFIG, "bad_config", "config file line %d: unterminated string" % n)
            out[key] = val[1:end]
        else:
            val = val.split("#", 1)[0].strip()
            out[key] = val
    return out


class Ctx(object):
    def __init__(self, url, token, consumer, timeout):
        self.url = url.rstrip("/")
        self.token = token
        self.consumer = consumer
        self.timeout = timeout
        self.backoff_scale = float(os.environ.get("NWEB_PM_BACKOFF_SCALE", "1"))
        self.poll_sec = int(os.environ.get("NWEB_PM_POLL_SEC", "50"))

    def scrub(self, s):
        if self.token and isinstance(s, str):
            s = s.replace(self.token, "***")
        return s


def load_ctx():
    env = os.environ
    cfg = {}
    cfg_path = env.get("NWEB_PM_CONFIG") or os.path.join(os.path.expanduser("~"), ".config", "nweb-pm", "config.toml")
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = parse_simple_toml(f.read())
        except (OSError, UnicodeDecodeError) as e:
            raise CliError(EXIT_CONFIG, "bad_config", "cannot read config file: %s" % e.__class__.__name__)
    url = env.get("NWEB_PM_URL") or cfg.get("url")
    if not url:
        raise CliError(EXIT_CONFIG, "no_url", "backend URL not set (NWEB_PM_URL or config url)")
    p = urllib.parse.urlsplit(url)
    ok_https = p.scheme == "https" and p.hostname
    ok_local = p.scheme == "http" and p.hostname in ("127.0.0.1", "localhost")
    if not (ok_https or ok_local):
        raise CliError(EXIT_CONFIG, "bad_url", "backend URL must be https:// (http:// only for 127.0.0.1)")
    if p.username or p.password or p.query or p.fragment:
        raise CliError(EXIT_CONFIG, "bad_url", "backend URL must not carry credentials, query or fragment")
    token_file = env.get("NWEB_PM_TOKEN_FILE") or cfg.get("token_file") or os.path.join(os.path.expanduser("~"), ".config", "nweb-pm", "token")
    token_file = os.path.expanduser(token_file)
    consumer = env.get("NWEB_PM_CONSUMER") or cfg.get("consumer")
    if not consumer:
        consumer = re.sub(r"[^A-Za-z0-9-]", "-", socket.gethostname().split(".")[0])[:32] or "nweb-pm"
    if not CONSUMER_RE.match(consumer):
        raise CliError(EXIT_CONFIG, "bad_consumer", "consumer must be 1-32 letters, digits or hyphens")
    t = env.get("NWEB_PM_TIMEOUT") or cfg.get("timeout") or "20"
    try:
        timeout = float(t)
        if timeout <= 0:
            raise ValueError
    except ValueError:
        raise CliError(EXIT_CONFIG, "bad_timeout", "timeout must be a positive number of seconds")
    token = read_token(token_file)
    return Ctx(url, token, consumer, timeout)


def read_token(path):
    try:
        st = os.stat(path)
    except OSError:
        raise CliError(EXIT_CONFIG, "no_token_file", "token file not found or unreadable: %s" % path)
    import stat as _stat
    if not _stat.S_ISREG(st.st_mode):
        raise CliError(EXIT_CONFIG, "bad_token_file", "token file is not a regular file: %s" % path)
    if st.st_mode & 0o077:
        raise CliError(EXIT_CONFIG, "token_file_permissions",
                       "token file must not be accessible by group/others (chmod 600): %s" % path)
    try:
        with open(path, "r", encoding="utf-8") as f:
            tok = f.read().strip()
    except (OSError, UnicodeDecodeError):
        raise CliError(EXIT_CONFIG, "bad_token_file", "token file cannot be read as text: %s" % path)
    if not tok or re.search(r"\s", tok):
        raise CliError(EXIT_CONFIG, "bad_token_file", "token file is empty or malformed: %s" % path)
    return tok


# ------------------------------------------------------------------- http

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _build_url(ctx, path, query):
    url = ctx.url + "/api/collab/pm" + path
    if query:
        q = [(k, str(v)) for k, v in query.items() if v is not None]
        if q:
            url += "?" + urllib.parse.urlencode(q)
    return url


def http_once(ctx, method, path, query=None, body=None, raw=None, ctype=None, timeout=None):
    """One request. Returns (status, headers, bytes) for 2xx.
    Raises CliError for 4xx/3xx, NetError for network failures and 5xx."""
    url = _build_url(ctx, path, query)
    headers = {"Authorization": "Bearer " + ctx.token, "Accept": "application/json",
               "User-Agent": "nweb-pm/" + VERSION}
    data = None
    if raw is not None:
        data = raw
        headers["Content-Type"] = ctype or "application/octet-stream"
    elif body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        resp = _OPENER.open(req, timeout=timeout or ctx.timeout)
        try:
            payload = resp.read()
        finally:
            resp.close()
        return resp.status, resp.headers, payload
    except urllib.error.HTTPError as e:
        try:
            payload = e.read()
        except Exception:
            payload = b""
        status = e.code
        if status >= 500:
            raise NetError("server error %d" % status, status=status, body=payload)
        if 300 <= status < 400:
            raise CliError(EXIT_CONFIG, "unexpected_redirect",
                           "backend answered with a redirect (%d); check the URL (https?)" % status, status=status)
        raise api_error(ctx, status, payload, e.headers)
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as e:
        reason = getattr(e, "reason", None) or e
        raise NetError("network error: %s" % ctx.scrub(str(reason)))
    except Exception as e:  # http.client.HTTPException and friends
        if e.__class__.__module__.startswith("http.client"):
            raise NetError("network error: %s" % e.__class__.__name__)
        raise


def api_error(ctx, status, payload, headers=None):
    err = {}
    try:
        obj = json.loads(payload.decode("utf-8"))
        if isinstance(obj, dict) and isinstance(obj.get("error"), dict):
            err = obj["error"]
    except Exception:
        pass
    code = str(err.get("code") or "http_%d" % status)
    message = str(err.get("message") or "request rejected with status %d" % status)
    extra = {k: v for k, v in err.items() if k not in ("code", "message", "field")}
    if headers is not None and status == 429 and headers.get("retry-after"):
        extra["retryAfter"] = headers.get("retry-after")
    return CliError(EXIT_REJECTED, code, ctx.scrub(message), status=status, field=err.get("field"), extra=extra)


def call(ctx, method, path, query=None, body=None, raw=None, ctype=None, timeout=None):
    """Request with retries (1, 2, 4 s; same body, hence same opId).  Returns parsed JSON."""
    delays = [1, 2, 4]
    attempt = 0
    while True:
        try:
            status, headers, payload = http_once(ctx, method, path, query, body, raw, ctype, timeout)
            try:
                obj = json.loads(payload.decode("utf-8")) if payload else {}
            except ValueError:
                raise NetError("backend answered with something that is not JSON", status=status)
            return obj, status, headers
        except NetError as e:
            if attempt >= len(delays):
                raise CliError(EXIT_NETWORK, "network_error" if e.status is None else "server_error",
                               ctx.scrub(str(e)) + " (gave up after %d retries)" % len(delays), status=e.status)
            time.sleep(delays[attempt] * ctx.backoff_scale)
            attempt += 1


def get(ctx, path, query=None):
    return call(ctx, "GET", path, query=query)[0]


# ---------------------------------------------------------- body helpers

def q(seg):
    return urllib.parse.quote(str(seg), safe="")


def read_json_arg(spec):
    if spec is None:
        return None
    try:
        if spec == "-":
            text = sys.stdin.read()
        else:
            with open(spec, "r", encoding="utf-8") as f:
                text = f.read()
        return json.loads(text)
    except (OSError, UnicodeDecodeError) as e:
        raise usage("cannot read --json %s: %s" % (spec, e.__class__.__name__))
    except ValueError as e:
        raise usage("--json content is not valid JSON: %s" % e)


def read_text_file(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except (OSError, UnicodeDecodeError) as e:
        raise usage("cannot read %s: %s" % (path, e.__class__.__name__))


def tx(args, name):
    """Value of --name or --name-file (long text)."""
    attr = name.replace("-", "_")
    v = getattr(args, attr, None)
    f = getattr(args, attr + "_file", None)
    if v is not None and f is not None:
        raise usage("give either --%s or --%s-file, not both" % (name, name))
    if f is not None:
        return read_text_file(f)
    return v


def addtext(p, name, help=None):
    dest = name.replace("-", "_")
    p.add_argument("--" + name, dest=dest, help=help)
    p.add_argument("--" + name + "-file", dest=dest + "_file", metavar="FILE")


def merge_body(file_body, flag_body):
    """Flags override same-named fields of the file; dict values are merged one level deep."""
    out = dict(file_body)
    for k, v in flag_body.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            m = dict(out[k])
            m.update(v)
            out[k] = m
        else:
            out[k] = v
    return out


def compose(args, flag_body, require=()):
    fb = read_json_arg(getattr(args, "json", None))
    if fb is None:
        fb = {}
    if not isinstance(fb, dict):
        raise usage("--json must contain a JSON object")
    body = merge_body(fb, {k: v for k, v in flag_body.items() if v is not None or k in getattr(args, "_nullable", ())})
    for k in require:
        if body.get(k) in (None, "", []):
            raise usage("missing required field: %s" % k)
    return body


def opid(args, body):
    op = getattr(args, "op", None) or body.pop("opId", None)
    body.pop("opId", None)
    if op is None:
        return "cli-" + uuid.uuid4().hex[:24]
    if not isinstance(op, str) or not OPID_RE.match(op):
        raise usage("--op must be 8-64 letters, digits, '-' or '_'")
    return op


def write(ctx, args, method, path, body, query=None):
    body = dict(body)
    body["opId"] = opid(args, body)
    return get_write(ctx, method, path, body, query)


def get_write(ctx, method, path, body, query=None):
    return call(ctx, method, path, query=query, body=body)[0]


def split2(s, n, what):
    parts = s.split("::")
    if len(parts) > n:
        parts = parts[: n - 1] + ["::".join(parts[n - 1:])]
    return parts


def pair_do_expect(s):
    parts = s.split("::", 1)
    if len(parts) != 2 or not parts[0].strip() or not parts[1].strip():
        raise usage('expected "what to do::what you should see", got: %s' % s)
    return {"do": parts[0].strip(), "expect": parts[1].strip()}


def link_from(args):
    ch = getattr(args, "link_channel", None)
    url = getattr(args, "link_url", None)
    if ch and url:
        raise usage("use either --link-channel/--link-query or --link-url")
    if url:
        return {"url": url}
    if ch:
        if not getattr(args, "link_query", None) and not getattr(args, "link_hash", None):
            raise usage("--link-channel needs --link-query")
        link = {"channel": ch, "query": args.link_query, "hash": getattr(args, "link_hash", None)}
        return link
    if getattr(args, "link_query", None) or getattr(args, "link_hash", None):
        raise usage("--link-query/--link-hash need --link-channel")
    return None


def add_link_args(p, hash_=True):
    p.add_argument("--link-channel")
    p.add_argument("--link-query")
    if hash_:
        p.add_argument("--link-hash")
    p.add_argument("--link-url")


def add_json_op(p, json_=True):
    if json_:
        p.add_argument("--json", metavar="FILE", help="request body from file ('-' = stdin)")
    p.add_argument("--op", metavar="KEY", help="fixed opId (8-64 chars) so retries do not apply twice")


def int_list(v):
    return [int(x) for x in v] if v else None


# --------------------------------------------------------------- commands

def cmd_me(ctx, a):
    return get(ctx, "/me")


def cmd_board(ctx, a):
    return get(ctx, "/board", {"project": a.project, "channel": a.channel})


def cmd_export(ctx, a):
    return get(ctx, "/export")


def cmd_import(ctx, a):
    if not a.json:
        raise usage("import needs --json")
    body = compose(a, {"dryRun": True if a.dry_run else None})
    res = write(ctx, a, "POST", "/import", body)
    if isinstance(res, dict) and res.get("ok") is False:
        # the backend answers 200 {ok:false, problems:[...]} when nothing was imported
        raise CliError(EXIT_REJECTED, "import_rejected", "backend refused the import (nothing was created)",
                       status=200, extra={"problems": res.get("problems"), "created": res.get("created")})
    return res


def cmd_project_list(ctx, a):
    return get(ctx, "/projects")


def cmd_project_add(ctx, a):
    body = compose(a, {"id": a.id, "name": a.name, "note": a.note, "sort": a.sort}, require=("id", "name"))
    return write(ctx, a, "POST", "/projects", body)


def cmd_project_set(ctx, a):
    if a.archive and a.unarchive:
        raise usage("--archive and --unarchive exclude each other")
    arch = True if a.archive else (False if a.unarchive else None)
    body = compose(a, {"name": a.name, "note": a.note, "sort": a.sort, "archived": arch, "convUid": a.conv})
    if not body:
        raise usage("nothing to change")
    return write(ctx, a, "PATCH", "/projects/" + q(a.id), body)


def cmd_ticket_list(ctx, a):
    return get(ctx, "/tickets", {"project": a.project, "state": a.state, "column": a.column, "step": a.step,
                                 "q": a.q, "limit": a.limit})


def cmd_ticket_show(ctx, a):
    return get(ctx, "/tickets/" + q(a.id))


def ask_texts(a):
    """--ask TEXT and --ask-file FILE (both repeatable), in that order; None when neither was given."""
    out = list(a.ask or []) + [read_text_file(f).strip() for f in (a.ask_file or [])]
    for x in out:
        if not x.strip():
            raise usage("--ask / --ask-file must not be empty")
    return out or None


def ticket_flag_body(a):
    return {"project": a.project, "title": a.title, "type": a.type, "flow": a.flow,
            "said": a.said or None, "understanding": tx(a, "got"), "added": a.added or None,
            "state": "queue" if a.queue else None, "fromIdea": a.from_idea,
            "fromInbox": int_list(a.from_inbox), "asks": ask_texts(a)}


def add_ticket_new_args(p):
    p.add_argument("--project")
    p.add_argument("--title")
    p.add_argument("--type")
    p.add_argument("--flow")
    p.add_argument("--said", action="append")
    addtext(p, "got")
    p.add_argument("--added", action="append")
    p.add_argument("--queue", action="store_true")
    p.add_argument("--from-idea")
    p.add_argument("--from-inbox", action="append", type=int)
    add_ask_args(p)


def add_ask_args(p):
    p.add_argument("--ask", action="append", metavar="TEXT",
                   help="one thing he asked for (repeatable); listed, ticked and given a result one by one")
    p.add_argument("--ask-file", action="append", metavar="FILE", help="same as --ask, text read from a file (repeatable)")


def cmd_ticket_new(ctx, a):
    # type / flow are left to the backend: it defaults type=feature and derives flow from type
    body = compose(a, ticket_flag_body(a), require=("project", "title"))
    return write(ctx, a, "POST", "/tickets", body)


def cmd_ticket_set(ctx, a):
    flag = {"title": a.title, "type": a.type, "project": a.project, "understanding": tx(a, "got"),
            "state": a.state, "ifRev": a.if_rev}
    if a.next is not None and a.no_next:
        raise usage("--next and --no-next exclude each other")
    if a.next is not None:
        flag["nextNote"] = a.next
    if a.no_next:
        flag["nextNote"] = None
    if a.depends and a.no_depends:
        raise usage("--depends and --no-depends exclude each other")
    if a.depends:
        flag["dependsOn"] = list(a.depends)
    if a.no_depends:
        flag["dependsOn"] = []
    a._nullable = ("nextNote",)
    asks = ask_texts(a)
    if asks:
        flag["askAdd"] = asks
    marks = [(k, v) for k, v in (("done", a.ask_done), ("dropped", a.ask_drop)) if v is not None]
    note = tx(a, "ask-note")
    if len(marks) > 1:
        raise usage("--ask-done and --ask-drop exclude each other (use --json for several at once)")
    if marks:
        state, n = marks[0]
        if note is None or not note.strip():
            raise usage("--ask-done / --ask-drop need --ask-note or --ask-note-file (the result, or why it is not done)")
        flag["askMark"] = [{"n": n, "state": state, "note": note}]
    elif note is not None:
        raise usage("--ask-note only goes with --ask-done or --ask-drop")
    result = tx(a, "result")
    if result is not None:
        flag["result"] = result
    need_current = bool(a.add_said or a.add_added or (a.waiting_note is not None and a.waiting_on is None))
    current = None
    if need_current:
        r = get(ctx, "/tickets/" + q(a.id))
        current = r.get("ticket", r) if isinstance(r, dict) else {}
    if a.add_said:
        flag["said"] = list((current or {}).get("said") or []) + list(a.add_said)
    if a.add_added:
        flag["added"] = list((current or {}).get("added") or []) + list(a.add_added)
    if a.waiting_on is not None or a.waiting_note is not None:
        who = a.waiting_on or ((current or {}).get("waitingOn") or {}).get("who")
        if not who:
            raise usage("--waiting-note needs --waiting-on (ticket has no current waitingOn)")
        flag["waitingOn"] = {"who": who, "note": a.waiting_note}
    if current is not None and flag.get("ifRev") is None and current.get("rev") is not None:
        flag["ifRev"] = current["rev"]
    body = compose(a, flag)
    if not [k for k in body if k != "ifRev"]:
        raise usage("nothing to change")
    return write(ctx, a, "PATCH", "/tickets/" + q(a.id), body)


def csv_list(s):
    if s is None:
        return None
    out = [x.strip() for x in s.split(",") if x.strip()]
    if not out:
        raise usage("expected a comma separated list of step keys")
    return out


def cmd_ticket_step(ctx, a):
    flag = {}
    if a.done is not None:
        done = {}
        if a.done != "":
            done["key"] = a.done
        done["by"] = a.by or "pm"
        s = tx(a, "summary")
        if s is not None:
            done["summary"] = s
        flag["done"] = done
    elif a.by or tx(a, "summary") is not None:
        raise usage("--by/--summary only go with --done")
    if a.to:
        flag["to"] = a.to
    if a.skip:
        flag["skip"] = csv_list(a.skip)
    if a.unskip:
        flag["unskip"] = csv_list(a.unskip)
    if a.close:
        flag["close"] = True
    body = compose(a, flag)
    if not body:
        raise usage("nothing to do: give --done, --to, --skip, --unskip or --close")
    return write(ctx, a, "POST", "/tickets/%s/step" % q(a.id), body)


def cmd_ticket_steps(ctx, a):
    if not a.json:
        raise usage("ticket steps needs --json (a list of steps or {\"steps\": [...]})")
    fb = read_json_arg(a.json)
    if isinstance(fb, list):
        fb = {"steps": fb}
    if not isinstance(fb, dict) or not isinstance(fb.get("steps"), list):
        raise usage("--json must be a list of steps or an object with 'steps'")
    return write(ctx, a, "PUT", "/tickets/%s/steps" % q(a.id), fb)


def cmd_ticket_reach(ctx, a):
    look = {}
    if a.look_text is not None:
        look["text"] = a.look_text
    if a.path:
        look["path"] = list(a.path)
    link = link_from(a)
    if link:
        look["link"] = link
    if a.label is not None:
        look["label"] = a.label
    flag = {"state": a.state, "version": a.version, "lock": a.lock}
    if look:
        flag["look"] = look
    if a.howto:
        flag["howto"] = [pair_do_expect(h) for h in a.howto]
    body = compose(a, flag, require=("state",))
    return write(ctx, a, "PUT", "/tickets/%s/reach/%s" % (q(a.id), q(a.channel)), body)


def cmd_ticket_lane(ctx, a):
    body = compose(a, {"kind": a.kind, "ref": a.ref, "title": a.title, "assignee": a.assignee, "state": a.state,
                       "note": a.note, "deliverable": a.deliverable}, require=("kind", "title", "state"))
    return write(ctx, a, "PUT", "/tickets/%s/lanes/%s" % (q(a.id), q(a.lane)), body)


def cmd_ticket_lane_rm(ctx, a):
    op = opid(a, {})
    return call(ctx, "DELETE", "/tickets/%s/lanes/%s" % (q(a.id), q(a.lane)), query={"opId": op})[0]


def cmd_card_list(ctx, a):
    return get(ctx, "/cards", {"state": a.state, "ticket": a.ticket})


def cmd_card_show(ctx, a):
    return get(ctx, "/cards/" + q(a.id))


def card_flag_body(a):
    flag = {}
    see = {}
    if tx(a, "see-text") is not None:
        see["text"] = tx(a, "see-text")
    if a.path:
        see["path"] = list(a.path)
    link = link_from(a)
    if link:
        see["link"] = link
    if a.label is not None:
        see["label"] = a.label
    if tx(a, "report") is not None:
        see["report"] = tx(a, "report")
    if a.image:
        imgs = []
        for s in a.image:
            fid, _, cap = s.partition("::")
            imgs.append({"fileId": fid, "caption": cap} if cap else {"fileId": fid})
        see["images"] = imgs
    if see:
        flag["see"] = see
    if a.step and a.try_none is not None:
        raise usage("--step and --try-none exclude each other")
    if a.step:
        flag["try"] = {"steps": [pair_do_expect(s) for s in a.step]}
    elif a.try_none is not None:
        flag["try"] = {"none": a.try_none}
    reply = {}
    if a.mode:
        reply["mode"] = a.mode
    if a.item:
        items = []
        for s in a.item:
            parts = s.rsplit("::", 1)
            if len(parts) == 2 and parts[1] in ("yes", "no", "none"):
                items.append({"q": parts[0], "rec": {"yes": True, "no": False, "none": None}[parts[1]]})
            else:
                items.append({"q": s, "rec": None})
        reply["items"] = items
    if a.option:
        opts = []
        for s in a.option:
            parts = s.split("::")
            if len(parts) < 2 or not parts[0] or not parts[1]:
                raise usage('--option expects "KEY::title[::sub[::rec]]"')
            o = {"key": parts[0], "title": parts[1], "sub": parts[2] if len(parts) > 2 else "",
                 "rec": len(parts) > 3 and parts[3] == "rec"}
            opts.append(o)
        reply["options"] = opts
    if reply:
        if "mode" not in reply:
            reply["mode"] = "yesno" if "items" in reply else "choice"
        flag["reply"] = reply
    if a.more:
        more = []
        for s in a.more:
            t, sep, c = s.partition("::")
            if not sep:
                raise usage('--more expects "title::content"')
            more.append([t, c])
        flag["more"] = more
    after = {}
    for key, v in (("ok", a.after_ok), ("fix", a.after_fix)):
        if v is not None:
            after[key] = {"step": None if v == "stay" else v}
    if after:
        flag["after"] = after
    flag["todo"] = tx(a, "todo")
    flag["ifNot"] = tx(a, "if-not")
    return flag


def add_card_content_args(p):
    addtext(p, "todo")
    addtext(p, "if-not")
    addtext(p, "see-text")
    p.add_argument("--path", action="append")
    add_link_args(p, hash_=True)
    p.add_argument("--label")
    addtext(p, "report")
    p.add_argument("--image", action="append", metavar="FILEID[::CAPTION]")
    p.add_argument("--step", action="append", metavar="DO::EXPECT")
    p.add_argument("--try-none")
    p.add_argument("--mode", choices=["pass", "yesno", "choice", "approve", "done", "close"])
    p.add_argument("--item", action="append", metavar="Q[::yes|no|none]")
    p.add_argument("--option", action="append", metavar="KEY::TITLE[::SUB[::rec]]")
    p.add_argument("--more", action="append", metavar="TITLE::CONTENT")
    p.add_argument("--after-ok", metavar="KEY|stay")
    p.add_argument("--after-fix", metavar="KEY|stay")


def cmd_card_issue(ctx, a):
    flag = card_flag_body(a)
    flag["ticket"] = a.ticket
    flag["kind"] = a.kind
    if a.silent:
        flag["notify"] = "silent"
    if a.no_advance:
        flag["advance"] = False
    body = compose(a, flag, require=("ticket", "kind", "todo", "ifNot"))
    return write(ctx, a, "POST", "/cards", body)


def cmd_card_revise(ctx, a):
    body = compose(a, card_flag_body(a))
    if not body:
        raise usage("nothing to change")
    return write(ctx, a, "PATCH", "/cards/" + q(a.id), body)


def cmd_card_withdraw(ctx, a):
    body = compose(a, {"reason": tx(a, "reason")}, require=("reason",))
    return write(ctx, a, "POST", "/cards/%s/withdraw" % q(a.id), body)


def cmd_msg_post(ctx, a):
    if a.ticket and a.project:
        raise usage("--ticket and --project exclude each other")
    flag = {"kind": a.kind, "ticket": a.ticket, "project": a.project, "text": tx(a, "text")}
    if a.no_advance:
        flag["advance"] = False
    body = compose(a, flag, require=("kind", "text"))
    return write(ctx, a, "POST", "/messages", body)


def cmd_msg_retract(ctx, a):
    return write(ctx, a, "POST", "/messages/%s/retract" % q(a.id), {})


def cmd_say(ctx, a):
    flag = {"text": tx(a, "text"), "replyTo": a.reply_to}
    for kind in ("ticket", "card", "idea", "project"):
        v = getattr(a, kind)
        if v:
            flag["ctx"] = {"kind": kind, "id": v}
    body = compose(a, flag, require=("text",))
    return write(ctx, a, "POST", "/say", body)


def cmd_idea_list(ctx, a):
    return get(ctx, "/ideas", {"state": a.state})


def cmd_idea_show(ctx, a):
    return get(ctx, "/ideas/" + q(a.id))


def cmd_idea_add(ctx, a):
    body = compose(a, {"title": a.title, "text": tx(a, "text"), "said": a.said or None, "project": a.project,
                       "fromInbox": a.from_inbox}, require=("title", "text"))
    return write(ctx, a, "POST", "/ideas", body)


def cmd_idea_set(ctx, a):
    if a.project and a.no_project:
        raise usage("--project and --no-project exclude each other")
    flag = {"title": a.title, "text": tx(a, "text"), "state": a.state}
    if a.project:
        flag["project"] = a.project
    if a.no_project:
        flag["project"] = None
    a._nullable = ("project",)
    body = compose(a, flag)
    if not body:
        raise usage("nothing to change")
    return write(ctx, a, "PATCH", "/ideas/" + q(a.id), body)


def cmd_idea_convert(ctx, a):
    flags = ticket_flag_body(a)
    given = {k: v for k, v in flags.items() if v is not None}
    if a.json:
        if given:
            raise usage("with --json do not also give ticket flags")
        fb = read_json_arg(a.json)
        if isinstance(fb, list):
            fb = {"tickets": fb}
        if not isinstance(fb, dict) or not isinstance(fb.get("tickets"), list) or not fb["tickets"]:
            raise usage('--json must be {"tickets": [ ... ]}')
        body = fb
    else:
        if not given.get("project") or not given.get("title"):
            raise usage("give --json tickets.json, or --project and --title for a single ticket")
        t = dict(given)
        t.pop("fromIdea", None)
        body = {"tickets": [t]}
    return write(ctx, a, "POST", "/ideas/%s/convert" % q(a.id), body)


def cmd_file_put(ctx, a):
    ext = os.path.splitext(a.path)[1].lower()
    if ext not in IMG_TYPES:
        raise usage("image must be .png, .jpg, .jpeg or .webp")
    try:
        with open(a.path, "rb") as f:
            data = f.read()
    except OSError as e:
        raise usage("cannot read %s: %s" % (a.path, e.__class__.__name__))
    op = opid(a, {})
    return call(ctx, "POST", "/files", query={"opId": op, "name": os.path.basename(a.path)},
                raw=data, ctype=IMG_TYPES[ext])[0]


def cmd_channel_list(ctx, a):
    return get(ctx, "/channels")


def cmd_channel_set(ctx, a):
    if a.note is not None and a.no_note:
        raise usage("--note and --no-note exclude each other")
    flag = {"name": a.name, "what": a.what, "base": a.base, "addr": a.addr or None, "empty": a.empty}
    if a.note is not None:
        flag["note"] = a.note
    if a.no_note:
        flag["note"] = None
    a._nullable = ("note",)
    body = compose(a, flag)
    if not body:
        raise usage("nothing to change")
    return write(ctx, a, "PUT", "/channels/" + q(a.key), body)


def cmd_inbox_list(ctx, a):
    return get(ctx, "/inbox", {"state": a.state, "after": a.after, "before": a.before, "limit": a.limit})


def cmd_inbox_show(ctx, a):
    return get(ctx, "/inbox/%d" % a.seq)


def inbox_query(ctx, a, take, wait):
    return {"state": "new", "wait": wait, "take": 1 if take else 0, "limit": a.limit, "lease": a.lease,
            "consumer": ctx.consumer}


def cmd_inbox_take(ctx, a):
    obj = get(ctx, "/inbox", inbox_query(ctx, a, True, 0))
    if obj.get("closed") == "superseded":
        raise superseded_error(obj)
    if not obj.get("items"):
        return obj, EXIT_TIMEOUT
    return obj


def superseded_error(obj):
    by = obj.get("supersededBy") or {}
    return CliError(EXIT_SUPERSEDED, "superseded",
                    "another listener took over (consumer=%s, at=%s); two PMs are competing, find out which "
                    "one should listen before restarting" % (by.get("consumer", "?"), by.get("at", "?")),
                    extra={"supersededBy": by})


def cmd_inbox_wait(ctx, a):
    timeout = a.timeout
    deadline = None if not timeout else time.monotonic() + timeout
    delay = 2.0
    first = True
    scale = ctx.backoff_scale
    while True:
        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0 and not first:
            return {"items": [], "pending": 0}, EXIT_TIMEOUT
        wait = 0 if first else (ctx.poll_sec if remaining is None else int(min(ctx.poll_sec, math.ceil(remaining))))
        t0 = time.monotonic()
        try:
            obj, _, _ = call_once_for_wait(ctx, inbox_query(ctx, a, a.take, wait), wait)
        except CliError as e:
            if e.status != 429:
                raise
            first = False
            try:
                ra = float(e.extra.get("retryAfter") or 1)
            except ValueError:
                ra = 1.0
            sleep = max(ra, 1.0) * scale
            if deadline is not None:
                sleep = min(sleep, max(0.0, deadline - time.monotonic()))
            time.sleep(sleep)
            continue
        except NetError:
            first = False
            sleep = delay * scale
            if deadline is not None:
                sleep = min(sleep, max(0.0, deadline - time.monotonic()))
            time.sleep(sleep)
            delay = min(delay * 2, 60.0)
            continue
        delay = 2.0
        first = False
        if obj.get("closed") == "superseded":
            raise superseded_error(obj)
        if obj.get("items"):
            return obj
        if time.monotonic() - t0 < 1.0 * scale:
            floor = 1.0 * scale
            if deadline is not None:
                floor = min(floor, max(0.0, deadline - time.monotonic()))
            time.sleep(floor)


def call_once_for_wait(ctx, query, wait):
    status, headers, payload = http_once(ctx, "GET", "/inbox", query=query, timeout=ctx.timeout + wait)
    try:
        obj = json.loads(payload.decode("utf-8")) if payload else {}
    except ValueError:
        raise NetError("not JSON")
    if not isinstance(obj, dict):
        raise NetError("unexpected response")
    return obj, status, headers


ACK_HINTS = {
    "result": "This item is something the Owner said: add where it went with --ticket/--idea/--card/--msg "
              "(an existing number) or --note with one sentence (for example: answered).",
    "result.note": "The --note is too long: shorten it to one sentence of at most 200 characters.",
}


def ack_hint(e):
    """One plain sentence for the ack refusals the PM can fix; the note text is never echoed."""
    f = e.field or ""
    if e.status == 400 and f in ACK_HINTS:
        return ACK_HINTS[f]
    if e.status == 400 and f.startswith("result."):
        kind = f.split(".")[1].split("[")[0]
        flag = {"tickets": "--ticket", "ideas": "--idea", "cards": "--card", "messages": "--msg"}.get(kind, "--" + kind)
        return "A %s number does not exist (use the full form, e.g. T-045, at most 20 per kind): fix or drop it." % flag
    return None


def cmd_inbox_ack(ctx, a):
    body = {"seqs": list(a.seqs)}
    result = {}
    for key, v in (("tickets", a.ticket), ("ideas", a.idea), ("cards", a.card), ("messages", a.msg)):
        if v:
            result[key] = list(v)
    note = tx(a, "note")
    if note is not None:
        if len(note) > 200:
            raise usage(ACK_HINTS["result.note"])
        result["note"] = note
    if result:
        body["result"] = result
    try:
        return call(ctx, "POST", "/inbox/ack", body=body)[0]
    except CliError as e:
        hint = ack_hint(e)
        if hint:
            e.message = hint
            e.extra = {}
        raise


def cmd_inbox_release(ctx, a):
    return call(ctx, "POST", "/inbox/release", body={"seqs": list(a.seqs)})[0]


def cmd_inbox_reopen(ctx, a):
    return call(ctx, "POST", "/inbox/%d/reopen" % a.seq, body={})[0]


def cmd_inbox_file(ctx, a):
    status, headers, payload = http_get_raw(ctx, "/inbox/%d/files/%d" % (a.seq, a.n))
    try:
        with open(a.out, "wb") as f:
            f.write(payload)
    except OSError as e:
        raise CliError(EXIT_USAGE, "usage", "cannot write %s: %s" % (a.out, e.__class__.__name__))
    return {"ok": True, "out": a.out, "size": len(payload), "type": headers.get("content-type")}


def http_get_raw(ctx, path):
    delays = [1, 2, 4]
    attempt = 0
    while True:
        try:
            return http_once(ctx, "GET", path)
        except NetError as e:
            if attempt >= len(delays):
                raise CliError(EXIT_NETWORK, "network_error" if e.status is None else "server_error",
                               ctx.scrub(str(e)), status=e.status)
            time.sleep(delays[attempt] * ctx.backoff_scale)
            attempt += 1


# ----------------------------------------------------------------- parser

class Parser(argparse.ArgumentParser):
    def error(self, message):
        if message.startswith("unrecognized arguments:"):
            # never echo values (a mistaken --token <secret> must not reach any output)
            flags = [w for w in message.split(":", 1)[1].split() if w.startswith("-")]
            message = "unrecognized arguments: " + " ".join(flags) + " (values not shown)"
        raise usage(message)

    def exit(self, status=0, message=None):
        if status == 0:
            if message:
                sys.stdout.write(message)
            raise SystemExit(0)
        raise usage((message or "").strip())


def build_parser():
    root = Parser(prog="nweb-pm", description="NWEB collaboration PM command line (docs/30 section 4). "
                                              "Global flag: --pretty (indented JSON).")
    sub = root.add_subparsers(dest="cmd", metavar="COMMAND", parser_class=Parser)

    def leaf(parent, name, func, **kw):
        p = parent.add_parser(name, **kw)
        p.set_defaults(func=func)
        return p

    leaf(sub, "me", cmd_me)
    p = leaf(sub, "board", cmd_board)
    p.add_argument("--project")
    p.add_argument("--channel")
    leaf(sub, "export", cmd_export)
    p = leaf(sub, "import", cmd_import)
    p.add_argument("--dry-run", action="store_true")
    add_json_op(p)

    # project
    pg = sub.add_parser("project").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    leaf(pg, "list", cmd_project_list)
    p = leaf(pg, "add", cmd_project_add)
    p.add_argument("id")
    p.add_argument("--name")
    p.add_argument("--note")
    p.add_argument("--sort", type=int)
    add_json_op(p)
    p = leaf(pg, "set", cmd_project_set)
    p.add_argument("id")
    p.add_argument("--name")
    p.add_argument("--note")
    p.add_argument("--sort", type=int)
    p.add_argument("--archive", action="store_true")
    p.add_argument("--unarchive", action="store_true")
    p.add_argument("--conv")
    add_json_op(p)

    # ticket
    tg = sub.add_parser("ticket").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(tg, "list", cmd_ticket_list)
    p.add_argument("--project")
    p.add_argument("--state", choices=["queue", "run", "done", "dropped"])
    p.add_argument("--column")
    p.add_argument("--step")
    p.add_argument("-q", dest="q")
    p.add_argument("--limit", type=int)
    p = leaf(tg, "show", cmd_ticket_show)
    p.add_argument("id")
    p = leaf(tg, "new", cmd_ticket_new)
    add_ticket_new_args(p)
    add_json_op(p)
    p = leaf(tg, "set", cmd_ticket_set)
    p.add_argument("id")
    p.add_argument("--title")
    p.add_argument("--type")
    p.add_argument("--project")
    addtext(p, "got")
    p.add_argument("--add-said", action="append")
    p.add_argument("--add-added", action="append")
    p.add_argument("--next")
    p.add_argument("--no-next", action="store_true")
    p.add_argument("--waiting-on", choices=["owner", "pm", "dev", "ops", "review", "ticket", "external"])
    p.add_argument("--waiting-note")
    p.add_argument("--depends", action="append")
    p.add_argument("--no-depends", action="store_true")
    p.add_argument("--state", choices=["queue", "run", "dropped"])
    p.add_argument("--if-rev", type=int)
    add_ask_args(p)
    p.add_argument("--ask-done", type=int, metavar="N", help="mark ask N done; needs --ask-note[-file] = what came of it")
    p.add_argument("--ask-drop", type=int, metavar="N", help="mark ask N not done; needs --ask-note[-file] = why (settled asks are not reopened: drop and add a new one)")
    addtext(p, "ask-note", help="result (with --ask-done) or reason (with --ask-drop), one sentence <= 200 chars")
    addtext(p, "result", help="the ticket's one-sentence result: what was achieved, where to see it (<= 200 chars); "
                              "required before step --close or card issue --kind close; can be rewritten, not cleared")
    add_json_op(p)
    p = leaf(tg, "step", cmd_ticket_step)
    p.add_argument("id")
    p.add_argument("--done", nargs="?", const="", default=None, metavar="KEY")
    p.add_argument("--by", choices=["pm", "dev", "ops", "review", "owner"])
    addtext(p, "summary")
    p.add_argument("--to")
    p.add_argument("--skip")
    p.add_argument("--unskip")
    p.add_argument("--close", action="store_true")
    add_json_op(p)
    p = leaf(tg, "steps", cmd_ticket_steps)
    p.add_argument("id")
    add_json_op(p)
    p = leaf(tg, "reach", cmd_ticket_reach)
    p.add_argument("id")
    p.add_argument("channel")
    p.add_argument("--state", choices=["on", "partial", "off"])
    p.add_argument("--version")
    p.add_argument("--look-text")
    p.add_argument("--path", action="append")
    add_link_args(p, hash_=True)
    p.add_argument("--label")
    p.add_argument("--howto", action="append", metavar="DO::EXPECT")
    p.add_argument("--lock")
    add_json_op(p)
    p = leaf(tg, "lane", cmd_ticket_lane)
    p.add_argument("id")
    p.add_argument("lane")
    p.add_argument("--kind", choices=["hermes", "claude", "ops", "other"])
    p.add_argument("--title")
    p.add_argument("--state", choices=["todo", "doing", "review", "done", "blocked", "dropped"])
    p.add_argument("--ref")
    p.add_argument("--assignee")
    p.add_argument("--note")
    p.add_argument("--deliverable")
    add_json_op(p)
    p = leaf(tg, "lane-rm", cmd_ticket_lane_rm)
    p.add_argument("id")
    p.add_argument("lane")
    add_json_op(p, json_=False)

    # card
    cg = sub.add_parser("card").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(cg, "list", cmd_card_list)
    p.add_argument("--state", choices=["pending", "answered", "withdrawn"])
    p.add_argument("--ticket")
    p = leaf(cg, "show", cmd_card_show)
    p.add_argument("id")
    p = leaf(cg, "issue", cmd_card_issue)
    p.add_argument("--ticket")
    p.add_argument("--kind", choices=["plan", "proto", "canary", "dev", "release", "close", "unblock"])
    add_card_content_args(p)
    p.add_argument("--silent", action="store_true",
                   help="send notify=silent: no push notification to the Owner for this card "
                        "(without it: notify=default, the backend pushes, merged into one per window)")
    p.add_argument("--no-advance", action="store_true",
                   help="do not auto-advance the ticket's step (advance=false)")
    add_json_op(p)
    p = leaf(cg, "revise", cmd_card_revise)
    p.add_argument("id")
    add_card_content_args(p)
    add_json_op(p)
    p = leaf(cg, "withdraw", cmd_card_withdraw)
    p.add_argument("id")
    addtext(p, "reason")
    add_json_op(p)

    # msg / say
    mg = sub.add_parser("msg").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(mg, "post", cmd_msg_post)
    p.add_argument("--kind", choices=["intake", "start", "ready", "integ", "info"])
    p.add_argument("--ticket")
    p.add_argument("--project")
    addtext(p, "text")
    p.add_argument("--no-advance", action="store_true")
    add_json_op(p)
    p = leaf(mg, "retract", cmd_msg_retract)
    p.add_argument("id")
    add_json_op(p, json_=False)
    p = leaf(sub, "say", cmd_say)
    addtext(p, "text")
    p.add_argument("--reply-to", type=int)
    grp = p.add_mutually_exclusive_group()
    grp.add_argument("--ticket")
    grp.add_argument("--card")
    grp.add_argument("--idea")
    grp.add_argument("--project")
    add_json_op(p)

    # idea
    ig = sub.add_parser("idea").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(ig, "list", cmd_idea_list)
    p.add_argument("--state", choices=["raw", "open", "talking", "asked", "converted", "dropped"])
    p = leaf(ig, "show", cmd_idea_show)
    p.add_argument("id")
    p = leaf(ig, "add", cmd_idea_add)
    p.add_argument("--title")
    addtext(p, "text")
    p.add_argument("--said", action="append")
    p.add_argument("--project")
    p.add_argument("--from-inbox", type=int)
    add_json_op(p)
    p = leaf(ig, "set", cmd_idea_set)
    p.add_argument("id")
    p.add_argument("--title")
    addtext(p, "text")
    p.add_argument("--project")
    p.add_argument("--no-project", action="store_true")
    p.add_argument("--state", choices=["open", "talking", "dropped"])
    add_json_op(p)
    p = leaf(ig, "convert", cmd_idea_convert)
    p.add_argument("id")
    add_ticket_new_args(p)
    add_json_op(p)

    # file / channel
    fg = sub.add_parser("file").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(fg, "put", cmd_file_put)
    p.add_argument("path")
    add_json_op(p, json_=False)
    chg = sub.add_parser("channel").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    leaf(chg, "list", cmd_channel_list)
    p = leaf(chg, "set", cmd_channel_set)
    p.add_argument("key")
    p.add_argument("--name")
    p.add_argument("--what")
    p.add_argument("--base")
    p.add_argument("--addr", action="append")
    p.add_argument("--note")
    p.add_argument("--no-note", action="store_true")
    p.add_argument("--empty")
    add_json_op(p)

    # inbox
    ng = sub.add_parser("inbox").add_subparsers(dest="sub", metavar="SUBCOMMAND", parser_class=Parser)
    p = leaf(ng, "list", cmd_inbox_list)
    p.add_argument("--state", choices=["new", "taken", "done", "all"])
    p.add_argument("--after", type=int)
    p.add_argument("--before", type=int)
    p.add_argument("--limit", type=int)
    p = leaf(ng, "show", cmd_inbox_show)
    p.add_argument("seq", type=int)
    p = leaf(ng, "wait", cmd_inbox_wait)
    p.add_argument("--take", action="store_true")
    p.add_argument("--timeout", type=float, default=0)
    p.add_argument("--limit", type=int)
    p.add_argument("--lease", type=int)
    p = leaf(ng, "take", cmd_inbox_take)
    p.add_argument("--limit", type=int)
    p.add_argument("--lease", type=int)
    p = leaf(ng, "ack", cmd_inbox_ack, description="Mark items handled. For what he said (kind say) also give where it went: "
                 "--ticket/--idea/--card/--msg (existing numbers) and/or --note (one sentence <= 200 chars, e.g. answered); "
                 "the Owner sees it under his message.")
    p.add_argument("seqs", nargs="+", type=int, metavar="SEQ")
    p.add_argument("--ticket", action="append")
    p.add_argument("--idea", action="append")
    p.add_argument("--card", action="append")
    p.add_argument("--msg", action="append")
    addtext(p, "note")
    p = leaf(ng, "release", cmd_inbox_release)
    p.add_argument("seqs", nargs="+", type=int, metavar="SEQ")
    p = leaf(ng, "reopen", cmd_inbox_reopen)
    p.add_argument("seq", type=int)
    p = leaf(ng, "file", cmd_inbox_file)
    p.add_argument("seq", type=int)
    p.add_argument("n", type=int)
    p.add_argument("--out", required=True)
    return root


# ------------------------------------------------------------------- main

def emit(obj, pretty, stream=None):
    stream = stream or sys.stdout
    if pretty:
        text = json.dumps(obj, ensure_ascii=False, indent=2)
    else:
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    try:
        stream.write(text + "\n")
        stream.flush()
    except BrokenPipeError:
        pass


def emit_error(e, pretty, ctx=None):
    err = {"code": e.code, "message": ctx.scrub(e.message) if ctx else e.message, "status": e.status}
    if e.field is not None:
        err["field"] = e.field
    for k, v in e.extra.items():
        err[k] = v
    emit({"error": err}, pretty, sys.stderr)


def _on_term(signum, frame):
    raise KeyboardInterrupt()


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    pretty = False
    if "--pretty" in argv:
        pretty = True
        argv = [x for x in argv if x != "--pretty"]
    ctx = None
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _on_term)
        except (ValueError, OSError):
            pass
    try:
        args = build_parser().parse_args(argv)
        if not getattr(args, "func", None):
            raise usage("missing command or subcommand (see --help)")
        ctx = load_ctx()
        res = args.func(ctx, args)
        code = EXIT_OK
        if isinstance(res, tuple):
            res, code = res
        emit(res, pretty)
        return code
    except CliError as e:
        emit_error(e, pretty, ctx)
        return e.exit_code
    except KeyboardInterrupt:
        return EXIT_INTERRUPT
    except SystemExit as e:
        return e.code if isinstance(e.code, int) else 0


if __name__ == "__main__":
    sys.exit(main())
