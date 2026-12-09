/* T-119：同一部片同时出现在「继续观看」「为你推荐」时，推荐里的旧数据（positionSec 0）不能把继续观看已有的进度盖成 0 */
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), path = require("path");
const src = require('./tpl-src.cjs')();
const m = src.match(/function lmput\(x\)\{[^\n]*\}/);
assert.ok(m, "lmput not found");
const mk = () => new Function("LMI", m[0] + ";return lmput")({});
test("recommend with stale 0 does not clobber resume progress", () => {
  const lmput = mk();
  const resume = { id: "m1", kind: "movie", positionSec: 1260, progress: 0.2, played: false };
  const a = lmput(resume);
  lmput({ id: "m1", kind: "movie", positionSec: 0, progress: null, played: false });
  assert.strictEqual(a.positionSec, 1260);
  assert.strictEqual(a.progress, 0.2);
});
test("a newer real position still wins; played resets", () => {
  const lmput = mk();
  lmput({ id: "m1", positionSec: 1260, progress: 0.2, played: false });
  const b = lmput({ id: "m1", positionSec: 2000, progress: 0.3, played: false });
  assert.strictEqual(b.positionSec, 2000);
  const c = lmput({ id: "m1", positionSec: 0, progress: null, played: true });
  assert.strictEqual(c.played, true);
});
