#!/bin/sh
# T-113 后台任务实时活动的规则测试：在 macOS 上编译产品源码 VideoPublishAttributes.swift 的规则部分＋测试，直接运行。
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
D="$(mktemp -d "${TMPDIR:-/tmp}/job-activity-rules-test.XXXXXX")"
trap 'rm -rf "$D"' EXIT
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cp "$HERE/job-activity-rules-test.swift" "$D/main.swift"
xcrun swiftc -D NWEB_RULES_TEST -o "$D/t" "$HERE/../NWEBApp/VideoPublish/VideoPublishAttributes.swift" "$D/main.swift"
"$D/t"
