#!/usr/bin/env bash
# 换线的车的三屏冒烟基线：指定存档 / 书面放行（t_b93cc11c）。真 source tools/versioning/deploy-all.sh 的 smoke/smoke_base，浏览器和比对用替身。
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:?}/smoke-base-test.XXXXXXXX"); trap 'rm -rf "$tmp"' EXIT
export DEPLOY_SMOKE_KEEP=$tmp/keep DEPLOY_INSTANCES=$tmp/i.json
echo '{"instances":[]}' > "$DEPLOY_INSTANCES"
cat > "$tmp/smoke.sh" <<'S'
#!/usr/bin/env bash
mkdir -p "$2"; echo '{"results":[]}' > "$2/report.json"
S
cat > "$tmp/diff.sh" <<'S'
#!/usr/bin/env bash
echo "DIFF base=$1" >> "$DIFFLOG"; [[ $1 == *OLDLINE* ]] && exit 1; exit 0
S
chmod +x "$tmp/smoke.sh" "$tmp/diff.sh"
export DEPLOY_SMOKE=$tmp/smoke.sh DEPLOY_SMOKE_DIFF=$tmp/diff.sh DIFFLOG=$tmp/difflog
source "$root/tools/versioning/deploy-all.sh"
set +e
R=; G=; N=
running() { echo "$RUNNING"; }
mk() { mkdir -p "$SMOKE_KEEP/$1/$2"; echo '{"results":[]}' > "$SMOKE_KEEP/$1/$2/report.json"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
RUNNING=f868dbad435b
mk canary eb6edf42661e-20261209-100608; mk canary f868dbad435b-20261209-102303; mk canary 0123456789ab-20261209-000000
ln -s "$SMOKE_KEEP/canary/eb6edf42661e-20261209-100608" "$SMOKE_KEEP/canary/aaaaaaaaaaaa-20261209-000001"

# 1) 没指定：老行为不变（取最近一份提交号不同的存档）
: > "$DIFFLOG"; unset DEPLOY_SMOKE_BASE_BY; out=$(smoke canary 2>&1); [[ $out == *"放行"* ]] || fail "default path: $out"
grep -q 'eb6edf42661e\|0123456789ab\|aaaaaaaaaaaa' "$DIFFLOG" || fail "default should compare to a different-commit archive"
echo 'PASS: unpinned behaviour unchanged'

# 2) 指定存档但没写批准人：拒
export DEPLOY_SMOKE_BASE_CANARY=eb6edf42661e-20261209-100608
smoke canary >"$tmp/o" 2>&1 && fail "no approver must be refused"; grep -q 'DEPLOY_SMOKE_BASE_BY' "$tmp/o" || fail "reason missing"
echo 'PASS: pinned base without approver refused'

# 3) 指定+批准：用它、日志打印存档与批准人，不用在跑版本
export DEPLOY_SMOKE_BASE_BY=SV-T-422-1350
: > "$DIFFLOG"; out=$(smoke canary 2>&1) || fail "pinned should pass: $out"
[[ $out == *"eb6edf42661e-20261209-100608"* && $out == *"SV-T-422-1350"* ]] || fail "log must name archive and approver: $out"
grep -q "$SMOKE_KEEP/canary/eb6edf42661e-20261209-100608" "$DIFFLOG" || fail "diff must use pinned base"
echo 'PASS: pinned base used, archive and approver logged'
# smoke_base：不量在跑的版本
n=$(ls "$SMOKE_KEEP/canary" | wc -l); smoke_base canary 368fd93f3e9d >/dev/null 2>&1 || fail "smoke_base pinned"; [[ $(ls "$SMOKE_KEEP/canary" | wc -l) == "$n" ]] || fail "smoke_base must not measure running version when pinned"
echo 'PASS: smoke_base skips measuring the other line'

# 4) 不合格的指定：同提交、路径、链接、别的目标目录、不存在
unset base_canary
for bad in f868dbad435b-20261209-102303 ../a/x aaaaaaaaaaaa-20261209-000001 deadbeefdead-20261209-000000 unknown-20261209-000000; do
  export DEPLOY_SMOKE_BASE_CANARY=$bad; smoke canary >/dev/null 2>&1 && fail "bad pin accepted: $bad"
done
echo 'PASS: same-commit/path/symlink/missing pins refused'
unset DEPLOY_SMOKE_BASE_CANARY

# 5) 书面放行：只对该提交、三段齐全；照量照存、不比对
RUNNING=368fd93f3e9d; mk a f868dbad435b-OLDLINE 2>/dev/null; mkdir -p "$SMOKE_KEEP/a/f868dbad435b-20261209-123044"; mk a f868dbad435b-20261209-123044
rm -rf "$SMOKE_KEEP/a/f868dbad435b-OLDLINE"; mkdir -p "$SMOKE_KEEP/a/f868dbad435b-20261209-OLDLINE"; echo '{"results":[]}' > "$SMOKE_KEEP/a/f868dbad435b-20261209-OLDLINE/report.json"; touch "$SMOKE_KEEP/a/f868dbad435b-20261209-OLDLINE"
smoke a >/dev/null 2>&1 && fail "without waiver cross-line compare must fail (stub)"
sleep 1
export DEPLOY_SMOKE_WAIVE_A='368fd93f3e9d|SV-T-422-1350|三条证据'
: > "$DIFFLOG"; out=$(smoke a 2>&1) || fail "waived should pass: $out"
[[ $out == *"书面放行"* && $out == *"SV-T-422-1350"* ]] || fail "waiver log: $out"; [[ ! -s $DIFFLOG ]] || fail "waiver must not compare"
saved=$(printf '%s\n' "$out" | sed -n 's|.*已量并存档（\(.*\)/index.html）.*|\1|p'); [[ -f $saved/report.json ]] || fail "waived run must still save the report: $saved"
echo 'PASS: waiver passes, logged, report saved, no compare'
export DEPLOY_SMOKE_WAIVE_A='deadbeefdead|SV|x'; smoke a >/dev/null 2>&1 && fail "waiver for another commit must not apply"
sleep 1
export DEPLOY_SMOKE_WAIVE_A='368fd93f3e9d|SV'; smoke a >/dev/null 2>&1 && fail "two-field waiver must not apply"
echo 'PASS: waiver bound to commit and needs approver+reason'
