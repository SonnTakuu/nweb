#!/bin/sh
# 把素材库共用原生包（swift/，DigitaqNativeKit＋DigitaqChatKit）按 ios/KIT_NATIVE_PIN 的标签取到 ios/.kit-native/swift（不进 Git）。
# 工程里的本地包引用指向这里。升版＝改 KIT_NATIVE_PIN 再跑一次。素材库位置：$DIGITAQ_KIT_HOME，默认 ~/DigitaqAgent/digitaq-kit。
# 用法：scripts/kit-native.sh [verify]   verify＝只读回钉版与已取出的版本是否一致（不一致退出 1）。
set -e
IOS="$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd -P)"
PIN="$(tr -d ' \n' < "$IOS/KIT_NATIVE_PIN")"
KIT="${DIGITAQ_KIT_HOME:-$HOME/DigitaqAgent/digitaq-kit}"
DEST="$IOS/.kit-native"
COMMIT="$(git -C "$KIT" rev-parse --verify -q "$PIN^{commit}")" || { echo "素材库 $KIT 里没有标签 $PIN" >&2; exit 2; }
if [ "$1" = verify ]; then
  if [ "$(cat "$DEST/COMMIT" 2>/dev/null)" = "$COMMIT" ]; then echo "KIT_NATIVE_PIN $PIN $COMMIT：已取出，一致"; exit 0; fi
  echo "KIT_NATIVE_PIN $PIN 与已取出的 $(cat "$DEST/COMMIT" 2>/dev/null) 不一致" >&2; exit 1
fi
if [ "$(cat "$DEST/COMMIT" 2>/dev/null)" != "$COMMIT" ]; then
  rm -r "$DEST" 2>/dev/null || true
  mkdir -p "$DEST"
  git -C "$KIT" archive "$COMMIT" swift | tar -x -C "$DEST"
  echo "$COMMIT" > "$DEST/COMMIT"
fi
echo "共用原生包 $PIN ($COMMIT) → $DEST/swift"
