"""T-356: every place you can type must have a used font size of at least 16px on touch screens, at every text-size level.

iOS zooms the whole page when an input gets focus and its font is smaller than 16px (WebKit: scale = 16 / the focused element's
used font size; for a contenteditable that is the editing host). NWEB multiplies every font size by --fz (text size setting x
the system text size, lowest 0.92 x 14/17), so a 16px field can end up at 12px. T-124 put a 16px floor on input/textarea/select;
the post editor (contenteditable) had none and zoomed on the Duo.

Run:  <python with playwright> tools/visual-check/input_font.py [--page <dir with index.html>] [--json <out.json>]
  default page: frontend/out/web-release (build first: cd frontend && python3 build.py). Served on a local port in demo mode
  (?demo=1); no backend, no account. WebKit with touch (pointer:coarse), phone width 402 and Duo outer width 466.
  Text size: the lowest (--fz 0.754 = level small x system floor), the default (1) and the highest (1.4 x 1.25).
Lists every visible input / textarea / select / editable host in each scene with its computed font size.
Exit 0 = nothing below 16px; 1 = at least one below 16px; 2 = a scene could not be opened (listed).
"""
import argparse, functools, http.server, json, os, socketserver, sys, threading
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
FZ = {"lowest": 0.92 * 14 / 17, "default": 1.0, "highest": 1.25 * 1.4}
SIZES = [(402, 874), (466, 678)]
Q = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]),textarea,select,[contenteditable]:not([contenteditable="false"])'
MEASURE = """(q)=>[].filter.call(document.querySelectorAll(q),function(e){var r=e.getBoundingClientRect(),cs=getComputedStyle(e);
 return r.width>0&&r.height>0&&cs.visibility!=='hidden'&&!e.closest('[hidden]')&&!(e.parentElement&&e.parentElement.closest('[contenteditable]:not([contenteditable="false"])'))})
 .map(function(e){return{el:e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+(typeof e.className==='string'&&e.className?'.'+e.className.trim().split(/\\s+/).slice(0,3).join('.'):''),
 type:e.type||(e.isContentEditable?'contenteditable':''),label:(e.getAttribute('aria-label')||e.getAttribute('placeholder')||e.getAttribute('data-placeholder')||'').slice(0,30),
 fs:parseFloat(getComputedStyle(e).fontSize)}})"""
# scene name -> JS that opens it from the home feed (returns false when it cannot)
SCENES = {
    "home (search / filters)": "true",
    "sign-in (visitor)": "(login(true),true)",
    "new post (title + body)": "(compose(),true)",
    "mood draft (journal)": "(journalMood(),true)",
    "post detail (comment)": "(function(){var a=document.querySelector('article.post[data-post]');if(!a)return false;post(a.dataset.post);return true})()",
    "chat list (search)": "(function(){var b=document.querySelector('#tabs button[data-g=\"3\"]');if(!b)return false;b.click();return true})()",
    "chat (message box)": "(function(){var b=document.querySelector('#tabs button[data-g=\"3\"]');if(!b)return false;b.click();return true})()",
}
# a second step once the scene has drawn (chat: open the first conversation of the list)
THEN = {
    "chat (message box)": "(function(){if(!window.CH||!CH.cv||typeof imopen!=='function')return false;var ks=Object.keys(CH.cv),k=ks.filter(function(x){var v=CH.cv[x];return v&&v.type!=='notify'})[0]||ks[0];if(!k)return false;imopen(k);return true})()",
}
# the input a scene exists to measure: if it is not in the list, the scene was not reached
MUST = {
    "new post (title + body)": ".pmed",
    "mood draft (journal)": ".pmed",
    "post detail (comment)": "textarea",
    "chat list (search)": "#imqi",
    "chat (message box)": "#imta",
}


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve(page):
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=page))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--page", default=os.path.join(ROOT, "frontend/out/web-release"))
    ap.add_argument("--json")
    a = ap.parse_args()
    if not os.path.exists(os.path.join(a.page, "index.html")):
        print("no index.html in %s (build first: cd frontend && python3 build.py)" % a.page); return 2
    srv = serve(a.page)
    url = "http://127.0.0.1:%d/?demo=1" % srv.server_address[1]
    rows, missing = [], []
    with sync_playwright() as p:
        b = p.webkit.launch()
        for w, h in SIZES:
            for fzn, fz in FZ.items():
                for scene, js in SCENES.items():
                    ctx = b.new_context(viewport={"width": w, "height": h}, locale="zh-CN", is_mobile=True, has_touch=True)
                    pg = ctx.new_page()
                    try:
                        pg.goto(url, wait_until="domcontentloaded")
                        pg.wait_for_function("window.NAV&&typeof draw==='function'&&window.API&&API.me&&API.me()", timeout=90000)
                        pg.wait_for_timeout(1200)
                        # fzApply() reruns on focus/pageshow; pin --fz the same way it sets it
                        pg.evaluate("(v)=>{window.fzSys=function(){return 1};window.FZM=[v,v,v,v];fzApply()}", fz)
                        ok = pg.evaluate(js)
                        pg.wait_for_timeout(1500)
                        if ok and scene in THEN:
                            ok = pg.evaluate(THEN[scene])
                            pg.wait_for_timeout(1500)
                        got = pg.evaluate("()=>getComputedStyle(document.documentElement).getPropertyValue('--fz')")
                        items = pg.evaluate(MEASURE, Q) if ok else []
                    except Exception as e:  # noqa: BLE001
                        ok, items, got = False, [], "?"
                        print("  error in %s: %s" % (scene, str(e).splitlines()[0]))
                    if ok and scene in MUST and not any(MUST[scene] in it["el"] for it in items):
                        ok = False
                    if not ok or not items:
                        missing.append("%dx%d fz=%s %s" % (w, h, fzn, scene))
                    for it in items:
                        rows.append(dict(it, width=w, fz=fzn, fzValue=got.strip(), scene=scene, ok=it["fs"] >= 16 - 0.01))
                    ctx.close()
        b.close()
    srv.shutdown()
    seen = {}
    for r in rows:
        k = (r["width"], r["fz"], r["el"], r["type"], r["scene"])
        if k not in seen or r["fs"] < seen[k]["fs"]:
            seen[k] = r
    bad = [r for r in seen.values() if not r["ok"]]
    for r in sorted(seen.values(), key=lambda r: (r["ok"], r["width"], r["fz"], r["el"])):
        print("%s %4d %-7s %5.1fpx  %-40s %-16s %-30s [%s]" % ("OK " if r["ok"] else "ERR", r["width"], r["fz"], r["fs"], r["el"][:40], r["type"], r["label"], r["scene"]))
    for m in missing:
        print("NOT REACHED / no inputs: " + m)
    print("%d input elements checked (width x text size x scene, de-duplicated), %d below 16px, %d scenes not reached" % (len(seen), len(bad), len(missing)))
    if a.json:
        json.dump({"rows": list(seen.values()), "bad": bad, "missing": missing}, open(a.json, "w"), ensure_ascii=False, indent=1)
    return 1 if bad else (2 if missing else 0)


if __name__ == "__main__":
    sys.exit(main())
