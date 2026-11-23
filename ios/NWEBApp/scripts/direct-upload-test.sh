#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
WORK="${HERMES_KANBAN_WORKSPACE:-${TMPDIR:?}}"
BIN="$WORK/direct-upload-test"
trap 'rm -f "$BIN" "$BIN-unit"' EXIT
xcrun swiftc -swift-version 5 NWEBApp/Backup/BackupUpload.swift scripts/backup-upload-unit-test.swift -o "$BIN-unit"
"$BIN-unit"
xcrun swiftc -swift-version 5 -D UPLOAD_ROUTE_TESTING NWEBApp/UploadRoute.swift NWEBApp/Backup/BackupUpload.swift scripts/direct-upload-test.swift -o "$BIN"
python3 scripts/direct-upload-fake.py "$BIN"
