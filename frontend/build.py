import base64
import html as html_lib
import io
import re, json, os
from pathlib import Path
import pages_inline


feature_schema = Path(__file__).resolve().parent.parent / "backend/src/deployment-schema.json"
DEPLOYMENT_SCHEMA = json.loads(feature_schema.read_text(encoding="utf-8"))
FEATURE_DEFAULTS = {field["name"]: field["default"] for field in DEPLOYMENT_SCHEMA["features"]}
THEME_VALUES = tuple(next(field["options"] for field in DEPLOYMENT_SCHEMA["brand"] if field["key"] == "theme"))
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
BRANDED_BUILD = bool(os.environ.get("NWEB_BRAND", "").strip())
FRONTEND_VERSION = (Path(__file__).resolve().parent / "VERSION").read_text(encoding="utf-8").strip() or "0.0.0"
NEUTRAL_BRAND = {
    "name": "NWEB",
    "shortName": "NWEB",
    "themeColor": "#0A84FF",
    "theme": "default",
    "loginText": "",
    "bundleId": "",
    "version": FRONTEND_VERSION,
    "buildNumber": "0",
    "serverUrl": "",
    "pushTopic": "",
    "features": dict(FEATURE_DEFAULTS),
}


def normalize_features(value):
    if not isinstance(value, dict) or any(not isinstance(v, bool) for v in value.values()):
        raise ValueError("brand.json features must be an object of booleans")
    features = dict(FEATURE_DEFAULTS)
    features.update(value)
    return features


def load_brand():
    """Load the public brand contract without making private brand data part of this tree."""
    selected = os.environ.get("NWEB_BRAND", "").strip()
    if not selected:
        # The default export must not identify or depend on a sample brand.
        # Branded builds still use the shared JSON contract below.
        return dict(NEUTRAL_BRAND), None

    path = Path(selected)
    if not path.is_absolute():
        path = Path.cwd() / path
        if not path.exists():
            path = Path(__file__).resolve().parent.parent / selected
    if path.is_dir():
        path = path / "brand.json"
    if not path.is_file():
        raise FileNotFoundError("NWEB_BRAND must point to a brand directory containing brand.json")
    brand_dir = path.parent.resolve()
    brand = json.loads(path.read_text(encoding="utf-8"))
    required = ("name", "bundleId", "buildNumber", "serverUrl", "pushTopic", "icon", "features")
    missing = [key for key in required if key not in brand]
    if missing:
        raise ValueError("brand.json missing: " + ", ".join(missing))
    for key in ("name", "bundleId", "buildNumber", "serverUrl", "pushTopic"):
        if not isinstance(brand[key], str) or not brand[key].strip():
            raise ValueError("brand.json " + key + " must be a non-empty string")
    for key, default in (("shortName", brand["name"]), ("themeColor", NEUTRAL_BRAND["themeColor"]), ("theme", NEUTRAL_BRAND["theme"]), ("loginText", "")):
        value = brand.get(key, default)
        if not isinstance(value, str):
            raise ValueError("brand.json " + key + " must be a string")
        brand[key] = value.strip()
    if not brand["shortName"]:
        raise ValueError("brand.json shortName must not be empty")
    if not COLOR_RE.fullmatch(brand["themeColor"]):
        raise ValueError("brand.json themeColor must be a six-digit hex color")
    if brand["theme"] not in THEME_VALUES:
        raise ValueError("brand.json theme must be one of: " + ", ".join(THEME_VALUES))
    brand["features"] = normalize_features(brand["features"])
    icon = Path(brand["icon"])
    if icon.is_absolute() or ".." in icon.parts or icon.suffix.lower() != ".png":
        raise ValueError("brand.json icon must be a relative PNG path")
    if not (brand_dir / icon).is_file():
        raise FileNotFoundError("brand.json icon is missing: " + str(icon))
    return brand, brand_dir


BRAND, BRAND_DIR = load_brand()
FEATURES = BRAND["features"]
BRAND_ICON = BRAND_DIR / Path(BRAND["icon"]) if BRAND_DIR else None


def brand_image(size=None):
    """Read the single contracted brand PNG and return a Pillow image."""
    try:
        from PIL import Image
    except ImportError as exc:
        raise RuntimeError("Pillow is required to build brand PWA assets") from exc
    if BRAND_ICON is None:
        # Neutral bundle icon: generated in memory so the public frontend does
        # not need to carry a fake/sample brand PNG.  A branded build always
        # takes its single PNG from brand.json.
        image = Image.new("RGBA", (1024, 1024), BRAND["themeColor"])
        from PIL import ImageDraw
        draw = ImageDraw.Draw(image)
        draw.rounded_rectangle((128, 128, 896, 896), radius=180, fill="#FFFFFF")
        draw.text((512, 512), "N", fill=BRAND["themeColor"], anchor="mm", stroke_width=2)
    else:
        image = Image.open(BRAND_ICON).convert("RGBA")
    if size is not None and image.size != (size, size):
        image = image.resize((size, size), Image.Resampling.LANCZOS)
    return image


def brand_svg():
    if BRAND_ICON is None:
        image = brand_image(1024)
        buf = io.BytesIO()
        image.save(buf, format="PNG", optimize=True)
        raw = buf.getvalue()
    else:
        raw = BRAND_ICON.read_bytes()
    data = base64.b64encode(raw).decode("ascii")
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" '
            'width="1024" height="1024"><image href="data:image/png;base64,' + data +
            '" width="1024" height="1024" preserveAspectRatio="xMidYMid slice"/></svg>\n')


def write_brand_assets(root):
    """Generate all PWA icon names from brand.json's one PNG at build time."""
    os.makedirs(root, exist_ok=True)
    for name, size in (("apple-touch-icon.png", 180), ("icon-192.png", 192),
                       ("icon-512.png", 512), ("icon-512-maskable.png", 512),
                       ("favicon-32.png", 32)):
        image = brand_image(size)
        image.save(os.path.join(root, name), format="PNG", optimize=True)
    brand_image(512).save(os.path.join(root, "favicon.ico"), format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    svg = brand_svg()
    for name in ("icon.svg", "favicon.svg"):
        Path(root, name).write_text(svg, encoding="utf-8")


def feature_switch(name, env_name):
    """An explicit env override wins; otherwise use the boolean brand feature when present."""
    raw = os.environ.get(env_name)
    if raw is not None and raw.strip():
        return raw.strip().lower() not in ("0", "false", "off", "no")
    # A neutral bundle intentionally keeps optional code available for a
    # server-side brand override.  An explicit NWEB_BRAND remains a locked
    # build, which is what the iOS offline bundle uses.
    return FEATURES.get(name) if BRANDED_BUILD else True


def replace_once(text, old, new):
    if old in text:
        return text.replace(old, new, 1)
    return text


def html_text(value):
    return html_lib.escape(str(value), quote=True)


def script_json(value):
    return json.dumps(value, ensure_ascii=False).replace("</", "<\\/")

ICONS="list-filter gallery-vertical-end chevron-left chevron-right chevron-down chevron-up x plus minus check search share heart star ellipsis ellipsis-vertical layout-grid folder user users settings sliders-horizontal audio-lines mic camera image images video play pause skip-forward skip-back volume-2 download upload trash-2 pencil copy link external-link refresh-cw rotate-cw house bell calendar clock map-pin bookmark tag filter arrow-up-down list menu panel-right lock unlock eye eye-off info circle-alert circle-check send message-circle mail cloud wifi sun moon maximize minimize smartphone tablet panel-left clapperboard film newspaper".split()
def inner(n):
    s=open(f"package/icons/{n}.svg").read(); s=re.sub(r"<!--.*?-->","",s,flags=re.S); m=re.search(r"<svg[^>]*>(.*)</svg>",s,re.S); return re.sub(r"\s+"," ",m.group(1)).strip()
have=[n for n in ICONS if os.path.exists(f"package/icons/{n}.svg")]
sprite='<!-- NWEB 图标库：取自 Lucide (ISC License, lucide.dev)，统一 24 格、圆头圆角。用法见 SKILL.md -->\n<svg xmlns="http://www.w3.org/2000/svg" style="display:none">\n'+"\n".join(f'<symbol id="i-{n}" viewBox="0 0 24 24">{inner(n)}</symbol>' for n in have)+"\n</svg>\n"
os.makedirs("out",exist_ok=True); open("out/nweb-icons.svg","w").write(sprite)
def ic(n): return f'<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{inner(n)}</svg>'
import json
# ---- 通道：NWEB_CHANNEL=release|dev|canary|proto，默认 release ----
CH=os.environ.get("NWEB_CHANNEL","release").strip().lower() or "release"
assert CH in ("release","dev","canary","proto"),"NWEB_CHANNEL 只能是 release / dev / canary / proto，收到："+CH
TAG={"release":"","dev":"Dev","canary":"Canary","proto":"Proto"}[CH]
APPN=os.environ.get("NWEB_APP_NAME","").strip() or BRAND["name"]       # 应用名；通道后缀照加
LABEL=APPN+(" "+TAG if TAG else "")
VER=FRONTEND_VERSION   # 版本只来自仓库 VERSION（release 命令维护），不接受环境变量或 brand.json 覆盖
BRAND["version"]=VER
COMMIT=os.environ.get("NWEB_COMMIT","").strip()   # 镜像构建时由 release 命令传入的提交号（Dockerfile 的 GIT_COMMIT）
MANID=os.environ.get("NWEB_MANIFEST_ID","").strip() or "/"+BRAND["bundleId"] # manifest 的 id；各品牌要互不相同
SHORTN=os.environ.get("NWEB_SHORT_NAME","").strip() or BRAND["shortName"]  # 主屏幕短名字（manifest short_name、apple-mobile-web-app-title）
OUTN=os.environ.get("NWEB_OUT_NAME","").strip()                     # 设了就只出 out/web-<名字>/，不动 out/web、out/nweb.html、out/version.json 等别的产物
BRANDKEYS=("push.test.title","push.fb.text")                         # 界面词条里写着「NWEB」、要跟应用名走的键（仅 NWEB_APP_NAME 不是 NWEB 时替换）
COLORS=(os.environ.get("NWEB_THEME_COLOR","").strip() or BRAND["themeColor"],
        os.environ.get("NWEB_BG_COLOR","").strip() or os.environ.get("NWEB_THEME_COLOR","").strip() or BRAND["themeColor"])
print("通道",CH,"·",LABEL,VER)
print("品牌",BRAND["bundleId"],"· 功能",json.dumps(FEATURES,ensure_ascii=False,sort_keys=True))
def splash_html():
    svg=brand_svg().strip()
    for i in re.findall(r'\bid="([^"]+)"',svg): svg=svg.replace(f'id="{i}"',f'id="spl{i}"').replace(f"url(#{i})",f"url(#spl{i})")
    svg=svg.replace('<svg ','<svg aria-hidden="true" ',1)
    return svg+"<b>"+html_text(LABEL)+"</b><small>"+html_text(VER)+"</small>"
PWAHEAD=('<meta name="apple-mobile-web-app-title" content="%s"><meta name="application-name" content="%s"><meta name="theme-color" content="%s" data-nweb-brand-theme>'
         '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png">'
         '<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">')%(html_text(SHORTN or LABEL),html_text(LABEL),html_text(COLORS[0]))
FAMILY_ON=feature_switch("family","NWEB_FEATURE_FAMILY")   # T-422 家庭系总开关：关着时选动物／资料族谱／今日装扮的代码、样式、词条都不打进产物
print("  家庭系功能（family）：","开" if FAMILY_ON else "关（整段不进产物）")
for src,dst in (("glass.tpl.html","out/glass.html"),("nweb.tpl.html","out/nweb.html")):
    if not os.path.exists(src): continue
    html=open(src).read()
    if src == "nweb.tpl.html":   # 页面文件（frontend/pages/）原位内联回大模板（T-411：照片网格组），产物与抽出前逐字节相同
        html = pages_inline.inline_pages(html)
        for name, path in (("MEMBER_ROW_JS", "vendor/digitaq-kit/member-avatar-row/row.js"),
                           ("MEMBER_ROW_CSS", "vendor/digitaq-kit/member-avatar-row/row.css"),
                           ("POST_EDITORS_JS", "work/post-editors.js"), ("POST_EDITORS_CSS", "work/post-editors.css")):
            marker = "/*{{" + name + "}}*/"
            assert html.count(marker) == 1, marker
            html = html.replace(marker, Path(path).read_text(encoding="utf-8"))
        share_modules = ("pages/w-share-albums.js", "pages/w-share-links.js")
        marker = "/*{{W_SHARE_JS}}*/"
        if marker in html:
            assert html.count(marker) == 1
            html = html.replace(marker, "\n".join(open(path, encoding="utf-8").read() for path in share_modules))
        style_marker = "/*{{W_SHARE_CSS}}*/"
        if style_marker in html:
            assert html.count(style_marker) == 1
            with open("pages/w-share-albums.css", encoding="utf-8") as styles:
                html = html.replace(style_marker, styles.read())
        for ext in ("js", "css"):
            marker = "/*{{CANDIDATE_" + ext.upper() + "}}*/"
            assert html.count(marker) == 1, "缺少候选卡构建占位 " + marker
            with open("work/b118-candidates." + ext, encoding="utf-8") as section:
                html = html.replace(marker, section.read())
            marker = "/*{{PHOTOOPS_" + ext.upper() + "}}*/"
            if marker in html:
                assert html.count(marker) == 1, "缺少照片元数据构建占位 " + marker
                with open("work/b119-photoops-edit." + ext, encoding="utf-8") as section:
                    html = html.replace(marker, section.read())
            marker = "/*{{WL_" + ext.upper() + "}}*/"
            if marker in html:
                assert html.count(marker) == 1, "缺少资料库构建占位 " + marker
                names = ["lock", "people", "organize"]
                if ext == "js":
                    names.append("filters")
                sections = []
                for name in names:
                    with open(f"pages/w-library-{name}.{ext}", encoding="utf-8") as section:
                        sections.append(section.read())
                html = html.replace(marker, "\n".join(sections))
            marker = "/*{{JOURNAL_" + ext.upper() + "}}*/"
            if marker in html:
                assert html.count(marker) == 1, "缺少手记构建占位 " + marker
                with open(f"work/family-journal.{ext}", encoding="utf-8") as section:
                    html = html.replace(marker, section.read())
        marker = "/*{{IMTAIL_JS}}*/"
        if marker in html:
            assert html.count(marker) == 1, "缺少 Immich 长尾构建占位"
            with open("pages/w-immich-tail.js", encoding="utf-8") as section:
                html = html.replace(marker, section.read())
        with open("work/moment-picker.js", encoding="utf-8") as section:
            html = html.replace("/*{{MOMENT_PICKER_JS}}*/", section.read())
        marker = "/*{{LOCAL_PHOTOS_JS}}*/"
        if marker in html:
            assert html.count(marker) == 1, "缺少本机照片桥构建占位"
            with open("pages/b119-localphotos.js", encoding="utf-8") as section:
                html = html.replace(marker, section.read())
        marker = "/*{{PHONE_SYNC_JS}}*/"   # 跟随手机相册的真黄条和待确认清单（docs/34 §1）：网页、PWA、App 共用这一份，App 不再注入
        assert html.count(marker) == 1, "缺少跟随手机相册清单构建占位"
        with open("pages/phone-sync-confirm.js", encoding="utf-8") as section:
            html = html.replace(marker, section.read())
        for marker, path in (("/*{{PLAYGROUP_JS}}*/", "work/t119-playgroup.js"), ("/*{{PLAYGROUP_CSS}}*/", "work/t119-playgroup.css"),   # T-119 播放小组
                             ("/*{{CLIP_PANEL_JS}}*/", "work/clip-panel.js"), ("/*{{CLIP_PANEL_CSS}}*/", "work/clip-panel.css")):
            assert html.count(marker) == 1, "缺少构建占位 " + marker   # 播放页截取面板
            with open(path, encoding="utf-8") as section:
                html = html.replace(marker, section.read())
        for ext in ("js", "css"):   # T-369 我的资料／族谱／选动物（pages/family-profile.*，上面已内联）；T-422 家庭系总开关关着（MINI 等）整段不进产物：模板用 /*FAMILYPG:ext{*/…/*}FAMILYPG:ext*/ 圈住
            pat = re.compile(r"/\*FAMILYPG:" + ext + r"\{\*/(.*?)/\*\}FAMILYPG:" + ext + r"\*/", re.S)
            assert len(pat.findall(html)) == 1, "缺少或重复家庭页面标记 FAMILYPG:" + ext
            html = pat.sub(lambda m: m[1] if FAMILY_ON else ("function t369Sx(P){}" if ext == "js" else ""), html)
        for ext in ("js", "css"):   # T-373 许愿池赞助卡片（work/w-wishpool.*）
            marker = "/*{{WISHPOOL_" + ext.upper() + "}}*/"
            assert html.count(marker) == 1, "缺少许愿池构建占位 " + marker
            with open("work/w-wishpool." + ext, encoding="utf-8") as section:
                html = html.replace(marker, section.read())
        marker = "/*{{B119_VIEWER_JS}}*/"
        if marker in html:
            assert html.count(marker) == 1, "缺少查看器动作构建占位"
            with open("work/b119-viewer.js", encoding="utf-8") as section:
                html = html.replace(marker, section.read())
    # 素材库占位（T-333 统一 SDK 第 3 步，写法同 Sora build.py）：模板写 /*{{KIT:glass.css}}*/，换成 frontend/kit/web/ 下钉住版本的镜像；
    # 镜像由 `python3 <素材库>/tools/kit_pin.py sync --repo ..` 按 kit/FILES 生成，不手改（kit_pin.py verify 查）
    html = re.sub(r"/\*\{\{KIT:([a-z0-9-]+\.(?:css|js))\}\}\*/", lambda m: "" if (not FAMILY_ON and m[1] in ("skin.css", "skin-animals.css")) else Path("kit/web", m[1]).read_text(encoding="utf-8").removesuffix("\n"), html)
    # T-422：家庭系总开关的页面代码段（今日装扮读取）：开＝只去掉标记，关＝整段换成空函数
    if src=="nweb.tpl.html":
        assert html.count("/*FAMILY{*/")==html.count("/*}FAMILY*/")>=1,"家庭系标记不成对"
        html=re.sub(r"/\*FAMILY\{\*/.*?/\*\}FAMILY\*/", lambda m: m[0][len("/*FAMILY{*/"):-len("/*}FAMILY*/")] if FAMILY_ON else "function sknLoad(){}", html, flags=re.S)
    if src=="nweb.tpl.html":   # b94（PS1）「跟随手机相册」原型：中性包保留代码，品牌或 NWEB_PHONESYNC=1/0 可控制构建开关。关着时 /*B94{*/…/*}B94*/ 之间的代码和样式整段不进页面
        _ps_override=feature_switch("phoneSync", "NWEB_PHONESYNC")
        _ps=("1" if _ps_override else "0") if _ps_override is not None else ("1" if CH=="proto" else "0")
        html=html.replace("/*B94{*/","").replace("/*}B94*/","") if _ps=="1" else re.sub(r"/\*B94\{\*/.*?/\*\}B94\*/","",html,flags=re.S)
        print("  跟随手机相册原型（b94）：","开" if _ps=="1" else "关")
    if src=="nweb.tpl.html":   # 界面文字字典：先校验（不过就构建失败），再内联成 DICT，产物仍是单个离线可用的 html
        import i18n_check
        D=i18n_check.main(src)
        if not FAMILY_ON:   # T-422：家庭系词条（pf.*：选动物、资料、族谱）不进产物
            for l in i18n_check.LANGS:
                for k in [k for k in D[l] if k.startswith("pf.")]: del D[l][k]
        if APPN!="NWEB":
            for l in i18n_check.LANGS:
                for k in BRANDKEYS:
                    if k in D[l]: D[l][k]=D[l][k].replace("NWEB",APPN)
        js=json.dumps({l:D[l] for l in i18n_check.LANGS},ensure_ascii=False,separators=(",",":")).replace("</","<\\/")
        marker="/*{{DICT}}*/{en:{},zh:{},ja:{}}"
        assert html.count(marker)==1,"模板里找不到字典占位"
        html=html.replace(marker,js)
        import datetime   # 前端构建时间（「关于」页显示）
        cm='/*{{CHANNEL}}*/{ch:"dev",name:"NWEB",shortName:"NWEB",tag:"Dev",ver:"",themeColor:"#0A84FF",loginText:"",iconUrl:"/icon.svg",brandLocked:false,features:{}}'
        assert html.count(cm)==1,"模板里找不到通道占位"
        html=html.replace(cm,script_json({"ch":CH,"name":APPN,"shortName":SHORTN,"tag":TAG,"ver":VER,
            "buildNumber":BRAND["buildNumber"],**{k:BRAND[k] for k in ("bundleId","serverUrl","pushTopic") if BRAND[k]},"themeColor":BRAND["themeColor"],"theme":BRAND["theme"],
            "loginText":BRAND["loginText"],"iconUrl":"/icon.svg","brandLocked":BRANDED_BUILD,"features":FEATURES}))
        assert html.count("<!--{{SPLASH}}-->")==1,"模板里找不到启动画面占位"
        html=html.replace("<!--{{SPLASH}}-->",splash_html())
        assert html.count("<title>NWEB</title>")==1
        html=html.replace("<title>NWEB</title>","<title>"+html_text(LABEL)+"</title>")
        bm="/*{{BUILD}}*/"
        if bm in html: html=html.replace(bm,datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"))
        # hls.js（Apache-2.0，vendor/hls.light.min.js）：内联成 type="text/plain" 的块，浏览器不解析、不执行；第一次要播 HLS 而浏览器又不能原生播时才执行它。
        hm="/*{{HLSJS}}*/"
        assert html.count(hm)==1,"模板里找不到 hls.js 占位"
        hj=open("vendor/hls.light.min.js",encoding="utf-8").read()
        assert "</script" not in hj.lower()
        import gzip, base64   # gzip＋base64：35 万字节 → 约 14.5 万；页面里用 DecompressionStream 解开（需要 hls.js 的浏览器都支持）
        html=html.replace(hm,base64.b64encode(gzip.compress(("/*! hls.js 1.6.15 | Apache-2.0 | github.com/video-dev/hls.js */"+hj).encode(),9,mtime=0)).decode())
        # Leaflet 1.9.4（BSD-2-Clause，vendor/leaflet.js、leaflet.css、leaflet-LICENSE.txt）：同 hls.js 的办法，gzip＋base64 存成 text/plain，第一次要画地图时才解开执行；
        # CSS 也一样，按需注入。CSS 里引用的外部图片（图层控件、默认标记）不用，去掉 url(images/…)，免得浏览器去请求不存在的文件。
        for mk_,f_,head_ in (("/*{{LEAFLETJS}}*/","vendor/leaflet.js","/*! Leaflet 1.9.4 | BSD-2-Clause | (c) 2010-2023 Volodymyr Agafonkin, (c) 2010-2011 CloudMade */"),("/*{{LEAFLETCSS}}*/","vendor/leaflet.css","/*! Leaflet 1.9.4 | BSD-2-Clause */")):
            assert html.count(mk_)==1,"模板里找不到 Leaflet 占位 "+mk_
            src_=open(f_,encoding="utf-8").read()
            if f_.endswith(".css"): src_=re.sub(r"url\(images/[^)]*\)","none",src_)
            assert "</script" not in src_.lower()
            b64_=base64.b64encode(gzip.compress((head_+src_).encode(),9,mtime=0)).decode()
            html=html.replace(mk_,b64_); print("  内联",f_,len(src_),"→",len(b64_),"字节（gzip+base64）")
    if src=="nweb.tpl.html":
        # 素材库镜像（kit/web、editor/dist、vendor/nwedit-LICENSES.txt）按 kit/UPSTREAM 的 sha256 由 kit_pin.py verify 核对，不手改
        assert open("vendor/nwedit-LICENSES.txt","rb").read()==open("editor/dist/LICENSES.txt","rb").read(),"vendor/nwedit-LICENSES.txt 要与 editor/dist/LICENSES.txt 相同（同步编辑器后拷一份）"
        # 所见即所得编辑器：素材库 mod.md-editor 的镜像（打包产物 editor/dist/nwedit.min.js）：gzip＋base64 内联，打开发布面板时才解开执行
        pm="/*{{PMJS}}*/"
        assert html.count(pm)==1,"模板里找不到编辑器占位"
        editor_on=feature_switch("editor", "NWEB_EDITOR")
        if editor_on is not False:   # NWEB_EDITOR=0 或 brand.features.editor=false 可关闭
            pj=open("editor/dist/nwedit.min.js",encoding="utf-8").read(); assert "</script" not in pj.lower()
            pb=base64.b64encode(gzip.compress(("/*! NWEB editor | ProseMirror (MIT) + markdown-it (MIT) etc., licenses: vendor/nwedit-LICENSES.txt */"+pj).encode(),9,mtime=0)).decode()
            html=html.replace(pm,pb); print("  内联编辑器",len(pj),"→",len(pb),"字节（gzip+base64）")
        else: html=html.replace(pm,"")
        photo_on=feature_switch("photoEdit", "NWEB_PHOTOEDIT")
        if photo_on is not None:
            html=replace_once(html,"var PE_FORCE=true;","var PE_FORCE="+("true" if photo_on else "false")+";")
            html=replace_once(html,'PE.on=PE_FORCE||BUILDCH.ch==="proto";','PE.on=PE_FORCE;')
    if src=="nweb.tpl.html":   # 字号设置：把所有 px 字号（font-size:Npx、font:Npx/Mpx 简写）写成乘 --fz（页面里按设置与系统文字大小算出，默认 1），源码照常写 px
        html=re.sub(r"font-size:(\d+(?:\.\d+)?)px",r"font-size:calc(\1px*var(--fz,1))",html)
        html=re.sub(r"(font:\s*(?:(?:italic|oblique|bold|normal|\d{3})\s+)*)(\d+(?:\.\d+)?)px(?:/(\d+(?:\.\d+)?)px)?(?=[\s,;}/])",lambda m:m.group(1)+"calc(%spx*var(--fz,1))"%m.group(2)+("/calc(%spx*var(--fz,1))"%m.group(3) if m.group(3) else ""),html)
    html=re.sub(r"\{\{i:([a-z0-9-]+)\}\}",lambda m:ic(m.group(1)),html)
    html=re.sub(r"\{\{I:([a-z0-9-]+)\}\}",lambda m:json.dumps(ic(m.group(1))),html)
    if src=="nweb.tpl.html":   # 版本更新提示（b25）：本页的 build 标识 = 页面内容的哈希（占位符替换前算），同一个值写进 version.json
        import hashlib
        BID=hashlib.sha256(html.encode()).hexdigest()[:12]
        assert html.count("__NWEB_BUILDID__")==1,"模板里找不到 BUILDID 占位"
        html=html.replace("__NWEB_BUILDID__",BID)
        VJ=json.dumps({"version":VER,"build":BID,"buildNumber":BRAND["buildNumber"],**({"bundleId":BRAND["bundleId"]} if BRAND["bundleId"] else {}),"channel":CH,**({"commit":COMMIT} if COMMIT else {})})+"\n"
        if CH!="proto" and not OUTN: open("out/version.json","w").write(VJ)   # out/nweb.html（演示联调页）只在非 proto 构建时更新，version.json 跟它一致
        NWEBHTML=html
        if CH=="proto": print("  proto：不改 out/nweb.html（那是演示联调用的）"); continue
    if OUTN: continue   # 品牌构建：不写 out/nweb.html、out/glass.html（那是演示联调页）
    open(dst,"w").write(html); print(dst,len(html),"bytes")

# ---- 产物 ----
# 真实模式（dev / canary / release）：out/web/ 就是后端的 NWEB_WEB_DIR；另存一份 out/web-<通道>/，几个通道的产物可以同时留着。
# prototype：out/proto/，纯静态（未知路径回退 index.html），演示模式，带演示素材 sample.mp4。
# 两种都带 /nview/（NView 外壳）。NView 本身另出一份 out/nview/。
import shutil
def manifest(name, start, bg, theme, mid, short=None):
    return json.dumps({"name":name,"short_name":short or name,"id":mid,"start_url":start,"scope":start,"display":"standalone","background_color":bg,"theme_color":theme,
        "icons":[{"src":start+"icon-192.png","sizes":"192x192","type":"image/png","purpose":"any"},{"src":start+"icon-512.png","sizes":"512x512","type":"image/png","purpose":"any"},
                 {"src":start+"icon-512-maskable.png","sizes":"512x512","type":"image/png","purpose":"maskable"},{"src":start+"icon.svg","sizes":"any","type":"image/svg+xml","purpose":"any"}]},ensure_ascii=False,indent=2)+"\n"
def fresh(d):
    if os.path.isdir(d): shutil.rmtree(d)
    os.makedirs(d)
# NView（与 NWEB 解耦的外壳，源码 nview/）
NV="out/nview"; fresh(NV)
nvh=open("nview/index.html",encoding="utf-8").read()
open(os.path.join(NV,"index.html"),"w",encoding="utf-8").write(nvh)
shutil.copyfile("nview/sw.js",os.path.join(NV,"sw.js"))
open(os.path.join(NV,"manifest.webmanifest"),"w").write(manifest("NView","/nview/","#1C1C1E","#1C1C1E","/nview/"))
write_brand_assets(NV)
def put_nview(root):
    shutil.copytree(NV,os.path.join(root,"nview"))
def site(root, html):
    fresh(root)
    # Keep the brand theme-color meta after the template's light/dark tags so
    # the same-origin brand value wins in Safari/Chromium media matching.
    h=html.replace("</head>",PWAHEAD+"</head>",1)
    open(os.path.join(root,"index.html"),"w",encoding="utf-8").write(h)
    swj=open("pwa/sw.js",encoding="utf-8").read()
    if APPN!="NWEB":   # 品牌构建：推送没带标题时的默认标题跟应用名走
        assert swj.count('d.title : "NWEB";')==1; swj=swj.replace('d.title : "NWEB";','d.title : '+json.dumps(APPN,ensure_ascii=False)+";")
    open(os.path.join(root,"sw.js"),"w",encoding="utf-8").write(swj)
    open(os.path.join(root,"manifest.webmanifest"),"w").write(manifest(LABEL,"/",COLORS[1],COLORS[0],MANID,SHORTN or None))
    open(os.path.join(root,"version.json"),"w").write(VJ)   # 版本更新提示：页面 fetch /version.json?t=…（no-store）
    write_brand_assets(root); put_nview(root)
    # Markdown 渲染扩展的按需加载文件（KaTeX、Mermaid、highlight.js），放在 /assets/（后端的保留路径）；第三方许可证放 /licenses/
    shutil.copytree("vendor/md/assets",os.path.join(root,"assets"))
    os.makedirs(os.path.join(root,"licenses"),exist_ok=True)
    for f in sorted(os.listdir("vendor")):
        if f.endswith("LICENSE.txt") or f.endswith("LICENSES.txt"): shutil.copyfile("vendor/"+f,os.path.join(root,"licenses",f))
if CH=="proto":
    site("out/proto",NWEBHTML)
    sample="out/sample.mp4" if os.path.exists("out/sample.mp4") else "sample.mp4"
    if os.path.exists(sample):
        shutil.copyfile(sample,"out/proto/sample.mp4")
    else:
        print("  proto：未包含演示媒体样本")
    outs=["out/proto"]
elif OUTN:
    site("out/web-"+OUTN,NWEBHTML)
    outs=["out/web-"+OUTN]
else:
    site("out/web",NWEBHTML)
    if os.path.isdir("out/web-"+CH): shutil.rmtree("out/web-"+CH)
    shutil.copytree("out/web","out/web-"+CH)
    outs=["out/web","out/web-"+CH]
if not OUTN:
    shutil.copyfile("pwa/sw.js","out/sw.js")
    if os.path.isdir("out/assets"): shutil.rmtree("out/assets")
    shutil.copytree("vendor/md/assets","out/assets")   # 演示联调用的 out/nweb.html 也要能按需加载
for o in outs+[NV]: print(o, sorted(os.listdir(o)))
