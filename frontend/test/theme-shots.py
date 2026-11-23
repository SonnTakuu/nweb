# u6 主题色截图：python theme-shots.py BEFORE_DIR AFTER_DIR OUT_DIR
# 两个目录是 build.py 产出的 out/web；各起一个静态服务，注入 Canary 同款品牌色 #0A6CFF，
# 九种主题各截一张宽屏侧栏展开图（浅色），lavender/default 再各一张深色；再截 default 改前对比。
import sys, os, glob, threading, functools, http.server
from playwright.sync_api import sync_playwright
EXE = sorted(glob.glob(os.path.expanduser('~/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-*/chrome-headless-shell')))[-1]
BEFORE, AFTER, OUT = sys.argv[1:4]
os.makedirs(OUT, exist_ok=True)
THEMES = ['default', 'pink', 'sky', 'lavender', 'bluepurple', 'mint', 'peach', 'cream', 'pinkblue']

def serve(d, port):
    class Q(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a, **k): pass
    h = functools.partial(Q, directory=d)
    s = http.server.ThreadingHTTPServer(('127.0.0.1', port), h)
    threading.Thread(target=s.serve_forever, daemon=True).start()

serve(BEFORE, 18761); serve(AFTER, 18762)

def shot(b, port, theme, scheme, name):
    c = b.new_context(viewport={'width': 1100, 'height': 780}, device_scale_factor=1, color_scheme=scheme)
    c.add_init_script("window.__NWEB_BRAND__={name:'Canary',shortName:'Canary',themeColor:'#0A6CFF',theme:'%s',features:{}}" % theme)
    p = c.new_page(); errs = []
    p.on('pageerror', lambda e: errs.append(str(e)[:200]))
    p.goto(f'http://127.0.0.1:{port}/'); p.wait_for_timeout(2600)
    p.evaluate("t=>window.thcSet(t)", theme); p.wait_for_timeout(400)
    p.evaluate("document.querySelector('#sbtn').click()"); p.wait_for_timeout(900)
    acc = p.evaluate("[getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), (document.querySelector('#side .rows button .ic')||{}).nodeType? getComputedStyle(document.querySelector('#side .rows button .ic')).color:null, document.documentElement.getAttribute('data-thc')]")
    p.screenshot(path=f'{OUT}/{name}.png'); c.close()
    print(name, acc, errs, flush=True)

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=EXE)
    for t in THEMES: shot(b, 18762, t, 'light', f'u6-{t}-light')
    shot(b, 18762, 'lavender', 'dark', 'u6-lavender-dark')
    shot(b, 18762, 'default', 'dark', 'u6-default-dark')
    shot(b, 18761, 'default', 'light', 'u6-default-light-BEFORE')
    shot(b, 18761, 'lavender', 'light', 'u6-lavender-light-BEFORE')
    shot(b, 18761, 'default', 'dark', 'u6-default-dark-BEFORE')
    b.close()
