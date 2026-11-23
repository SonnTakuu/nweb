#!/usr/bin/env bash
# 交回前的基础显示检查。退出码 0 才算过（0 无错误；1 有错误；2 有状态没走到）。
# 用法：tools/visual-check/run.sh <a|b|canary|http(s)://地址> [输出目录] [额外参数…，如 --jobs 6 --state 'chat*']
#   a / b   = 验收 A / B（本机 127.0.0.1:18090 / 18091）；canary = VC_CANARY_URL（只读，不会改数据）
#   账号条目名由 VC_CRED_A / VC_CRED_B / VC_CRED_CANARY 给（或 VC_CRED_NAME 统一覆盖）。
# 工具本体用 Developer 仓库那份，不复制；账号运行时取、写 0600 临时文件、退出即删，不进日志。
# 本机设置写在 tools/visual-check/local.env（已被 git 忽略，见 local.env.example），也可直接用环境变量：
#   VC_TOOL（工具目录）VC_PYTHON（带 playwright 的 python）VC_VAULT_DIR（保险库辅助目录）VC_CHROMIUM（浏览器可执行文件）
#   VC_CANARY_URL  VC_CRED_A  VC_CRED_B  VC_CRED_CANARY  VC_CRED_NAME
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[[ -f $here/local.env ]] && { set -a; . "$here/local.env"; set +a; }
tool=${VC_TOOL:?未设置 VC_TOOL（见 tools/visual-check/local.env.example）}
py=${VC_PYTHON:?未设置 VC_PYTHON}
vault=${VC_VAULT_DIR:?未设置 VC_VAULT_DIR}
target=${1:-}; [[ -n $target ]] || { sed -n 2,6p "$0" >&2; exit 2; }; shift
case $target in
  a)      url=http://127.0.0.1:18090; cred=${VC_CRED_NAME:-${VC_CRED_A:?未设置 VC_CRED_A}} ;;
  b)      url=http://127.0.0.1:18091; cred=${VC_CRED_NAME:-${VC_CRED_B:?未设置 VC_CRED_B}} ;;
  canary) url=${VC_CANARY_URL:?未设置 VC_CANARY_URL}; cred=${VC_CRED_NAME:-${VC_CRED_CANARY:?未设置 VC_CRED_CANARY}} ;;
  http*)  url=$target; cred=${VC_CRED_NAME:?自定义地址要用 VC_CRED_NAME 指定 Shared 条目名} ;;
  *) echo "目标只能是 a|b|canary|URL" >&2; exit 2 ;;
esac
out=${1:-}
if [[ -n $out && $out != -* ]]; then shift; else out=$here/out-$target-$(date +%Y%m%d-%H%M%S); fi
if [[ -z ${VC_CHROMIUM:-} ]]; then   # 工具默认取最新的 chromium_headless_shell 目录；本机若只装了旧版，选一个真实存在的
  VC_CHROMIUM=$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell 2>/dev/null | sort | tail -1)
fi
credf=$(mktemp "${TMPDIR:-/tmp}/vc-cred.XXXXXX"); trap 'rm -f "$credf"' EXIT; chmod 600 "$credf"
"$py" - "$cred" "$credf" "$vault" <<'PY' || { echo "取不到测试账号（Shared 条目：$cred）" >&2; exit 2; }
import json, sys
sys.path.insert(0, sys.argv[3])
from vault_core import Vault
v = Vault(); m = v.find_credentials(sys.argv[1], kind='login')
assert len(m) == 1, 'not unique'
json.dump({'username': m[0]['username'], 'password': v.resolve_password_internal(m[0]['id'])}, open(sys.argv[2], 'w'))
PY
export VC_BASE_URL=$url VC_CREDENTIALS=$credf VC_CHROMIUM
echo "visual-check → ${url}（输出 ${out}）"
"$py" "$tool/visual_check.py" "$here/nweb.json" --out "$out" "$@"
rc=$?
echo "visual-check 退出码 ${rc}（0 才算过）；报告 ${out}/index.html"
exit $rc
