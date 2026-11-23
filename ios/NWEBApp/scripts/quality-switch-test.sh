#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d "${TMPDIR:?}/quality-switch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
xcrun swiftc -swift-version 5 -parse-as-library NWEBApp/Player/QualitySwitch.swift scripts/quality-switch-test.swift -o "$tmp/test"
"$tmp/test"
