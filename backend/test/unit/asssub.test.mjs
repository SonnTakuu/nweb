// SB1（2026-11-19）：带样式字幕（ASS / SSA）与字幕字体（MKV 附件）的接口。
// - 详情里的字幕带 name（作者写的轨道名）、styled、assUrl；media.fonts 列出是字体的附件（别的附件不列）。
// - GET /api/videos/item/:id/subtitles/:index?format=ass：原样给 ASS（text/x-ssa）；不是 ASS 的轨道 404；格式不认识 400。
// - GET /api/videos/item/:id/fonts/:index：字体原样给；不是字体的附件、没有的序号 404；权限和视频本身一样（看不到的库 404）。
// - 页面 CSP 带 'wasm-unsafe-eval'（libass 是 WebAssembly）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';
import { mediaInfo, fontMime, isStyledCodec } from '../../src/media/http.mjs';
import { normItem } from '../../src/media/emby.mjs';
import { PAGE_CSP } from '../../src/static.mjs';

const ADMIN_PW = 'admin-nweb-password';
const ALICE_PW = 'alice-nweb-password';
const BOB_PW = 'bob-nweb-password';
const EMBY_ADMIN_PW = 'emby-admin-secret-pw';
const EMBY_ALICE_PW = 'emby-alice-secret-pw';
const EMBY_BOB_PW = 'emby-bob-secret-pw';

const ASS_STREAMS = [
  { Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, Index: 0, IsDefault: true },
  { Type: 'Audio', Codec: 'aac', Index: 1, IsDefault: true, Channels: 2 },
  { Type: 'Subtitle', Codec: 'ass', Index: 2, Language: 'chi', DisplayTitle: 'Chinese Simplified (Default ASS)', Title: '[字幕组] Simplified Chinese', IsDefault: true, IsTextSubtitleStream: true },
  { Type: 'Subtitle', Codec: 'subrip', Index: 3, Language: 'eng', DisplayTitle: 'English (SRT)', IsTextSubtitleStream: true },
  { Type: 'Attachment', Codec: 'ttf', Index: 4, DisplayTitle: 'FontA_0.A90E9297', Path: '某字体_0.A90E9297.ttf', MimeType: 'font/ttf' },
  { Type: 'Attachment', Codec: 'otf', Index: 5, DisplayTitle: 'FontB', Path: 'FontB.otf', MimeType: 'application/vnd.ms-opentype' },
  { Type: 'Attachment', Codec: 'mjpeg', Index: 6, DisplayTitle: 'cover', Path: 'cover.jpg', MimeType: 'image/jpeg' },
];

let emby, nweb;
const testGuard = () => createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] });

async function setup() {
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addItem({ Id: 'm-ass', Name: 'Angel', Type: 'Movie', MediaType: 'Video', ParentId: 'lib-movies', ProductionYear: 2023, RunTimeTicks: 14_200_000_000, Container: 'mkv', MediaStreams: ASS_STREAMS });
  emby.addItem({ Id: 'm-hid', Name: 'Hidden', Type: 'Movie', MediaType: 'Video', ParentId: 'lib-secret', ProductionYear: 2023, RunTimeTicks: 14_200_000_000, Container: 'mkv', MediaStreams: ASS_STREAMS });
  emby.addUser({ name: 'embyadmin', pw: EMBY_ADMIN_PW, admin: true });
  emby.addUser({ name: 'alice', pw: EMBY_ALICE_PW, libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  emby.addUser({ name: 'bob', pw: EMBY_BOB_PW, libs: ['lib-tv'] });
  nweb = makeNweb({ media: { embyUrlDefault: 'http://10.0.0.1:8096', readState: 'emby' }, mediaGuard: testGuard() });
  await nweb.addUser({ username: 'boss', password: ADMIN_PW, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: ALICE_PW });
  await nweb.addUser({ username: 'bob', password: BOB_PW });
}
async function login(u, pw) {
  const b = browser(nweb);
  const r = await b.req('POST', '/api/auth/signin', { json: { username: u, password: pw } });
  assert.equal(r.status, 200);
  return b;
}
async function raw(b, path) {
  const res = await nweb.app.request(path, { headers: { cookie: b.cookie } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, buf, text: buf.toString('utf8') };
}
async function configured() {
  const admin = await login('boss', ADMIN_PW);
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv', 'lib-movies', 'lib-secret'].map((id) => ({ id, public: false })) } })).status, 200);
}
async function bound(u, pw, eu, epw) {
  const b = await login(u, pw);
  assert.equal((await b.req('PUT', '/api/emby/binding', { json: { username: eu, password: epw } })).status, 200);
  return b;
}

describe('SB1 带样式字幕与字体', () => {
  beforeEach(setup);
  afterEach(async () => { nweb?.cleanup(); await emby?.close(); });

  test('纯函数：styled 判定、字体 MIME 归一、附件不是字体就不列', () => {
    assert.equal(isStyledCodec('ass'), true);
    assert.equal(isStyledCodec('SSA'), true);
    assert.equal(isStyledCodec('subrip'), false);
    assert.equal(fontMime({ mime: 'font/ttf' }), 'font/ttf');
    assert.equal(fontMime({ mime: 'application/x-truetype-font' }), 'font/ttf');
    assert.equal(fontMime({ mime: '', fileName: 'x.OTF' }), 'font/otf');
    assert.equal(fontMime({ mime: 'image/jpeg', fileName: 'cover.jpg', codec: 'mjpeg' }), null);
    const it = normItem({ Id: 'x', Type: 'Movie', MediaType: 'Video', MediaSources: [{ Id: 'ms-x', Container: 'mkv', MediaStreams: ASS_STREAMS.map((s) => ({ ...s, Path: s.Type === 'Attachment' ? `/srv/secret/dir/${s.Path}` : undefined })) }] }, { detail: true });
    const info = mediaInfo(it);
    assert.deepEqual(info.fonts, [{ index: 4, name: '某字体_0.A90E9297.ttf', mime: 'font/ttf' }, { index: 5, name: 'FontB.otf', mime: 'font/otf' }]);
    assert.ok(!JSON.stringify(info).includes('/srv/secret'), '附件的服务器路径不往外给，只给文件名');
  });

  test('详情：字幕带作者轨道名、styled、assUrl；fonts 只列字体', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await alice.req('GET', '/api/videos/item/m-ass');
    assert.equal(r.status, 200);
    const [a, b] = r.body.media.subtitles;
    assert.equal(a.name, '[字幕组] Simplified Chinese');
    assert.equal(a.title, 'Chinese Simplified (Default ASS)');
    assert.equal(a.styled, true);
    assert.equal(a.assUrl, '/api/videos/item/m-ass/subtitles/2?format=ass');
    assert.equal(a.url, '/api/videos/item/m-ass/subtitles/2');
    assert.equal(b.styled, false);
    assert.equal(b.assUrl, undefined);
    assert.deepEqual(r.body.media.fonts, [
      { index: 4, name: '某字体_0.A90E9297.ttf', url: '/api/videos/item/m-ass/fonts/4' },
      { index: 5, name: 'FontB.otf', url: '/api/videos/item/m-ass/fonts/5' },
    ]);
  });

  test('ASS 原样直通；不是 ASS 的轨道 404；格式不认识 400；VTT 照旧', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const s = await raw(alice, '/api/videos/item/m-ass/subtitles/2?format=ass');
    assert.equal(s.res.status, 200);
    assert.equal(s.res.headers.get('content-type'), 'text/x-ssa; charset=utf-8');
    assert.match(s.text, /\[Script Info\]/);
    assert.match(s.text, /\{\\pos\(10,20\)\}hi/);
    assert.equal((await raw(alice, '/api/videos/item/m-ass/subtitles/3?format=ass')).res.status, 404);
    assert.equal((await raw(alice, '/api/videos/item/m-ass/subtitles/2?format=srt')).res.status, 400);
    const v = await raw(alice, '/api/videos/item/m-ass/subtitles/2');
    assert.equal(v.res.headers.get('content-type'), 'text/vtt');
  });

  test('字体：只放字体附件；没有的序号 / 封面图附件 404；内容类型归一', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const f = await raw(alice, '/api/videos/item/m-ass/fonts/4');
    assert.equal(f.res.status, 200);
    assert.equal(f.res.headers.get('content-type'), 'font/ttf');
    assert.deepEqual([...f.buf], [0, 1, 0, 0, 4]);
    assert.match(f.res.headers.get('cache-control'), /^private/);
    const o = await raw(alice, '/api/videos/item/m-ass/fonts/5');
    assert.equal(o.res.headers.get('content-type'), 'font/otf');
    assert.equal((await raw(alice, '/api/videos/item/m-ass/fonts/6')).res.status, 404, '封面图附件不给');
    assert.equal((await raw(alice, '/api/videos/item/m-ass/fonts/2')).res.status, 404, '字幕轨道不是字体');
    assert.equal((await raw(alice, '/api/videos/item/m-ass/fonts/abc')).res.status, 404);
    assert.equal((await raw(alice, '/api/videos/item/m-ass/fonts/99999')).res.status, 404);
  });

  test('权限和视频一样：看不到的库、没登录都拿不到字幕和字体', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    const before = { ass: emby.state.assHits ?? 0, font: emby.state.fontHits ?? 0 };
    assert.equal((await raw(alice, '/api/videos/item/m-hid/subtitles/2?format=ass')).res.status, 404, 'alice 的 Emby 账号看不到私密库');
    assert.equal((await raw(alice, '/api/videos/item/m-hid/fonts/4')).res.status, 404);
    assert.equal((await raw(bob, '/api/videos/item/m-ass/subtitles/2?format=ass')).res.status, 404, 'bob 看不到电影库');
    assert.equal((await raw(bob, '/api/videos/item/m-ass/fonts/4')).res.status, 404);
    const anon = browser(nweb);
    assert.notEqual((await raw(anon, '/api/videos/item/m-ass/fonts/4')).res.status, 200);
    assert.notEqual((await raw(anon, '/api/videos/item/m-ass/subtitles/2?format=ass')).res.status, 200);
    assert.deepEqual({ ass: emby.state.assHits ?? 0, font: emby.state.fontHits ?? 0 }, before, '越权请求没有打到 Emby 的字幕 / 附件接口');
  });

  test('页面 CSP 允许编译 WebAssembly（只放开 wasm，不放开 eval）', () => {
    assert.match(PAGE_CSP, /script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'(;|$)/);
    assert.ok(!/'unsafe-eval'/.test(PAGE_CSP));
  });
});
