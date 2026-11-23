#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp ../Packages/DigitaqShellKit/Sources/DigitaqShellKit/PushRules.swift "$work/ShellPushRules.swift"
xcrun --sdk macosx swiftc -module-cache-path "$work/modules" -parse-as-library \
    "$work/ShellPushRules.swift" NWEBApp/Push/PushRules.swift NWEBApp/Push/UploadReminderRules.swift scripts/upload-reminder-test.swift -o "$work/test"
"$work/test"
