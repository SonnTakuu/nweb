#!/usr/bin/env bash
# 套图离线验证用的本机测试后端（只给模拟器用；不碰任何通道、不用任何真实账号）。
# 起：Emby 替身（kit 的 live-emby.mjs，假照片是纯色 PNG）＋ NWEB 后端（临时库、临时数据目录）＋ 前面一层小转发器（可以把图片拖慢）。
# 然后建一个测试管理员、接上替身的照片库。管理员密码每次现生成，只写进 $DIR/owner-pass（0600），不进命令行、不进日志；
# 登录脚本（offline-sim-test.sh）从这个文件读。替身 Emby 的账号是替身里写死的假值，只存在于这个临时实例。
# 用法：scripts/offline-testserver.sh            前台运行，Ctrl+C 结束并清理
#   NWEB_KIT=<前端目录，默认 kit-staging/src/kit>  NWEB_BACKEND=<后端快照，默认 src/nweb-backend/app-070>
#   NWEB_OFFTEST_PORT=9051（App 连这个）  NWEB_OFFTEST_DIR=<状态目录，默认 /tmp/nweb-offtest>：里面的 slow 文件写毫秒数 = 每张图片拖多久
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
STAGE="$(cd "$HERE/../../.." && pwd)"
KIT="${NWEB_KIT:-$STAGE/src/kit}"
BE="${NWEB_BACKEND:-$STAGE/src/nweb-backend/app-070}"
PORT="${NWEB_OFFTEST_PORT:-9051}"; UPPORT=$((PORT + 2))
DIR="${NWEB_OFFTEST_DIR:-/tmp/nweb-offtest}"
rm -rf "$DIR"; mkdir -p "$DIR/files"; echo 0 > "$DIR/slow"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; }
trap cleanup EXIT INT TERM
[ -f "$KIT/out/web/index.html" ] || { echo "先在 $KIT 里构建前端（bash work/rebuild.sh）"; exit 1; }

export NWEB_PORT="$UPPORT" NWEB_PUBLIC_ORIGIN="http://localhost:$PORT" NWEB_DB_PATH="$DIR/nweb.db" NWEB_DATA_DIR="$DIR/files"
export NWEB_WEB_DIR="$KIT/out/web" NWEB_TRUST_PROXY=off NWEB_ALLOW_DELETE=off NWEB_POST_VISIBILITY=workspace NWEB_DEFAULT_LANG=zh NWEB_READ_STATE=emby
export NWEB_ASSISTANT_BRIDGE=off NWEB_GEO_PROVIDER=off NWEB_OUTBOUND_HTTP=on NWEB_BACKEND="$BE" NWEB_TEST_BIG="${NWEB_TEST_BIG:-2000}"
export NWEB_SECRET_KEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')"   # 现生成，不落盘、不打印

node "$KIT/live-emby.mjs" "$DIR/emby-url" >"$DIR/emby.log" 2>&1 & PIDS+=($!)
node "$BE/src/server.mjs" >"$DIR/server.log" 2>&1 & PIDS+=($!)
python3 "$HERE/offline-proxy.py" "$PORT" "http://127.0.0.1:$UPPORT" "$DIR/slow" >"$DIR/proxy.log" 2>&1 & PIDS+=($!)
for i in $(seq 1 100); do curl -sf "http://localhost:$PORT/api/health" >/dev/null && break; sleep 0.1; done
curl -sf "http://localhost:$PORT/api/health" >/dev/null || { echo "后端没起来："; tail -20 "$DIR/server.log"; exit 1; }
for i in $(seq 1 50); do [ -s "$DIR/emby-url" ] && break; sleep 0.1; done
EMBY="$(cat "$DIR/emby-url" 2>/dev/null || true)"
[ -n "$EMBY" ] || { echo "Emby 替身没起来（本机需要一个非回环 IPv4）："; tail -5 "$DIR/emby.log"; exit 1; }

J="$DIR/admin.cookies"
api() { local a=(-s -o "$DIR/last.json" -w '%{http_code}' -b "$J" -c "$J" -X "$1" "http://localhost:$PORT$2" -H 'content-type: application/json' -H 'accept: application/json'); if [ $# -ge 3 ]; then printf '%s' "$3" | curl "${a[@]}" --data-binary @-; else curl "${a[@]}"; fi; }   # 请求体走标准输入，不进命令行
( umask 077; openssl rand -hex 12 > "$DIR/owner-pass" ); OWNPW="$(cat "$DIR/owner-pass")"
R1="$(api POST /api/setup "{\"username\":\"owner\",\"displayName\":\"Test Owner\",\"password\":\"$OWNPW\",\"lang\":\"zh\"}")"
R2="$(api PUT /api/admin/media/emby "{\"url\":\"$EMBY\",\"username\":\"embyadmin\",\"password\":\"emby-admin-live-pw\"}")"
R3="$(api PUT /api/admin/media/photos '{"libraryId":"lib-photos"}')"
R4="$(api PUT /api/emby/binding '{"username":"owner-emby","password":"emby-owner-live-pw"}')"
R5="$(api GET /api/sets)"
echo "setup $R1 · emby $R2 · photos $R3 · binding $R4 · shelf $R5"
rm -f "$J"
echo "测试后端：http://localhost:$PORT （状态目录 ${DIR}；echo 800 > ${DIR}/slow 把每张图片拖慢 800 毫秒）"
echo ready > "$DIR/ready"
wait
