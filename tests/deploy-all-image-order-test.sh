#!/usr/bin/env bash
# 演练（t_4f5d160f）：假 DXP（ssh 替身，镜像和容器状态记在文件里），不连真机。
# 1) 镜像缺失：在停容器之前退出，没有 stop 记录；2) 连发两个 DXP 实例（同一个 -amd64 临时标签）：第二个找得到镜像，整趟末尾才去掉临时标签。
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:?}/deploy-order.XXXXXXXX"); trap 'rm -rf "$tmp"' EXIT
export DEPLOY_INSTANCES=$tmp/instances.json DEPLOY_DIST=$tmp EXPECT_COMMIT=testcommit DEPLOY_BACKUP_ROOT=$tmp/bk
mk() { printf '{"name":"%s","host":"dxp","stage":2,"service":"nweb","url":"http://%s.invalid","compose_dir":"/f/%s","compose_file":"compose.yaml","compose_project":"%s","env_files":[".env"],"also_backup":[],"data":{"type":"bind","path":"/f/d"}}' "$1" "$1" "$1" "$1"; }
echo "{\"instances\":[$(mk tydd-dev),$(mk tydd-prod)]}" > "$DEPLOY_INSTANCES"
source "$root/tools/versioning/deploy-all.sh"
imgs=$tmp/images; log=$tmp/log
ssh() {
  local a="$*"; [[ $a == *'tee '* ]] && { cat >/dev/null; return 0; }; cat >/dev/null 2>&1 </dev/null
  case $a in
    *'docker image inspect'*) grep -qxF "${a##*inspect }" "$imgs" ;;
    *'docker tag'*) set -- ${a##*docker tag }; grep -qxF "$1" "$imgs" && echo "$2" >> "$imgs" ;;
    *'docker image rmi'*|*'docker rmi'*) n=${a##*rmi }; n=${n%% *}; grep -vxF "$n" "$imgs" > "$imgs.n"; mv "$imgs.n" "$imgs" ;;
    *' stop '*) echo "STOP ${a}" >> "$log" ;;
    *'grep -q'*) return 0 ;;
    *'cat '*) printf 'NWEB_IMAGE=nweb-oss:old\n' ;;
  esac
}
verify() { return 0; }; origin() { return 0; }; series_gate() { return 0; }; shasum() { return 0; }; smoke() { return 0; }
# 1) 缺镜像
: > "$imgs"; : > "$log"
out=$(deploy 1.2.3 2 2>&1 </dev/null); st=$?; printf '%s\n' "$out"
[[ $st != 0 && ! -s $log && $out == *'核要换上的镜像'* ]] && echo "PASS 1: 镜像缺失，退出码 ${st}，没有停任何容器" || { echo "FAIL 1 (status $st, log: $(cat $log))"; exit 1; }
# 2) 有镜像，连发两个
echo 'nweb-oss:1.2.3-amd64' > "$imgs"; : > "$log"
out=$(deploy 1.2.3 2 2>&1 </dev/null); st=$?; printf '%s\n' "$out"
[[ $st == 0 && $out == *'✓ tydd-dev 已是'* && $out == *'✓ tydd-prod 已是'* ]] && echo "PASS 2: 两步都发成功" || { echo "FAIL 2 (status $st)"; exit 1; }
grep -qxF 'nweb-oss:1.2.3-amd64' "$imgs" && { echo "FAIL: 临时标签没在整趟末尾去掉"; exit 1; }
echo "PASS 3: 整趟结束后临时标签已去，目标标签在：$(cat $imgs | tr '\n' ' ')"
