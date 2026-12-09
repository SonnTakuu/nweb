#!/bin/sh
# T-332 声音模式自动检查（决定记录 D-0700；只跑模拟器 Debug 包，App 要已装好）：
#   先经桥把 App 里存的值设成「独占」并重启 App，然后：
#   1. 设置「视频」页里有「声音」开关（素材库 ui.segment，App 里才显示），一打开显示的就是 App 里存的「独占」；
#   2. 用这个开关（真点：开关 → 菜单里选一项）切到「同时播放」，App 内读回 AVAudioSession.categoryOptions 含 mixWithOthers；
#   3. 再切回「独占」，读回不含 mixWithOthers。读数来自 -NWEBDiag 1 每 5 秒写的 Documents/nweb-diag.json 的 audio 段。
# 用法：scripts/audio-mode-test.sh <UDID> [给 App 的启动参数…]
#   例（本机前端）：scripts/audio-mode-test.sh <UDID> -NWEBDevOrigin http://localhost:9051
# 结束时 App 里的值放回「同时播放」（默认值）。
# 退出码 0 = 各项都过；1 = 有一项不过（打印哪一项）；2 = 环境不对（没装 App、读不到诊断）。
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
U="$1"; [ -n "$U" ] || { echo "用法：$0 <UDID> [启动参数…]" >&2; exit 2; }; shift
ND="$(xcrun simctl get_app_container "$U" "$NWEB_BUNDLE_ID" data 2>/dev/null)/Documents"
[ -d "$ND" ] || { echo "环境：$NWEB_BUNDLE_ID 没装在 $U 上" >&2; exit 2; }
run() { # 页面脚本（从标准输入）→ 起 App
  xcrun simctl terminate "$U" "$NWEB_BUNDLE_ID" 2>/dev/null
  rm -f "$ND/nweb-diag.json"
  (umask 077; cat > "$ND/nweb-eval.js")
  xcrun simctl launch "$U" "$NWEB_BUNDLE_ID" -NWEBDiag 1 "$@" >/dev/null || { echo "环境：启动失败" >&2; exit 2; }
}
wait_mode() { # 等诊断里出现某个 audioMode（最多 30 秒）
  python3 - "$ND/nweb-diag.json" "$1" <<'EOF'
import json, sys, time
t0 = time.time()
while time.time() - t0 < 30:
    time.sleep(1)
    try:
        if json.load(open(sys.argv[1])).get("audio", {}).get("audioMode") == sys.argv[2]:
            time.sleep(2); sys.exit(0)
    except Exception:
        pass
sys.exit(2)
EOF
}
# 准备：存成「独占」
echo "NWEB_NATIVE_CALL('audio.mode.set',{mode:'exclusive'})" | run "$@"
wait_mode exclusive || { echo "环境：30 秒内没能经桥存成独占" >&2; xcrun simctl terminate "$U" "$NWEB_BUNDLE_ID" 2>/dev/null; exit 2; }
# 页面里的步骤：开设置「视频」页 → 记下开关在不在、显示什么 → 点开关选「同时播放」→ 12 秒后选「独占」→ 再 12 秒放回「同时播放」；每步把开关上显示的字写进标题
run "$@" <<'EOF'
(function(){var r={step:0};function mark(){document.title="AUDM "+JSON.stringify(r)}
function seg(){var g=(SXP.video&&SXP.video.g)||[],i=-1;g.forEach(function(x,j){if(x.t===t("video.set.audio"))i=j});return i<0?null:document.querySelector('#sx [data-segm="sx-video.'+i+'.0"]')}
function pick(j,tag){var b=seg();if(!b){r[tag]="no-toggle";mark();return}b.click();setTimeout(function(){var m=document.querySelector('#chm [data-sgi="'+j+'"]');if(m)m.click();else r[tag+"Menu"]="no-menu";
 setTimeout(function(){var b2=seg();r[tag]=b2?b2.textContent.trim():"gone";r.step++;mark()},600)},400)}
try{settingsPage(["video"])}catch(e){r.err=String(e)}
setTimeout(function(){r.toggle=!!seg();r.label0=seg()?seg().textContent.trim():"";mark();pick(0,"afterMix");setTimeout(function(){pick(1,"afterExcl")},12000);setTimeout(function(){pick(0,"reset")},24000)},2500)})();
EOF
# 逐次记下 audio 读数，直到 独占 → 同时播放 → 独占 都出现（最多 75 秒）
python3 - "$ND/nweb-diag.json" <<'EOF'
import json, sys, time
f = sys.argv[1]; seen = []; t0 = time.time(); last = None
while time.time() - t0 < 75:
    time.sleep(1)
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if d.get("time") == last:
        continue
    last = d.get("time"); a = d.get("audio", {}); title = (d.get("page") or {}).get("title", "")
    row = (a.get("audioMode"), a.get("options"), a.get("mixWithOthers"))
    if not seen or seen[-1][0] != row:
        seen.append((row, title)); print("读回", d.get("time"), "audioMode=%s categoryOptions=%s mixWithOthers=%s" % row, "| 页面", title)
    else:
        seen[-1] = (row, title)
    modes = [r[0][0] for r in seen]
    if "mix" in modes and "exclusive" in modes[modes.index("mix"):] and "afterExcl" in title:
        break
if not seen:
    print("环境：75 秒内没读到诊断（Documents/nweb-diag.json）"); sys.exit(2)
title = seen[-1][1]
try:
    page = json.loads(title.split("AUDM ", 1)[1])
except Exception:
    page = {}
rows = [r for r, _ in seen]
mix = [r for r in rows if r[0] == "mix"]
excl_after = [r for r in rows[rows.index(mix[0]):] if r[0] == "exclusive"] if mix else []
ok = True
def check(name, cond, detail):
    global ok
    print(("过  " if cond else "不过") + " " + name + "：" + detail); ok = ok and cond
check("设置「视频」页有声音开关", page.get("toggle") is True, "开关=%s" % page.get("toggle"))
# 开关一打开就要显示 App 里存的值（视频页的读取曾被推荐设置覆盖，开关一直显示「同时播放」）
check("开关初始显示 App 里存的「独占」", rows[0][0] == "exclusive" and page.get("label0") == "独占", "App 内=%s 开关显示=%r" % (rows[0][0], page.get("label0")))
check("切同时播放后含 mixWithOthers", bool(mix) and mix[0][2] is True, "读回 %s；开关显示 %r" % (mix[0] if mix else "没读到 mix", page.get("afterMix")))
check("切独占后不含 mixWithOthers", bool(excl_after) and excl_after[0][2] is False, "读回 %s；开关显示 %r" % (excl_after[0] if excl_after else "没读到切回的 exclusive", page.get("afterExcl")))
sys.exit(0 if ok else 1)
EOF
rc=$?
sleep 14   # 等页面把值放回「同时播放」
xcrun simctl terminate "$U" "$NWEB_BUNDLE_ID" 2>/dev/null
exit $rc
