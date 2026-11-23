#!/bin/sh
# Usage: scripts/check-brands.sh
# Static check of every brands/<brand>/brand.xcconfig and its icon sets; no build.
#  - all required keys present; bundle id / URL scheme unique across brands
#  - hosts have no scheme (no "://"); at least one channel host
#  - an icon set <NWEB_ICON_PREFIX>-<channel>.appiconset exists for every channel the brand has
#  - icon 1024x1024, PNG, no alpha
#  - Swift sources contain none of the brands' hosts or bundle ids as literals
cd "$(dirname "$0")/.."
KEYS="NWEB_BRAND NWEB_BUNDLE_ID NWEB_PRODUCT_NAME NWEB_USAGE_NAME NWEB_ICON_PREFIX NWEB_HAS_URL_SCHEME NWEB_URL_SCHEME NWEB_HOST_RELEASE NWEB_HOST_CANARY NWEB_HOST_DEV NWEB_HOST_PROTO NWEB_DISPLAY_NAME_CANARY NWEB_DISPLAY_NAME_DEV NWEB_DISPLAY_NAME_PROTO NWEB_DISPLAY_NAME_RELEASE"
FAIL=0
bad() { echo "  FAIL: $*"; FAIL=1; }
val() { sed -n "s/^$1[[:space:]]*=[[:space:]]*\(.*\)$/\1/p" "$2" | tail -1 | sed 's/[[:space:]]*$//'; }
IDS=""; SCHEMES=""; LITS=""
for BF in brands/*/brand.xcconfig; do
  B=$(basename "$(dirname "$BF")")
  echo "brand $B"
  for k in $KEYS; do grep -q "^$k[[:space:]]*=" "$BF" || bad "$k missing"; done
  [ "$(val NWEB_BRAND "$BF")" = "$B" ] || bad "NWEB_BRAND must equal folder name"
  ID=$(val NWEB_BUNDLE_ID "$BF"); IDS="$IDS
$ID"; LITS="$LITS $ID"
  if [ "$(val NWEB_HAS_URL_SCHEME "$BF")" = 1 ]; then
    S=$(val NWEB_URL_SCHEME "$BF"); [ -n "$S" ] || bad "NWEB_HAS_URL_SCHEME=1 but NWEB_URL_SCHEME empty"; SCHEMES="$SCHEMES
$S"
  fi
  PREFIX=$(val NWEB_ICON_PREFIX "$BF"); N=0
  for ch in canary dev proto release; do
    UP=$(echo $ch | tr '[:lower:]' '[:upper:]'); H=$(val NWEB_HOST_$UP "$BF")
    [ -z "$H" ] && continue
    N=$((N+1)); LITS="$LITS $H"
    case "$H" in *://*|*/*) bad "NWEB_HOST_$UP must be a bare host: $H";; esac
    [ -n "$(val NWEB_DISPLAY_NAME_$UP "$BF")" ] || bad "NWEB_DISPLAY_NAME_$UP empty"
    SET=$(find NWEBApp -type d -name "$PREFIX-$ch.appiconset" | head -1)
    if [ -z "$SET" ]; then bad "icon set $PREFIX-$ch.appiconset not found"; continue; fi
    # The default-appearance image = the Contents.json entry without "appearances"
    # (dark variants are transparent by Apple's rule, so they must not be checked for alpha).
    PNG=""; i=0
    while F=$(plutil -extract images.$i.filename raw "$SET/Contents.json" 2>/dev/null); do
      if ! plutil -extract images.$i.appearances xml1 -o - "$SET/Contents.json" >/dev/null 2>&1; then
        PNG="$SET/$F"; break
      fi
      i=$((i+1))
    done
    if [ -z "$PNG" ] || [ ! -f "$PNG" ]; then bad "$SET has no default-appearance png"; continue; fi
    for X in "$SET"/*.png; do
      XW=$(sips -g pixelWidth "$X" | awk '/pixelWidth/{print $2}'); [ "$XW" = 1024 ] || bad "$X is ${XW}px wide, need 1024"
    done
    W=$(sips -g pixelWidth "$PNG" | awk '/pixelWidth/{print $2}'); A=$(sips -g hasAlpha "$PNG" | awk '/hasAlpha/{print $2}')
    [ "$W" = 1024 ] || bad "$PNG is ${W}px wide, need 1024"
    [ "$A" = no ] || bad "$PNG has alpha"
    echo "  $ch: $H  icon $SET"
  done
  [ $N -gt 0 ] || bad "no channel host at all"
  [ $N -le 3 ] || echo "  NOTE: more than 3 channel hosts; WKAppBoundDomains in Info.plist has 3 host slots, add a slot"
done
D=$(echo "$IDS" | sed '/^$/d' | sort | uniq -d); [ -z "$D" ] || bad "duplicate bundle id: $D"
D=$(echo "$SCHEMES" | sed '/^$/d' | sort | uniq -d); [ -z "$D" ] || bad "duplicate URL scheme: $D"
echo "literal scan (Swift sources)"
for L in $LITS; do
  if grep -rnF --include='*.swift' "$L" NWEBApp NWEBBackupUpload Extensions >/dev/null 2>&1; then
    bad "literal $L in:"; grep -rnF --include='*.swift' "$L" NWEBApp NWEBBackupUpload Extensions | sed 's/^/    /'
  fi
done
[ $FAIL = 0 ] && echo "OK" || { echo "check-brands: FAILED"; exit 1; }
