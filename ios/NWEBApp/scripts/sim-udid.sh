#!/bin/sh
# Prints the UDID of the simulator with this exact name (default: $NWEB_SIM_NAME or "iPhone 17 Pro").
# Usage: scripts/sim-udid.sh ["iPhone 17 Pro"]
NAME="${1:-${NWEB_SIM_NAME:-iPhone 17 Pro}}"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
UDID=$(xcrun simctl list devices available | grep -F "    $NAME (" | head -1 | sed -E 's/.*\(([0-9A-Fa-f-]{36})\).*/\1/')
[ -n "$UDID" ] || { echo "no simulator named: $NAME" >&2; exit 1; }
echo "$UDID"
