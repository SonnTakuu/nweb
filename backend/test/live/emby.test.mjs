// 对着真 Emby（4.10.x）跑的媒体来源测试。由运维在能访问 Emby 的机器上执行（NWeb 用临时库，测试用户直接建在库里）：
//
//   NWEB_TEST_EMBY_URL=http://media.example.test:8096 \
//   NWEB_TEST_EMBY_ADMIN_USER=... NWEB_TEST_EMBY_ADMIN_PASS=... \   Emby 管理账号（凭证库条目，见 03-媒体来源.md 第 10 节）
//   NWEB_TEST_EMBY_USER=... NWEB_TEST_EMBY_PASS=... \               普通测试账号
//   [NWEB_TEST_EMBY_PHOTO_LIB=<照片库 ID>] [NWEB_TEST_EMBY_VIDEO_LIBS=<ID,ID>] \
//   [NWEB_TEST_EMBY_WRITE=1]                                         打开写回实验（对第一张照片标已读再改回、对第一部视频报一次进度）
//   npm run test:live
//
// 前五个变量缺一个整组跳过。默认只读；NWEB_TEST_EMBY_WRITE=1 才会改测试账号的已读和播放位置（结束时尽量改回）。
// 会打印库的名称/类型和「哪些字段真的有值」，用来核对 03-媒体来源.md 第 9 节里标「未在真实 Emby 上验证」的点。不打印令牌和密码。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser } from '../unit/helpers.mjs';

const E = process.env;
const URL_ = E.NWEB_TEST_EMBY_URL;
const skip = !(URL_ && E.NWEB_TEST_EMBY_ADMIN_USER && E.NWEB_TEST_EMBY_ADMIN_PASS && E.NWEB_TEST_EMBY_USER && E.NWEB_TEST_EMBY_PASS);
if (skip) console.log('需要真 Emby：请设置 NWEB_TEST_EMBY_URL、NWEB_TEST_EMBY_ADMIN_USER/PASS、NWEB_TEST_EMBY_USER/PASS（本组已跳过）');
const WRITE = E.NWEB_TEST_EMBY_WRITE === '1';
const opts = { skip, concurrency: 1 };

let nweb, admin, user, libs = [];

async function login(username, password) {
  const b = browser(nweb);
  assert.equal((await b.req('POST', '/api/auth/signin', { json: { username, password } })).status, 200);
  return b;
}

before(async () => {
  if (skip) return;
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' } });
  await nweb.addUser({ username: 'liveadmin', password: 'live-admin-pw', role: 'admin' });
  await nweb.addUser({ username: 'liveuser', password: 'live-user-pw' });
  admin = await login('liveadmin', 'live-admin-pw');
  user = await login('liveuser', 'live-user-pw');
});

after(async () => {
  if (skip) return;
  // 解绑和断开都会调 /Sessions/Logout 吊销这次的令牌。
  try { await user.req('DELETE', '/api/emby/binding'); } catch {}
  try { await admin.req('DELETE', '/api/admin/media/emby'); } catch {}
  nweb.cleanup();
});

test('连通并保存：服务器名、版本', opts, async () => {
  const r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: URL_, username: E.NWEB_TEST_EMBY_ADMIN_USER, password: E.NWEB_TEST_EMBY_ADMIN_PASS } });
  assert.equal(r.status, 200, JSON.stringify(r.body?.error));
  assert.equal(r.body.emby.connected, true);
  assert.match(r.body.emby.version, /^4\./);
  console.log(`Emby：${r.body.emby.serverName} ${r.body.emby.version}`);
});

test('列出全部库并归一类型（核对：VirtualFolders 的 ItemId 与 Views 的 Id 是否一致）', opts, async () => {
  const r = await admin.req('GET', '/api/admin/media/emby/libraries');
  assert.equal(r.status, 200);
  libs = r.body.items;
  for (const l of libs) console.log(`库 ${l.id}  ${l.type.padEnd(10)}  ${l.name}`);
  assert.ok(libs.length > 0);
});

test('配置照片库、视频库；绑定普通账号；/api/media/config', opts, async () => {
  const photoLib = E.NWEB_TEST_EMBY_PHOTO_LIB ?? libs.find((l) => l.type === 'homevideos')?.id ?? null;
  if (photoLib) assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: photoLib } })).status, 200);
  const videoLibs = E.NWEB_TEST_EMBY_VIDEO_LIBS ? E.NWEB_TEST_EMBY_VIDEO_LIBS.split(',') : libs.filter((l) => ['movies', 'tvshows', 'mixed'].includes(l.type)).map((l) => l.id).slice(0, 4);
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: videoLibs } })).status, 200);
  const b = await user.req('PUT', '/api/emby/binding', { json: { username: E.NWEB_TEST_EMBY_USER, password: E.NWEB_TEST_EMBY_PASS } });
  assert.equal(b.status, 200, JSON.stringify(b.body?.error));
  const c = await user.req('GET', '/api/media/config');
  assert.equal(c.status, 200);
  console.log('media/config：', JSON.stringify(c.body));
});

test('照片：时间线、相册、详情、缩略图（核对：拍摄时间字段、EXIF 字段、文件夹类型名）', opts, async (t) => {
  const c = await user.req('GET', '/api/media/config');
  if (!c.body.photos?.enabled) return t.skip('测试账号看不到照片库');
  const started = Date.now();
  const grid = await user.req('GET', '/api/photos?limit=50');
  console.log(`时间线第一页 ${grid.body.items.length} 条，用时 ${Date.now() - started} ms`);
  assert.equal(grid.status, 200);
  assert.ok(!('total' in grid.body));
  if (grid.body.nextCursor) {
    const t2 = Date.now();
    const p2 = await user.req('GET', `/api/photos?limit=50&cursor=${grid.body.nextCursor}`);
    assert.equal(p2.status, 200);
    console.log(`第二页用时 ${Date.now() - t2} ms`);
  }
  const kinds = new Set(grid.body.items.map((x) => x.kind));
  console.log('时间线里的种类：', [...kinds].join(','), '；有 w/h 的比例：', grid.body.items.filter((x) => x.w && x.h).length, '/', grid.body.items.length);
  const t3 = Date.now();
  const folders = await user.req('GET', '/api/photos/folders');
  assert.equal(folders.status, 200);
  console.log(`相册根层：${folders.body.folders?.length ?? 0} 个子文件夹、${folders.body.items.length} 个条目，封面是否超时：${folders.body.coversPartial}，用时 ${Date.now() - t3} ms`);
  const first = grid.body.items[0];
  if (!first) return;
  const d = await user.req('GET', `/api/photos/${first.id}`);
  assert.equal(d.status, 200);
  console.log('详情字段：', JSON.stringify({ takenAt: d.body.takenAt, createdAt: d.body.createdAt, camera: d.body.camera, w: d.body.w, h: d.body.h, path: d.body.path }));
  const img = await nweb.app.request(first.thumb, { headers: { cookie: user.cookie } });
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /^image\//);
  await img.arrayBuffer();
  const pv = await nweb.app.request(`/api/photos/${first.id}/image?size=preview`, { headers: { cookie: user.cookie } });
  assert.equal(pv.status, 200);
  await pv.arrayBuffer();
});

test('写回实验：照片的 PlayedItems 能否写入并读回（NWEB_TEST_EMBY_WRITE=1）', { ...opts, skip: skip || !WRITE }, async (t) => {
  const grid = await user.req('GET', '/api/photos?limit=20');
  const photo = grid.body.items?.find((x) => x.kind === 'photo');
  if (!photo) return t.skip('没有照片');
  const was = photo.read;
  const w = await user.req('PUT', `/api/photos/${photo.id}/read`, { json: { read: !was } });
  assert.equal(w.status, 200);
  const back = await user.req('GET', `/api/photos/${photo.id}`);
  console.log(`照片 ${photo.id}：写入 read=${!was}，Emby 返回 ${w.body.read}，再读回 ${back.body.read}`);
  await user.req('PUT', `/api/photos/${photo.id}/read`, { json: { read: was } });
  assert.equal(back.body.read, !was, '照片的 PlayedItems 写不进去：请把 NWEB_READ_STATE 设成 local');
});

test('视频：首页、每个库的第一页、详情、HLS、Range（核对：Resume、Latest、Episodes 的返回形状）', opts, async () => {
  const home = await user.req('GET', '/api/videos/home');
  assert.equal(home.status, 200);
  console.log(`继续观看 ${home.body.resume.length} 条；最新：`, home.body.latest.map((l) => `${l.libraryName}(${l.type}) ${l.items.length}`).join('，'));
  const c = await user.req('GET', '/api/media/config');
  let sample = null;
  for (const lib of c.body.videos.libraries) {
    const r = await user.req('GET', `/api/videos/library/${lib.id}?limit=10`);
    assert.equal(r.status, 200);
    console.log(`库 ${lib.name}(${lib.type})：`, r.body.items.map((i) => i.kind).join(','));
    sample ??= r.body.items.find((i) => ['movie', 'video', 'episode'].includes(i.kind));
    const series = r.body.items.find((i) => i.kind === 'series');
    if (series) {
      const s = await user.req('GET', `/api/videos/series/${series.id}`);
      assert.equal(s.status, 200);
      console.log(`剧集 ${series.title}：${s.body.seasons.length} 季，${s.body.seasons.reduce((n, x) => n + x.episodes.length, 0)} 集`);
    }
  }
  if (!sample) return;
  const d = await user.req('GET', `/api/videos/item/${sample.id}`);
  assert.equal(d.status, 200);
  console.log('视频详情：', JSON.stringify({ kind: d.body.kind, chapters: d.body.chapters.length, backdrops: d.body.backdrops.length, media: d.body.media, playback: d.body.playback }));
  const range = await nweb.app.request(`/api/videos/item/${sample.id}/stream?mode=direct`, { headers: { cookie: user.cookie, range: 'bytes=0-1023' } });
  console.log('直通 Range：', range.status, range.headers.get('content-range'));
  await range.body?.cancel();
  assert.ok([200, 206].includes(range.status));
  const master = await nweb.app.request(`/api/videos/item/${sample.id}/hls/master.m3u8?quality=720`, { headers: { cookie: user.cookie } });
  const text = await master.text();
  console.log('HLS master：', master.status, text.split('\n').slice(0, 4).join(' | '));
  assert.equal(master.status, 200);
  assert.ok(!/api_key=/i.test(text));
  if (WRITE) {
    const p = await user.req('POST', `/api/videos/item/${sample.id}/progress`, { json: { positionSec: 5, paused: true } });
    assert.equal(p.status, 200);
    // 0.6.1：走 /Sessions/Playing；recorded=false 表示 Emby 拒绝了上报（看 NWeb 日志的「播放上报失败」）。此时请在 Emby 控制台「正在播放」里人工确认。
    console.log(`会话上报 recorded=${p.body.recorded}（请到 Emby 控制台「正在播放」确认能看到 NWeb 的会话）`);
    const back = await user.req('GET', `/api/videos/item/${sample.id}`);
    console.log(`进度上报 5 秒后读回 positionSec=${back.body.positionSec}`);
    await user.req('POST', `/api/videos/item/${sample.id}/progress`, { json: { positionSec: 0, ended: true } });
  }
});
