#!/bin/sh
# T-475 后台处理器回归（不调模型）：自带播放器（mpv）起播样片 → 切到别的 App → 量 20 秒 App 进程的处理器时间。
# 判据：切走后 < 5 % 一核（修前：1080p60 28 %、4K HEVC 72 %；系统播放器 AVPlayer 约 1.4 %）；回到 App 后 mpv 处理器回到前台一半以上（画面接着出）。
# 第二项（BGCPU_HIDDEN=1，默认跑）：App 留在前台，inline 播放面被页面藏起来（player.rect hidden=true）：同样要 < 5 %（先显示时量一遍作对照）。
# 用法：scripts/bg-cpu-test.sh <模拟器 UDID> <bundle id> [engine=mpv|avplayer] [样片=h264|hevc4k|all]
# 额外启动参数：BGCPU_ARGS="-NWEBMpvVO sw"（老的软件出画路）；不设 = 默认显卡出画
# 前提：模拟器上已装好 Debug 模拟器包（scripts/build-sim.sh 或 air-sim build/install）。
# 样片用 ffmpeg 现生成（100 秒，不碰任何人的照片视频）；页面和样片由本机一个临时 http 服务给，外壳用 -NWEBDevOrigin 指过去。
# 模拟器里 mpv 是纯软件解码、AVPlayer 解码也算在 App 进程里，所以百分比只能相互比，不是真机绝对数。
# 退出码：0 全过；1 有一项没过；2 环境问题（没 ffmpeg／找不到进程）。
set -u
UDID="${1:?UDID}"; BID="${2:?bundle id}"; ENGINE="${3:-mpv}"; WHICH="${4:-all}"
LIMIT="${BGCPU_LIMIT:-5}"; SECS="${BGCPU_SECS:-20}"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
W="$(mktemp -d "${TMPDIR:-/tmp}/bgcpu.XXXXXX")"
PORT="${BGCPU_PORT:-$((19000 + $$ % 900))}"
cleanup() { [ -n "${SRV:-}" ] && kill "$SRV" 2>/dev/null; xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT
command -v ffmpeg >/dev/null || { echo "没有 ffmpeg" >&2; exit 2; }

ffmpeg -v error -y -f lavfi -i testsrc2=size=1920x1080:rate=60 -f lavfi -i sine=frequency=440 -t 100 \
  -c:v libx264 -pix_fmt yuv420p -preset veryfast -c:a aac -shortest "$W/h264.mp4" || exit 2
if [ "$WHICH" != h264 ]; then
  ffmpeg -v error -y -f lavfi -i testsrc2=size=3840x2160:rate=30 -f lavfi -i sine=frequency=440 -t 100 \
    -c:v libx265 -pix_fmt yuv420p10le -preset ultrafast -tag:v hvc1 -c:a aac -shortest "$W/hevc4k.mp4" || exit 2
fi
cat >"$W/t.html" <<'EOF'
<!doctype html><meta name=viewport content="width=device-width"><body style="background:#123;color:#fff;font:20px sans-serif">bgcpu
<script>
var q=new URLSearchParams(location.search);
var inl=q.get("h")!==null;
function post(t,p){window.webkit.messageHandlers.nweb.postMessage({type:t,id:t+Math.random(),payload:p})}
function go(){post("player.open",{id:"1",url:"/"+q.get("f")+".mp4",mode:inl?"inline":"full",autoplay:true,engine:q.get("e")||"mpv"});
  if(inl)setTimeout(function(){post("player.rect",{id:"1",x:10,y:100,w:360,h:203,hidden:q.get("h")==="1"})},800)}
setTimeout(go,1500);
</script>
EOF
python3 "$(dirname "$0")/range-server.py" "$W" "$PORT" & SRV=$!
sleep 1

app_pid() { xcrun simctl spawn "$UDID" launchctl list 2>/dev/null | awk -v b="UIKitApplication:$BID" 'index($3,b)==1 && $1 ~ /^[0-9]+$/ {print $1; exit}'; }
cpu_ms() { ps -o cputime= -p "$1" 2>/dev/null | awk -F'[:.]' '{n=NF; ms=$n*10; s=$(n-1); m=(n>=3)?$(n-2):0; h=(n>=4)?$(n-3):0; print ((h*60+m)*60+s)*1000+ms}'; }
# 20 秒内 App 进程占一个核的百分比
measure() { p="$1"; a=$(cpu_ms "$p"); sleep "$SECS"; b=$(cpu_ms "$p"); awk -v a="$a" -v b="$b" -v s="$SECS" 'BEGIN{printf "%.1f", (b-a)/(s*10)}'; }

fail=0
for f in $( [ "$WHICH" = all ] && echo "h264 hevc4k" || echo "$WHICH" ); do
  xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1
  xcrun simctl launch "$UDID" "$BID" -NWEBDevOrigin "http://127.0.0.1:$PORT" -NWEBPath "/t.html?f=$f&e=$ENGINE" -NWEBPlayerEngine "$ENGINE" ${BGCPU_ARGS:-} >/dev/null || exit 2
  sleep 12
  pid=$(app_pid); [ -n "$pid" ] || { echo "找不到 $BID 的进程" >&2; exit 2; }
  fg=$(measure "$pid")
  xcrun simctl launch "$UDID" com.apple.Preferences >/dev/null; sleep 4
  bg=$(measure "$pid")
  ok=PASS; awk -v v="$bg" -v l="$LIMIT" 'BEGIN{exit !(v<l)}' || { ok=FAIL; fail=1; }
  # 回到 App：mpv 的画面要接着出（处理器回到前台水平），不能留成只有声音
  xcrun simctl launch "$UDID" "$BID" >/dev/null; sleep 5
  back=$(measure "$pid")
  if [ "$ENGINE" = mpv ]; then awk -v v="$back" -v f="$fg" 'BEGIN{exit !(v>f*0.5)}' || { ok=FAIL; fail=1; }; fi
  echo "bgcpu engine=$ENGINE sample=$f foreground=${fg}% background=${bg}% back=${back}% limit=<${LIMIT}% $ok"

  if [ "$ENGINE" = mpv ] && [ "${BGCPU_HIDDEN:-1}" = 1 ]; then
    # 前台、inline 播放面显示 vs 被页面藏起来
    xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1
    xcrun simctl launch "$UDID" "$BID" -NWEBDevOrigin "http://127.0.0.1:$PORT" -NWEBPath "/t.html?f=$f&e=$ENGINE&h=0" -NWEBPlayerEngine "$ENGINE" ${BGCPU_ARGS:-} >/dev/null || exit 2
    sleep 12; pid=$(app_pid); shown=$(measure "$pid")
    xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1
    xcrun simctl launch "$UDID" "$BID" -NWEBDevOrigin "http://127.0.0.1:$PORT" -NWEBPath "/t.html?f=$f&e=$ENGINE&h=1" -NWEBPlayerEngine "$ENGINE" ${BGCPU_ARGS:-} >/dev/null || exit 2
    sleep 12; pid=$(app_pid); hid=$(measure "$pid")
    ok=PASS; awk -v v="$hid" -v l="$LIMIT" 'BEGIN{exit !(v<l)}' || { ok=FAIL; fail=1; }
    echo "bgcpu-hidden engine=$ENGINE sample=$f inline-shown=${shown}% inline-hidden=${hid}% limit=<${LIMIT}% $ok"
  fi
done
exit $fail
