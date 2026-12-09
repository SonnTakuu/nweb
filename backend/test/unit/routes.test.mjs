// 每用户设置、健康检查、占位页、未登录 401 的总表（动态和登录的细节在 posts.test.mjs / auth.test.mjs）。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeNweb, browser, login, post } from './helpers.mjs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; // 跟 package.json 走，发版改号不再改测试

const PUSH_DEFAULTS = {
  'push.collab.card': true, 'push.chat.member': true, 'push.chat.notify': true, 'push.chat.assistant': true,
  'push.posts.new': true, 'push.posts.comment': true, 'push.posts.mention': true, 'push.posts.reaction': true, 'push.posts.coedit': true, 'push.photos.album.invite': true, 'push.photos.album.new': true, 'push.preview': true,
  'push.videos.group': true, // T-119 播放小组
};
// 聊天模块的设置（05-聊天.md §10.2）
const CHAT_DEFAULTS = { 'chat.voice_autoplay': true, 'chat.enter_send': 'send', 'chat.notify_mute': false, 'chat.effects': true };

let nweb;
beforeEach(async () => {
  nweb = makeNweb();
  await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
});
afterEach(() => nweb.cleanup());

test('未登录访问受保护接口一律 401 unauthenticated', async () => {
  const b = browser(nweb);
  for (const [method, path, opts] of [
    ['GET', '/api/auth/me'], ['POST', '/api/auth/password', { json: {} }], ['GET', '/api/posts'], ['GET', '/api/posts/abc'],
    ['POST', '/api/posts', { form: new FormData() }], ['PATCH', '/api/posts/abc', { json: {} }], ['DELETE', '/api/posts/abc'],
    ['PUT', '/api/posts/abc/fav', { json: { fav: true } }], ['PUT', '/api/posts/abc/pin', { json: {} }], ['PUT', '/api/posts/abc/archive', { json: {} }],
    ['GET', '/api/posts/att/abc'], ['GET', '/api/attachments'], ['POST', '/api/attachments', { form: new FormData() }], ['DELETE', '/api/attachments/abc'],
    ['GET', '/api/settings'], ['PUT', '/api/settings', { json: {} }], ['GET', '/api/admin/users'],
  ]) {
    const r = await b.req(method, path, opts);
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.equal(r.body.error.code, 'unauthenticated');
  }
});

test('每用户设置：合并默认值；只接受登记过的键和合法值；按用户隔离', async () => {
  const b = await login(nweb, 'alice', 'alice-password-1');
  const editorDefaults = { post_editors: 'me', post_editors_custom: [], post_editors_source: 'default' };
  assert.deepEqual((await b.req('GET', '/api/settings')).body.settings, { ...editorDefaults, post_visibility: 'workspace', post_layout: 'list', post_sort: 'desc', 'video.autoplay_next': true, location_suggest: false, location_map_app: 'auto', theme: 'auto', lang: 'en', ...PUSH_DEFAULTS, ...CHAT_DEFAULTS });
  const put = await b.req('PUT', '/api/settings', { json: { post_visibility: 'public' } });
  assert.deepEqual(put.body, { settings: { ...editorDefaults, post_visibility: 'public', post_layout: 'list', post_sort: 'desc', 'video.autoplay_next': true, location_suggest: false, location_map_app: 'auto', theme: 'auto', lang: 'en', ...PUSH_DEFAULTS, ...CHAT_DEFAULTS } });
  const unknownKey = await b.req('PUT', '/api/settings', { json: { colour_scheme: 'dark' } }); // theme 第三批起是登记过的键
  assert.equal(unknownKey.status, 400);
  assert.equal(unknownKey.body.error.message, '没有「colour_scheme」这个设置项');
  assert.equal((await b.req('PUT', '/api/settings', { json: { post_visibility: 'family' } })).body.error.message, '默认可见范围只能是 private、workspace 或 public');
  assert.equal((await b.req('PUT', '/api/settings', { json: { post_visibility: 'private', nope: 1 } })).status, 400);
  assert.equal((await b.req('GET', '/api/settings')).body.settings.post_visibility, 'public');
  assert.equal((await b.req('PUT', '/api/settings', { json: [1] })).status, 400);
  assert.equal((await b.req('PUT', '/api/settings', { json: { __proto__: null, constructor: 'x' } })).status, 400);
  // Memos 的 user_setting 表不读不写
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM user_setting').get().n, 0);
  const bb = await login(nweb, 'bob', 'bob-password-1');
  assert.equal((await bb.req('GET', '/api/settings')).body.settings.post_visibility, 'workspace');
  assert.equal((await post(bb, 'v')).body.post.visibility, 'workspace');
  assert.equal((await b.req('PUT', '/api/settings', { json: { 'video.autoplay_next': false } })).status, 200);
  assert.equal((await b.req('PUT', '/api/settings', { json: { 'video.autoplay_next': 'off' } })).status, 400);
  assert.equal((await b.req('GET', '/api/settings')).body.settings['video.autoplay_next'], false);
  assert.equal((await bb.req('GET', '/api/settings')).body.settings['video.autoplay_next'], true);
});

test('/api/health（不需登录，只有 ok/version/dbOk/needsSetup）、前端目录不存在时的说明、未知接口 404', async () => {
  const b = browser(nweb);
  const h = await b.req('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.deepEqual(h.body, { ok: true, version: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url))).version, dbOk: true, needsSetup: false });
  assert.equal(h.body.version, PKG_VERSION); // 0.6.37 = HLS keeps video copy (no SubtitleStreamIndex unless burning) + actual Emby state; 0.6.36 = + web playback negotiation (direct play / remux / transcode by device profile), Immich full-size follows same-origin redirects (HEIC 502); 0.6.35 = + follow phone albums (v61, off by default), Immich archive/stacks/search landing, people graph (v62), styled subtitles; 0.6.34 = + board tracking: asks and result per ticket, server-side read marks, ack destinations; 0.6.33 = + stream / transcode caps and leave endpoints (videofix round 3); 0.6.30 = product shape setting + videofix rounds 1-2; 0.6.27 = 合入地图点所属账户；0.6.24 = 合入家人共编（与待定照片衔接）；0.6.21 = 合入照片智能服务端第一期；0.6.18 = 合入 Immich BI2（搜索、相册、文件夹、批量归档、移入回收站）；0.6.15 = 合入照片备份（BI3），视频进度接受 playMethod native；0.6.14 = 合入聊天里的「项目」（多 bot、看板窗口、Mac 连接器）；0.6.13 = 合入视频推荐（R1）；0.6.12 = 视频线与 Immich 照片来源合并；0.6.11 = 视频上传 / 截取 / 拍摄 / 嵌入；0.6.10 = 成员空间叫法与服务顺序；0.6.9 = 助手会话标题与图标；0.6.8 = 液态玻璃质感 appearance.glass；0.6.7 = 实例设置 SSE config.changed、聊天搜索按纯文本、hint 三语；0.6.6 = 全局变量进实例设置、主题色、助手显示名、聊天摘要去 Markdown；0.6.5 = 聊天消息效果、实时定位共享；0.6.4 = 旧分享链接 /m/<uid>、删聊天列表 filter 与建群 members、NView 跨源装载；0.6.3 = 清理兼容项、NView 静态托管；0.6.2 = 聊天语音自动转文字；0.6.1 = Emby 播放会话上报（/Sessions/Playing）；0.3.0 = 第二批；0.4.0 = 聊天合并；0.5.0 = 第三批（检索、统计、设置）；0.6.0 = 第四批（令牌、webhook、SSO、RSS）
  const fresh = makeNweb();
  try {
    assert.equal((await browser(fresh).req('GET', '/api/health')).body.needsSetup, true);
    fresh.db.close();
    const down = await browser(fresh).req('GET', '/api/health');
    assert.equal(down.status, 503);
    assert.deepEqual(down.body, { ok: false, version: h.body.version, dbOk: false, needsSetup: null });
  } finally {
    fresh.cleanup();
  }
  const page = await nweb.app.request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/plain/);
  assert.match(await page.text(), /NWEB_WEB_DIR/);
  const missing = await b.req('GET', '/api/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'not_found');
});
