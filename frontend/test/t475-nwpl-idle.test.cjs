// T-475 第 3 步：播放中网页不再每帧量播放框位置。用假的 DOM/rAF 跑 NWPL：静止时 rAF 次数 ≈ 0，滚动/改尺寸后量到静止就停，位置变了仍然报给原生。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'nweb.tpl.html'), 'utf8');
const a = src.indexOf('var NWPL=(function(){'), b = src.indexOf('/* ---- b109：把页面内播放器接进播放页');
assert.ok(a > 0 && b > a, 'NWPL 不见了');
const code = src.slice(a, b);
assert.ok(!/function tick\(\)\{P\.raf=0;if\(!P\.on\)return;var b=box\(\),k=key\(b\);[^}]*\}P\.raf=requestAnimationFrame\(tick\)\}/.test(code), '又写回了无条件逐帧循环');

function rig() {
  let now = 0, rafQ = [], rafCount = 0, rect = { left: 10, top: 20, width: 300, height: 200 }, calls = [], timers = [];
  const listeners = {}, docL = {};
  const el = { isConnected: true, parentElement: null, nodeType: 1, getBoundingClientRect: () => rect };
  const win = {
    NWEB_NATIVE: { platform: 'ios', caps: { player: { inline: true } } },
    NWEB_NATIVE_CALL: (t, p) => { calls.push([t, p]); return Promise.resolve({}); },
    addEventListener: (n, f) => { (listeners[n] = listeners[n] || []).push(f); },
  };
  const doc = { addEventListener: (n, f) => { (docL[n] = docL[n] || []).push(f); }, getElementById: () => null, hidden: false, documentElement: {} };
  const ctx = {
    window: win, document: doc, addEventListener: win.addEventListener, performance: { now: () => now },
    requestAnimationFrame: (f) => { rafCount++; rafQ.push(f); return rafQ.length; },
    setInterval: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', borderTopLeftRadius: '12px' }),
    ResizeObserver: undefined, MutationObserver: undefined, visualViewport: undefined, Promise,
  };
  const NWPL = new Function(...Object.keys(ctx), code + '; return NWPL')(...Object.values(ctx));
  const frame = (ms = 16) => { now += ms; const q = rafQ; rafQ = []; q.forEach((f) => f(now)); };
  const run = (ms) => { for (let t = 0; t < ms; t += 16) frame(); };
  return { NWPL, el, calls, run, setRect: (r) => { rect = r; }, fire: (n) => (docL[n] || []).forEach((f) => f({})), fireWin: (n) => (listeners[n] || []).forEach((f) => f({})), get raf() { return rafCount; }, timers, advance: (ms) => { now += ms; } };
}

test('开播后量到静止就停：10 秒静止播放里 rAF 不超过 60 次（旧写法约 600 次）', () => {
  const r = rig();
  r.NWPL.open(r.el, { id: 1 }, {});
  r.run(10000);
  assert.ok(r.raf <= 60, 'rAF=' + r.raf);
});
test('静止中滚动 → 位置变了就报，量到静止后再停', () => {
  const r = rig();
  r.NWPL.open(r.el, { id: 1 }, {});
  r.run(2000);
  const before = r.calls.filter((c) => c[0] === 'player.rect').length, raf0 = r.raf;
  r.setRect({ left: 10, top: 80, width: 300, height: 200 });
  r.fire('scroll');
  r.run(2000);
  const rects = r.calls.filter((c) => c[0] === 'player.rect');
  assert.equal(rects.length, before + 1);
  assert.equal(rects[rects.length - 1][1].y, 80);
  assert.ok(r.raf - raf0 <= 50, 'rAF 增量=' + (r.raf - raf0));
});
test('兜底：1 秒一次的量位置，位置变了没事件也能追上', () => {
  const r = rig();
  r.NWPL.open(r.el, { id: 1 }, {});
  r.run(1500);
  const n = r.calls.filter((c) => c[0] === 'player.rect').length;
  r.setRect({ left: 10, top: 120, width: 300, height: 200 });
  assert.equal(r.timers.length >= 1 && r.timers[0].ms <= 1000, true);
  r.timers[0].f();
  assert.equal(r.calls.filter((c) => c[0] === 'player.rect').length, n + 1);
});
