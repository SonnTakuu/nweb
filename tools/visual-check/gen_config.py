#!/usr/bin/env python3
"""生成 nweb.json（状态×尺寸矩阵）。改状态或白名单在这里改，再运行：
    python3 gen_config.py > nweb.json
"""
import json


def S(name, steps, **kw):
    return {"name": name, "steps": steps, **kw}


def G(p):
    return {"goto": p}


def C(sel, **k):
    return {"click": sel, **k}


def T(text, **k):
    return {"click_text": text, **k}


EN = {"标签": "Tags", "统计": "Stats"}  # Canary 的测试账号界面是英文，验收 A/B 是中文：两种都认


def MT(text):  # 标题菜单里的项：页面里同名文字不止一处，按可见的菜单项点
    return {"eval": "[...document.querySelectorAll('.mt')].find(e=>['%s','%s'].includes(e.textContent.trim())&&e.offsetParent).click()" % (text, EN[text])}


def TT(zh, en):  # 页面里按文字点（中英文都认），点不到就跳过
    return {"eval": "(()=>{const e=[...document.querySelectorAll('button,a,.li,.mt')].find(e=>['%s','%s'].includes(e.textContent.trim())&&e.offsetParent);if(e)e.click()})()" % (zh, en)}


LONG = "奔跑吧.Keep.Running.S09E01.2025.1080p.WEB-DL.H264.AAC-GROUP_第一期_" + "长" * 60 + ".mp4"
LONG_REWRITE = "(()=>{const L=%r;document.querySelectorAll('.spb h1,.ep b,.po b,.cw b,.vb b,.pc b').forEach(e=>{e.textContent=(e.matches('.ep b')?'1. ':'')+L})})()" % LONG
W = {"wait": 700}
# 视频播放状态：先暂停，让画面静止。工具为判断“控件下的字能不能看清”会连截两张图做差，视频还在播时两张图本身就不同，会误报。
PAUSE = {"eval": "document.querySelectorAll('video').forEach(v=>v.pause())"}
OPT = {"optional": True}
RAIL = {"click": ".imrx", "if_visible": ".imrx", "wait": 600}

# T-083 聊天压力样例：开跑前在第一条会话里发一次（所以每个聊天状态都看得到）：28 秒语音、超长文件名附件、
# 超长单词 / 长网址 / 长行内代码胶囊、引用一条长消息的回复。Canary 只读，不发。
NOT_CANARY = "!/canary/.test(location.hostname)"
WAV = ("(n,ms)=>{const h=[0x1a,0x45,0xdf,0xa3,0x9f,0x42,0x86,0x81,1,0x42,0xf7,0x81,1,0x42,0xf2,0x81,4,0x42,0xf3,0x81,8,0x42,0x82,0x84,0x77,0x65,0x62,0x6d,0x42,0x87,0x81,4,0x42,0x85,0x81,2],"
       "b=new Uint8Array(ms);b.set(h);return new File([b],n,{type:'audio/webm'})}")
VOICE = ("(()=>{const mk=%s,k=CH.cur,f=mk('voice.webm',28000),wf=[];for(let i=0;i<48;i++)wf.push(40+Math.round(200*Math.abs(Math.sin(i*.55))));"
         "imsend(k,{kind:'voice',voice:{durationMs:28000,waveform:wf,mime:'audio/webm',url:URL.createObjectURL(f)}},f)})()") % WAV
LONGFILE = ("impick([new File([new TextEncoder().encode('%PDF-1.4\\n%\\u00e2\\u00e3\\n1 0 obj<<>>endobj\\ntrailer<<>>\\n%%EOF\\n'+' '.repeat(4000))],'T-083_压力样例_超长文件名_visual_check_attachment_with_a_very_long_name_that_has_no_spaces_at_all_2026-11-23_final_v2.pdf',"
            "{type:'application/pdf'})],'file')")
LONGTEXT = ("imsend(CH.cur,{kind:'text',text:'压力样例（T-083）：超长单词 Supercalifragilisticexpialidocious_visual_check_identifier_without_any_break_point_0123456789abcdefghijklmnopqrstuvwxyz；"
            "长网址 https://example.com/a/very/long/path/that/keeps/going/without/spaces/index.html?q=abcdefghijklmnopqrstuvwxyz0123456789；"
            "长行内代码 `T-083-超长编号胶囊测试用的标识符号` 和 `visual_check.outside_container`'})")
QUOTE = ("(()=>{const k=CH.cur,M=imM(k).items.filter(m=>m.kind==='text'&&(m.text||'').length>80);if(M.length)CH.rp=M[M.length-1].id;"
         "imsend(k,{kind:'text',text:'回复那条长消息（长引用压力样例）'})})()")
# 会话里（已载入的消息）已有同一条样例就不再发，重复跑 A / B 不会越积越多。
def MISSING(pred):
    return "%s&&!imM(CH.cur).items.some(m=>!m.recalled&&(%s))" % (NOT_CANARY, pred)


STRESS = [G("/chat/list"), C(".imr"), {"sleep": 1500}] + [dict(s, when=MISSING(p)) for s, p in (
    ({"eval": VOICE, "wait": 2500}, "m.kind==='voice'&&m.voice&&m.voice.durationMs===28000"),
    ({"eval": LONGFILE, "wait": 2500}, "m.kind==='file'&&m.file&&/^T-083_压力样例_超长文件名/.test(m.file.filename||'')"),
    ({"eval": LONGTEXT, "wait": 1200}, "m.kind==='text'&&(m.text||'').startsWith('压力样例（T-083）')"),
    ({"eval": QUOTE, "wait": 1500}, "m.kind==='text'&&m.text==='回复那条长消息（长引用压力样例）'"))]
LASTVOICE = "(()=>{const b=[...document.querySelectorAll('.imb.vo')].pop();if(b)b.scrollIntoView({block:'center'})})()"
PEERVOICE = ("(()=>{const r=[...document.querySelectorAll('.imrow.me')].filter(x=>x.querySelector('.imb.vo')).pop();if(!r)return;"
             "const c=r.cloneNode(true);c.classList.remove('me');c.removeAttribute('data-mid');r.after(c);c.scrollIntoView({block:'center'})})()")

states = [
    S("login", [G("/")], login=False),
    # 动态
    S("posts-home", [G("/posts/home")]),
    S("posts-title-menu", [G("/posts/home"), C("#ttl")]),
    S("posts-compose-chooser", [G("/posts/home"), C("#fab")]),
    S("posts-more-menu", [G("/posts/home"), C(".pmenu", **OPT)]),
    S("posts-delete-confirm", [G("/posts/home"), C(".pmenu", **OPT), TT("删除", "Delete"), W]),
    S("posts-inbox", [G("/posts/home"), C("#ibtn")]),
    S("posts-search", [G("/posts/home"), C("#fbtn")]),
    S("posts-tags", [G("/posts/home"), C("#ttl"), MT("标签"), W]),
    S("posts-stats", [G("/posts/home"), C("#ttl"), MT("统计"), W]),
    # 照片
    S("photos-timeline", [G("/photos/timeline")]),
    S("photos-title-menu", [G("/photos/timeline"), C("#ttl")]),
    S("photos-select", [G("/photos/timeline"), C("#selbtn", **OPT)]),
    S("photos-memory", [G("/photos/timeline"), C(".memcover", **OPT), W]),
    S("photos-viewer", [G("/photos/timeline"), C("#tl .tlc", force=True, **OPT), {"sleep": 1500}]),
    S("photos-albums", [G("/photos/albums")]),
    S("photos-people", [G("/photos/people")]),
    S("photos-map", [G("/photos/map")]),
    S("photos-search", [G("/photos/timeline"), C("#fbtn", **OPT)]),  # B（Emby 照片库）没有搜索入口，按钮不显示，此时只查时间线,
    # 视频
    S("videos-home", [G("/videos/home")]),
    S("videos-title-menu", [G("/videos/home"), C("#ttl")]),
    S("videos-card-more", [G("/videos/home"), C(".rcm", **OPT)]),
    S("videos-select", [G("/videos/home"), C("#selbtn", **OPT)]),
    S("videos-player", [G("/videos/home"), C(".po", force=True, **OPT), {"sleep": 2000}, PAUSE, W]),
    S("videos-player-quality", [G("/videos/home"), C(".po", force=True, **OPT), {"sleep": 1500}, C("#vqual", **OPT), PAUSE, W]),
    # T-094：超长无空格名字（文件名）压力样例：把页面里的名字改写成 130+ 字符、点和下划线连着的长串，整页不许出现横向滚动、名字不许冲出屏幕
    S("videos-series-longname", [G("/videos/home"), C(".po[data-kind=series]", force=True, **OPT), {"sleep": 1500}, {"eval": LONG_REWRITE}, {"sleep": 400}]),
    S("videos-home-longname", [G("/videos/home"), {"eval": LONG_REWRITE}, {"sleep": 400}]),
    # 聊天
    S("chat-list", [G("/chat/list")]),
    # 窄栏模式（如 Duo 内屏 951 宽：会话列表收成头像栏）先点栏上的按钮展开列表，标题菜单、编辑、搜索才在
    S("chat-menu", [G("/chat/list"), RAIL, C("#imttl")]),
    S("chat-edit", [G("/chat/list"), RAIL, C("#ime")]),
    S("chat-search", [G("/chat/list"), RAIL, C("#imfbtn")]),
    S("chat-thread", [G("/chat/list"), C(".imr", **OPT), {"sleep": 1500}]),
    # T-083：语音气泡（我发的；对方发的用同一份标记换到左边画出来），滚到最后一条语音
    S("chat-voice", [G("/chat/list"), C(".imr", **OPT), {"sleep": 1500}, {"eval": LASTVOICE, "wait": 900}]),
    S("chat-voice-peer", [G("/chat/list"), C(".imr", **OPT), {"sleep": 1500}, {"eval": PEERVOICE, "wait": 900}]),
    S("chat-thread-top", [G("/chat/list"), C(".imr", **OPT), {"sleep": 1500}, {"eval": "(()=>{const s=document.querySelector('#imms');if(s)s.scrollTop=0})()", "wait": 1500}]),
    # 设置
    S("settings", [G("/posts/home/~settings"), W]),
    S("settings-appearance", [G("/posts/home/~settings"), TT("外观", "Appearance"), W]),
    S("settings-notifications", [G("/posts/home/~settings"), TT("通知", "Notifications"), W]),
]

# 原生外壳演示档（duo-nat / duoin-nat / duoin-port-nat）查全部页面；下面的 native 标签过滤保留给只想查横滚区的档位用（当前没有档位带 native 标签）。
NATIVE_STATES = {"videos-home", "videos-series-longname", "videos-card-more", "photos-timeline", "photos-memory", "photos-albums", "posts-home", "posts-tags"}
for _s in states:
    if _s["name"] not in NATIVE_STATES and "profiles" not in _s:
        _s["profiles"] = ["*", "!tag:native"]

# 白名单：只放有理由的例外，每条写理由。三条都是工具误报/刻意设计（已写进卡评论，Developer 线修好后删掉）。
IGNORE = [
    {"selector": ".po b, .cw b, .pc b, .vb b", "kinds": ["overlap"],
     "why": "视频卡标题用 -webkit-line-clamp:2 截断，被截掉的第 3 行仍被算作文字框、与下面的年份“重叠”；实际画面里看不见（截图可证）。工具误报。"},
]
IGNORE += [
    {"selector": "#mzm", "kinds": ["overlap"],
     "why": "照片地图页：地图是铺满整屏的底图，筛选按钮、统计、图例、底部面板本来就浮在地图上（刻意设计，和系统地图 App 一致）；地图容器不是文字或控件，工具把它当成了可点区域。"},
]
IGNORE += [
    {"selector": "#imdn", "kinds": ["veil"],
     "why": "T-083：聊天里的「回到底部」圆钮（38pt 玻璃）浮在会话中间、输入栏上方，和「信息」App 的跳到底部按钮一样不是条栏；消息本来就从它下面滚过（Developer 配置同一条例外）。"},
]
IGNORE_PAIRS = [
    {"a": "a.mdvl", "b": "a.mdvl",
     "why": "动态正文里的内联链接换行时，工具按它跨两行的外框矩形算，会盖住同一行里的另一个链接；两个链接的字实际没有重叠。工具误报。"},
]

def COL(x, y, w, h):  # 右侧系统列：文字和控件都不许进（照片 / 视频画面可以铺进去）
    # 例外：横向滚动区（.hrow）按 T-093 的设计伸到屏幕边缘、从系统列下面穿过去，末项靠内边距滚得出来，所以它里面的卡片允许出现在列里。
    return [{"name": "system column", "x": x, "y": y, "w": w, "h": h, "only": k, "allow": ["#view .hrow"]} for k in ("text", "control")]


# 展开态边栏固定在左侧时，横向滚动的卡片行里有个看不见的遮罩（#shade，透明度 0）；工具按它的底色当成了盖在字上的薄层。
IGNORE += [{"selector": ".rcg small", "kinds": ["veil"],
            "why": "Duo 展开态（?nat=duoin 横屏）固定边栏时，#shade（opacity:0，看不见）被工具当成盖在字上的薄层；截图里年份字清晰、没有任何东西盖着。工具误报。"}]
# 聊天列表在展开态是 clip-path 收成的窄栏，行盒子比看得见的栏宽，工具按盒子算和右边空状态文字重叠。
IGNORE_PAIRS += [{"a": ".imr", "b": ".imts", "why": "聊天列表被 clip-path 收成窄栏，行的盒子比看得见的部分宽；看得见的部分与右侧空状态文字没有重叠（截图可证）。工具误报。"},
                 {"a": ".imr", "b": ".imts b", "why": "同上（日期分隔条里的“今天”）。"},
                 {"a": ".imr", "b": ".empty b", "why": "同上（右侧“选一个会话”空状态标题）。"}]

cfg = {
    "name": "NWEB",
    "base_url": "${VC_BASE_URL}",
    "browser": {"locale": "zh-CN", "executable": "${VC_CHROMIUM:-}"},
    "login": {
        "kind": "request", "method": "POST", "path": "/api/auth/signin",
        "credentials_file": "${VC_CREDENTIALS}",
        "body": {"username": "{username}", "password": "{password}"},
        "headers": {"origin": "{base_url}"},
    },
    "settle_ms": 900,
    "rules": {"minTap": 44, "ignore": IGNORE, "ignorePairs": IGNORE_PAIRS},
    "profiles": {
        # iPhone 17 Pro 竖、横；Duo 外屏按网页形态：布局视口 382×678，右侧 84 点系统列在视口之外（规范 §8、模板注释实测）。
        # App 形态（原生外壳）的 Duo / 17 Pro 靠模拟器验收，浏览器里的 nat=duo 只是演示外壳，不在这里查。
        "iphone17pro": {"viewport": [402, 874], "mobile": True, "scale": 3, "tags": ["narrow", "touch"]},
        "iphone17pro-land": {"viewport": [874, 402], "mobile": True, "scale": 3, "tags": ["touch", "land"]},
        "duo-outer": {"viewport": [382, 678], "mobile": True, "scale": 2, "tags": ["narrow", "touch", "duo"]},
        # Duo 的 Safari 形态（地址栏占 98）和外壳预览形态（?nat=duo / duoin：外壳报 Duo 右侧 84 点系统列，网页画进列里；规则：右列只放照片、视频大图，文字和控件不进）。
        # 展开态按 SIM-MEASURE.md：内屏 951×669（横）、669×951（竖）。
        "duo-safari": {"viewport": [382, 580], "mobile": True, "scale": 2, "tags": ["narrow", "touch", "duo"]},
        "duo-nat": {"viewport": [466, 678], "mobile": True, "scale": 2, "tags": ["touch", "duo", "nat"], "query": "nat=duo", "forbid": COL(382, 0, 84, 678)},
        "duoin-nat": {"viewport": [951, 669], "mobile": True, "scale": 2, "tags": ["touch", "duo", "nat"], "query": "nat=duoin", "forbid": COL(867, 0, 84, 669)},
        "duoin-port-nat": {"viewport": [669, 951], "mobile": True, "scale": 2, "tags": ["touch", "duo", "nat"], "query": "nat=duoin", "forbid": COL(585, 0, 84, 951)},
        # T-083：Duo 内屏（网页 951×669）、iPad Pro 13 竖屏（1032×1376）、桌面 1430×1001
        "duo-inner": {"viewport": [951, 669], "mobile": True, "scale": 2, "tags": ["touch", "wide", "duo"]},
        "ipad": {"viewport": [1194, 834], "mobile": True, "scale": 2, "tags": ["touch", "wide"]},
        "ipad-portrait": {"viewport": [1032, 1376], "mobile": True, "scale": 2, "tags": ["touch", "wide"]},
        "desktop": {"viewport": [1440, 900], "scale": 1, "tags": ["wide"]},
        "desktop-1430": {"viewport": [1430, 1001], "scale": 1, "tags": ["wide"]},
    },
    "setup": {"profile": "iphone17pro", "steps": STRESS},
    "states": states,
}
print(json.dumps(cfg, ensure_ascii=False, indent=1))
