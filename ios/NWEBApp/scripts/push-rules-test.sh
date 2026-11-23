#!/bin/sh
# 原生推送（PNA）规则的单元测试：通知内容解析、站内路径白名单、令牌打码、APNs 环境判断。
# 只在 Mac 上编译运行 PushRules.swift（纯 Foundation），不装 App、不碰模拟器。
set -eu
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
cp "$ROOT/../Packages/DigitaqShellKit/Sources/DigitaqShellKit/PushRules.swift" "$OUT/ShellPushRules.swift"
xcrun swiftc -parse-as-library "$OUT/ShellPushRules.swift" "$ROOT/NWEBApp/Push/PushRules.swift" "$ROOT/scripts/push-rules-test.swift" -o "$OUT/push-rules"
"$OUT/push-rules"
