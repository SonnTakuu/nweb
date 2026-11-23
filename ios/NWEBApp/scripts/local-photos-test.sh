#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swiftc -module-cache-path "$work/cache" NWEBApp/Backup/BackupLedger.swift NWEBApp/Photos/LocalPhotoMonths.swift scripts/local-photos-test.swift -o "$work/test"
"$work/test"
