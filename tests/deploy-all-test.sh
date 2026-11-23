#!/usr/bin/env bash
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:?}/deploy-all-test.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
export DEPLOY_INSTANCES=$tmp/instances.json DEPLOY_DIST=$tmp EXPECT_COMMIT=testcommit
printf 'fake image' > "$tmp/nweb-oss-1.2.3-amd64.tar"
cat > "$DEPLOY_INSTANCES" <<'JSON'
{"instances":[
  {"name":"fake-one","host":"dxp","stage":2,"service":"nweb","url":"http://fake-one.invalid","compose_dir":"/fake/one","compose_file":"compose.yaml","compose_project":"one","env_files":[".env"],"also_backup":[],"data":{"type":"bind","path":"/fake/data"}},
  {"name":"fake-two","host":"dxp","stage":2,"service":"nweb","url":"http://fake-two.invalid","compose_dir":"/fake/two","compose_file":"compose.yaml","compose_project":"two","env_files":[".env"],"also_backup":[],"data":{"type":"bind","path":"/fake/data"}}
]}
JSON
source "$root/deploy-all"
# Never invoke real ssh, curl, Docker or a real instance.
ssh() {
  local args="$*"
  if [[ ${1:-} == -n ]]; then shift
  elif [[ $args == *'tee '* ]]; then cat >> "$tmp/writes"
  elif [[ $args == *'docker load'* ]]; then cat >> "$tmp/loads"
  else cat >/dev/null; fi
  case "$args" in
    *'grep -q'*) return 0 ;;
    *'cat '*) printf 'NWEB_IMAGE=nweb-oss:old\n' ;;
  esac
}
verify() { return 0; }
shasum() { return 0; }
output=$(deploy 1.2.3 2 </dev/null 2>&1); status=$?
printf '%s\n' "$output"
if [[ $status != 0 || $output != *'✓ fake-one 已是'* || $output != *'✓ fake-two 已是'* ]]; then
  printf 'FAIL: both fake DXP instances must finish (status %s)\n' "$status" >&2
  exit 1
fi
printf 'PASS: both fake DXP instances finished\n'
[[ $(grep -c '^NWEB_IMAGE=nweb-oss:1.2.3$' "$tmp/writes") == 2 ]] || { echo 'FAIL: image update stdin lost' >&2; exit 1; }
[[ $(cat "$tmp/loads") == 'fake imagefake image' ]] || { echo 'FAIL: image load stdin lost' >&2; exit 1; }
printf 'PASS: image update and load received stdin\n'

# HOLD entries are intentionally skipped and must not count as incomplete.
command jq '.instances[1].hold="maintenance"' "$DEPLOY_INSTANCES" > "$tmp/held.json"
INST=$tmp/held.json
output=$(deploy 1.2.3 2 </dev/null 2>&1); status=$?
if [[ $status != 0 || $output != *'✓ fake-one 已是'* || $output != *'跳过 fake-two：HOLD'* ]]; then
  printf 'FAIL: HOLD handling (status %s)\n%s\n' "$status" "$output" >&2
  exit 1
fi
INST=$DEPLOY_INSTANCES
printf 'PASS: held instance excluded from count\n'

# Simulate a truncated producer, independently of the expected-count query.
jq() {
  if [[ ${1:-} == -c && ${2:-} == --argjson ]]; then
    command jq "$@" | sed -n '1p'
  else
    command jq "$@"
  fi
}
output=$(deploy 1.2.3 2 </dev/null 2>&1); status=$?
printf '%s\n' "$output"
if [[ $status == 0 || $output != *'【红】'* || $output != *'应处理 2 个，实际完成 1 个'* ]]; then
  echo 'FAIL: incomplete stage must report an error and return nonzero' >&2
  exit 1
fi
printf 'PASS: incomplete stage is reported and fails\n'
