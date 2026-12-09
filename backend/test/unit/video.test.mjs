// 0.6.11：视频上传通道、快速截取、吸附、拍摄、「;」搜索、动态里的视频卡、按引用附的图库媒体、附件的拍摄位置
// （10-视频与嵌入-接口契约.md）。NWeb（真代码）↔ Emby 替身；ffmpeg 用假的（绝不真的起进程）；库文件夹是临时目录。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEmbyDouble, seedLibrary, VIDEO_BYTES } from './emby-double.mjs';
import { makeNweb, browser, JPG, PNG, MP4 } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const PW = { boss: 'admin-nweb-password', alice: 'alice-nweb-password', bob: 'bob-nweb-password', carol: 'carol-nweb-password' };
const CHUNK = 8 * 1024 * 1024;
const FRAME = Buffer.concat([Buffer.from(JPG), Buffer.alloc(200, 9)]); // 假的「服务端取到的一帧」（JPEG 文件头）

let emby, nweb, root, ff;

// 假的 ffmpeg 层：记下每次调用；cut 真的写出一个小文件。
function fakeFf() {
  const f = {
    calls: [], encodeOk: true, copyOk: true, has: true, frameOk: true, analysis: { black: [], white: [], scenes: [] }, hold: null,
    available: async () => f.has,
    probe: async () => ({ durationSec: 600, bitrate: 31e6, formatName: 'mov,mp4', video: { codec: 'hevc', w: 3840, h: 2160, fps: 60, bitDepth: 10, pixFmt: 'yuv420p10le', bitrate: 30e6, colorTransfer: 'smpte2084', colorPrimaries: 'bt2020', colorSpace: 'bt2020nc' }, audio: [{ codec: 'aac', channels: 2 }] }),
    keyframeBefore: async (p, t) => Math.max(0, Math.floor(t) - 1.5),
    cut: async (o) => {
      f.calls.push({ mode: o.mode, input: o.input, startSec: o.startSec, durationSec: o.durationSec, plan: o.plan });
      if (f.hold) await new Promise((resolve) => { f.release = resolve; o.signal?.addEventListener('abort', resolve); });
      o.onProgress?.(1);
      const ok = o.mode === 'encode' ? f.encodeOk : f.copyOk;
      if (ok) writeFileSync(o.output, `CLIP:${o.mode}:${o.startSec}`);
      return { ok, detail: ok ? '' : 'fake failure' };
    },
    frame: async (p, t, { width } = {}) => { f.calls.push({ frame: p, t, width }); return f.frameOk ? FRAME : null; },
    analyze: async (p, o) => { f.calls.push({ analyze: p, ...o }); return f.analysis; },
  };
  return f;
}

async function setup({ videoOpts = {}, bindCarol = false } = {}) {
  root = mkdtempSync(join(tmpdir(), 'nweb-video-'));
  for (const d of ['home', 'movies', 'tv', 'photos']) mkdirSync(join(root, d));
  emby = await startEmbyDouble();
  seedLibrary(emby);
  // 库文件夹换成临时目录：VLOG（上传 + 片段）、电影（截取的来源）、剧集、照片；混合库保持「没挂载」。
  const loc = { 'lib-home2': join(root, 'home'), 'lib-movies': join(root, 'movies'), 'lib-tv': join(root, 'tv'), 'lib-photos': join(root, 'photos') };
  for (const l of emby.state.libs) if (loc[l.id]) l.locations = [loc[l.id]];
  emby.state.items.get('m-1').Path = join(root, 'movies', 'Alpha.mkv');
  writeFileSync(join(root, 'movies', 'Alpha.mkv'), 'SOURCE');
  emby.state.items.get('e-1').Path = join(root, 'tv', 'Show S01E01.mp4');
  writeFileSync(join(root, 'tv', 'Show S01E01.mp4'), 'SOURCE');
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'alice', pw: 'emby-alice-secret-pw', libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  emby.addUser({ name: 'bob', pw: 'emby-bob-secret-pw', libs: ['lib-movies'] });
  ff = fakeFf();
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }),
    videoOpts: { ff, captureDelayMs: 40, importPollMs: 5, importTimeoutMs: 20_000, ...videoOpts } });
  await nweb.addUser({ username: 'boss', password: PW.boss, role: 'admin' });
  for (const u of ['alice', 'bob', 'carol']) await nweb.addUser({ username: u, password: PW[u] });
  const b = {};
  for (const u of ['boss', 'alice', 'bob', 'carol']) {
    b[u] = browser(nweb);
    assert.equal((await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: PW[u] } })).status, 200);
  }
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'].map((id) => ({ id })) } })).status, 200);
  assert.equal((await b.alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'emby-alice-secret-pw' } })).status, 200);
  assert.equal((await b.bob.req('PUT', '/api/emby/binding', { json: { username: 'bob', password: 'emby-bob-secret-pw' } })).status, 200);
  void bindCarol; // carol 始终不绑定 Emby
  return b;
}
const enableUpload = (b, extra = {}) => b.boss.req('PUT', '/api/admin/media/upload', { json: { libraries: [{ id: 'lib-home2' }], clips: { libraryId: 'lib-home2', folder: '片段' }, posts: null, ...extra } });

afterEach(async () => {
  try { await nweb?.app.video.idle(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  nweb = emby = root = null;
});

const idle = () => nweb.app.video.idle();
const raw = async (b, path, headers = {}) => {
  const res = await nweb.app.request(path, { headers: { ...(b ? { cookie: b.cookie } : {}), ...headers } });
  return { res, buf: Buffer.from(await res.arrayBuffer()) };
};
const putBytes = (b, path, bytes, type = 'application/octet-stream') => b.req('PUT', path, { form: bytes, headers: { 'content-type': type } });
function form(fields) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
}
// 上传一个 size 字节的文件并 complete，返回上传对象。
async function uploadAll(b, { fileName = 'IMG_0001.MOV', size = 1000, libraryId = 'lib-home2' } = {}) {
  const r = await b.req('POST', '/api/videos/uploads', { json: { fileName, size, libraryId, lastModified: 1700000000000 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const u = r.body.upload;
  for (let i = 0; i < u.totalChunks; i++) {
    const len = i === u.totalChunks - 1 ? size - CHUNK * i : CHUNK;
    assert.equal((await putBytes(b, `/api/videos/uploads/${u.id}/chunks/${i}`, Buffer.alloc(len, 65 + i))).status, 200);
  }
  const done = await b.req('POST', `/api/videos/uploads/${u.id}/complete`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body.upload;
}

describe('管理员设置与前端配置', () => {
  test('库文件夹的挂载状态；没挂载 / 只读的不能选；默认什么都不开；选了以后「＋」才出现', async () => {
    const b = await setup();
    const libs = (await b.boss.req('GET', '/api/admin/media/emby/libraries')).body.items;
    assert.deepEqual(libs.find((l) => l.id === 'lib-home2').locations, [{ path: join(root, 'home'), mounted: true, writable: true }]);
    assert.deepEqual(libs.find((l) => l.id === 'lib-mixed').locations, [{ path: '/media/lib-mixed', mounted: false, writable: false }]);
    assert.deepEqual((await b.boss.req('GET', '/api/admin/media')).body.upload, { libraries: [], clips: null, posts: null });
    let cfg = (await browser(nweb).req('GET', '/api/config')).body.video;
    assert.deepEqual(cfg, { upload: { enabled: false }, clip: { enabled: false }, capture: { enabled: true, capsuleSec: 3 }, embed: { enabled: true } });
    assert.equal((await b.alice.req('GET', '/api/media/config')).body.videos.upload.enabled, false);

    // 没挂载的库不能选；类型不对、没有的库、坏文件夹名、非管理员
    for (const [body, code] of [
      [{ libraries: [{ id: 'lib-mixed' }], clips: null, posts: null }, 'location_not_mounted'],
      [{ libraries: [{ id: 'lib-music' }], clips: null, posts: null }, 'bad_library_type'],
      [{ libraries: [{ id: 'nope' }], clips: null, posts: null }, 'library_not_found'],
      [{ libraries: [], clips: { libraryId: 'lib-home2', folder: '../x' }, posts: null }, 'bad_folder'],
      [{ libraries: [], clips: { libraryId: 'lib-home2', folder: '.hidden' }, posts: null }, 'bad_folder'],
    ]) {
      const r = await b.boss.req('PUT', '/api/admin/media/upload', { json: body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, code);
    }
    assert.equal((await b.alice.req('PUT', '/api/admin/media/upload', { json: { libraries: [], clips: null, posts: null } })).status, 403);
    if (process.getuid?.() !== 0) {
      chmodSync(join(root, 'tv'), 0o555);
      const ro = await b.boss.req('PUT', '/api/admin/media/upload', { json: { libraries: [{ id: 'lib-tv' }], clips: null, posts: null } });
      assert.equal(ro.body.error.code, 'location_not_writable');
      chmodSync(join(root, 'tv'), 0o755);
    }

    const ok = await enableUpload(b);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.upload, { libraries: [{ id: 'lib-home2', location: join(root, 'home') }], clips: { libraryId: 'lib-home2', location: join(root, 'home'), folder: '片段' }, posts: null });
    cfg = (await browser(nweb).req('GET', '/api/config')).body.video;
    assert.deepEqual(cfg, { upload: { enabled: true }, clip: { enabled: true }, capture: { enabled: true, capsuleSec: 3 }, embed: { enabled: true } });
    const mine = (await b.alice.req('GET', '/api/media/config')).body.videos;
    assert.deepEqual(mine.upload, { enabled: true, chunkSize: CHUNK, resumeHours: 24, libraries: [{ id: 'lib-home2', name: 'VLOG', type: 'homevideos' }] });
    assert.deepEqual(mine.clip, { enabled: true });
    assert.deepEqual(mine.capture, { enabled: true, capsuleSec: 3, delaySec: 0 });
    // bob 在 Emby 里看不到 VLOG 库：他没有「＋」；carol 没绑定：全关
    assert.equal((await b.bob.req('GET', '/api/media/config')).body.videos.upload.enabled, false);
    const carol = (await b.carol.req('GET', '/api/media/config')).body.videos;
    assert.deepEqual([carol.upload.enabled, carol.clip.enabled, carol.capture.enabled], [false, false, false]);
  });

  test('没有 ffmpeg：截取关闭，上传照常；video 设置组在 schema 里、三语文案齐全', async () => {
    const b = await setup();
    ff.has = false;
    nweb.reopen();
    await enableUpload(b);
    const cfg = (await browser(nweb).req('GET', '/api/config')).body.video;
    assert.deepEqual([cfg.upload.enabled, cfg.clip.enabled], [true, false]);
    const sch = (await b.boss.req('GET', '/api/admin/instance/schema')).body.groups.find((g) => g.group === 'video');
    assert.deepEqual(sch.items.map((i) => [i.key, i.type, i.default, i.options.map((o) => o.value)]), [['clipMode', 'enum', 'auto', ['auto', 'copy']], ['clipCodec', 'enum', 'auto', ['auto', 'hevc', 'h264']]]);
    const dict = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-video.json', import.meta.url), 'utf8'));
    const keys = [sch.titleKey, ...sch.items.flatMap((i) => [i.labelKey, i.helpKey, ...i.options.map((o) => o.labelKey)])];
    for (const l of ['en', 'zh', 'ja']) for (const k of keys) assert.ok(typeof dict[l][k] === 'string' && dict[l][k].length > 0, `${l} ${k}`);
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/video', { json: { clipMode: 'copy' } })).status, 200);
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/video', { json: { clipMode: 'fast' } })).status, 400);
    assert.equal((await b.alice.req('GET', '/api/admin/instance/video')).status, 403);
  });
});

describe('上传通道', () => {
  test('分片、乱序、重传、续传；发布前别人和 Emby 都看不到；预览、取帧、封面', async () => {
    const b = await setup();
    await enableUpload(b);
    const size = CHUNK + 10;
    const first = await b.alice.req('POST', '/api/videos/uploads', { json: { fileName: 'IMG_0001.MOV', size, libraryId: 'lib-home2', lastModified: 1 } });
    assert.equal(first.status, 201);
    const u = first.body.upload;
    assert.deepEqual([u.status, u.chunkSize, u.totalChunks, u.received, u.receivedBytes, u.meta.title], ['uploading', CHUNK, 2, [], 0, 'IMG_0001']);
    assert.ok(Date.parse(u.expiresAt) - Date.now() > 23 * 3600_000);
    // 先传最后一片；长度不对、序号越界被拒
    assert.equal((await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/1`, Buffer.alloc(9, 1))).body.error.code, 'bad_chunk');
    assert.equal((await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/2`, Buffer.alloc(10, 1))).body.error.code, 'bad_chunk');
    const c1 = await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/1`, Buffer.alloc(10, 66));
    assert.deepEqual(c1.body, { received: 1, receivedBytes: 10, totalChunks: 2, complete: false });
    // 没传完就 complete：告诉缺哪片
    const inc = await b.alice.req('POST', `/api/videos/uploads/${u.id}/complete`);
    assert.deepEqual([inc.status, inc.body.error.code, inc.body.error.missing], [409, 'upload_incomplete', [0]]);
    // 「断了重来」：同一个文件再开始 → 回同一个上传和已收到的分片
    const again = await b.alice.req('POST', '/api/videos/uploads', { json: { fileName: 'IMG_0001.MOV', size, libraryId: 'lib-home2', lastModified: 1 } });
    assert.deepEqual([again.status, again.body.upload.id, again.body.upload.received], [200, u.id, [1]]);
    // 别人看不到这个上传
    assert.equal((await b.bob.req('GET', `/api/videos/uploads/${u.id}`)).status, 404);
    assert.equal((await putBytes(b.bob, `/api/videos/uploads/${u.id}/chunks/0`, Buffer.alloc(CHUNK, 65))).status, 404);
    // 重传同一片是安全的
    assert.equal((await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/1`, Buffer.alloc(10, 66))).body.received, 1);
    const c0 = await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/0`, Buffer.alloc(CHUNK, 65));
    assert.deepEqual(c0.body, { received: 2, receivedBytes: size, totalChunks: 2, complete: true });
    const done = await b.alice.req('POST', `/api/videos/uploads/${u.id}/complete`);
    assert.deepEqual([done.body.upload.status, done.body.upload.durationSec, done.body.upload.w, done.body.upload.expiresAt], ['pending', 600, 3840, null]);
    assert.equal((await putBytes(b.alice, `/api/videos/uploads/${u.id}/chunks/0`, Buffer.alloc(CHUNK, 65))).body.error.code, 'upload_closed');

    // 文件在库文件夹下的隐藏目录里（带 .ignore），库文件夹本身没有新文件；Emby 没收到任何通知
    const pending = join(root, 'home', '.nweb-pending');
    assert.ok(existsSync(join(pending, '.ignore')));
    const file = join(pending, u.id, 'IMG_0001.mov');
    assert.equal(readFileSync(file).length, size);
    assert.equal(readFileSync(file)[0], 65);
    assert.equal(readFileSync(file)[CHUNK], 66);
    assert.deepEqual(readdirSync(join(root, 'home')).filter((n) => !n.startsWith('.')), []);
    assert.deepEqual(emby.state.mediaUpdates, []);

    // 预览（Range）、取帧、相册图片当封面
    const part = await raw(b.alice, `/api/videos/uploads/${u.id}/stream`, { range: `bytes=${CHUNK - 2}-${CHUNK + 1}` });
    assert.deepEqual([part.res.status, part.res.headers.get('content-range'), [...part.buf]], [206, `bytes ${CHUNK - 2}-${CHUNK + 1}/${size}`, [65, 65, 66, 66]]);
    assert.equal((await raw(b.bob, `/api/videos/uploads/${u.id}/stream`)).res.status, 404);
    const frame = await raw(b.alice, `/api/videos/uploads/${u.id}/frame?t=12.5&w=300`);
    assert.deepEqual([frame.res.status, frame.res.headers.get('content-type'), frame.buf.equals(FRAME)], [200, 'image/jpeg', true]);
    assert.deepEqual(ff.calls.at(-1), { frame: file, t: 12.5, width: 320 });
    assert.equal((await putBytes(b.alice, `/api/videos/uploads/${u.id}/cover`, Buffer.from('not an image'), 'image/jpeg')).status, 400);
    assert.deepEqual((await putBytes(b.alice, `/api/videos/uploads/${u.id}/cover`, Buffer.from(PNG), 'image/png')).body.upload.cover, { uploaded: true });

    // 列表里有它；取消 = 文件删掉
    assert.deepEqual((await b.alice.req('GET', '/api/videos/uploads')).body.items.map((x) => x.id), [u.id]);
    assert.equal((await b.alice.req('DELETE', `/api/videos/uploads/${u.id}`)).status, 200);
    assert.equal(existsSync(join(pending, u.id)), false);
    assert.equal((await b.alice.req('GET', `/api/videos/uploads/${u.id}`)).status, 404);
  });

  test('拒绝：不在名单里的库、看不到的库、不是视频、坏文件名、同时太多、24 小时过期', async () => {
    let t = Date.now();
    const b = await setup();
    await enableUpload(b);
    const mk = (who, json) => who.req('POST', '/api/videos/uploads', { json: { fileName: 'a.mp4', size: 10, libraryId: 'lib-home2', ...json } });
    assert.equal((await mk(b.alice, { libraryId: 'lib-movies' })).body.error.code, 'upload_not_allowed');
    assert.equal((await mk(b.bob, {})).body.error.code, 'upload_not_allowed');
    assert.equal((await mk(b.carol, {})).body.error.code, 'emby_not_bound');
    assert.equal((await mk(b.alice, { fileName: 'a.exe' })).body.error.code, 'unsupported_type');
    assert.equal((await mk(b.alice, { fileName: '../a.mp4' })).body.error.code, 'bad_file_name');
    assert.equal((await mk(b.alice, { size: 0 })).status, 400);
    assert.equal((await browser(nweb).req('POST', '/api/videos/uploads', { json: {} })).status, 401);
    for (const n of [1, 2, 3]) assert.equal((await mk(b.alice, { fileName: `f${n}.mp4` })).status, 201);
    assert.equal((await mk(b.alice, { fileName: 'f4.mp4' })).body.error.code, 'too_many_uploads');
    void t;
  });

  test('过期：超过 24 小时没传完的作废并清掉文件', async () => {
    let clock = Date.now();
    const b = await setup();
    await enableUpload(b);
    // 同一个库上换一个带可拨时钟的实例
    const { createApp } = await import('../../src/server.mjs');
    nweb.app.hub.stop();
    nweb.app = createApp({ config: nweb.config, db: nweb.db, log: () => {}, now: () => clock, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), videoOpts: { ff } });
    const r = await b.alice.req('POST', '/api/videos/uploads', { json: { fileName: 'old.mp4', size: 10, libraryId: 'lib-home2' } });
    const id = r.body.upload.id;
    clock += 25 * 3600_000;
    assert.deepEqual([(await b.alice.req('GET', `/api/videos/uploads/${id}`)).status, (await putBytes(b.alice, `/api/videos/uploads/${id}/chunks/0`, Buffer.alloc(10))).body.error.code], [410, 'upload_expired']);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/uploads')).body.items, []);
    assert.equal(existsSync(join(root, 'home', '.nweb-pending', id)), false);
  });

  test('发布：标题必填 → 移进库文件夹 → 通知 Emby → 写元数据、封面、合集；我的列表；本人改元数据、删到回收文件夹；管理员恢复 / 清除', async () => {
    const b = await setup();
    await enableUpload(b);
    const u = await uploadAll(b.alice, { fileName: 'IMG_0002.MOV', size: 1000 });
    assert.equal((await b.alice.req('PATCH', `/api/videos/uploads/${u.id}`, { json: { meta: { title: '' } } })).status, 200);
    assert.equal((await b.alice.req('POST', `/api/videos/uploads/${u.id}/publish`)).body.error.code, 'title_required');
    assert.equal((await b.alice.req('PATCH', `/api/videos/uploads/${u.id}`, { json: { meta: { nope: 1 } } })).body.error.code, 'bad_meta');
    assert.equal((await b.alice.req('PATCH', `/api/videos/uploads/${u.id}`, { json: { trim: { startSec: 5, endSec: 5.5 } } })).body.error.code, 'bad_range');
    // Emby 先列出只有路径的占位条目，首扫探测完时长才连同默认标题、自动封面一起保存。
    emby.state.autoScan = false;
    const pub = await b.alice.req('POST', `/api/videos/uploads/${u.id}/publish`, { json: {
      meta: { title: '海边: 第一天', overview: '简介', year: 2026, premiereDate: '2026-08-01', genres: ['旅行'], tags: ['家庭'], people: [{ name: '某某' }], collection: '夏天' },
      cover: { atSec: 12 },
    } });
    assert.equal(pub.status, 202, JSON.stringify(pub.body));
    assert.deepEqual([pub.body.upload.status, pub.body.job.kind, pub.body.job.status], ['publishing', 'publish', 'queued']);
    const placed = join(root, 'home', '海边- 第一天.mov');
    for (let i = 0; i < 4000 && !emby.state.mediaUpdates.some((m) => m.Path === placed); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const scanning = emby.scan(placed);
    scanning.RunTimeTicks = null;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!emby.state.itemUpdates.some((x) => x.Id === scanning.Id), '不能在占位条目上写元数据（首扫会覆盖）');
    assert.ok(!emby.state.images.some((x) => x.id === scanning.Id), '不能抢在自动封面之前上传封面');
    scanning.RunTimeTicks = 300_000_000;
    await idle();
    emby.state.autoScan = true;
    let job = (await b.alice.req('GET', `/api/videos/jobs/${pub.body.job.id}`)).body.job;
    for (let i = 0; i < 3000 && job.status !== 'done' && job.status !== 'failed'; i += 1) { await new Promise((resolve) => setTimeout(resolve, 5)); await idle(); job = (await b.alice.req('GET', `/api/videos/jobs/${pub.body.job.id}`)).body.job; }
    assert.deepEqual([job.status, job.result?.mode, job.error], ['done', 'none', null]);
    const itemId = job.result.itemId;
    const up = (await b.alice.req('GET', `/api/videos/uploads/${u.id}`)).body.upload;
    assert.deepEqual([up.status, up.itemId], ['published', itemId]);
    // 文件名取标题（冒号换成 -），在库文件夹根下；隐藏目录里的清掉了
    const finalPath = join(root, 'home', '海边- 第一天.mov');
    assert.equal(readFileSync(finalPath).length, 1000);
    assert.equal(existsSync(join(root, 'home', '.nweb-pending', u.id)), false);
    assert.deepEqual(emby.state.mediaUpdates, [{ Path: finalPath, UpdateType: 'Created' }]);
    // 元数据整条写回（保留 Emby 原有字段）、封面是服务端取的那一帧、合集
    const sent = emby.state.itemUpdates.at(-1);
    assert.deepEqual([sent.Id, sent.Name, sent.Overview, sent.ProductionYear, sent.PremiereDate.slice(0, 10), sent.Genres, sent.TagItems, sent.People[0].Name, sent.Path],
      [itemId, '海边: 第一天', '简介', 2026, '2026-08-01', ['旅行'], [{ Name: '家庭' }], '某某', finalPath]);
    assert.deepEqual(emby.state.images.map((i) => [i.id, i.contentType, i.base64]), [[itemId, 'image/jpeg', FRAME.toString('base64')]]);
    assert.deepEqual(emby.state.collections, [{ name: '夏天', ids: [itemId] }]);
    assert.equal((await b.alice.req('POST', `/api/videos/uploads/${u.id}/publish`)).body.error.code, 'upload_closed');

    // 我的；条目详情里 manage：本人和管理员 true
    assert.deepEqual((await b.alice.req('GET', '/api/videos/mine')).body.items.map((x) => [x.itemId, x.title, x.kind, x.libraryId]), [[itemId, '海边: 第一天', 'upload', 'lib-home2']]);
    assert.equal((await b.alice.req('GET', `/api/videos/item/${itemId}`)).body.actions.manage, true);
    assert.equal((await b.alice.req('GET', '/api/videos/item/m-1')).body.actions.manage, false);

    // 改元数据：本人可以；别人、对不是经 NWEB 进来的条目不行
    const meta = await b.alice.req('PATCH', `/api/videos/item/${itemId}/meta`, { json: { meta: { title: '海边', tags: ['a', 'b'] } } });
    assert.deepEqual([meta.status, meta.body.meta.title, meta.body.meta.tags, meta.body.meta.overview], [200, '海边', ['a', 'b'], '简介']);
    assert.equal((await b.alice.req('GET', `/api/videos/item/${itemId}/meta`)).body.meta.year, 2026);
    assert.equal((await b.bob.req('PATCH', `/api/videos/item/${itemId}/meta`, { json: { meta: { title: 'x' } } })).status, 403);
    assert.equal((await b.alice.req('PATCH', '/api/videos/item/m-1/meta', { json: { meta: { title: 'x' } } })).status, 403);
    assert.equal((await b.boss.req('DELETE', '/api/videos/item/m-1')).status, 403); // 原有的库内容，管理员也不能经 NWEB 删
    assert.equal((await putBytes(b.alice, `/api/videos/item/${itemId}/cover`, Buffer.from(PNG), 'image/png')).status, 200);
    assert.equal(emby.state.images.at(-1).contentType, 'image/png');

    // 删除 = 移到回收文件夹，Emby 里消失；只有管理员能看 / 恢复 / 清除回收文件夹
    const stale = emby.state.items.get(itemId);
    const checkLibrary = async (expected) => {
      for (const sort of ['date', 'name']) {
        const page = await b.alice.req('GET', `/api/videos/library/lib-home2?sort=${sort}`);
        assert.equal(page.status, 200);
        assert.deepEqual({ ids: page.body.items.map((it) => it.id).sort(), total: page.body.total },
          { ids: [...expected].sort(), total: expected.length });
      }
    };
    await checkLibrary(['h-video', 'h-video2', itemId]);
    assert.equal((await b.bob.req('DELETE', `/api/videos/item/${itemId}`)).status, 403);
    assert.equal((await b.alice.req('DELETE', `/api/videos/item/${itemId}`)).status, 200);
    assert.equal(existsSync(finalPath), false);
    assert.ok(existsSync(join(root, 'home', '.nweb-trash', '.ignore')));
    assert.deepEqual(emby.state.mediaUpdates.at(-1), { Path: finalPath, UpdateType: 'Deleted' });
    assert.equal(emby.state.items.has(itemId), false);
    // 真实 Emby 接到 Deleted 后仍可按旧 ID 返回条目，而文件已被 NWEB 移走。
    emby.state.items.set(itemId, stale);
    await checkLibrary(['h-video', 'h-video2']);
    const oldDetail = await b.alice.req('GET', `/api/videos/item/${itemId}`);
    assert.deepEqual([oldDetail.status, oldDetail.body.error?.code], [404, 'media_not_found']);
    assert.equal((await b.alice.req('GET', `/api/videos/item/${itemId}/stream?mode=direct`)).status, 404);
    assert.equal((await b.alice.req('GET', '/api/videos/item/m-1')).status, 200);
    emby.state.items.delete(itemId);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/mine')).body.items, []);
    assert.equal((await b.alice.req('GET', '/api/admin/media/trash')).status, 403);
    const trash = (await b.boss.req('GET', '/api/admin/media/trash')).body.items;
    assert.deepEqual(trash.map((x) => [x.title, x.fileName, x.size, x.ownerName, x.expired]), [['海边', '海边- 第一天.mov', 1000, 'alice', false]]);
    assert.equal((await b.alice.req('DELETE', `/api/admin/media/trash/${trash[0].id}`)).status, 403);
    // 恢复：放回原处，Emby 重新扫描后条目号是新的
    // Emby 先列出路径，随后才把探测时长和自动元数据一起保存。
    emby.state.autoScan = false;
    assert.equal((await b.boss.req('POST', `/api/admin/media/trash/${trash[0].id}/restore`)).status, 200);
    const restoring = emby.scan(finalPath);
    restoring.RunTimeTicks = null;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!emby.state.itemUpdates.some((u) => u.Id === restoring.Id), '不能在新条目仍是占位记录时改标题');
    assert.ok(!emby.state.images.some((u) => u.id === restoring.Id), '不能抢在自动封面之前上传图片');
    restoring.RunTimeTicks = 300_000_000;
    await idle();
    assert.equal(readFileSync(finalPath).length, 1000);
    const back = (await b.alice.req('GET', '/api/videos/mine')).body.items;
    assert.equal(back.length, 1);
    assert.notEqual(back[0].itemId, itemId);
    await checkLibrary(['h-video', 'h-video2', back[0].itemId]);
    // 恢复后：改过的标题和自定义封面写到了新条目上，并能读回
    assert.equal(back[0].title, '海边');
    assert.equal(emby.state.items.get(back[0].itemId).Name, '海边');
    assert.deepEqual(emby.state.images.at(-1), { ...emby.state.images.at(-1), id: back[0].itemId, contentType: 'image/png', base64: Buffer.from(PNG).toString('base64') });
    assert.equal((await b.alice.req('GET', `/api/videos/item/${back[0].itemId}/meta`)).body.meta.title, '海边');
    assert.equal((await b.alice.req('GET', `/api/videos/item/${back[0].itemId}`)).status, 200);
    assert.equal((await b.bob.req('PATCH', `/api/videos/item/${back[0].itemId}/meta`, { json: { meta: { title: 'x' } } })).status, 403);
    assert.equal((await putBytes(b.bob, `/api/videos/item/${back[0].itemId}/cover`, Buffer.from(PNG), 'image/png')).status, 403);
    // 再删、清除：文件真的没了
    assert.equal((await b.boss.req('DELETE', `/api/videos/item/${back[0].itemId}`)).status, 200);
    const t2 = (await b.boss.req('GET', '/api/admin/media/trash')).body.items;
    assert.equal((await b.boss.req('DELETE', `/api/admin/media/trash/${t2[0].id}`)).status, 200);
    assert.deepEqual((await b.boss.req('GET', '/api/admin/media/trash')).body.items, []);
    assert.deepEqual(readdirSync(join(root, 'home', '.nweb-trash')), ['.ignore']);
    assert.equal((await b.boss.req('DELETE', `/api/admin/media/trash/${t2[0].id}`)).status, 404);
  });

  test('发布时裁头尾：按截取的规则重新编码；发布不会自动发动态', async () => {
    const b = await setup();
    await enableUpload(b);
    const u = await uploadAll(b.alice, { fileName: 'trim.mov' });
    const pub = await b.alice.req('POST', `/api/videos/uploads/${u.id}/publish`, { json: { meta: { title: '裁过的' }, trim: { startSec: 3.2, endSec: 95 } } });
    assert.equal(pub.status, 202);
    await idle();
    const job = (await b.alice.req('GET', `/api/videos/jobs/${pub.body.job.id}`)).body.job;
    assert.deepEqual([job.status, job.result.mode], ['done', 'encode']);
    const cut = ff.calls.find((c) => c.mode);
    assert.deepEqual([cut.mode, cut.startSec, Math.round(cut.durationSec * 10) / 10], ['encode', 3.2, 91.8]);
    assert.equal(readFileSync(join(root, 'home', '裁过的.mp4'), 'utf8'), 'CLIP:encode:3.2');
    assert.deepEqual((await b.alice.req('GET', '/api/posts')).body.items, []);
  });
});

describe('快速截取', () => {
  const clip = (b, body = {}, id = 'm-1') => b.req('POST', `/api/videos/item/${id}/clips`, { json: { startSec: 754.2, endSec: 790, ...body } });

  test('重新编码 → 入片段文件夹 → Emby 认出 → 发动态：第一行链回原片起点，最后一行是片段的视频卡', async () => {
    const b = await setup();
    await enableUpload(b);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/item/m-1')).body.actions, { clip: true, snap: true, capture: true, serverFrame: true, manage: false });
    assert.deepEqual((await b.alice.req('GET', '/api/videos/item/x-movie')).body.actions, { clip: false, snap: false, capture: true, serverFrame: false, manage: false }); // 混合库没挂载
    const r = await clip(b.alice, { content: ' 名场面 ', tags: ['红楼梦', '经典'], visibility: 'public' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.deepEqual([r.body.job.kind, r.body.job.status, r.body.job.source, r.body.job.request], ['clip', 'queued', { itemId: 'm-1', title: 'Alpha' }, { startSec: 754.2, endSec: 790, name: '12:34' }]);
    assert.deepEqual((await b.alice.req('GET', '/api/posts')).body.items, []); // 动态在完成那一刻才出现
    await idle();
    const job = (await b.alice.req('GET', `/api/videos/jobs/${r.body.job.id}`)).body.job;
    assert.equal(job.status, 'done');
    assert.deepEqual({ ...job.result, postId: 0, itemId: 0 }, { postId: 0, itemId: 0, fileName: 'Alpha - 12-34.mp4', mode: 'encode', actualStartSec: 754.2, actualEndSec: 790 });
    // 编码参数：4K HEVC 10-bit 的原片 → HEVC Main10，码率跟原片
    const call = ff.calls.find((c) => c.mode);
    assert.deepEqual([call.mode, call.input, call.plan.codec, call.plan.outTenBit, call.plan.decoder, call.plan.bitrate, call.plan.gop], ['encode', join(root, 'movies', 'Alpha.mkv'), 'hevc', true, 'hevc_qsv', 30e6, 120]);
    assert.equal(readFileSync(join(root, 'home', '片段', 'Alpha - 12-34.mp4'), 'utf8'), 'CLIP:encode:754.2');
    assert.deepEqual(readdirSync(join(root, 'home', '.nweb-pending')), ['.ignore']);
    assert.deepEqual(emby.state.mediaUpdates.at(-1), { Path: join(root, 'home', '片段', 'Alpha - 12-34.mp4'), UpdateType: 'Created' });
    assert.equal(emby.state.items.get(job.result.itemId).Name, 'Alpha - 12:34'); // 片段在 Emby 里的名字是原样的（带冒号）

    const post = (await b.alice.req('GET', `/api/posts/${job.result.postId}`)).body.post;
    assert.equal(post.content, `[Alpha - 12:34](/videos/~watch/m-1?t=754)\n\n名场面\n\n#红楼梦 #经典\n\n[Alpha - 12:34](/videos/~watch/${job.result.itemId}?card=1)`);
    assert.deepEqual([post.visibility, post.author.username, post.tags], ['public', 'alice', ['红楼梦', '经典']]);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/mine')).body.items.map((x) => [x.itemId, x.kind]), [[job.result.itemId, 'clip']]);
    // 任务列表：active 没有了，不带 active 还能看到刚结束的；别人看不到
    assert.deepEqual((await b.alice.req('GET', '/api/videos/jobs?active=1')).body.items, []);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/jobs')).body.items.map((j) => j.id), [job.id]);
    assert.equal((await b.bob.req('GET', `/api/videos/jobs/${job.id}`)).status, 404);
  });

  test('剧集的影片名是「剧名 S01E01」；片段名自定义；没写正文和标签时只有两行链接；默认可见范围', async () => {
    const b = await setup();
    await enableUpload(b);
    const r = await clip(b.alice, { startSec: 5, endSec: 20, name: '开场' }, 'e-1');
    await idle();
    const job = (await b.alice.req('GET', `/api/videos/jobs/${r.body.job.id}`)).body.job;
    assert.deepEqual([job.status, job.result.fileName], ['done', 'Show S01E01 - 开场.mp4']);
    const post = (await b.alice.req('GET', `/api/posts/${job.result.postId}`)).body.post;
    assert.equal(post.content, `[Show S01E01 - 开场](/videos/~watch/e-1?t=5)\n\n[Show S01E01 - 开场](/videos/~watch/${job.result.itemId}?card=1)`);
    assert.equal(post.visibility, 'workspace');
  });

  test('硬件编码失败 → 自动改成直接截取：mode=copy，实际起点是之前最近的关键帧，扩展名跟原片；设置成 copy 时不试编码', async () => {
    const b = await setup();
    await enableUpload(b);
    ff.encodeOk = false;
    const r = await clip(b.alice);
    await idle();
    const job = (await b.alice.req('GET', `/api/videos/jobs/${r.body.job.id}`)).body.job;
    assert.deepEqual([job.status, job.mode, job.result.mode, job.result.actualStartSec, job.result.actualEndSec, job.result.fileName], ['done', 'copy', 'copy', 752.5, 790, 'Alpha - 12-34.mkv']);
    assert.deepEqual(ff.calls.filter((c) => c.mode).map((c) => c.mode), ['encode', 'copy']);
    assert.ok(nweb.logs.some((l) => String(l).includes('硬件重新编码失败，改为直接截取')));
    const post = (await b.alice.req('GET', `/api/posts/${job.result.postId}`)).body.post;
    assert.ok(post.content.startsWith('[Alpha - 12:34](/videos/~watch/m-1?t=752)')); // 链接指向真正的起点

    ff.calls.length = 0;
    ff.encodeOk = true;
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/video', { json: { clipMode: 'copy' } })).status, 200);
    const r2 = await clip(b.alice, { name: '第二段' });
    await idle();
    assert.deepEqual(ff.calls.filter((c) => c.mode).map((c) => c.mode), ['copy']);
    assert.equal((await b.alice.req('GET', `/api/videos/jobs/${r2.body.job.id}`)).body.job.result.mode, 'copy');
    // 两种都失败：任务失败，不发动态，临时文件清掉
    ff.copyOk = false;
    const before = (await b.alice.req('GET', '/api/posts')).body.items.length;
    const r3 = await clip(b.alice, { name: '第三段' });
    await idle();
    const j3 = (await b.alice.req('GET', `/api/videos/jobs/${r3.body.job.id}`)).body.job;
    assert.deepEqual([j3.status, j3.error.code], ['failed', 'ffmpeg_failed']);
    assert.equal((await b.alice.req('GET', '/api/posts')).body.items.length, before);
    assert.deepEqual(readdirSync(join(root, 'home', '.nweb-pending')), ['.ignore']);
  });

  test('参数与前提：范围、名字、可见范围、看不到的条目、没挂载的原片、片段库没配、没有 ffmpeg', async () => {
    const b = await setup();
    assert.equal((await clip(b.alice)).body.error.code, 'clip_unavailable');
    await enableUpload(b);
    for (const [body, code] of [[{ endSec: 754.5 }, 'bad_range'], [{ startSec: -1 }, 'bad_range'], [{ startSec: 0, endSec: 1900 }, 'bad_range'], [{ endSec: 99999 }, 'bad_range'],
      [{ name: 'a/b' }, 'bad_name'], [{ visibility: 'everyone' }, 'bad_visibility'], [{ tags: ['a b'] }, 'bad_request'], [{ content: 'x'.repeat(9000) }, 'content_too_long']]) {
      const r = await clip(b.alice, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, code, JSON.stringify(r.body));
    }
    assert.equal((await clip(b.alice, {}, 'm-secret')).status, 404);
    assert.equal((await clip(b.alice, { startSec: 1, endSec: 5 }, 'x-movie')).body.error.code, 'source_not_mounted');
    assert.equal((await clip(b.carol)).body.error.code, 'emby_not_bound');
    assert.equal(ff.calls.filter((c) => c.mode).length, 0);
    ff.has = false;
    nweb.reopen();
    assert.equal((await clip(b.alice)).body.error.code, 'ffmpeg_unavailable');
  });

  test('Emby 迟迟没认出来：失败 emby_import_timeout（文件已在片段文件夹），重试后完成并发动态；编码中可取消', async () => {
    const b = await setup({ videoOpts: { importTimeoutMs: 30 } });
    await enableUpload(b);
    emby.state.autoScan = false;
    const r = await clip(b.alice);
    await idle();
    let job = (await b.alice.req('GET', `/api/videos/jobs/${r.body.job.id}`)).body.job;
    assert.deepEqual([job.status, job.error.code], ['failed', 'emby_import_timeout']);
    const path = join(root, 'home', '片段', 'Alpha - 12-34.mp4');
    assert.ok(existsSync(path));
    assert.deepEqual((await b.alice.req('GET', '/api/posts')).body.items, []);
    emby.scan(path);
    const again = await b.alice.req('POST', `/api/videos/jobs/${job.id}/retry`);
    assert.equal(again.body.job.status, 'importing');
    await idle();
    job = (await b.alice.req('GET', `/api/videos/jobs/${job.id}`)).body.job;
    assert.equal(job.status, 'done');
    assert.equal((await b.alice.req('GET', '/api/posts')).body.items.length, 1);
    assert.equal((await b.alice.req('POST', `/api/videos/jobs/${job.id}/retry`)).body.error.code, 'job_not_retryable');

    // 取消：编码中的任务被打断，不留文件、不发动态
    ff.hold = true;
    const c = await clip(b.alice, { name: '要取消的' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await b.alice.req('GET', `/api/videos/jobs/${c.body.job.id}`)).body.job.status, 'running');
    assert.equal((await b.alice.req('DELETE', `/api/videos/jobs/${c.body.job.id}`)).body.job.status, 'canceled');
    await idle();
    assert.equal((await b.alice.req('GET', `/api/videos/jobs/${c.body.job.id}`)).body.job.status, 'canceled');
    assert.equal(existsSync(join(root, 'home', '片段', 'Alpha - 要取消的.mp4')), false);
    assert.deepEqual(readdirSync(join(root, 'home', '.nweb-pending')), ['.ignore']);
    assert.equal((await b.alice.req('DELETE', `/api/videos/jobs/${c.body.job.id}`)).body.error.code, 'job_not_cancelable');
    assert.equal((await b.alice.req('GET', '/api/posts')).body.items.length, 1);
  });
});

describe('实时事件', () => {
  test('video.job 只发给发起人（排队、进行、入库、完成各一次以上）；video.capture 在发出时发给本人', async () => {
    const b = await setup();
    await enableUpload(b);
    const { openEvents } = await import('./chat-helpers.mjs');
    const mine = await openEvents(nweb, b.alice); await mine.next('ready');
    const others = await openEvents(nweb, b.bob); await others.next('ready');
    const r = await b.alice.req('POST', '/api/videos/item/m-1/clips', { json: { startSec: 1, endSec: 9 } });
    await idle();
    let last;
    for (;;) { last = (await mine.next('video.job')).data.job; if (last.status === 'done') break; }
    assert.deepEqual([last.id, last.result.mode], [r.body.job.id, 'encode']);
    const seen = mine.ofType('video.job').map((e) => e.data.job.status);
    for (const st of ['running', 'importing', 'done']) assert.ok(seen.includes(st), st);
    ff.frameOk = false;
    const c = await b.alice.req('POST', '/api/videos/item/m-1/captures', { form: form({ positionSec: '5', image: new File([JPG], 'f.jpg', { type: 'image/jpeg' }) }) });
    await idle();
    const ev = (await mine.next('video.capture')).data.capture;
    assert.deepEqual([ev.id, ev.status, typeof ev.postId], [c.body.capture.id, 'sent', 'string']);
    // 管理员改了可上传的库：所有人收到 config.changed（groups: media）
    await enableUpload(b);
    assert.deepEqual((await others.next('config.changed')).data, { groups: ['media'] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(others.ofType('video.job'), []);
    assert.deepEqual(others.ofType('video.capture'), []);
  });
});

describe('吸附', () => {
  test('起点、止点各自在前后 3 秒里找：黑场优先取中点；场景突变起点用新镜头第一帧、止点用前一帧；找不到返回 null', async () => {
    const b = await setup();
    await enableUpload(b);
    ff.analysis = { black: [{ start: 752, end: 752.5 }], white: [], scenes: [753.9, 791] };
    const r = await b.alice.req('POST', '/api/videos/item/m-1/snap', { json: { startSec: 754.2, endSec: 790 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { windowSec: 3, start: { requestedSec: 754.2, snappedSec: 752.25, reason: 'black' }, end: { requestedSec: 790, snappedSec: 790.983, reason: 'scene' } });
    const calls = ff.calls.filter((c) => c.analyze);
    assert.deepEqual(calls.map((c) => [Math.round(c.fromSec * 10) / 10, c.durationSec]), [[751.2, 6], [787, 6]]);
    ff.analysis = { black: [], white: [], scenes: [] };
    assert.deepEqual((await b.alice.req('POST', '/api/videos/item/m-1/snap', { json: { startSec: 10 } })).body, { windowSec: 3, start: { requestedSec: 10, snappedSec: null, reason: null } });
    assert.equal((await b.alice.req('POST', '/api/videos/item/m-1/snap', { json: {} })).body.error.code, 'bad_range');
    assert.equal((await b.alice.req('POST', '/api/videos/item/x-movie/snap', { json: { startSec: 1 } })).body.error.code, 'snap_unavailable');
    assert.equal((await b.bob.req('POST', '/api/videos/item/e-1/snap', { json: { startSec: 1 } })).status, 404);
  });
});

describe('拍摄', () => {
  const shoot = (b, fields = {}, id = 'm-1') => b.req('POST', `/api/videos/item/${id}/captures`, { form: form({ positionSec: '754.9', image: new File([JPG], 'f.jpg', { type: 'image/jpeg' }), ...fields }) });

  test('交帧后什么都不做：到点服务端自己发出（离开播放器也照常）；第一行是「影片名 - 时间点」链接，带截图附件', async () => {
    const b = await setup();
    ff.frameOk = false; // 后端取不到原始帧 → 用前端交来的
    const r = await shoot(b.alice);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const c = r.body.capture;
    assert.deepEqual([c.status, c.itemId, c.positionSec, c.title, c.visibility, c.frameSource, c.postId, c.image], ['scheduled', 'm-1', 754, 'Alpha - 12:34', 'workspace', 'client', null, `/api/videos/captures/${c.id}/image`]);
    const img = await raw(b.alice, c.image);
    assert.deepEqual([img.res.status, img.res.headers.get('content-type'), img.buf.equals(Buffer.from(JPG))], [200, 'image/jpeg', true]);
    assert.equal((await raw(b.bob, c.image)).res.status, 404);
    assert.deepEqual((await b.alice.req('GET', '/api/posts')).body.items, []);
    await idle();
    const sent = (await b.alice.req('GET', `/api/videos/captures/${c.id}`)).body.capture;
    assert.equal(sent.status, 'sent');
    const post = (await b.alice.req('GET', `/api/posts/${sent.postId}`)).body.post;
    assert.equal(post.content, '[Alpha - 12:34](/videos/~watch/m-1?t=754)');
    assert.deepEqual([post.visibility, post.attachments.length, post.attachments[0].type, post.attachments[0].filename], ['workspace', 1, 'image/jpeg', 'Alpha - 12-34.jpg']);
    assert.ok((await raw(b.alice, post.attachments[0].url)).buf.equals(Buffer.from(JPG)));
    // 已发出的：再点胶囊 / 放弃都告诉前端那条动态的 id
    const late = await b.alice.req('POST', `/api/videos/captures/${c.id}/hold`);
    assert.deepEqual([late.status, late.body.error.code, late.body.error.postId], [409, 'already_sent', sent.postId]);
    assert.equal((await b.alice.req('DELETE', `/api/videos/captures/${c.id}`)).body.error.code, 'already_sent');
  });

  test('后端取得到原片：用原始分辨率的那一帧（frameSource=server），前端可以不交图；都没有 → 422', async () => {
    const b = await setup();
    const r = await b.alice.req('POST', '/api/videos/item/m-1/captures', { form: form({ positionSec: '3661', visibility: 'private' }) });
    assert.deepEqual([r.status, r.body.capture.frameSource, r.body.capture.title, r.body.capture.visibility], [201, 'server', 'Alpha - 1:01:01', 'private']);
    assert.deepEqual(ff.calls.at(-1), { frame: join(root, 'movies', 'Alpha.mkv'), t: 3661, width: 0 });
    await idle();
    const post = (await b.alice.req('GET', '/api/posts')).body.items[0];
    assert.ok((await raw(b.alice, post.attachments[0].url)).buf.equals(FRAME));
    assert.equal(post.content, '[Alpha - 1:01:01](/videos/~watch/m-1?t=3661)');
    // 没挂载的原片、前端也没交图
    const none = await b.alice.req('POST', '/api/videos/item/x-movie/captures', { form: form({ positionSec: '5' }) });
    assert.deepEqual([none.status, none.body.error.code], [422, 'frame_required']);
    assert.equal((await shoot(b.alice, { positionSec: 'abc' })).status, 400);
    assert.equal((await shoot(b.alice, { image: new File([new Uint8Array([1, 2, 3, 4, 5])], 'x.jpg') })).status, 400);
    assert.equal((await shoot(b.alice, {}, 'm-secret')).status, 404);
    assert.equal((await shoot(b.carol)).body.error.code, 'emby_not_bound');
  });

  test('点胶囊：不再自动发；写正文、改权限后手动发；放弃则不发', async () => {
    const b = await setup({ videoOpts: { captureDelayMs: 60 } });
    ff.frameOk = false;
    const c = (await shoot(b.alice)).body.capture;
    assert.equal((await b.alice.req('POST', `/api/videos/captures/${c.id}/send`, { json: {} })).body.error.code, 'capture_not_held');
    assert.equal((await b.bob.req('POST', `/api/videos/captures/${c.id}/hold`)).status, 404);
    assert.equal((await b.alice.req('POST', `/api/videos/captures/${c.id}/hold`)).body.capture.status, 'held');
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual((await b.alice.req('GET', '/api/posts')).body.items, []);
    const s = await b.alice.req('POST', `/api/videos/captures/${c.id}/send`, { json: { content: '这一幕', visibility: 'public' } });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.deepEqual([s.body.capture.status, s.body.post.id, s.body.post.content, s.body.post.visibility, s.body.post.attachments.length, s.body.post.can.edit],
      ['sent', s.body.capture.postId, '[Alpha - 12:34](/videos/~watch/m-1?t=754)\n\n这一幕', 'public', 1, true]);
    assert.equal((await b.alice.req('POST', `/api/videos/captures/${c.id}/send`, { json: {} })).body.error.code, 'already_sent');

    const d = (await shoot(b.alice)).body.capture;
    assert.equal((await b.alice.req('DELETE', `/api/videos/captures/${d.id}`)).status, 200);
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await b.alice.req('GET', '/api/posts')).body.items.length, 1);
    assert.equal((await raw(b.alice, d.image)).res.status, 404);
  });

  test('服务重启：还没发出的拍摄在启动时补发', async () => {
    const b = await setup({ videoOpts: { captureDelayMs: 3600_000 } });
    ff.frameOk = false;
    const c = (await shoot(b.alice)).body.capture;
    nweb.app.hub.stop();
    const { createApp } = await import('../../src/server.mjs');
    let clock = Date.now() + 2 * 3600_000; // 重启时已经过了该发的时间
    nweb.app = createApp({ config: nweb.config, db: nweb.db, log: () => {}, now: () => clock, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), videoOpts: { ff } });
    nweb.app.video.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const got = (await b.alice.req('GET', `/api/videos/captures/${c.id}`)).body.capture;
    assert.equal(got.status, 'sent');
    assert.equal((await b.alice.req('GET', '/api/posts')).body.items.length, 1);
  });
});

describe('「;」搜索', () => {
  const search = (b, q, extra = '') => b.req('GET', `/api/embed/search?service=videos&q=${encodeURIComponent(q)}${extra}`);

  test('拆出时间点和季集；只搜自己看得到的激活库；返回能直接插进正文的 Markdown', async () => {
    const b = await setup();
    const r = await search(b.alice, 'show s01e02 [12:34]');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.query, { text: 'show', season: 1, episode: 2, startSec: 754 });
    assert.deepEqual(r.body.items.map((i) => [i.id, i.kind, i.title, i.subtitle, i.season, i.episode, i.startSec, i.link.markdown]),
      [['e-2', 'episode', 'Show S01E02', 'Second', 1, 2, 754, '[Show S01E02 - 12:34](/videos/~watch/e-2?t=754&card=1)']]);
    assert.ok(r.body.items[0].thumb.startsWith('/api/videos/item/e-2/image/Primary'));
    // 没带季集：剧集展开成前几集；电影直接出；没给时间点时链接没有 t
    const s = await search(b.alice, 'Show');
    assert.deepEqual(s.body.items.map((i) => i.id), ['e-1', 'e-2', 'e-3']);
    const m = await search(b.alice, '；alpha ［1:02:03］'.slice(1));
    assert.deepEqual(m.body.items.map((i) => [i.id, i.kind, i.startSec, i.link.text, i.link.url, i.poster !== null]), [['m-1', 'movie', 3723, 'Alpha - 1:02:03', '/videos/~watch/m-1?t=3723&card=1', true]]);
    assert.equal((await search(b.alice, 'bravo')).body.items[0].link.markdown, '[Bravo](/videos/~watch/m-2?card=1)');
    assert.deepEqual((await search(b.alice, 'alpha [99:00:00]')).body.items.map((i) => i.startSec), [0]); // 超过片长的时间点不用
    // 看不到的库搜不到；bob 只看得到电影
    assert.deepEqual((await search(b.alice, 'secret')).body.items, []);
    assert.deepEqual((await search(b.bob, 'show')).body.items, []);
    assert.deepEqual((await search(b.alice, '  [1:00]')).body.items, []);
    assert.equal((await search(b.alice, 'a', '&limit=1')).body.items.length, 1);
    assert.equal((await b.alice.req('GET', '/api/embed/search?service=photos&q=a')).body.error.code, 'bad_service');
    assert.equal((await search(b.alice, 'a', '&limit=99')).status, 400);
    assert.equal((await search(b.carol, 'a')).body.error.code, 'emby_not_bound');
    assert.equal((await search(browser(nweb), 'a')).status, 401);
  });
});

describe('普通动态的视频入库', () => {
  const target = { libraryId: 'lib-home2', folder: '动态' };
  const videoFile = () => new File([MP4], '随帖视频.mp4', { type: 'video/mp4' });
  test('直传、草稿发布、编辑新增保留 attachment UID；取消、无权复用、移除和改私密', async () => {
    const b = await setup();
    await enableUpload(b, { posts: target });
    const send = async (actor, fields) => {
      const r = await actor.req('POST', '/api/posts', { form: form(fields) });
      assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.post;
    };
    const stage = async () => (await b.carol.req('POST', '/api/attachments', { form: form({file:videoFile()}) })).body.attachment;
    const first = await stage();
    const old = nweb.app.store.attachments.get(first.id);
    const source = nweb.app.store.attachments.source(old).path;
    const cancelled = await stage();
    assert.equal((await b.carol.req('DELETE', '/api/attachments/' + cancelled.id)).status, 200);
    const drafted = await send(b.carol, {content:'草稿', visibility:'private',draft:'true',attachmentIds:JSON.stringify([first.id])});
    const dir = join(root, 'home', '动态');
    assert.equal(existsSync(dir),false);
    const pubPath = '/api/public/att/' + first.id;
    assert.equal((await raw(null,pubPath)).res.status,404);
    const postPath = '/api/posts/' + drafted.id;
    const publish = await b.carol.req('PATCH',postPath,{json:{draft:false,visibility:'public',baseRev:drafted.rev}});
    assert.equal(publish.status,200,JSON.stringify(publish.body));
    await idle();
    const scanned = emby.state.mediaUpdates.at(-1).Path;
    assert.deepEqual(readFileSync(scanned),Buffer.from(MP4));
    assert.equal(existsSync(source),false);
    const range = await raw(null,pubPath,{range:'bytes=2-6'});
    assert.equal(range.res.status,206);
    assert.deepEqual(range.buf,Buffer.from(MP4).subarray(2,7));
    assert.equal((await raw(b.bob,'/api/posts/att/'+first.id)).res.status,200);
    const clipped = await b.bob.req('POST','/api/posts',{form:form({attachmentIds:JSON.stringify([first.id])})});
    assert.equal(clipped.status,400);
    const second = await stage();
    const edit = await b.carol.req('PATCH',postPath,{json:{attachmentIds:[second.id], visibility:'private'}});
    assert.equal(edit.status,200,JSON.stringify(edit.body)); await idle();
    assert.equal((await raw(null,pubPath)).res.status,404);
    assert.equal((await raw(b.bob,'/api/posts/att/'+second.id)).res.status,404);
    assert.equal((await raw(b.carol,'/api/posts/att/'+second.id)).res.status,200);
    const direct = await send(b.carol,{content:'表单直传',visibility:'workspace',files:videoFile()}); await idle();
    assert.equal(direct.attachments.length,1);
    assert.equal(readdirSync(dir).length,3);
    assert.deepEqual((await raw(b.bob,direct.attachments[0].url)).buf,Buffer.from(MP4));
  });
  test('数据库暂存与多附件回滚：第二个目标冲突时原件和外来文件都保留', async () => {
    const b = await setup(); await enableUpload(b, { posts: target });
    nweb.store.instance.put('STORAGE', { storageType: 'DATABASE' });
    const upload = async () => (await b.carol.req('POST', '/api/attachments', { form: form({ file: videoFile() }) })).body.attachment.id;
    const a = await upload(), other = await upload();
    const dir = join(root, 'home', target.folder);
    mkdirSync(dir, { recursive: true });
    const occupied = join(dir, '随帖视频-' + other + '.mp4');
    writeFileSync(occupied, 'existing');
    const send = () => b.carol.req('POST', '/api/posts', { form: form({ content: 'two', attachmentIds: JSON.stringify([a, other]) }) });
    const collision = await send();
    assert.ok(collision.status >= 400);
    assert.equal(readFileSync(occupied, 'utf8'), 'existing');
    assert.equal(readdirSync(dir).length, 1);
    for (const uid of [a, other]) {
      const row = nweb.store.attachments.get(uid);
      assert.equal(row.memo_id, null);
      assert.deepEqual(nweb.store.attachments.source(row).buffer, Buffer.from(MP4));
    }
    rmSync(occupied);
    assert.equal((await send()).status, 201);
    await idle();
    assert.equal(readdirSync(dir).length, 2);
    assert.equal(nweb.store.attachments.get(a).storage_type, 'EMBY_POST');
    assert.deepEqual((await raw(b.carol, '/api/posts/att/' + a)).buf, Buffer.from(MP4));
  });
  test('配置的动态库卸载时拒绝发布，原上传保留，可重试', async () => {
    const b=await setup(); await enableUpload(b,{posts:target});
    const r=await b.carol.req('POST','/api/attachments',{form:form({file:videoFile()})});
    const uid=r.body.attachment.id;
    rmSync(join(root,'home'),{recursive:true});
    const send=()=>b.carol.req('POST','/api/posts',{form:form({content:'重试',attachmentIds:JSON.stringify([uid])})});
    assert.equal((await send()).status,503);
    assert.equal(nweb.app.store.attachments.get(uid).memo_id,null);
    mkdirSync(join(root,'home'));
    assert.equal((await send()).status,201); await idle();
    assert.equal(emby.state.mediaUpdates.length,1);
  });
});

describe('动态里的视频卡：权限跟动态走', () => {
  const publish = async (b, content, visibility) => {
    const r = await b.req('POST', '/api/posts', { form: form({ content, ...(visibility ? { visibility } : {}) }) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.post;
  };

  test('动态视频卡按当前 viewer 的 Emby 权限显示并拦截；公开动态访客仍可看；私密动态别人不行', async () => {
    const b = await setup();
    const post = await publish(b.alice, '看这段\n\n[Show S01E01 - 0:05](/videos/~watch/e-1?t=5&card=1)\n\n[普通链接](/videos/~watch/m-2?t=9)', 'workspace');
    // bob 在 Emby 里看不到剧集库，carol 没绑定：保留动态卡但显示无权限占位，实际流也拒绝；alice 正常播放。
    for (const who of [b.carol, b.bob, b.alice]) {
      const list = await who.req('GET', `/api/posts/${post.id}/embeds`);
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.equal(list.body.items.length, 1); // 没有 card=1 的只是普通链接
      const card = list.body.items[0];
      if (who !== b.alice) {
        assert.deepEqual([card.itemId, card.startSec, card.available, card.reason], ['e-1', 5, false, 'permission']);
        assert.deepEqual(Object.keys(card).sort(), ['available', 'itemId', 'pageUrl', 'reason', 'startSec']);
        assert.equal((await raw(who, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
        continue;
      }
      assert.deepEqual([card.itemId, card.startSec, card.available, card.kind, card.title, card.durationSec, card.pageUrl], ['e-1', 5, true, 'episode', 'Show S01E01 - 0:05', 2400, '/videos/~watch/e-1']);
      assert.deepEqual(card.playback, { direct: `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`, hls: `/api/posts/${post.id}/embeds/e-1/hls/master.m3u8`, directPlayable: card.playback.directPlayable, auto: `/api/posts/${post.id}/embeds/e-1/stream` });
      const s = await raw(who, card.playback.direct, { range: 'bytes=0-9' });
      assert.deepEqual([s.res.status, s.buf.equals(VIDEO_BYTES.subarray(0, 10))], [206, true]);
      const img = await raw(who, card.thumb);
      assert.deepEqual([img.res.status, img.buf.toString().startsWith('IMG:e-1:Primary')], [200, true]);
    }
    // 不在这条动态里的条目、普通链接指向的条目：不行
    assert.equal((await raw(b.carol, `/api/posts/${post.id}/embeds/m-1/stream?mode=direct`)).res.status, 404);
    assert.equal((await raw(b.carol, `/api/posts/${post.id}/embeds/m-2/stream?mode=direct`)).res.status, 404);
    // 访客：workspace 动态看不到
    assert.equal((await browser(nweb).req('GET', `/api/public/posts/${post.id}/embeds`)).status, 404);
    assert.equal((await raw(null, `/api/public/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
    assert.equal((await browser(nweb).req('GET', `/api/posts/${post.id}/embeds`)).status, 401);
    // 没经过 Emby 的进度 / 已看接口；播放不记到任何人名下
    assert.deepEqual(emby.state.playback, []);

    // 改成公开：访客可看可播
    assert.equal((await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { visibility: 'public' } })).status, 200);
    const pub = await browser(nweb).req('GET', `/api/public/posts/${post.id}/embeds`);
    assert.deepEqual([pub.status, pub.body.items[0].available, pub.body.items[0].playback.auto], [200, true, `/api/public/posts/${post.id}/embeds/e-1/stream`]);
    const ps = await raw(null, `/api/public/posts/${post.id}/embeds/e-1/stream?mode=direct`, { range: 'bytes=0-4' });
    assert.deepEqual([ps.res.status, ps.buf.length], [206, 5]);
    assert.equal(ps.res.headers.get('cache-control'), 'private, no-store');
    assert.equal((await raw(null, pub.body.items[0].thumb)).res.status, 200);
    // 公开动态的已登录入口也必须按当前 viewer 重新判权限，不能借公开可见性绕过 Emby 库限制。
    const restricted = await b.bob.req('GET', `/api/posts/${post.id}/embeds`);
    assert.deepEqual([restricted.status, restricted.body.items[0].itemId, restricted.body.items[0].available, restricted.body.items[0].reason], [200, 'e-1', false, 'permission']);
    assert.equal((await raw(b.bob, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
    // 响应里没有 Emby 的地址和令牌
    assert.ok(!JSON.stringify(pub.body).includes(emby.url));

    // 改成私密：立即失效（别人、访客都不行），作者自己还可以
    assert.equal((await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { visibility: 'private' } })).status, 200);
    assert.equal((await raw(b.carol, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
    assert.equal((await raw(null, `/api/public/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
    assert.equal((await raw(b.alice, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 200);
    // 作者把卡从正文里删掉：失效
    assert.equal((await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { visibility: 'workspace', content: '没有卡了' } })).status, 200);
    assert.deepEqual((await b.carol.req('GET', `/api/posts/${post.id}/embeds`)).body.items, []);
    assert.equal((await raw(b.carol, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
  });

  test('隐藏库视频卡：无权 viewer 返回 reason=permission，资源端点拒绝；有权 reader 与匿名公开入口正常播放', async () => {
    const b = await setup();
    const post = await publish(b.alice, '[隐藏库剧集](/videos/~watch/e-1?card=1)', 'public');

    const restricted = await b.bob.req('GET', `/api/posts/${post.id}/embeds`);
    assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
    assert.deepEqual(restricted.body.items.map((card) => [card.itemId, card.available, card.reason]), [['e-1', false, 'permission']]);
    assert.equal((await raw(b.bob, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`)).res.status, 404);
    assert.equal((await raw(b.bob, `/api/posts/${post.id}/embeds/e-1/image/Primary?v=t-e-1`)).res.status, 404);

    const owner = await b.alice.req('GET', `/api/posts/${post.id}/embeds`);
    assert.equal(owner.body.items[0].available, true);
    assert.equal((await raw(b.alice, `/api/posts/${post.id}/embeds/e-1/stream?mode=direct`, { range: 'bytes=0-4' })).res.status, 206);

    const guest = await browser(nweb).req('GET', `/api/public/posts/${post.id}/embeds`);
    assert.deepEqual([guest.status, guest.body.items[0].available], [200, true]);
    assert.equal((await raw(null, `/api/public/posts/${post.id}/embeds/e-1/stream?mode=direct`, { range: 'bytes=0-4' })).res.status, 206);
    const loggedPublic = await b.bob.req('GET', `/api/public/posts/${post.id}/embeds`);
    assert.deepEqual([loggedPublic.status, loggedPublic.body.error.code], [403, 'emby_not_bound']);
  });

  test('不能靠手写链接把自己看不到的视频嵌出去；作者解绑后他嵌的卡不可用；评论里的卡跟评论所在的动态', async () => {
    const b = await setup();
    // bob 在 Emby 里看不到剧集和私密库：他手写的卡对谁都不可用
    const sneaky = await publish(b.bob, '[x](/videos/~watch/m-secret?card=1)\n\n[y](/videos/~watch/e-1?card=1)\n\n[z](/videos/~watch/m-1?card=1)', 'public');
    const list = (await b.alice.req('GET', `/api/posts/${sneaky.id}/embeds`)).body.items;
    assert.deepEqual(list.map((c) => [c.itemId, c.available]), [['m-secret', false], ['e-1', false], ['m-1', true]]);
    assert.deepEqual(Object.keys(list[0]).sort(), ['available', 'itemId', 'pageUrl', 'startSec']);
    assert.equal(Object.hasOwn(list[0], 'reason'), false);
    for (const id of ['m-secret', 'e-1']) {
      assert.equal((await raw(b.alice, `/api/posts/${sneaky.id}/embeds/${id}/stream?mode=direct`)).res.status, 404);
      assert.equal((await raw(null, `/api/public/posts/${sneaky.id}/embeds/${id}/stream?mode=direct`)).res.status, 404);
    }
    assert.equal((await raw(null, `/api/public/posts/${sneaky.id}/embeds/m-1/stream?mode=direct`)).res.status, 200);
    // carol（没绑定）写的卡：不可用
    const carols = await publish(b.carol, '[z](/videos/~watch/m-1?card=1)');
    assert.deepEqual((await b.alice.req('GET', `/api/posts/${carols.id}/embeds`)).body.items.map((c) => c.available), [false]);
    // 评论里的卡
    const host = await publish(b.alice, '正文', 'workspace');
    const cm = await b.alice.req('POST', `/api/posts/${host.id}/comments`, { form: form({ content: '[Alpha](/videos/~watch/m-1?t=3&card=1)' }) });
    assert.equal(cm.status, 201, JSON.stringify(cm.body));
    const cid = cm.body.comment.id;
    assert.deepEqual((await b.alice.req('GET', `/api/posts/${cid}/embeds`)).body.items.map((c) => [c.itemId, c.startSec, c.available]), [['m-1', 3, true]]);
    assert.equal((await raw(b.alice, `/api/posts/${cid}/embeds/m-1/stream?mode=direct`)).res.status, 200);
    // bob 解绑 Emby：他那条公开动态里原本可用的卡也不可用了
    assert.equal((await b.bob.req('DELETE', '/api/emby/binding')).status, 200);
    assert.deepEqual((await b.alice.req('GET', `/api/posts/${sneaky.id}/embeds`)).body.items.map((c) => c.available), [false, false, false]);
    assert.equal((await raw(null, `/api/public/posts/${sneaky.id}/embeds/m-1/stream?mode=direct`)).res.status, 404);
  });

  test('截取发出的动态：片段的卡能被没绑定的人播放（片段库不必是激活的一栏）', async () => {
    const b = await setup();
    await enableUpload(b);
    // 把 VLOG 库从激活的视频库里去掉：片段库仍然算数
    assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }] } })).status, 200);
    const r = await b.alice.req('POST', '/api/videos/item/m-1/clips', { json: { startSec: 10, endSec: 20, visibility: 'public' } });
    await idle();
    const job = (await b.alice.req('GET', `/api/videos/jobs/${r.body.job.id}`)).body.job;
    assert.equal(job.status, 'done', JSON.stringify(job));
    const cards = (await browser(nweb).req('GET', `/api/public/posts/${job.result.postId}/embeds`)).body.items;
    assert.deepEqual(cards.map((c) => [c.itemId, c.available, c.title]), [[job.result.itemId, true, 'Alpha - 0:10']]);
    // 匿名公开入口仍由服务账号代取；登录用户则按自己的库权限检查。
    assert.equal((await raw(null, `/api/public/posts/${job.result.postId}/embeds/${job.result.itemId}/stream?mode=direct`)).res.status, 200);
  });
});

describe('附件的拍摄位置、按引用附的图库照片', () => {
  test('lat / lng / takenAt：随文件或已传附件一起交，校验范围，看得到动态的人（含公开动态的访客）原样看到；没交就没有这几个键', async () => {
    const b = await setup();
    const pre = await b.alice.req('POST', '/api/attachments', { form: form({ file: new File([JPG], 'pre.jpg', { type: 'image/jpeg' }) }) });
    const preId = pre.body.attachment.id;
    const f = new FormData();
    f.append('content', '三张');
    f.append('visibility', 'public');
    f.append('files', new File([JPG], 'a.jpg', { type: 'image/jpeg' }));
    f.append('files', new File([PNG], 'b.png', { type: 'image/png' }));
    f.append('attachmentIds', preId);
    f.append('mediaMeta', JSON.stringify([{ file: 0, lat: 35.68, lng: 139.76, takenAt: '2026-08-01T03:04:05.000Z' }, { attachmentId: preId, lat: -33.86, lng: 151.2 }]));
    const r = await b.alice.req('POST', '/api/posts', { form: f });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const byName = (post) => Object.fromEntries(post.attachments.map((a) => [a.filename, a]));
    const mine = byName(r.body.post);
    assert.deepEqual([mine['a.jpg'].lat, mine['a.jpg'].lng, mine['a.jpg'].takenAt], [35.68, 139.76, '2026-08-01T03:04:05.000Z']);
    assert.deepEqual([mine['pre.jpg'].lat, mine['pre.jpg'].lng, 'takenAt' in mine['pre.jpg']], [-33.86, 151.2, false]);
    assert.deepEqual(['lat' in mine['b.png'], 'lng' in mine['b.png'], 'takenAt' in mine['b.png']], [false, false, false]);
    // 别的成员、访客看到的一样
    for (const got of [(await b.bob.req('GET', `/api/posts/${r.body.post.id}`)).body.post, (await browser(nweb).req('GET', `/api/public/posts/${r.body.post.id}`)).body.post,
      (await browser(nweb).req('GET', '/api/public/posts')).body.items[0], (await b.bob.req('GET', '/api/posts')).body.items[0]]) {
      assert.deepEqual([byName(got)['a.jpg'].lat, byName(got)['a.jpg'].lng, byName(got)['a.jpg'].takenAt, byName(got)['pre.jpg'].lat], [35.68, 139.76, '2026-08-01T03:04:05.000Z', -33.86]);
    }
    // 之后改 / 清掉：只有上传者
    const aId = mine['a.jpg'].id;
    assert.equal((await b.bob.req('PATCH', `/api/attachments/${aId}`, { json: { lat: 1, lng: 1 } })).status, 404);
    const cleared = await b.alice.req('PATCH', `/api/attachments/${aId}`, { json: { lat: null, lng: null } });
    assert.deepEqual(['lat' in cleared.body.attachment, cleared.body.attachment.takenAt], [false, '2026-08-01T03:04:05.000Z']);
    const viaPost = await b.alice.req('PATCH', `/api/posts/${r.body.post.id}`, { json: { mediaMeta: [{ attachmentId: aId, lat: 1.5, lng: -2.5, takenAt: null }] } });
    assert.deepEqual([byName(viaPost.body.post)['a.jpg'].lat, byName(viaPost.body.post)['a.jpg'].lng, 'takenAt' in byName(viaPost.body.post)['a.jpg']], [1.5, -2.5, false]);
    // 改文件名的旧用法不受影响
    assert.equal((await b.alice.req('PATCH', `/api/attachments/${aId}`, { json: { filename: 'renamed.jpg' } })).body.attachment.lat, 1.5);

    // 校验：越界、NaN、只给一个、字符串、指到没带的文件、不认识的键
    for (const bad of [[{ file: 0, lat: 91, lng: 0 }], [{ file: 0, lat: 0, lng: 181 }], [{ file: 0, lat: 1 }], [{ file: 0, lat: '1', lng: 2 }], [{ file: 0, lat: null, lng: 2 }],
      [{ file: 3, lat: 1, lng: 2 }], [{ file: 0, lat: 1, lng: 2, alt: 3 }], [{ lat: 1, lng: 2 }], [{ file: 0, takenAt: 'yesterday' }], { file: 0 }]) {
      const g = new FormData();
      g.append('files', new File([JPG], 'a.jpg', { type: 'image/jpeg' }));
      g.append('mediaMeta', JSON.stringify(bad));
      const x = await b.alice.req('POST', '/api/posts', { form: g });
      assert.deepEqual([x.status, x.body.error.code], [400, 'bad_media_meta'], JSON.stringify(bad));
    }
    const nan = new FormData();
    nan.append('files', new File([JPG], 'a.jpg', { type: 'image/jpeg' }));
    nan.append('mediaMeta', '[{"file":0,"lat":NaN,"lng":1}]');
    assert.equal((await b.alice.req('POST', '/api/posts', { form: nan })).body.error.code, 'bad_media_meta');
    assert.equal((await b.alice.req('PATCH', `/api/attachments/${aId}`, { json: { lat: 1e400, lng: 1 } })).status, 400);
  });

  test('按引用附图库照片：不复制文件；权限跟动态走、后端代取；原件删了动态还在、取图 404；发出时打「用过」的记号', async () => {
    const b = await setup();
    const f = new FormData();
    f.append('visibility', 'workspace');
    f.append('libraryMedia', JSON.stringify([{ source: 'library', id: 'p-root1', type: 'photo', lat: 35.1, lng: 139.2, thumbUrl: 'ignored' }, { source: 'library', id: 'v-root1', type: 'video' }]));
    const r = await b.alice.req('POST', '/api/posts', { form: f }); // 只有引用、没有正文和文件也能发
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const post = r.body.post;
    assert.deepEqual(post.attachments, []);
    assert.equal(post.libraryMedia.length, 2);
    const [p, v] = post.libraryMedia;
    assert.match(p.refId, /^r_[0-9a-f]{24}$/);
    assert.deepEqual({ ...p, refId: 0, takenAt: 0 }, { refId: 0, addedBy: post.authorId, source: 'library', provider: 'emby', id: 'p-root1', type: 'photo', width: 4032, height: 3024, lat: 35.1, lng: 139.2, takenAt: 0,
      url: `/api/posts/${post.id}/media/${p.refId}`, thumbUrl: `/api/posts/${post.id}/media/${p.refId}?thumbnail=true` });
    assert.ok(!Number.isNaN(Date.parse(p.takenAt))); // 没交 takenAt：用图库里的拍摄时间
    assert.deepEqual([v.type, v.id, 'lat' in v], ['video', 'v-root1', false]);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM attachment').get().n, 0);
    // bob 在 Emby 里看不到照片库、carol 没绑定：都能经动态看到
    for (const who of [b.bob, b.carol]) {
      const got = (await who.req('GET', `/api/posts/${post.id}`)).body.post.libraryMedia;
      assert.deepEqual(got.map((m) => m.id), ['p-root1', 'v-root1']);
      const th = await raw(who, got[0].thumbUrl);
      assert.deepEqual([th.res.status, th.buf.toString()], [200, 'IMG:p-root1:Primary::640']);
      assert.equal((await raw(who, got[0].url)).buf.toString(), 'ORIG:p-root1');
      const vs = await raw(who, got[1].url, { range: 'bytes=0-3' });
      assert.deepEqual([vs.res.status, vs.buf.length], [206, 4]);
    }
    // 别的动态的 id、乱写的 refId、访客：都不行
    const other = (await b.alice.req('POST', '/api/posts', { form: form({ content: 'x' }) })).body.post;
    assert.equal((await raw(b.bob, `/api/posts/${other.id}/media/${p.refId}`)).res.status, 404);
    assert.equal((await raw(b.bob, `/api/posts/${post.id}/media/r_${'0'.repeat(24)}`)).res.status, 404);
    assert.equal((await raw(null, `/api/public/posts/${post.id}/media/${p.refId}`)).res.status, 404);
    // 公开后访客可看，地址换成公开前缀
    assert.equal((await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { visibility: 'public' } })).status, 200);
    const pub = (await browser(nweb).req('GET', `/api/public/posts/${post.id}`)).body.post;
    assert.deepEqual([pub.libraryMedia[0].url, pub.libraryMedia[0].lat], [`/api/public/posts/${post.id}/media/${p.refId}`, 35.1]);
    assert.equal((await raw(null, pub.libraryMedia[0].thumbUrl)).res.status, 200);

    // 发的人自己看不到的条目、类型不符、没绑定、写法不对
    const tryRefs = async (who, refs) => { const g = new FormData(); g.append('libraryMedia', JSON.stringify(refs)); return who.req('POST', '/api/posts', { form: g }); };
    assert.equal((await tryRefs(b.bob, [{ source: 'library', id: 'p-root1', type: 'photo' }])).body.error.code, 'library_item_not_found');
    assert.equal((await tryRefs(b.alice, [{ source: 'library', id: 'm-secret', type: 'video' }])).body.error.code, 'library_item_not_found');
    assert.equal((await tryRefs(b.alice, [{ source: 'library', id: 'p-root1', type: 'video' }])).body.error.code, 'library_item_not_found');
    assert.equal((await tryRefs(b.carol, [{ source: 'library', id: 'p-root1', type: 'photo' }])).body.error.code, 'library_item_not_found');
    assert.equal((await tryRefs(b.alice, [{ source: 'upload', id: 'p-root1', type: 'photo' }])).body.error.code, 'bad_library_media');
    // 0.6.12：immich 是认得的提供方了；照片来源不是 Immich 时引用它 = 找不到（同一个 400）。不认识的提供方仍是 bad_provider。
    assert.equal((await tryRefs(b.alice, [{ source: 'library', id: 'p-root1', type: 'photo', provider: 'immich' }])).body.error.code, 'library_item_not_found');
    assert.equal((await tryRefs(b.alice, [{ source: 'library', id: 'p-root1', type: 'photo', provider: 'flickr' }])).body.error.code, 'bad_provider');
    assert.equal((await tryRefs(b.alice, [{ source: 'library', id: 'p-root1', type: 'photo', lat: 100, lng: 0 }])).body.error.code, 'bad_media_meta');

    // 「用过」的记号：发出时打上（被拒的那些没有）；改动态去掉引用、删动态都不撤销
    const used = () => nweb.db.prepare('SELECT item_id FROM nweb_media_used ORDER BY item_id').all().map((x) => x.item_id);
    assert.deepEqual(used(), ['p-root1', 'v-root1']);
    const edited = await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { content: '换一张', confirmPublic: true, libraryMedia: [{ source: 'library', id: 'p-root2', type: 'photo' }] } });
    assert.deepEqual(edited.body.post.libraryMedia.map((m) => m.id), ['p-root2']);
    assert.equal((await raw(b.bob, `/api/posts/${post.id}/media/${p.refId}`)).res.status, 404); // 旧引用失效
    assert.deepEqual(used(), ['p-root1', 'p-root2', 'v-root1']);
    // 图库里的原件被删：动态和引用还在，取图 404
    emby.removeItem('p-root2');
    nweb.app.media.clearCaches();
    const still = (await b.bob.req('GET', `/api/posts/${post.id}`)).body.post;
    assert.deepEqual(still.libraryMedia.map((m) => [m.id, m.width]), [['p-root2', 3024]]);
    const goneRes = await b.bob.req('GET', still.libraryMedia[0].thumbUrl);
    assert.deepEqual([goneRes.status, goneRes.body.error.code], [404, 'media_not_found']);
    assert.equal((await b.alice.req('PATCH', `/api/posts/${post.id}`, { json: { libraryMedia: [] } })).body.post.libraryMedia, undefined);
    assert.equal((await b.alice.req('DELETE', `/api/posts/${post.id}`)).status, 200);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_post_media_ref').get().n, 0);
    assert.deepEqual(used(), ['p-root1', 'p-root2', 'v-root1']);
  });

  test('被动态用过的照片：刷图的「随机」模式不再抽到（别的模式照旧）；删除被动态用过的条目被拒（used_in_post）', async () => {
    const b = await setup();
    await enableUpload(b);
    const all = ['p-root1', 'p-root2', 'p-trip0', 'p-trip1', 'p-trip2', 'p-trip3', 'p-trip4', 'p-trip5', 'p-deep'];
    const usedIds = ['p-root1', 'p-trip0', 'p-trip3', 'p-deep'];
    const g = new FormData();
    g.append('libraryMedia', JSON.stringify(usedIds.map((id) => ({ source: 'library', id, type: 'photo' }))));
    const posted = await b.alice.req('POST', '/api/posts', { form: g });
    assert.equal(posted.status, 201);
    const made = await b.alice.req('POST', '/api/sets', { json: { mode: 'random' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const members = (await b.alice.req('GET', `/api/sets/${made.body.id}`)).body.items.map((i) => i.id).sort();
    assert.deepEqual(members, all.filter((id) => !usedIds.includes(id)).sort());
    await nweb.app.photoSets.idle();
    const mixed = await b.alice.req('POST', '/api/sets', { json: { mode: 'mixed' } });
    if (mixed.status === 201) {
      const m2 = (await b.alice.req('GET', `/api/sets/${mixed.body.id}`)).body.items.map((i) => i.id);
      assert.ok(usedIds.some((id) => m2.includes(id)), '混合模式不排除');
    }
    await nweb.app.photoSets.idle();
    // 删动态不撤销记号：再要一套随机的仍然不含
    assert.equal((await b.alice.req('DELETE', `/api/posts/${posted.body.post.id}`)).status, 200);
    assert.equal((await b.alice.req('DELETE', `/api/sets/${made.body.id}`)).status, 200);
    await nweb.app.photoSets.idle();
    const shelf = (await b.alice.req('GET', '/api/sets')).body.modes.find((m) => m.mode === 'random').sets;
    for (const s of shelf) {
      const ids = (await b.alice.req('GET', `/api/sets/${s.id}`)).body.items.map((i) => i.id);
      assert.ok(!ids.some((id) => usedIds.includes(id)));
    }
    await nweb.app.photoSets.idle();

    // 经 NWEB 上传的视频被动态按引用用过 → 不能删
    const u = await uploadAll(b.alice, { fileName: 'keep.mp4' });
    const pub = await b.alice.req('POST', `/api/videos/uploads/${u.id}/publish`, { json: { meta: { title: '留着' } } });
    await idle();
    const itemId = (await b.alice.req('GET', `/api/videos/jobs/${pub.body.job.id}`)).body.job.result.itemId;
    const h = new FormData();
    h.append('libraryMedia', JSON.stringify([{ source: 'library', id: itemId, type: 'video' }]));
    assert.equal((await b.alice.req('POST', '/api/posts', { form: h })).status, 201);
    for (const who of [b.alice, b.boss]) {
      const del = await who.req('DELETE', `/api/videos/item/${itemId}`);
      assert.deepEqual([del.status, del.body.error.code], [409, 'used_in_post']);
    }
    assert.ok(existsSync(join(root, 'home', '留着.mp4')));
  });
});
