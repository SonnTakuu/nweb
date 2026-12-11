// T-475 第 2 步：网页侧路由表——哪些片子要让服务器「只换封装」后交系统播放器（natSysNeed），只有带样式 ASS／图片字幕／服务器谈不下来的才留给 mpv。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'nweb.tpl.html'), 'utf8');
const m = /function natSysNeed\(d,tr\)\{[\s\S]*?\n return [^\n]*\}/.exec(src);
assert.ok(m, 'natSysNeed 不见了');
const natSysNeed = new Function(m[0] + '; return natSysNeed')();
const d = (media) => ({ media });

test('MKV / AVI / TS 等非 mp4 容器 → 系统播放器', () => {
  for (const c of ['matroska,webm', 'mkv', 'avi', 'mpegts', 'webm']) assert.equal(natSysNeed(d({ container: c, videoRange: 'SDR' }), null), true, c);
});
test('hev1 / dvhe 的 MP4 → 系统播放器（服务器直通改标 hvc1）', () => {
  assert.equal(natSysNeed(d({ container: 'mov,mp4,m4a,3gp,3g2,mj2', videoTag: 'hev1' }), null), true);
  assert.equal(natSysNeed(d({ container: 'mp4', videoTag: 'DVHE' }), null), true);
});
test('选了纯文字字幕 → 系统播放器（字幕放进 HLS）；HDR → 系统播放器', () => {
  assert.equal(natSysNeed(d({ container: 'mp4', videoTag: 'avc1' }), { index: 2, styled: false }), true);
  assert.equal(natSysNeed(d({ container: 'mp4', videoRange: 'HDR10' }), null), true);
});
test('普通 mp4/mov（H.264、hvc1）无字幕：不多谈一次，照旧直通', () => {
  for (const c of ['mp4', 'mov,mp4,m4a,3gp,3g2,mj2', 'm4v']) assert.equal(natSysNeed(d({ container: c, videoTag: 'avc1', videoRange: 'SDR' }), null), false, c);
  assert.equal(natSysNeed(d({ container: 'mp4', videoTag: 'hvc1' }), null), false);
});
test('带样式 ASS 与图片字幕不走这条路（natNegotiate 入口先排除）', () => {
  const n = /function natNegotiate\([^)]*\)\{[^\n]*\n if\(([^\n]*?)\)return Promise\.resolve\(old\);/.exec(src);
  assert.ok(n, 'natNegotiate 入口判断不见了');
  assert.match(n[1], /pb112bitmap\(tr\)/); assert.match(n[1], /tr&&tr\.styled/);
});
