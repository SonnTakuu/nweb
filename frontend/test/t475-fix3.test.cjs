// T-475 返修 3：看图页视频全屏时外壳返回钮收起（同 NC hidden 通道）；竖轴里竖排操作条回到 Toolbar 流里
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const tpl = fs.readFileSync(path.join(__dirname, '..', 'nweb.tpl.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'pages', 'photo-viewer.css'), 'utf8');
test('NC 声明 hidden 含 .pv.vplay', () => assert.ok(tpl.includes('hidden=top.matches(".pv.q,.pv.th,.pv.info,.pv.vplay")')));
test('竖轴里 .pbar 取消脱流居中', () => assert.ok(css.includes('html.rail .pv .pbarw .pbar{position:static;transform:none}')));
