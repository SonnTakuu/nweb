#!/usr/bin/env bash
# 交回前的基础显示检查。退出码 0 才算过（0 无错误；1 有错误；2 有状态没走到）。
# 用法：tools/visual-check/run.sh <a|b|canary|http(s)://地址> [输出目录] [额外参数…，如 --jobs 6 --state 'chat*']
# 原生 Duo：tools/visual-check/run.sh duo-native --help（复跑步骤见同目录 duo-native.md）
#   a / b   = 验收 A / B（实例清单里 accept-a / accept-b 的 url，清单同 deploy-all：DEPLOY_INSTANCES 或 <项目根>/instances.json）；canary = VC_CANARY_URL（只读，不会改数据）
#   账号条目名由 VC_CRED_A / VC_CRED_B / VC_CRED_CANARY 给（或 VC_CRED_NAME 统一覆盖）。
# 工具本体用 Developer 仓库那份，不复制；账号运行时取、写 0600 临时文件、退出即删，不进日志。
# 本机设置写在 tools/visual-check/local.env（已被 git 忽略，见 local.env.example），也可直接用环境变量：
#   VC_TOOL（工具目录）VC_PYTHON（带 playwright 的 python）VC_VAULT_DIR（保险库辅助目录）VC_CHROMIUM（浏览器可执行文件）
#   VC_CANARY_URL  VC_CRED_A  VC_CRED_B  VC_CRED_CANARY  VC_CRED_NAME
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ ${1:-} == duo-native ]]; then
  shift
  exec python3 -B "$here/duo-native.py" "$@"
fi
[[ -f $here/local.env ]] && { set -a; . "$here/local.env"; set +a; }
# 输入框字号（T-356）：tools/visual-check/run.sh input-font [--page <构建目录>]；先 cd frontend && python3 build.py。
#   本地起演示页，触屏 WebKit 手机宽／Duo 外屏宽 × 字号最小／标准／最大，列出每个可输入处的字号，<16px（iOS 会整页放大）退出 1。
if [[ ${1:-} == input-font ]]; then
  shift
  exec "${VC_PYTHON:?未设置 VC_PYTHON}" -B "$here/input_font.py" "$@"
fi
tool=${VC_TOOL:?未设置 VC_TOOL（见 tools/visual-check/local.env.example）}
grep -q controlSpec "$tool/checks.js" && grep -q control_registry "$tool/visual_check.py" || { echo "VC_TOOL 太旧：缺少圆角规则（radiusSpec，T-147）或标准件规则（controlSpec / controls，T-148）；请换成 Digitaq Developer 仓库当前的 tools/visual-check" >&2; exit 2; }
grep -q '"route" in st' "$tool/visual_check.py" || { echo "VC_TOOL 太旧：缺少 route 步骤（t_86943f17，视频首页固定数据）；请换成含该提交的 Digitaq Developer tools/visual-check，不然冒烟会跟着测试号的观看记录变" >&2; exit 2; }
py=${VC_PYTHON:?未设置 VC_PYTHON}
vault=${VC_VAULT_DIR:?未设置 VC_VAULT_DIR}
target=${1:-}; [[ -n $target ]] || { sed -n 2,6p "$0" >&2; exit 2; }; shift
inst_url() { jq -er --arg n "$1" '.instances[] | select(.name==$n) | .url' "${DEPLOY_INSTANCES:-$here/../../instances.json}" || { echo "实例清单里找不到 $1 的 url" >&2; exit 2; }; }
case $target in
  a)      url=$(inst_url accept-a) || exit 2; cred=${VC_CRED_NAME:-${VC_CRED_A:?未设置 VC_CRED_A}} ;;
  b)      url=$(inst_url accept-b) || exit 2; cred=${VC_CRED_NAME:-${VC_CRED_B:?未设置 VC_CRED_B}} ;;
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
[[ $target == a || $target == b || $target == canary ]] && { VC_HOME_FIXTURE=$here/fixtures/videos-home-$target.json; [[ -f $VC_HOME_FIXTURE ]] || { echo "缺固定数据 $VC_HOME_FIXTURE" >&2; exit 2; }; export VC_HOME_FIXTURE; }
cfgf=$here/nweb.json
if [[ $target != a && $target != b ]]; then   # 状态上写了 skip_targets:{目标:理由} 的，对该目标跳过（理由打印出来）
  cfgf=$here/.nweb-$target.$$.json; trap 'rm -f "$credf" "$cfgf"' EXIT
  "$py" - "$here/nweb.json" "$cfgf" "$target" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); t = sys.argv[3]
keep = []
for s in c["states"]:
    why = (s.pop("skip_targets", None) or {}).get(t)
    if why: print("跳过 %s：%s" % (s["name"], why))
    else: keep.append(s)
c["states"] = keep; json.dump(c, open(sys.argv[2], "w"), ensure_ascii=False)
PY
fi
echo "visual-check → ${url}（输出 ${out}）"
"$py" "$tool/visual_check.py" "$cfgf" --out "$out" "$@"
rc=$?
echo "visual-check 退出码 ${rc}（0 才算过）；报告 ${out}/index.html"
exit $rc
