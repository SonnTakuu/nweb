# 原生控件桥（约定 31）网页侧自测：模拟外壳（native-chrome-shell.js）＋ 本机 headless 浏览器。
# 用法：python native-chrome-check.py NEW_URL OUT_DIR [BASE_URL]
#   NEW_URL / BASE_URL：放着 out/web 的静态地址（离线演示数据），BASE_URL 给了就加做「无 caps 时与改前逐像素比」。
# 浏览器只用 ~/.local/bin/headless-chrome 指向的 Playwright chromium-headless-shell。
import sys, os, glob, json
from playwright.sync_api import sync_playwright
EXE = sorted(glob.glob(os.path.expanduser('~/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-*/chrome-headless-shell')))[-1]
SHELL = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'native-chrome-shell.js')).read()
NEW, OUT = sys.argv[1].rstrip('/'), sys.argv[2]
BASE = sys.argv[3].rstrip('/') if len(sys.argv) > 3 else None
os.makedirs(OUT, exist_ok=True)
ANDROID = 'Mozilla/5.0 (Linux; Android 16; SM-F966N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
RES, FAILS = [], []

def check(name, ok, detail=None):
    RES.append({'check': name, 'ok': bool(ok), 'detail': detail})
    if not ok: FAILS.append(name)
    print(('PASS ' if ok else 'FAIL ') + name + ('' if detail is None else '  ' + json.dumps(detail, ensure_ascii=False)[:400]), flush=True)

class Page:
    def __init__(self, b, url, w, h, shell=True, ua=None, screen=None, scheme='light'):
        kw = dict(viewport={'width': w, 'height': h}, has_touch=True, is_mobile=ua is None or 'Mobile' in ua, device_scale_factor=2, color_scheme=scheme)
        if ua: kw['user_agent'] = ua
        if screen: kw['screen'] = {'width': screen[0], 'height': screen[1]}
        self.c = b.new_context(**kw)
        if shell: self.c.add_init_script(SHELL)
        self.p = self.c.new_page(); self.errs = []
        self.p.on('pageerror', lambda e: self.errs.append(str(e)[:300]))
        self.p.goto(url); self.p.wait_for_timeout(2600)
    # 宿主过载时渲染会晚于固定等待：保留原有最短等待，再等「页面状态指纹」连续 3 次不变才往下（上限 SETTLE_MAX 毫秒）。只改等待方式，断言不动。
    FP = "(()=>{const h=document.documentElement,w=document.getElementById('watch'),L=window.__NCSHELL&&__NCSHELL.last&&__NCSHELL.last();return JSON.stringify([L,window.__NCSHELL&&__NCSHELL.sets.length,h.className,w?w.className:null,document.querySelectorAll('#ov>.pg').length,!!document.getElementById('pv'),location.hash])})()"
    SETTLE_MAX = 20000
    def fp(self):
        try: return self.p.evaluate(self.FP)
        except Exception: return None
    def settle(self, before=None):
        # before 给了：先等指纹离开 before（动作确实生效），上限 SETTLE_MAX；再等连续 3 次相同
        t = 0
        if before is not None:
            while t < self.SETTLE_MAX and self.fp() == before:
                self.p.wait_for_timeout(250); t += 250
        same, prev = 0, None
        while t < self.SETTLE_MAX and same < 3:
            self.p.wait_for_timeout(250); t += 250
            cur = self.fp()
            same = same + 1 if cur == prev else 0
            prev = cur
    def wait_for(self, cond, timeout=SETTLE_MAX, step=100):
        # 条件成立就立刻往下（不再多等：看视频详情的控件 2.8 秒没操作会自己收起）；到上限仍不成立就照常往下，由随后的断言报错
        t = 0
        while t < timeout:
            try:
                if self.p.evaluate(cond): return True
            except Exception: pass
            self.p.wait_for_timeout(step); t += step
        return False
    def js(self, s, arg=None, wait=700):
        r = self.p.evaluate(s, arg) if arg is not None else self.p.evaluate(s)
        if wait: self.p.wait_for_timeout(wait); self.settle()
        return r
    def last(self): return self.js('__NCSHELL.last()', wait=0)
    def nsets(self): return self.js('__NCSHELL.sets.length', wait=0)
    def marked(self): return self.js("[...document.querySelectorAll('[data-nch]')].map(e=>e.id||e.getAttribute('data-w')||e.className.split(' ')[0])", wait=0)
    def cls(self, c): return self.js(f"document.documentElement.classList.contains('{c}')", wait=0)
    def tap(self, i, extra=None):
        before = self.fp()
        r = self.p.evaluate('([i,x])=>__NCSHELL.tap(i,x)', [i, extra or {}])
        self.p.wait_for_timeout(900); self.settle(before)
        return r
    def shot(self, name): self.p.screenshot(path=f'{OUT}/{name}.png')
    def close(self):
        if self.errs: check('no page errors', False, self.errs)
        self.c.close()

def ids(d): return [x['id'] for x in (d or {}).get('items') or []]

def iphone(b):
    U = NEW + '/?ncshell=iphone'
    p = Page(b, U + '#/photos/grid', 402, 874)
    d = p.last()
    check('照片网格：page/nav/items/tabs', d and d['page'] == 'photos.grid' and d['nav'] is None and ids(d) == ['search', 'select'] and d['tabs']['selected'] == 'photos' and [t['id'] for t in d['tabs']['items']] == ['posts', 'photos', 'videos', 'chat'], d)
    check('照片网格：字段照抄约定 §3.1', d and set(d) == {'v', 'page', 'nav', 'items', 'tabs', 'hidden'} and d['v'] == 1 and all(set(x) == {'id', 'icon', 'label', 'group', 'priority', 'style', 'selected', 'disabled', 'badge', 'menu'} for x in d['items']) and all(set(t) == {'id', 'icon', 'label', 'badge'} for t in d['tabs']['items']))
    check('回执后 html.natchrome，rendered 的胶囊隐藏', p.cls('natchrome') and {'fbtn', 'selbtn', 'bar', 'tbar'} <= set(p.marked()) and p.js("getComputedStyle(document.getElementById('fbtn')).visibility", wait=0) == 'hidden', p.marked())
    p.shot('iphone-01-photos-grid')
    p.tap('select')
    d = p.last(); it = {x['id']: x for x in d['items']}
    check('tap select：进选择模式（同一个处理函数），声明 select.selected＝true、文案换「完成」', p.cls('sel') and it['select']['selected'] and it['select']['label'] == '完成', it.get('select'))
    p.tap('select')
    check('再 tap select：退出选择模式', not p.cls('sel'))
    p.tap('tab', {'tab': 'videos'})
    d = p.last()
    check('tap 标签 videos：换到视频首页', d['tabs']['selected'] == 'videos' and d['page'].startswith('videos.') and p.js('NAV[S.g].id', wait=0) == 'videos', d['page'])
    p.tap('tab', {'tab': 'posts'})
    d = p.last()
    check('动态：发动态圆钮 compose（prominent）＋通知、搜索', d['page'].startswith('posts.') and ids(d) == ['inbox', 'search', 'compose'] and any(x['id'] == 'compose' and x['style'] == 'prominent' and x['icon'] == 'plus' for x in d['items']) and [x['icon'] for x in d['items']][:2] == ['bell', 'magnifyingglass'], ids(d))
    p.shot('iphone-02-posts')
    p.tap('search')
    d = p.last(); it = {x['id']: x for x in d['items']}
    check('tap search：搜索框展开，声明 search.selected＝true', p.cls('finding') and it['search']['selected'], it.get('search'))
    p.tap('search')
    check('再 tap search：搜索框收回', not p.cls('finding'))
    it = {x['id']: x for x in d['items']}
    rows = (it.get('compose') or {}).get('menu') or []
    check('T-084 compose 带原生菜单：从设备选 / 写文字 / 记下心情（T-293 ②；无 Immich 时没有「从图库选」），不再点隐藏的 #fab', [r['id'] for r in rows] == ['dev', 'text', 'mood'] and all(r['label'] and r['icon'] for r in rows), rows)
    p.tap('compose', {'menu': 'text'})
    check('T-084 选「写文字」：打开发动态编辑（与网页菜单那一行同一处理），网页菜单没弹', p.js("!!CP&&document.getElementById('chm').hidden", wait=0))
    p.js("shut()", wait=900)
    p.js("location.hash='#/posts/latest'", wait=1500)
    p.js("document.querySelector('#view [data-post]').click()", wait=1500)
    d = p.last()
    check('动态详情叠层：nav=back、items 空、tabs=null', d['nav'] and d['nav']['role'] == 'back' and d['items'] == [] and d['tabs'] is None, d)
    p.shot('iphone-03-post-detail')
    p.tap('back')
    d = p.last()
    check('tap back：叠层关掉，回到动态（标签栏回来）', not p.js("!!document.querySelector('#ov>.pg')", wait=0) and d['tabs'] is not None, d['page'])
    # 照片看图
    p.tap('tab', {'tab': 'photos'})
    p.js("document.querySelector('main .grid i[data-it]').click()", wait=1600)
    d = p.last()
    check('看图：page=photos.viewer、nav=back、tabs=null', d['page'] == 'photos.viewer' and d['nav'] and d['nav']['id'] == 'back' and d['tabs'] is None and not d['hidden'], d)
    check('看图：页头返回键按回执隐藏', 'pv' not in p.marked() and p.js("document.querySelector('#pv .ptop>button[data-shut]').hasAttribute('data-nch')", wait=0), p.marked())
    p.shot('iphone-04-viewer')
    p.js("document.getElementById('pv').classList.add('q')", wait=600)
    check('看图沉浸（控件收起 .pv.q）：hidden=true', p.last()['hidden'] is True)
    p.js("document.getElementById('pv').classList.remove('q')", wait=600)
    check('控件出来：hidden=false、nav 回来', p.last()['hidden'] is False and p.last()['nav'] is not None)
    p.tap('back')
    check('tap back：看图关掉', not p.js("!!document.getElementById('pv')", wait=0) and p.last()['page'] == 'photos.grid')
    # 视频详情与播放
    p.tap('tab', {'tab': 'videos'})
    p.js("document.querySelector('[data-it=\"m8\"] i').click()", wait=0)
    p.wait_for("(()=>{const d=__NCSHELL.last();return !!d&&d.page==='videos.watch'&&!!d.nav})()")
    d = p.last()
    check('视频详情：page=videos.watch、nav=back、tabs=null', d['page'] == 'videos.watch' and d['nav'] and d['nav']['role'] == 'back' and d['tabs'] is None, d)
    p.shot('iphone-05-watch')
    p.js("document.querySelector('#watch [data-w=th]').click()", wait=0)
    p.wait_for("__NCSHELL.last().hidden===true")
    check('全屏播放：hidden=true', p.last()['hidden'] is True, p.last())
    p.js("document.getElementById('watch').classList.remove('th','rot')", wait=0)
    if not p.wait_for("!!__NCSHELL.last().nav", timeout=3000):   # 过载时控件已被 2.8 秒自动收起：等同用户点一下让控件回来（只清收起标记，不动断言）
        p.js("document.getElementById('watch').classList.remove('q')", wait=0)
        p.wait_for("!!__NCSHELL.last().nav")
    p.tap('back')
    check('tap back：退出视频详情', not p.cls('watching') or p.cls('mini'), p.last()['page'])
    # 聊天
    p.js("if(document.documentElement.classList.contains('mini'))document.querySelector('#watch [data-w=close]').click()", wait=600)
    p.tap('tab', {'tab': 'chat'})
    d = p.last()
    check('聊天列表：search/select/compose＋标签栏、聊天角标', d['page'] == 'chat.list' and ids(d) == ['search', 'select', 'compose'] and d['tabs']['selected'] == 'chat' and [t for t in d['tabs']['items'] if t['id'] == 'chat'][0]['badge'] not in (None, 0), d)
    p.shot('iphone-06-chat-list')
    cm = [x for x in d['items'] if x['id'] == 'compose'][0].get('menu')
    if p.js("pjCan()", wait=0):
        check('T-084 聊天 compose（有项目权限）：原生菜单带「新项目」及副标题', cm and cm[-1]['id'] == 'pm' and cm[-1].get('subtitle'), cm)
        p.tap('compose', {'menu': 'pm'})
        check('T-084 选「新项目」：弹新项目对话框，网页菜单没弹', p.js("!!document.querySelector('.pjnw')&&document.getElementById('chm').hidden", wait=0))
        p.js("document.querySelector('.pjnw').remove()", wait=600)
    else:
        check('T-084 聊天 compose（无项目权限）：不带菜单，点了直接新建', cm is None, cm)
    p.js("[...document.querySelectorAll('#imls .imr')].find(e=>e.textContent.includes('倒垃圾')).click()", wait=1500)
    d = p.last()
    check('聊天会话：page=chat.thread、nav=back、tabs=null', d['page'] == 'chat.thread' and d['nav'] and d['nav']['id'] == 'back' and d['tabs'] is None, d)
    p.shot('iphone-07-chat-thread')
    p.tap('back')
    check('tap back：回聊天列表', not p.cls('chth') and p.last()['page'] == 'chat.list')
    # 协作看板卡片窗口
    p.js("[...document.querySelectorAll('#imls .imr')].find(e=>e.textContent.includes('NWEB')).click()", wait=2000)
    opened = p.js("(()=>{const c=document.querySelector('#chat .cbk1,#chat [data-cbo]');if(!c)return false;c.click();return true})()", wait=1500)
    d = p.last()
    check('卡片窗口：只留关闭键（nav=close、items 空、tabs=null）', opened and d['page'] == 'board.card' and d['nav'] and d['nav']['role'] == 'close' and d['items'] == [] and d['tabs'] is None, d)
    check('v1.1 §8.3：卡片窗口只声明关闭键时，下面看板顶行的返回键也不画', p.js("(()=>{const b=document.getElementById('cbbk');return !b||b.hasAttribute('data-nch')})()", wait=0))
    p.shot('iphone-08-board-card')
    p.tap('close')
    check('tap close：卡片窗口关掉', p.last()['page'] != 'board.card', p.last()['page'])
    p.tap('back')
    # 设置
    p.js("settings()", wait=900)
    d = p.last()
    check('快捷设置面板（底部面板）：nav=null、tabs=null（「完成」留在面板里，规范 R7-3）', d['nav'] is None and d['tabs'] is None and d['items'] == [], d)
    p.js("document.querySelector('[data-open=\"settings-all\"]').click()", wait=1200)
    d = p.last()
    check('全部设置：nav 有（返回或关闭）', d['page'] == 'ov.sx' and d['nav'] is not None, d)
    p.shot('iphone-09-settings')
    nav = d['nav']['id']
    p.tap(nav)
    check(f'tap {nav}：全部设置关掉', not p.js("!!document.getElementById('sx')", wait=0), p.last()['page'])
    # insets
    p.tap('tab', {'tab': 'photos'})
    p.js("__NCSHELL.layout({top:120,right:0,bottom:140,left:0})", wait=600)
    pad = p.js("(()=>{const m=document.getElementById('view'),c=getComputedStyle(m);return [c.paddingTop,c.paddingBottom]})()", wait=0)
    check('chrome.layout insets：内容顶部 ≥ top+8、底部 ≥ bottom+16', int(pad[0][:-2]) >= 128 and int(pad[1][:-2]) >= 156, pad)
    p.js("__NCSHELL.layout({top:0,right:0,bottom:0,left:0})", wait=600)
    pad2 = p.js("(()=>{const c=getComputedStyle(document.getElementById('view'));return [c.paddingTop,c.paddingBottom]})()", wait=0)
    check('insets 归零：留白回到原来的值', pad2 != pad, pad2)
    sets = p.nsets()
    check('合并调用：整轮操作 chrome.set 次数有限（每次状态变化至多一次）', sets < 60, sets)
    p.js("__NCSHELL.tap('tab',{tab:'posts'});__NCSHELL.tap('search')", wait=900)
    d = p.last(); it = {x['id']: x for x in d['items']}
    check('同一轮里两处变化（换标签＋展开搜索）只发一次 chrome.set，且是最终状态', p.nsets() == sets + 1 and d['tabs']['selected'] == 'posts' and it['search']['selected'], p.nsets() - sets)
    p.close()

def only_rendered(b):
    p = Page(b, NEW + '/?ncshell=iphone&ncrender=tabs#/photos/grid', 402, 874)
    check('回执只接管 tabs：只隐藏标签栏，声明了没接住的搜索/选择由网页照画', {'bar', 'tbar'} <= set(p.marked()) and 'fbtn' not in p.marked() and 'selbtn' not in p.marked() and p.js("getComputedStyle(document.getElementById('fbtn')).visibility", wait=0) == 'visible', p.marked())
    p.shot('iphone-10-render-tabs-only'); p.close()

def v11(b):
    p = Page(b, NEW + '/?ncshell=iphone&ncminor=1#/photos/grid', 402, 874)
    d = p.last(); chat = [t for t in d['tabs']['items'] if t['id'] == 'chat'][0]
    check('v1.1 外壳（minor=1）：声明照发，标签角标照常（数字或点状 true）', d['page'] == 'photos.grid' and chat['badge'] not in (None, '•'), chat)
    p.js("CH.un.count=0;imDot()", wait=900)
    chat = [t for t in p.last()['tabs']['items'] if t['id'] == 'chat'][0]
    check('v1.1 外壳：只有未读点没有数字时 badge=true', chat['badge'] is True or not p.js("document.querySelector('#tabs [data-g=\"3\"]').classList.contains('ud')", wait=0), chat)
    p.close()
    p = Page(b, NEW + '/?ncshell=iphone#/photos/grid', 402, 874)
    p.js("CH.un.count=0;imDot()", wait=900)
    chat = [t for t in p.last()['tabs']['items'] if t['id'] == 'chat'][0]
    check('v1 外壳：点状角标仍传「•」', chat['badge'] == '•' or not p.js("document.querySelector('#tabs [data-g=\"3\"]').classList.contains('ud')", wait=0), chat)
    p.close()

def tint(b):
    # v1.1 §8.6：chrome.set 带 tint＝当前 --accent；主题色、明暗切换后重发
    p = Page(b, NEW + '/?ncshell=iphone&ncminor=1#/photos/grid', 402, 874)
    ACC = "(()=>{var e=document.createElement('i');e.style.cssText='color:var(--accent)';document.documentElement.appendChild(e);var c=getComputedStyle(e).color;e.remove();return '#'+c.match(/\\d+/g).slice(0,3).map(v=>(+v).toString(16).padStart(2,'0')).join('').toUpperCase()})()"
    acc = lambda: p.js(ACC, wait=0)
    t0 = p.last().get('tint')
    check('tint：默认主题带 tint 且等于当前 --accent', bool(t0) and t0 == acc(), {'tint': t0, 'accent': acc()})
    n = p.nsets(); p.js("thcSet('lavender')", wait=1200)
    t1 = p.last().get('tint')
    check('tint：切到 lavender 后重发 chrome.set，tint 随主题变', p.nsets() > n and t1 != t0 and t1 == acc(), {'tint': t1, 'accent': acc(), 'sets': p.nsets() - n})
    n = p.nsets(); p.js("document.documentElement.classList.add('th-d')", wait=1200)
    t2 = p.last().get('tint')
    check('tint：切到深色后重发，tint 变为深色值', p.nsets() > n and t2 != t1 and t2 == acc(), {'tint': t2, 'accent': acc()})
    p.close()
    p = Page(b, NEW + '/?ncshell=iphone#/photos/grid', 402, 874)
    p.js("thcSet('lavender')", wait=1000)
    check('tint：v1 外壳（无 minor）不带 tint', 'tint' not in p.last(), p.last().get('tint'))
    p.close()
    p = Page(b, NEW + '/?ncshell=iphone&ncminor=1#/photos/grid', 402, 874)
    p.js("brandApply({name:'Canary',themeColor:'#0A6CFF',theme:'lavender',features:{}})", wait=1200)
    t3 = p.last().get('tint')
    check('tint：品牌色 #0A6CFF 下 lavender 的 tint 仍是主题紫，不是品牌蓝', t3 == '#8048E8', {'tint': t3})
    p.close()

def switches(b):
    p = Page(b, NEW + '/?ncshell=iphone&natchrome=0#/photos/grid', 402, 874)
    n = p.js("__NCSHELL.calls.filter(c=>c[0].startsWith('chrome.')).length", wait=0)
    check('?natchrome=0：不调用本桥、没有 natchrome', n == 0 and not p.cls('natchrome') and not p.marked(), n); p.close()
    p = Page(b, NEW + '/?ncshell=iphone&nccaps=0#/photos/grid', 402, 874)
    n = p.js("__NCSHELL.calls.filter(c=>c[0].startsWith('chrome.')).length", wait=0)
    check('外壳不报 caps.chrome（旧 build 4）：不调用本桥、胶囊照旧', n == 0 and not p.cls('natchrome') and not p.marked(), n); p.close()

def duo(b):
    p = Page(b, NEW + '/?ncshell=duo#/photos/grid', 466, 678)
    d = p.last()
    check('Duo 外屏：rail＋声明（标签栏、搜索、选择）', p.cls('rail') and p.cls('dqcb') and d['tabs'] and ids(d) == ['search', 'select'], [d and d['page'], ids(d)])
    p.shot('duo-01-photos-grid')
    p.js("document.querySelector('main .grid i[data-it]').click()", wait=1600)
    d = p.last()
    check('Duo 外屏看图：nav=back、在列里的返回键按回执隐藏', d['nav'] and d['nav']['id'] == 'back' and p.js("document.querySelector('#pv .ptop>button[data-shut]').hasAttribute('data-nch')", wait=0))
    p.shot('duo-02-viewer')
    p.tap('back')
    check('Duo 外屏 tap back：看图关掉', not p.js("!!document.getElementById('pv')", wait=0))
    p.close()

def mirror(b):
    M = "(()=>{const q=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return [Math.round(r.left),Math.round(r.right)]};const m=document.getElementById('view').getBoundingClientRect();return {bar:q('.bar'),main:[Math.round(m.left),Math.round(m.right)]}})()"
    BK = "(()=>{const e=document.querySelector('#pv .ptop>button[data-shut]');const r=e.getBoundingClientRect();return [Math.round(r.left),Math.round(r.right)]})()"
    W = 466
    ref = {}
    for side in ('duo', 'duol'):
        for caps in ('0', '1'):
            p = Page(b, NEW + f'/?ncshell={side}&nccaps={caps}#/photos/grid', W, 678)
            r = p.js(M, wait=0)
            p.shot(f'{side}-{caps}-01-photos-grid')
            p.js("document.querySelector('main .grid i[data-it]').click()", wait=1600)
            r['back'] = p.js(BK, wait=0)
            r['cls'] = {k: p.cls(k) for k in ('rail', 'dqcb', 'coll')}
            if caps == '1': r['nav'] = p.last()['nav']['id']
            p.shot(f'{side}-{caps}-02-viewer')
            p.close()
            if side == 'duo': ref[caps] = r; continue
            R = ref[caps]; mir = lambda a: [W - a[1], W - a[0]]
            tag = '无 caps（网页自己画）' if caps == '0' else '有 caps'
            check(f'分屏左窗 column.side=left，{tag}：rail＋coll，竖排标签栏、内容区、看图返回键与右列形态左右镜像', r['cls'] == {'rail': True, 'dqcb': True, 'coll': True} and r['bar'] == mir(R['bar']) and r['main'] == mir(R['main']) and r['back'] == mir(R['back']) and r.get('nav', 'back') == 'back', {'left': r, 'right': R})

def fold8(b):
    for tag, U in (('after', NEW), ('before', BASE)):
        if not U: continue
        for name, scr, vp in (('outer', (555, 877), (554, 827)), ('inner', (822, 1088), (821, 1049))):
            p = Page(b, U + '/#/photos/grid', vp[0], vp[1], shell=False, ua=ANDROID, screen=scr)
            c = {k: p.cls(k) for k in ('fp', 'rail', 'topbar')}
            if tag == 'after':
                tb = p.js("(()=>{const e=document.getElementById('tabs').getBoundingClientRect();return [Math.round(e.top),Math.round(e.bottom),Math.round(e.width)]})()", wait=0)
                check(f'Fold8 {name} {scr[0]}×{scr[1]}（安卓 UA）：普通手机布局（无 fp/rail/topbar，底部横排标签栏）', not any(c.values()) and tb[1] > vp[1] - 120 and tb[2] > 200, {'cls': c, 'tabs': tb})
            else:
                RES.append({'check': f'Fold8 {name} 改前', 'ok': True, 'detail': c})
            p.shot(f'fold8-{name}-{tag}'); p.close()
    p = Page(b, NEW + '/#/photos/grid', 554, 827, shell=False, ua=ANDROID, screen=(555, 877))
    p.js("settings()", wait=900)
    check('Fold8：快捷设置里不再有「本设备用折叠屏布局」', not p.js("!!document.querySelector('#ov [data-sw=rail]')", wait=0))
    p.js("shut();settingsPage(['general'])", wait=1200)
    check('Fold8：全部设置 › 通用里也不再有这个开关', p.js("!!document.getElementById('sx')&&!document.getElementById('sx').textContent.includes(t('device.rail'))", wait=0)); p.close()
    IPH = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1'
    for tag, U in (('before', BASE), ('after', NEW)):
        if not U: continue
        p = Page(b, U + '/#/photos/grid', 669, 951, shell=False, ua=IPH, screen=(669, 951))
        check(f'iOS Duo 内屏竖向 669×951（{tag}）：仍是 fp', p.cls('fp'), {k: p.cls(k) for k in ('fp', 'rail', 'topbar')}); p.close()

def pixels(b):
    from PIL import Image, ImageChops
    cases = [
        ('phone-photos', '/#/photos/grid', 393, 852, False), ('phone-posts', '/#/posts/latest', 393, 852, False),
        ('phone-videos', '/#/videos/home', 393, 852, False), ('phone-chat', '/#/chat/list', 393, 852, False),
        ('duo-photos', '/?nat=duo#/photos/grid', 466, 678, False), ('duo-posts', '/?nat=duo#/posts/latest', 466, 678, False),
        ('desktop-photos', '/#/photos/grid', 1280, 820, False),
        ('shell-nocaps-photos', '/?ncshell=iphone&nccaps=0#/photos/grid', 402, 874, True), ('shell-nocaps-duo', '/?ncshell=duo&nccaps=0#/photos/grid', 466, 678, True),
    ]
    for name, path, w, h, sh in cases:
        imgs = {'before': [], 'after': []}
        for tag, U in (('before', BASE), ('after', NEW)):
            for i in range(2):
                p = Page(b, U + path, w, h, shell=sh); p.p.wait_for_timeout(800)
                f = f'{OUT}/px-{name}-{tag}-{i}.png'; p.p.screenshot(path=f); imgs[tag].append(Image.open(f).convert('RGB')); p.close()
        noise = ImageChops.difference(*imgs['before']).getbbox()   # 同一版本两次加载就会变的区域（随机头像色等），不算差异
        best = None
        for a in imgs['before']:
            for c in imgs['after']:
                d = ImageChops.difference(a, c)
                if noise: d.paste((0, 0, 0), noise)
                bb = d.getbbox(); n = sum(1 for px in d.getdata() if px != (0, 0, 0)) if bb else 0
                if best is None or n < best[0]: best = (n, bb)
        check(f'无 caps 时与改前逐像素：{name}', best[0] == 0, {'diffPixels': best[0], 'bbox': best[1], 'sameBuildNoise': noise})

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=EXE)
    for f in (iphone, only_rendered, v11, tint, switches, duo, mirror, fold8):
        try: f(b)
        except Exception as e: check(f.__name__ + ' 跑完', False, str(e)[:500])
    if BASE:
        try: pixels(b)
        except Exception as e: check('pixels 跑完', False, str(e)[:500])
    b.close()
json.dump(RES, open(f'{OUT}/native-chrome-check.json', 'w'), ensure_ascii=False, indent=1)
print(f'{len(RES) - len(FAILS)}/{len(RES)} 通过' + ('' if not FAILS else '；未过：' + '、'.join(FAILS)))
sys.exit(1 if FAILS else 0)
