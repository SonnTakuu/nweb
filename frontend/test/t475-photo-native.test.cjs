// T-475 第 4 步：照片查看页里的视频交原生播放器（pvnPlay）。路由与清理的静态＋函数级检查。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const js = fs.readFileSync(path.join(__dirname, '..', 'pages', 'photo-viewer.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'pages', 'photo-viewer.css'), 'utf8');
const tpl = fs.readFileSync(path.join(__dirname, '..', 'nweb.tpl.html'), 'utf8');
const m = /function pvnSrc\(pb, video\) \{[\s\S]*?\n\}/.exec(js);
assert.ok(m, 'pvnSrc 不见了');
const pvnSrc = new Function('lvpick', m[0] + '; return pvnSrc')((pb) => ({ u: pb.direct, hls: false, picked: true }));

test('Immich 有准备好的文件就直通它，不起实时转码', () => {
  assert.deepEqual(pvnSrc({ auto: '/a.mp4', hls: '/h/main.m3u8' }, { source: 'immich' }), { u: '/a.mp4', hls: false });
});
test('其余照旧用 lvpick 的选择', () => {
  assert.equal(pvnSrc({ direct: '/d' }, { source: 'emby' }).picked, true);
  assert.equal(pvnSrc(null, {}), null);
});
test('走原生时：发 player.open 全屏、没有 web <video>、离开时关掉原生并释放 HLS', () => {
  assert.match(js, /NWPL\.open\(null, pl, \{mode: 'full'/);
  assert.match(js, /pvvoff = function\(\) \{\s*if \(PVN\.id\)[^\n]*NWPL\.close\(\)/);
  assert.match(js, /\/hls', \{method: 'DELETE'/);
  assert.match(js, /pvvplay = function\(muted\) \{[\s\S]*?pvnOn\(\)\) \{ pvnPlay\(it\); return; \}/);
});
test('原生下不自动播（原生层会盖住翻页手势）；网页路径不变', () => {
  assert.match(tpl, /if\(b100vauto\(\)&&!natVideoOn\(\)\)pvvplay\(true\)/);
  assert.match(tpl, /if\(id\.indexOf\("pv-"\)===0\)return;/);
});
test('T-440 的「被盖住不画模糊」覆盖看图页 #pv', () => {
  assert.match(css, /html:has\(#pv\.vplay\)[^{]*:not\(#pv,#pv \*\)\{-webkit-backdrop-filter:none;backdrop-filter:none\}/);
  assert.match(css, /#pv\.q :is\(\.pvctl/);
});
