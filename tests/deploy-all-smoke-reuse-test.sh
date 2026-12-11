#!/usr/bin/env bash
# 三屏冒烟改前基线复用（t_baf01231）：同提交+同判法+有报告+新鲜才复用；否则重拍。真 source deploy-all.sh 的 smoke_base/smoke，浏览器和比对用替身。
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:?}/smoke-reuse-test.XXXXXXXX"); trap 'rm -rf "$tmp"' EXIT
export DEPLOY_SMOKE_KEEP=$tmp/keep DEPLOY_INSTANCES=$tmp/i.json CALLS=$tmp/calls
echo '{"instances":[]}' > "$DEPLOY_INSTANCES"
cat > "$tmp/smoke.sh" <<'S'
#!/usr/bin/env bash
echo "$2" >> "$CALLS"; mkdir -p "$2"; echo '{"results":[]}' > "$2/report.json"
S
cat > "$tmp/diff.sh" <<'S'
#!/usr/bin/env bash
echo "DIFF base=$1" >> "$DIFFLOG"; [[ -f $2/BAD ]] && exit 1; exit 0
S
chmod +x "$tmp/smoke.sh" "$tmp/diff.sh"
export DEPLOY_SMOKE=$tmp/smoke.sh DEPLOY_SMOKE_DIFF=$tmp/diff.sh DIFFLOG=$tmp/difflog
source "$root/tools/versioning/deploy-all.sh"
set +e; R=; G=; N=
running() { echo "$RUNNING"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
ncalls() { [[ -f $CALLS ]] && wc -l < "$CALLS" | tr -d ' ' || echo 0; }
RUNNING=aaaaaaaaaaaa; NEW=bbbbbbbbbbbb
# 1) 上一趟车当「改后」拍过本站（单遍）：下一趟复用第一遍，只补一遍
mkdir -p "$SMOKE_KEEP/a"; : > "$CALLS"; RUNNING=$NEW
d1=$SMOKE_KEEP/a/$NEW-20261209-100000; mkdir -p "$d1/again"; echo '{}' > "$d1/report.json"; echo '{}' > "$d1/again/report.json"; stamp "$d1"   # again 是部分复测，不盖章
smoke_base a cccccccccccc >"$tmp/o" 2>&1; out=$(<"$tmp/o"); [[ $out == *"复用 $d1"*"只补量第二遍"* ]] || fail "reuse first pass: $out"
[[ $(ncalls) == 1 ]] || fail "should measure exactly 1 pass, got $(ncalls)"; [[ $base_a == "$d1" ]] || fail "base_a"
ls -d "$d1"/again-retest-* >/dev/null 2>&1 || fail "partial retest not kept"; [[ $(cat "$d1/again/.judge") == "$(judge_id)" ]] || fail "again not stamped"
echo "PASS: single-pass archive reused, only second pass measured"
# 2) 两遍齐全：一遍都不拍
: > "$CALLS"; unset base_a; out=$(smoke_base a cccccccccccc 2>&1); [[ $out == *"两遍齐全；不重拍"* && $(ncalls) == 0 ]] || fail "full reuse: $out"
echo "PASS: two-pass archive reused with zero measuring"
# 3) 判法变了：重拍两遍并写明原因
echo stale > "$d1/.judge"; : > "$CALLS"; unset base_a; out=$(smoke_base a cccccccccccc 2>&1)
[[ $out == *"重拍（原因"* && $(ncalls) == 2 ]] || fail "judge change must remeasure: $out"
echo "PASS: judge version change forces remeasure"
# 4) 在跑提交变了 / 存档太旧 / 关闭复用 / 无报告：都重拍
rm -rf "$SMOKE_KEEP/a"; mkdir -p "$SMOKE_KEEP/a"; d1=$SMOKE_KEEP/a/$NEW-20261209-100000; mkdir -p "$d1"; echo '{}' > "$d1/report.json"; stamp "$d1"
RUNNING=dddddddddddd; : > "$CALLS"; unset base_a; out=$(smoke_base a cccccccccccc 2>&1); [[ $out == *"重拍"* && $(ncalls) == 2 ]] || fail "other commit: $out"
RUNNING=$NEW; touch -t 202612080000 "$d1/report.json" "$d1"; : > "$CALLS"; unset base_a; out=$(smoke_base a cccccccccccc 2>&1); [[ $out == *"重拍"* && $(ncalls) == 2 ]] || fail "too old: $out"
rm -rf "$SMOKE_KEEP/a"; mkdir -p "$d1"; echo '{}' > "$d1/report.json"; stamp "$d1"; : > "$CALLS"; unset base_a; out=$(DEPLOY_SMOKE_REUSE=off smoke_base a cccccccccccc 2>&1); [[ $out == *"重拍"* && $(ncalls) == 2 ]] || fail "reuse off: $out"
rm -rf "$SMOKE_KEEP/a"; mkdir -p "$d1"; echo '{}' > "$d1/.judge"; : > "$CALLS"; unset base_a; out=$(smoke_base a cccccccccccc 2>&1); [[ $(ncalls) == 2 ]] || fail "no report"
echo "PASS: other commit / too old / switched off / no report all remeasure"
# 5) 改后那一遍照拍照比，复用不影响拦截：基线复用后，有新增的改后仍被拦
rm -rf "$SMOKE_KEEP/a"; mkdir -p "$d1"; echo '{}' > "$d1/report.json"; stamp "$d1"; mkdir -p "$d1/again"; echo '{}' > "$d1/again/report.json"; stamp "$d1/again"
RUNNING=$NEW; unset base_a; smoke_base a cccccccccccc >/dev/null 2>&1; [[ ${base_a:-} == "$d1" ]] || fail "base not reused"; RUNNING=cccccccccccc; : > "$CALLS"
cat > "$tmp/smoke.sh" <<'S'
#!/usr/bin/env bash
echo "$2" >> "$CALLS"; mkdir -p "$2"; echo '{"results":[]}' > "$2/report.json"; touch "$2/BAD"
S
SMOKE=$tmp/smoke.sh; smoke a >/dev/null 2>&1 && fail "new problems must still block after reused base"
[[ $(ncalls) -ge 1 ]] || fail "after run must be measured"; grep -q "base=$d1" "$DIFFLOG" || fail "diff must use reused base"
echo "PASS: after-run still measured and still blocks with reused base"
