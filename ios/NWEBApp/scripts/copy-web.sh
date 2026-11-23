#!/bin/sh
# 构建时把 canary 通道当前的前端构建拷进 App 包的 web/（离线兜底用）。
# 来源只有一处：kit-staging/channels/nweb/canary/app/web/ —— 不在工程里维护第二份。
set -e
SRC="${NWEB_WEB_SRC:-${SRCROOT}/../../channels/nweb/canary/app/web}"
DST="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/web"
if [ ! -f "$SRC/index.html" ]; then
  echo "warning: NWEB 前端构建不在 $SRC ，本次构建不带离线兜底"
  exit 0
fi
mkdir -p "$DST"
# nview/ 是多设备预览外壳，App 里用不到；sample.mp4 之类的演示媒体也不带。
rsync -a --delete --exclude 'nview/' --exclude '*.mp4' --exclude '.DS_Store' "$SRC/" "$DST/"
echo "NWEB 前端已拷入：$(du -sh "$DST" | cut -f1)"
