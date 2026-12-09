#!/bin/sh
# 套图离线的模拟器验证（只面向模拟器；配合 scripts/offline-testserver.sh 起的本机测试后端）。
# 用法：scripts/offline-sim-test.sh [命令] [模拟器 UDID，默认 iPhone 17 Pro]
#   （不带命令）构建 proto 版 → 在构建产物的 Info.plist 里加一条 localhost（只改产物，不改工程）→ 安装 → 用测试账号登录 → 打开刷图
#   launch    只重新启动（已登录过），打开刷图
#   refresh   重新启动，并在 6 秒后跑一次「后台刷新」那段代码（不经过网页）
#   diag      打印诊断数据里的 offline 一节和最近的日志
# 测试账号是 offline-testserver.sh 在临时实例里建的一次性账号，不是任何真实账号。
# 登录脚本（含密码）不走启动参数：写进 App 数据容器 Documents/nweb-eval.js（0600），App 启动后读出执行并删掉。密码来自 $NWEB_OFFTEST_DIR/owner-pass（0600）。
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CMD="${1:-install}"; U="${2:-$("$(dirname "$0")/sim-udid.sh")}"
PORT="${NWEB_OFFTEST_PORT:-9051}"; ORIGIN="http://localhost:$PORT"; PWF="${NWEB_OFFTEST_DIR:-/tmp/nweb-offtest}/owner-pass"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
start() { xcrun simctl terminate "$U" $NWEB_BUNDLE_ID 2>/dev/null || true; xcrun simctl launch "$U" $NWEB_BUNDLE_ID -NWEBDevOrigin "$ORIGIN" -NWEBDiag 1 "$@"; }
case "$CMD" in
  install|app-path)
    "$HERE/scripts/build-sim.sh" proto "$U"
    SAFE_ROOT="$(python3 "$HERE/scripts/check-build-root.py" sim-proto)"
    APP="$SAFE_ROOT/sim-proto/Build/Products/Debug-iphonesimulator/NWEBApp.app"
    [ -f "$APP/Info.plist" ] || { echo "找不到构建产物：$APP" >&2; exit 1; }
    if [ "$CMD" = app-path ]; then printf '%s\n' "$APP"; exit 0; fi
    /usr/libexec/PlistBuddy -c 'Print :WKAppBoundDomains' "$APP/Info.plist" | grep -q localhost || /usr/libexec/PlistBuddy -c 'Add :WKAppBoundDomains: string localhost' "$APP/Info.plist"
    xcrun simctl terminate "$U" $NWEB_BUNDLE_ID 2>/dev/null || true
    xcrun simctl install "$U" "$APP"
    [ -r "$PWF" ] || { echo "找不到 $PWF：先起 offline-testserver.sh"; exit 1; }
    D="$(xcrun simctl get_app_container "$U" $NWEB_BUNDLE_ID data)"; mkdir -p "$D/Documents"; (umask 077; : > "$D/Documents/nweb-eval.js")
    printf '%s' "if(!sessionStorage.getItem('offt')){sessionStorage.setItem('offt','1');fetch('/api/auth/signin',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:'owner',password:'$(cat "$PWF")'})}).then(function(){location.replace('/photos/swipe')})}" > "$D/Documents/nweb-eval.js"
    start ;;
  launch) start -NWEBPath /photos/swipe ;;
  refresh) start -NWEBPath /photos/swipe -NWEBOfflineRefresh 1 ;;
  diag)
    D="$(xcrun simctl get_app_container "$U" $NWEB_BUNDLE_ID data)"
    python3 -c "
import json,sys
d=json.load(open(sys.argv[1]+'/Documents/nweb-diag.json')); o=d.get('offline',{}); o.pop('log',None)
print(json.dumps(o,ensure_ascii=False,indent=1)); print('page:',(d.get('page') or {}).get('href'))" "$D"
    echo '--- 日志'; tail -${3:-25} "$D/Documents/nweb-offline.log" ;;
  *) echo "命令只能是 install / app-path / launch / refresh / diag"; exit 2 ;;
esac
