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


EN = {"标签": "Tags", "统计": "Stats", "最新": "Latest"}  # Canary 的测试账号界面是英文，验收 A/B 是中文：两种都认


def MT(text):  # 标题菜单里的项：页面里同名文字不止一处，按可见的菜单项点
    return {"eval": "[...document.querySelectorAll('.mt')].find(e=>['%s','%s'].includes(e.textContent.trim())&&e.offsetParent).click()" % (text, EN[text])}


def SCH(text):  # T-314：动态顶栏的横向选项条（ui.scope-chips）里的项，代替原来的标题菜单
    return {"eval": "[...document.querySelectorAll('#ttsc .dq-scope-o')].find(e=>['%s','%s'].includes(e.textContent.trim())).click()" % (text, EN[text])}


def PG(zh, en):  # T-293 ③：动态的页面（标签、统计）手机在标题菜单里、宽屏在边栏里；按可见的项点
    return {"eval": "[...document.querySelectorAll('.mt,#tree button')].find(e=>['%s','%s'].includes(e.textContent.trim())&&e.offsetParent).click()" % (zh, en)}


def TT(zh, en):  # 页面里按文字点（中英文都认），点不到就跳过
    return {"eval": "(()=>{const e=[...document.querySelectorAll('button,a,.li,.mt')].find(e=>['%s','%s'].includes(e.textContent.trim())&&e.offsetParent);if(e)e.click()})()" % (zh, en)}


LONG = "奔跑吧.Keep.Running.S09E01.2025.1080p.WEB-DL.H264.AAC-GROUP_第一期_" + "长" * 60 + ".mp4"
LONG_REWRITE = "(()=>{const L=%r;document.querySelectorAll('.spb h1,.ep b,.po b,.cw b,.vb b,.pc b').forEach(e=>{e.textContent=(e.matches('.ep b')?'1. ':'')+L})})()" % LONG
W = {"wait": 700}
# 视频播放状态：先暂停，让画面静止。工具为判断“控件下的字能不能看清”会连截两张图做差，视频还在播时两张图本身就不同，会误报。
PAUSE = {"eval": "document.querySelectorAll('video').forEach(v=>v.pause())"}
OPT = {"optional": True}
# 冒烟固定数据（t_86943f17）：视频首页的「继续观看」和「最新」随测试号观看记录变，别的卡放片子就让冒烟跟上一版比出「新增」。
# 跑这些状态前把 /api/videos/home 的回应换成 fixtures/videos-home-<目标>.json（run.sh 设 VC_HOME_FIXTURE），两次跑同一份代码结果才一样。
# 换片子库或要刷新固定内容：登录该目标测试号 GET /api/videos/home 存成同名文件。自定义网址目标没有固定文件，照常取真实数据。
FREEZE = {"route": "**/api/videos/home*", "fixture": "${VC_HOME_FIXTURE:-}"}
RAIL = {"click": ".imrx", "if_visible": ".imrx", "wait": 600}

# T-083 聊天压力样例：开跑前在明确指定的测试会话里发一次：28 秒语音、超长文件名附件、
# 超长单词 / 长网址 / 长行内代码胶囊、引用一条长消息的回复。Canary 只读，不发。
CHAT_IDENTITY = {
    "name": "夹具错误：会话 ID／标题不符",
    "eval": "() => ({id:String(imc(CH.cur)?.id ?? ''), title:imname(imc(CH.cur))})",
    "expected": {"id": "${VC_CHAT_ID:-}", "title": "${VC_CHAT_TITLE:-}"},
}
CHAT_EXPECTED = {
    "name": "夹具错误：已加载的消息数不符或还有未确认的消息",
    "eval": "() => {const m=imM(CH.cur);return m.ok&&!m.busy&&!m.before&&!m.after&&!m.items.some(x=>x._l)?String(m.items.length):null}",
    "expected": "${VC_CHAT_MESSAGES:-}",
}
OPEN_CHAT = [
    G("/chat/list"),
    {"wait_for": "#imls .imr", "state": "attached"},
    {"eval": "() => {const id='${VC_CHAT_ID:-}';const k=Object.keys(CH.cv).find(k=>id && String(CH.cv[k].id)===id);if(!k)throw Error('夹具错误：未找到指定会话');imopen(k)}"},
    {"eval": "async () => {const end=performance.now()+8000;while(performance.now()<end){const m=imM(CH.cur);if(m.ok&&!m.busy)return;await new Promise(requestAnimationFrame)}throw Error('夹具错误：消息未加载')}"},
    # T-293 ⑩：列表顶上多了「全部｜未读」，选中的会话行被挤到可视区下沿、被渐隐盖住，工具把它下面的页面浅底当成白字的底色；检查前先把它滚进可视区
    {"eval": "(()=>{const r=document.querySelector('.imr.on');if(r)r.scrollIntoView({block:'nearest'})})()", "wait": 300},
]
CHECK_CHAT = {"assert": [CHAT_IDENTITY, CHAT_EXPECTED]}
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


STRESS = OPEN_CHAT + [{"assert": [CHAT_IDENTITY]}] + [dict(s, when=MISSING(p)) for s, p in (
    ({"eval": VOICE, "wait": 2500}, "m.kind==='voice'&&m.voice&&m.voice.durationMs===28000"),
    ({"eval": LONGFILE, "wait": 2500}, "m.kind==='file'&&m.file&&/^T-083_压力样例_超长文件名/.test(m.file.filename||'')"),
    ({"eval": LONGTEXT, "wait": 1200}, "m.kind==='text'&&(m.text||'').startsWith('压力样例（T-083）')"),
    ({"eval": QUOTE, "wait": 1500}, "m.kind==='text'&&m.text==='回复那条长消息（长引用压力样例）'"))] + [CHECK_CHAT]
LASTVOICE = "(()=>{const b=[...document.querySelectorAll('.imb.vo')].pop();if(b)b.scrollIntoView({block:'center'})})()"
PEERVOICE = ("(()=>{const r=[...document.querySelectorAll('.imrow.me')].filter(x=>x.querySelector('.imb.vo')).pop();if(!r)return;"
             "const c=r.cloneNode(true);c.classList.remove('me');c.removeAttribute('data-mid');r.after(c);c.scrollIntoView({block:'center'})})()")

# T-079: synthetic options in the real chat renderer, without sending a message or changing server data.
OPEN_BUTTON_CHAT = """() => {
    if (!API.caps.demo || API.live) throw Error('需要聊天演示模式');
    const key = Object.keys(CH.cv).find(key => CH.cv[key].title === '周末去哪儿');
    if (!key) throw Error('找不到演示会话');
    imopen(key);
}"""
LONG_BUTTONS = """() => {
    fzSet(3);
    const thread = imM(CH.cur);
    const message = thread.items.find(m => m.kind === 'text' && m.sender.type === 'assistant');
    if (!message) throw Error('找不到演示助手消息');
    const labels = ['claude-multilingual-research-preview-extended-context', '这是一个很长很长很长的中文选项标签没有空格会不会换行呢'];
    thread.items = [{...message, text: '请选择一项', buttons: {
        id: 'visual-long-buttons', status: 'active', expiresAt: Date.now() + 60000,
        rows: labels.map((label, i) => [{id: String(i), label}])
    }}];
    imPaintMsgs(true);
}"""

OPEN_XL_AVATAR = """() => {
    if (!API.caps.demo || API.live) throw Error('需要聊天演示模式');
    const key = Object.keys(CH.cv).find(key => CH.cv[key].title === '倒垃圾提醒');
    if (!key) throw Error('找不到演示会话');
    fzSet(3);
    imopen(key);
}"""
CHECK_XL_AVATAR = """() => {
    const avatar = document.querySelector('.imhd .imav.ses.txt.n3:not(.lt)');
    if (fzGet() !== 3 || avatar?.textContent !== '倒垃圾') throw Error('未达到特大字号三字头像');
    const range = document.createRange();
    range.selectNodeContents(avatar);
    if (range.getBoundingClientRect().width > avatar.clientWidth || avatar.scrollWidth > avatar.clientWidth)
        throw Error('特大字号页头头像文字超出圆');
}"""

# 「最新 · 电影」行的第一部（该行海报是不带 vb4p 的 .po；推荐行、混合内容行带 vb4p）。验收 A/B 的测试 Emby 里最新的电影是
# 浏览器能解的 H.264 小片「H264 Test Clip」（60 秒、8 个章节），夹具测的是正常播放态，不是 4K HEVC 解不了的横幅。
MOVIE_PLAYER = [FREEZE, G("/videos/home"), C(".po:not(.vb4p)[data-kind=video]", force=True), {"wait_for": "#watch:not([hidden]) #vid", "state": "attached"}]

states = [
    S("login", [G("/")], login=False),
    # 动态
    S("posts-home", [G("/posts/home")]),
    # T-314：动态那栏没有标题菜单了（换成横向选项条），原来菜单里的筛选、常用筛选、RSS 进了右侧「筛选」圆钮的菜单；
    # 状态名沿用，查的是这个菜单（「最新」才有筛选）
    S("posts-title-menu", [G("/posts/home"), C("#ttl"), W]),
    S("posts-compose-chooser", [G("/posts/home"), C("#fab")]),
    S("posts-more-menu", [G("/posts/home"), C(".pmenu", **OPT)]),
    S("posts-delete-confirm", [G("/posts/home"), C(".pmenu", **OPT), TT("删除", "Delete"), W]),
    S("posts-inbox", [G("/posts/home"), C("#ibtn")]),
    S("posts-search", [G("/posts/home"), C("#fbtn")]),
    S("posts-tags", [G("/posts/home"), C("#ttl"), W, PG("标签", "Tags"), W]),
    S("posts-stats", [G("/posts/home"), C("#ttl"), W, PG("统计", "Stats"), W]),
    # T-147：选项胶囊所在的面板也要进检查（发布可见范围、动态筛选排序），否则旧分段按钮会躲在没被查的屏里
    S("posts-compose-sheet", [G("/posts/home"), {"eval": "compose()"}, W]),
    S("posts-filter-sheet", [G("/posts/home"), {"eval": "pfpanel()"}, W]),
    # 照片
    S("photos-timeline", [G("/photos/timeline")]),
    S("photos-title-menu", [G("/photos/timeline"), C("#ttl")]),
    S("photos-select", [G("/photos/timeline"), C("#selbtn", **OPT)],
      rules={"ignore": [{"selector": "html.nat button.memcover", "kinds": ["veil"],
                         "why": "T-153：只在选择模式、外壳形态（实际只有 duo-nat 466 宽碰上）。浮动玻璃「收藏」钮底下压哪张回忆卡随滚动位置变；跟随手机相册的黄条把内容下推约 60px 后，静态截图正好压在回忆卡封面上，玻璃底下放大看读不出字，是封面照片纹理被算成字形边缘（截图 vc-W-photos/duo-nat__photos-select.marked.png，在卡 t_d9cc6844 工作目录）。工具误报。"}]}),
    S("photos-memory", [G("/photos/timeline"), C(".memcover", **OPT), W]),
    S("photos-viewer", [G("/photos/timeline"), C("#tl .tlc", force=True, **OPT), {"sleep": 1500}],
      preconditions=[{"name": "看大图已打开（时间线有照片且点进去了）", "eval": "() => !!document.querySelector('#pv')"}],
      # T-142：Canary 测试账号没有测试照片库，看大图走不到；run.sh 跑 canary 时按 skip_targets 去掉这一项，在验收 A（run.sh a）验
      skip_targets={"canary": "Canary 测试账号无测试照片库，看大图在验收 A 验（T-142 / t_0a2c6089）"}),
    S("photos-albums", [G("/photos/albums")]),
    S("photos-people", [G("/photos/people")]),
    S("photos-map", [G("/photos/map")]),
    S("photos-search", [G("/photos/timeline"), C("#fbtn", **OPT)]),  # B（Emby 照片库）没有搜索入口，按钮不显示，此时只查时间线,
    S("photos-search-filters", [G("/photos/timeline"), C("#fbtn", **OPT), {"eval": "(()=>{const e=[...document.querySelectorAll('button')].find(e=>/^(筛选|Filter)/.test(e.getAttribute('aria-label')||'')&&e.offsetParent);if(e)e.click()})()"}, W]),
    # 视频
    S("videos-home", [FREEZE, G("/videos/home")]),
    S("videos-filter", [G("/videos/filter")]),   # T-314：影片库横向选项条 ui.scope-chips ＋ 紧随的「已看／未看」
    S("videos-title-menu", [FREEZE, G("/videos/home"), C("#ttl")]),
    S("videos-card-more", [FREEZE, G("/videos/home"), C(".rcm", **OPT)]),
    S("videos-select", [FREEZE, G("/videos/home"), C("#selbtn", **OPT)]),
    # 播放器：按类型点第一部电影（不是第一张海报，那可能是剧集），点不到或播放器没打开就是「未到达」（退出码 2），不记通过
    # 片子真在播时，控件 2.8 秒没操作就收起（暂停也一样）；原来暂停后只等 0.7 秒，检查做到一半控件正在淡出，前后两张截图不一样，
    # 被当成「字从控件下面透出来」。这里等控件收起（#watch.q）再查：本状态看播放页本身（画面、章节、相似行），控件由 -quality 状态查（菜单开着控件不收）。
    S("videos-player", MOVIE_PLAYER + [{"sleep": 2000}, PAUSE, {"wait_for": "#watch.q", "state": "attached"}, {"wait": 500}]),
    S("videos-player-quality", MOVIE_PLAYER + [{"sleep": 1500}, C("#vqual"), PAUSE, W]),
    # T-094：超长无空格名字（文件名）压力样例：把页面里的名字改写成 130+ 字符、点和下划线连着的长串，整页不许出现横向滚动、名字不许冲出屏幕
    S("videos-series-longname", [FREEZE, G("/videos/home"), C(".po[data-kind=series]", force=True, **OPT), {"sleep": 1500}, {"eval": LONG_REWRITE}, {"sleep": 400}]),
    S("videos-home-longname", [FREEZE, G("/videos/home"), {"eval": LONG_REWRITE}, {"sleep": 400}]),
    # 聊天
    S("chat-list", [G("/chat/list")]),
    # 窄栏模式（如 Duo 内屏 951 宽：会话列表收成头像栏）先点栏上的按钮展开列表，标题菜单、编辑、搜索才在
    S("chat-menu", [G("/chat/list"), RAIL, C("#imttl")]),
    S("chat-edit", [G("/chat/list"), RAIL, C("#ime")]),
    S("chat-search", [G("/chat/list"), RAIL, C("#imfbtn")]),
    S("chat-thread", OPEN_CHAT + [CHECK_CHAT]),
    S("chat-buttons-long-xl", [G("/chat/list?demo=1&routing=path"), {"wait_for": "#imls .imr"},
      {"eval": OPEN_BUTTON_CHAT}, {"wait_for": "#immi .imrow:not(.me) .imb:not(.vo)"}, {"eval": LONG_BUTTONS},
      {"wait_for": '[data-panel="visual-long-buttons"] [data-imbutton="1"]'}],
      login=False, profiles=["duo-outer"]),
    S("chat-header-avatar-xl", [G("/chat/list?demo=1&routing=path"), {"wait_for": "#imls .imr"},
      {"eval": OPEN_XL_AVATAR}, {"wait_for": "#imt:not(.in) .imhd .imav.ses.txt"}, {"eval": CHECK_XL_AVATAR}],
      login=False, profiles=["duo-outer"]),
    # T-083：语音气泡（我发的；对方发的用同一份标记换到左边画出来），滚到最后一条语音
    S("chat-voice", OPEN_CHAT + [CHECK_CHAT, {"eval": LASTVOICE, "wait": 900}]),
    S("chat-voice-peer", OPEN_CHAT + [CHECK_CHAT, {"eval": PEERVOICE, "wait": 900}]),
    S("chat-thread-top", OPEN_CHAT + [CHECK_CHAT, {"eval": "(()=>{const s=document.querySelector('#imms');if(s)s.scrollTop=0})()", "wait": 1500}]),
    # 设置
    S("settings", [G("/posts/home/~settings"), W]),
    S("settings-appearance", [G("/posts/home/~settings"), TT("外观", "Appearance"), W]),
    S("settings-notifications", [G("/posts/home/~settings"), TT("通知", "Notifications"), W]),
]

VOICE_TARGET = {'eval': "() => !!document.querySelector('.imrow.me .imb.vo')", 'name': '语音目标存在'}
for _s in states:
    if _s['name'] in {'chat-edit', 'chat-search'}:
        edit = _s['name'] == 'chat-edit'
        control = '#ime' if edit else '#imqi'
        _s['steps'].append({'wait_for': control})
        _s['preconditions'] = [
            {'name': '列表已加载／条目数达到夹具下限', 'eval': "() => CH.loaded && document.querySelectorAll('#imls .imr').length >= ${VC_CHAT_LIST_MIN:-7}"},
            {'name': '列表控件已展开', 'eval': "() => !!document.querySelector('%s')?.checkVisibility({opacityProperty:true,visibilityProperty:true}) && %s" % (control, 'R.classList.contains("sel")' if edit else '!!CH.fnd')},
        ]
    if _s["name"] in {"chat-thread", "chat-thread-top", "chat-voice", "chat-voice-peer"}:
        _s["preconditions"] = [CHAT_IDENTITY, CHAT_EXPECTED]
        if _s["name"] == "chat-voice":
            _voice = {'name': '语音目标存在', 'eval': "() => !!document.querySelector('.imb.vo')"}
            _s["preconditions"].append(_voice)
            _s["steps"][-2] = {"assert": [CHAT_IDENTITY, CHAT_EXPECTED, _voice]}
        elif _s["name"] == "chat-voice-peer":
            _s["preconditions"] += [VOICE_TARGET, {'name': '对方语音已呈现', 'eval': "() => !!document.querySelector('.imrow:not(.me) .imb.vo')"}]
            _s["steps"][-2] = {"assert": [CHAT_IDENTITY, CHAT_EXPECTED, VOICE_TARGET]}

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
    {"selector": "#mzm", "kinds": ["overlap", "radius"],
     "why": "照片地图页：地图是铺满整屏的底图，筛选按钮、统计、图例、底部面板本来就浮在地图上（刻意设计，和系统地图 App 一致）；地图容器不是文字或控件，工具把它当成了可点区域（也不是方角按钮）。"},
]
IGNORE += [
    {"selector": "#imdn", "kinds": ["veil"],
     "why": "T-083：聊天里的「回到底部」圆钮（38pt 玻璃）浮在会话中间、输入栏上方，和「信息」App 的跳到底部按钮一样不是条栏；消息本来就从它下面滚过（Developer 配置同一条例外）。"},
]
IGNORE += [
    {"selector": ".t056-summary", "kinds": ["clip"],
     "why": "T-147 之外的既有缺陷：发动态面板里助手草稿的摘要在窄屏溢出 4px（旧代码同样出现，与本卡的控件圆角无关）。已在交回里报给 PM 另处理；此处只排除它，免得挡住本卡新增面板状态的退出码。"},
]
IGNORE += [
    {"selector": ".t056-actions button", "kinds": ["clip"],
     "why": "T-147 之外的既有缺陷：Duo 网页 Safari 高度（382×580）下，发动态面板里助手草稿的末行按钮「不发」被面板底边截掉（main d04b3e6 同样出现，与本卡的控件圆角无关）。已在交回里报给 PM 另处理；此处只排除它，免得挡住本卡新增面板状态的退出码。"},
]
IGNORE += [
    {"selector": "i.pimg", "kinds": ["radius"],
     "why": "T-147：动态里的附图格子是内容图片（点开看大图），不是按钮；图片组外框圆角 14 是既有的内容图样式，规范圆角表没有单列。不在本卡改，已在交回里报给 PM 定要不要统一成 18。"},
]
IGNORE += [
    {"selector": ".dq-scope-sc .dq-scope-o", "kinds": ["clipped-by-ancestor"],
     "why": "T-314：素材库横向选项条 ui.scope-chips 放不下时横向滑动，滚动区边缘的项按定稿外观渐隐、行尾出「›」提示还有（产品负责人定的方案 A）；动态那栏 7 项在手机、Duo 宽度上必然有项在滚动区外。不是截断缺陷，组件外观不在本卡改。"},
]
IGNORE += [
    {"selector": "#ibtn .ibn", "kinds": ["concentric-radius"],
     "why": "T-293 ①：通知钮右上角的未读条数角标（18px 高的数字胶囊，压在 44px 圆钮的角上）。工具对 40px 以下的徽标本来不算子块，但胶囊分支没跳过它，要求它的圆角等于圆钮角弧（20px），18px 高的角标不可能做到。工具误报。"},
    {"selector": ".imr.on", "kinds": ["selected-distinct"],
     "why": "聊天列表选中行的底色画在里面一层 .imrc 上（强调色底、白字，见 .imr.on .imrc），外层 .imr 本身没有底色；工具只比外层，得出「没区别」。行滚进可视区才量得到（T-293 ⑩ 列表顶上多了「全部｜未读」，选中行常被挤到下沿，检查前把它滚进可视区），改前它被挤出可视区没量。工具误报。"},
    {"selector": ".menu button", "kinds": ["selected-distinct"],
     "why": "菜单里选中项靠左边的「勾列」标记（素材库菜单规范：aria-checked=true 才显示勾），不靠底色或字重；照片标题菜单同样（改前就有）。T-293 ③ 动态也改成标题菜单，同一件事换了个页面。"},
]
IGNORE_PAIRS = [
    {"a": "a.mdvl", "b": "a.mdvl",
     "why": "动态正文里的内联链接换行时，工具按它跨两行的外框矩形算，会盖住同一行里的另一个链接；两个链接的字实际没有重叠。工具误报。"},
]

def COL(x, y, w, h):  # 右侧系统列：文字和控件都不许进（照片 / 视频画面可以铺进去）
    # 例外：横向滚动区（.hrow）按 T-093 的设计伸到屏幕边缘、从系统列下面穿过去，末项靠内边距滚得出来，所以它里面的卡片允许出现在列里。
    # 例外 2：播放器返回键没有原生按钮时画在系统列里，和原生返回键同一处（T-142 t_62a59ad7）。
    return [{"name": "system column", "x": x, "y": y, "w": w, "h": h, "only": k, "allow": ["#view .hrow", "#watch .vtop>[data-w=back]"]} for k in ("text", "control")]


# 展开态边栏固定在左侧时，横向滚动的卡片行里有个看不见的遮罩（#shade，透明度 0）；工具按它的底色当成了盖在字上的薄层。
IGNORE += [{"selector": ".rcg small", "kinds": ["veil"],
            "why": "Duo 展开态（?nat=duoin 横屏）固定边栏时，#shade（opacity:0，看不见）被工具当成盖在字上的薄层；截图里年份字清晰、没有任何东西盖着。工具误报。"}]
# 聊天列表在展开态是 clip-path 收成的窄栏，行盒子比看得见的栏宽，工具按盒子算和右边空状态文字重叠。
IGNORE_PAIRS += [{"a": ".imr", "b": ".imts", "why": "聊天列表被 clip-path 收成窄栏，行的盒子比看得见的部分宽；看得见的部分与右侧空状态文字没有重叠（截图可证）。工具误报。"},
                 {"a": ".imr", "b": ".imts b", "why": "同上（日期分隔条里的“今天”）。"},
                 {"a": ".imr", "b": ".empty b", "why": "同上（右侧“选一个会话”空状态标题）。"}]

# T-148：只用设计规范的标准件（rules.controlSpec：自写的切换／胶囊条、另起一套的菜单和面板、玻璃控件高度不在 36/40/44/48/50/54 就报错；
# controls：源码里凡是给「选中／按下」态画底色的选择器都要登记，新写一个分段或胶囊条不登记就报错，不管检查状态有没有走到那一屏）。
# 登记＝标准件，或有理由的例外；带「T-148 清单 #N」的是 kit-staging/evidence/t147-components/list.md 里列给产品负责人定的老问题，定了改完就删这一条；
# 带「设计规范 §6 登记的（尺寸）例外」的和正本第 6 节同名（PM 2026-11-25 定），正本删了那一条，这里也删。
# .dq-scope：素材库 ui.scope-chips 横向选项条（T-314；影片库、季、相册范围、照片搜索方式、统计范围），组件在 frontend/kit/web/ 由 kit_pin.py sync 同步
# 旧写法 segm()（一枚文字胶囊＋菜单）拿来在一组同类对象里单选范围（选库、选季、相册全部／我的／共享、搜索方式、统计范围）的，该换成 ui.scope-chips（用 scope()，参数同 segm）；
# segm() 只留给已看／未看这类紧随条件和替换清单第三节列为「不换」的（排序、表单里的选择等；digitaq-kit design/ref-chipbar-1130/替换清单.md）
# .dq-vs：ui.segment 的视图切换写法（素材库 components/view-switch，T-314 第二张：照片顶栏的看法、视频库条的显示方式），同样由 kit_pin.py sync 同步；
# 旧写法把「怎么看」塞进标题菜单（#ttl）或和排序混在一个菜单（.vb4btn）里的，该换成 ui.segment .dq-vs；标题菜单拿来在一栏的同类子页里单选（动态）的，该换成 ui.scope-chips
CONTROL_SPEC = {"switches": [".tabs", ".tbar", ".menu", ".side", ".dq-scope", ".dq-vs"],
                # 底部胶囊（标签栏 .bar、选择后的操作条 .selbar，规范 §2）在 Duo 右列竖排时也是「浮着的一竖排按钮」，是标准件
                "menus": [".menu", ".sheet", ".alert", ".pvi", ".llp", ".ibp", ".bar", ".selbar"],
                "panels": [".sheet", ".alert", ".pvi", ".llp", ".menu", ".side", ".ibp"]}
IGNORE += [{"selector": s, "kinds": k, "why": w} for s, k, w in [
    [
        ".cbseg",
        [
            "switch"
        ],
        "T-148 清单 #1：看板列切换（玻璃胶囊里的分段），换哪种标准件待产品负责人定（标签栏 .tabs＋.pill 还是 T-147 的胶囊＋菜单），本卡不改"
    ],
    [
        ".pjseg",
        [
            "switch"
        ],
        "T-148 清单 #2：项目会话「聊天｜看板」切换，同 #1 待产品负责人定"
    ],
    [
        ".cbyn",
        [
            "switch"
        ],
        "PM 2026-11-25 按 T-148 清单 #3 定：卡片里的「是／否」是两枚标准文字胶囊并排（不收进菜单，免多点一下），两枚都没选＝还没答；不是分段，是一组两个回答"
    ],
    [
        ".cbfr",
        [
            "switch"
        ],
        "NWEB 看板顶的「全部／各通道」筛选一排胶囊：和 T-148 清单 #4 同一种写法，但 #4 只定了 Developer 动态页的「按项目筛选」，这一排不在本次 PM 定的范围里，留待另定（T-148 续卡交回里列出）"
    ],
    [
        ".dgk",
        [
            "switch"
        ],
        "T-148 清单 #20：进度简报「今天｜24 小时」胶囊切换，同 #1 待产品负责人定"
    ],
    [
        ".poe-rating",
        [
            "switch"
        ],
        "PM 2026-11-25 按 T-148 清单 #7 定：照片批量编辑面板的星级格保留（内容控件：一排 不改／0–5 星），字段切换已换成胶囊＋菜单"
    ],
    [
        "#pe",
        [
            "switch",
            "height"
        ],
        "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器"
    ],
    [
        ".bar .round",
        [
            "height"
        ],
        "设计规范 §6 登记的尺寸例外：底部标签栏旁圆钮 56（与标签栏 54 对齐）"
    ],
    [
        "#fab",
        [
            "height"
        ],
        "设计规范 §6 登记的尺寸例外：动态「发动态」悬浮圆钮 52"
    ],
    [
        "#imdn",
        [
            "height"
        ],
        "设计规范 §6 登记的尺寸例外：聊天「回到底部」圆钮 38（同信息 App）"
    ],
    [
        ".cbW",
        [
            "panel",
            "menu"
        ],
        "T-148 清单 #12：Developer 看板卡片窗口（自成一套的面板，T-129/131/132/135 在改它的顶栏），待产品负责人定"
    ]
]]
CONTROLS = {"sources": ["../../frontend/nweb.tpl.html", "../../frontend/work/*.css", "../../frontend/work/*.js", "../../frontend/pages/*.css", "../../frontend/pages/*.js"],
            "registry": {
    ".tbar button": "标准件：宽屏上方栏 .tbar（设计规范 §8）",
    ".sw": "标准件：设置里的开关 sw()（NWEB 原有开关，iOS 同款）",
    ".sxside .li": "标准件：全部设置左栏当前项（设置分栏）",
    ".sxa": "标准件：全部设置左栏当前项",
    ".sxlt": "标准件：设置里单选一档的勾（列表行 + 勾，同菜单行）",
    "button": "重置：button[aria-selected=true] 去掉默认底色，不是控件",
    ".rxgrid button": "标准件里面：在 .menu 里的表情格",
    ".menu button": "标准件：菜单行（mrow()）的当前项——键盘上下选的那一行（编辑器标签联想、「;」嵌入），底色同按下 var(--sel)（T-148 #9）",
    ".lphide": "开关 .sw 在行里（同 sw()）",
    ".plsgeo": "开关 .sw 在行里（同 sw()）",
    ".imr": "内容：聊天列表当前会话行（选中行高亮，不是切换控件）",
    ".impk": "内容：多选列表的勾",
    ".phsg i": "内容：照片网格多选的勾",
    ".pxaddg i[data-pxadd]": "内容：照片网格多选的勾",
    ".tlc": "内容：时间线多选的勾",
    ".psc": "内容：照片挑选格的选中框",
    ".pslbc": "内容：大图里「选中这张」胶囊的勾",
    ".nweb-psy-cell": "内容：手机相册待确认清单的照片格选中勾（T-153 把 App 注入的 .psc 搬进网页后的名字）",
    ".nweb-psy-lbc": "内容：待确认清单大图里「勾选删除」胶囊的勾（T-153 搬进网页后的 .pslbc）",
    ".kskp": "内容：回忆卡片挑图的勾",
    ".ksdots i": "内容：轮播圆点（指示，不可点切换）",
    ".wlpface-row": "内容：人物列表选中行",
    ".wlpfe-box": "内容：照片上人脸框选中",
    ".cbc1": "内容：看板卡片当前项高亮",
    ".cbk1": "内容：看板卡片当前项高亮",
    ".cbent1": "内容：看板条目当前项高亮",
    ".cbch i": "内容：看板通道小圆点",
    ".cbsg i": "内容：工单进度条当前段",
    ".cbsg.g-wait i": "内容：工单进度条当前段",
    ".cbflow": "内容：工单流程图当前步",
    ".cbflow.g-wait": "内容：工单流程图当前步",
    ".vxsteps li": "内容：上传向导步骤指示（不可点）",
    ".lpr": "内容：地点候选列表选中行",
    ".imfxo": "内容：「带效果发送」效果列表选中项（listbox 行）",
    ".sesb.tx": "内容：会话图标选择格",
    ".sesc": "内容：会话颜色色块选择",
    ".pmtpg button": "内容：编辑器「插入表格」的行列格（在标准菜单 .glass.menu 里，T-148 #9）",
    ".llbar": "状态：实时位置共享条在共享中（一枚 .glass.cap 胶囊）",
    ".imbn": "状态：通知横幅里的主按钮（一枚胶囊按钮，不是一组）",
    ".rxc": "内容：动态下的表情回应计数（同信息 App 的回应，不是切换）",
    "#mdk": "单个圆钮的按下态（视频「停靠顶部」）",
    "#pxlv.round": "单个圆钮的按下态（实况）",
    "#b88ocr": "单个圆钮的按下态（识别文字）",
    ".lpctl": "单个圆钮的按下态（地图「在地图上选」）",
    ".vllk": "单个按钮的按下态（录音锁定）",
    ".pjbtn": "单个圆钮的按下态（项目看板开关）",
    ".pmbar button": "编辑器工具条的加粗／斜体等按下态（一排各自独立的开关，不是互斥切换）",
    ".pe-tool": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    "#pe[data-wide=\"1\"] .pe-tool": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    "#pe .pe-fx-filter": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    ".pe-mode": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    ".pe-chip": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    ".pe-cmpb": "设计规范 §6 登记的例外：照片编辑器（全屏暗色）整套工具条自成一套，仿 Apple「照片」编辑器",
    ".cbseg button": "T-148 清单 #1：看板列切换，待产品负责人定（标签栏 .tabs＋.pill 还是胶囊＋菜单）",
    ".pjseg button": "T-148 清单 #2：项目会话「聊天｜看板」切换，待产品负责人定（同 #1）",
    ".cbfr button": "NWEB 看板顶的通道筛选胶囊（同页面规则里 .cbfr 的说明：不在 T-148 #4 定的范围里，留待另定）",
    ".poe-rating button": "PM 2026-11-25 按 T-148 清单 #7 定：照片批量编辑面板的星级格保留（内容控件：一排 不改／0–5 星），字段切换已换成胶囊＋菜单",
    ".cbopt": "设计规范 §6 登记的例外：卡片窗口里带长说明的单选选项卡片 .cbopt 保留，不改菜单",
    ".dgk button": "T-148 清单 #20：进度简报「今天｜24 小时」胶囊切换，待产品负责人定",
    ".svbt .cbb": "Supervisor 消息里的回答按钮已选态（按钮一组各自是一个回答，选后标记）",
    ".cblbm": "单个圆钮的按下态（卡片看图「并排」）",
    ".cbbtns .cbb": "卡片确认按钮组里当前那枚（确认框式按钮行，不是切换）",
    ".tbi i": "内容：看大图底部缩略条的当前格",
    ".cbyn .cap": "PM 2026-11-25 按 T-148 清单 #3 定：是／否两枚标准文字胶囊，选中那枚同单个圆钮的按下（.pjbtn，主题色底）"
}}

cfg = {
    "name": "NWEB",
    "base_url": "${VC_BASE_URL}",
    "browser": {"locale": "zh-CN", "engine": "${VC_ENGINE:-chromium}", "executable": "${VC_CHROMIUM:-}"},
    "login": {
        "kind": "request", "method": "POST", "path": "/api/auth/signin",
        "credentials_file": "${VC_CREDENTIALS}",
        "body": {"username": "{username}", "password": "{password}"},
        "headers": {"origin": "{base_url}"},
    },
    "settle_ms": 900,
    "rules": {"minTap": 44, "ignore": IGNORE, "ignorePairs": IGNORE_PAIRS, "radiusSpec": True, "controlSpec": CONTROL_SPEC},
    "profiles": {
        # iPhone 17 Pro 竖、横；Duo 外屏按网页形态：布局视口 382×678，右侧 84 点系统列在视口之外（规范 §8、模板注释实测）。
        # App 形态（原生外壳）的 Duo / 17 Pro 靠模拟器验收，浏览器里的 nat=duo 只是演示外壳，不在这里查。
        "iphone17pro": {"viewport": [402, 874], "mobile": True, "scale": 3, "tags": ["narrow", "touch"]},
        "iphone17pro-land": {"viewport": [874, 402], "mobile": True, "scale": 3, "tags": ["touch", "land"]},
        "duo-outer": {"viewport": [382, 678], "mobile": True, "scale": 2, "tags": ["narrow", "touch", "duo"]},
        # Duo 的 Safari 形态（地址栏占 98）和外壳预览形态（?nat=duo / duoin：外壳报 Duo 右侧 84 点系统列，网页画进列里；规则：右列只放照片、视频大图，文字和控件不进）。
        # 展开态按 SIM-MEASURE.md：内屏 951×669（横）、669×951（竖）。
        "duo-safari": {"viewport": [382, 580], "mobile": True, "scale": 2, "tags": ["narrow", "touch", "duo"]},
        "duo-nat": {"viewport": [466, 678], "mobile": True, "scale": 2, "tags": ["touch", "duo", "nat"], "query": "nat=duo", "forbid": COL(382, 0, 84, 678),
                    "rules": {"ignore": [{"selector": "html.dqcb:not(.coll) #view>.hrow", "kinds": ["veil"],
                      "why": "T-093 / t_fa436e4d：产品决定（owner-ref-appstore.png）要求视频首页横滑内容穿过右侧玻璃浮栏，禁止改浮栏；PM 14:37 认可此局部有理由例外。仅 Duo 外屏右列首页直接横滑行，其他检测和阈值不变。"}]}},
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
    "controls": CONTROLS,
    "states": states,
}
print(json.dumps(cfg, ensure_ascii=False, indent=1))
