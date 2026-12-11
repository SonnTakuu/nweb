#!/bin/sh
# Usage: scripts/build.sh <brand> <channel> [sim|device] [Debug|Release]
#   brand   = a folder under brands/ (nweb, ...)
#   channel = canary | dev | proto | release  (must have a host in that brand's brand.xcconfig)
#   sim     (default) simulator build, signing off — safe, touches no account or device
#   device  real-device build, signed with DEVELOPMENT_TEAM from Config/Local.xcconfig (see Local.xcconfig.example)
#           (uses -allowProvisioningUpdates so Xcode may register a new App ID under that team;
#            the owner normally does this from Xcode instead, see BRANDS-OWNER-STEPS.md)
# Output: NWEB_DD_ROOT/<brand>-<channel>-<sim|device>/Build/Products/...
# Offline web bundle source: NWEB_WEB_SRC (default: scripts/copy-web.sh's own default)
# Private overlay: export NWEB_PRIVATE_DIR=<private dir> to copy the real team, brand files and icons in first (scripts/private-overlay.sh)
# Simulator destination: NWEB_SIM_UDID=<udid> builds for that one simulator (default: generic simulator)
set -e
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
SAFE_ROOT="$(python3 "$SCRIPT_DIR/check-build-root.py" "${1}-${2}-${3:-sim}")"
sh "$(dirname "$0")/kit-native.sh" >/dev/null   # 共用原生包取到 ios/.kit-native（按 ios/KIT_NATIVE_PIN）
sh "$(dirname "$0")/private-overlay.sh"   # copies private team/brand/icons when NWEB_PRIVATE_DIR is set
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
BRAND="$1"; CH="$2"; KIND="${3:-sim}"; CONF="${4:-Debug}"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
BF="$ROOT/brands/$BRAND/brand.xcconfig"
if [ -z "$BRAND" ] || [ -z "$CH" ]; then echo "usage: scripts/build.sh <brand> <channel> [sim|device] [Debug|Release]"; exit 2; fi
if [ ! -f "$BF" ]; then echo "no such brand: $BRAND (brands/$BRAND/brand.xcconfig missing)"; exit 2; fi
case "$CH" in canary|dev|proto|release) ;; *) echo "channel must be canary / dev / proto / release"; exit 2;; esac
UP=$(echo "$CH" | tr '[:lower:]' '[:upper:]')
HOST=$(sed -n "s/^NWEB_HOST_${UP}[[:space:]]*=[[:space:]]*\([^[:space:]]*\).*/\1/p" "$BF" | tail -1)
if [ -z "$HOST" ]; then echo "brand $BRAND has no $CH channel (NWEB_HOST_${UP} is empty)"; exit 2; fi

DD="$SAFE_ROOT/$BRAND-$CH-$KIND"
mkdir -p "$DD"
GEN="$DD/brand-channel.xcconfig"
# Highest-priority settings for this build: the brand file plus the channel.
{ echo "#include \"$BF\""; echo "NWEB_DEFAULT_CHANNEL = $CH"; } > "$GEN"

set -- -project NWEBApp.xcodeproj -scheme NWEBApp -configuration "$CONF" -derivedDataPath "$DD" -xcconfig "$GEN"
[ -n "$NWEB_WEB_SRC" ] && set -- "$@" NWEB_WEB_SRC="$NWEB_WEB_SRC"
case "$KIND" in
  sim)    DEST='generic/platform=iOS Simulator'; [ -n "$NWEB_SIM_UDID" ] && DEST="platform=iOS Simulator,id=$NWEB_SIM_UDID"
          set -- "$@" -sdk iphonesimulator -destination "$DEST" CODE_SIGNING_ALLOWED=NO ;;
  device) set -- "$@" -sdk iphoneos -destination 'generic/platform=iOS' -allowProvisioningUpdates ;;
  *) echo "kind must be sim or device"; exit 2 ;;
esac
LOG="$DD/build.log"
echo "building brand=$BRAND channel=$CH kind=$KIND config=$CONF -> $DD"
if ! xcodebuild "$@" build > "$LOG" 2>&1; then
  grep -E 'error:|\*\* BUILD' "$LOG" | tail -20; echo "FAILED (full log: $LOG)"; exit 1
fi
grep -E '\*\* BUILD' "$LOG" | tail -1
PLAT=iphonesimulator; [ "$KIND" = device ] && PLAT=iphoneos
APP=$(ls -d "$DD/Build/Products/$CONF-$PLAT/"*.app | head -1)
P="$APP/Info.plist"
r() { /usr/libexec/PlistBuddy -c "Print :$1" "$P" 2>/dev/null | tr '\n' ' ' | sed 's/  */ /g'; }
echo "app:          $APP"
echo "bundle id:    $(r CFBundleIdentifier)"
echo "display name: $(r CFBundleDisplayName)"
echo "bundle name:  $(r CFBundleName)"
echo "icon:         $(r CFBundleIcons:CFBundlePrimaryIcon:CFBundleIconName)"
echo "channel:      $(r NWEBDefaultChannel)"
echo "url schemes:  $(r CFBundleURLTypes:0:CFBundleURLSchemes)"
echo "bound domains:$(r WKAppBoundDomains)"
if plutil -convert xml1 -o - "$P" | grep -q '\$('; then echo "ERROR: unresolved \$(...) left in Info.plist"; exit 1; fi
