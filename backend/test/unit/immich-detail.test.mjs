// Immich 接入 · 详情、取图取视频、实况、收藏、已读、批量（13 §6.2、§6.4）；以及 NWEB_IMMICH_URL。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setupImmich } from './immich-helpers.mjs';
import { IMMICH_VIDEO_BYTES, startImmichDouble } from './immich-double.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';

let t, dad, mom, F;
beforeEach(async () => {
  t = await setupImmich();
  await t.connect();
  dad = await t.bound('dad');
  mom = await t.bound('mom');
  await t.grantFamilyLibrary();
  F = t.fam;
});
afterEach(async () => { t.assertNoSecrets(); await t.teardown(); });

describe('Immich：详情', () => {
  test('自己的照片：没有 owner；能收藏、能改；有路径、相机、GPS、地点；缩略图地址带版本号', async () => {
    const r = await dad.req('GET', `/api/photos/${F.dadGps.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body;
    assert.equal(d.id, F.dadGps.id);
    assert.equal(d.kind, 'photo');
    assert.equal(d.owner, null);
    assert.equal(d.can.fav, true);
    assert.equal(d.can.edit, true);
    assert.equal(d.can.delete, true); // T-386: trash delete no longer behind allowTrash
    assert.ok(typeof d.path === 'string' && d.path.length > 0);
    assert.equal(d.camera.make, 'Apple');
    assert.equal(d.camera.lat, 35.68);
    assert.equal(d.place.city, 'Tokyo');
    assert.match(d.thumb, /^\/api\/photos\/[^/]+\/image\?size=thumb&v=[A-Za-z0-9_-]+$/);
    assert.match(d.preview, /size=preview&v=/);
    assert.equal(d.full, null); // jpeg 浏览器能直接显示
    assert.equal(d.live, null);
    assert.equal(d.protected, null);
    assert.equal(d.rating, null);
  });

  test('照片详情只在上游提供区县或街区时附带 district', async () => {
    F.dadGps.exif.state = 'Tokyo Prefecture';
    const other = t.im.addAsset(F.dad, { city: 'Tokyo' });
    other.exif.neighborhood = 'Ginza';
    const readPlace = async (id) => (await dad.req('GET', `/api/photos/${id}`)).body.place;
    assert.equal((await readPlace(F.dadGps.id)).district, undefined);
    assert.equal((await readPlace(other.id)).district, 'Ginza');
  });

  test('详情只返回这张照片所属的可见相册，并把 assetId 传给上游', async () => {
    t.im.addAlbum(t.fam.dad, { name: 'Other Album', assets: [F.dadPlain] });
    t.im.resetRequests();
    const d = (await dad.req('GET', `/api/photos/${F.dadGps.id}`)).body;
    assert.deepEqual(d.albums, [{ id: F.album.id, name: 'Trip' }]);
    const query = t.im.state.requests.findLast((r) => r.path === '/albums')?.query;
    assert.deepEqual(query, { assetId: F.dadGps.id });
  });

  test('相册接口暂时失败时仍返回照片详情，只省略未知的相册字段', async () => {
    t.im.state.failAlbums = true;
    t.im.resetRequests();
    const r = await dad.req('GET', `/api/photos/${F.dadGps.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(Object.hasOwn(r.body, 'albums'), false);
    assert.equal(t.im.count('/albums'), 1);
  });

  test('伙伴的照片：信息面板里有主人一行；收藏、改信息不行；不给服务器上的目录', async () => {
    const d = (await dad.req('GET', `/api/photos/${F.momA.id}`)).body;
    assert.deepEqual(d.owner, { id: F.mom.id, name: 'Owner B', avatar: null });
    assert.equal(d.can.fav, false);
    assert.equal(d.can.edit, false);
    assert.equal(d.can.read, true); // 已读每人一份，伙伴的照片也能记
    assert.equal(d.path, null);
  });

  test('看不到的一律 404 media_not_found：不相干的人的、回收站、上锁、实况的视频那一半', async () => {
    for (const a of [F.strangerPhoto, F.dadTrashed, F.dadLocked, F.live.video]) {
      const r = await dad.req('GET', `/api/photos/${a.id}`);
      assert.equal(r.status, 404, a.id);
      assert.equal(r.body.error.code, 'media_not_found');
    }
  });

  test('实时转码开启才提供 HLS，清单、分片、Range 和关闭均使用当前成员会话', async () => {
    t.im.state.features.realtimeTranscoding = true;
    await t.connect();
    const session = '0ac685cd-f080-49d7-a1b1-9dc0fed741cf';
    t.im.state.hlsSession = session;
    t.im.state.hlsFiles = new Map([
      ['main.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n' + session + '/0/playlist.m3u8'],
      [session + '/0/playlist.m3u8', '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\nseg_0.m4s\n#EXT-X-ENDLIST'],
      [session + '/0/init.mp4', 'init-data'], [session + '/0/seg_0.m4s', 'segment-data'],
    ]);
    const detail = (await dad.req('GET', '/api/photos/' + F.dadVideo.id)).body;
    const url = detail.video.playback.hls;
    const root = url.slice(0, url.lastIndexOf('/'));
    const main = await t.raw(dad, url);
    assert.equal(main.res.status, 200);
    assert.match(main.text, /\n0\/playlist\.m3u8$/);
    assert.ok(!main.text.includes(session));
    assert.equal((await t.raw(mom, root + '/0/init.mp4')).res.status, 404);
    const variant = await t.raw(dad, root + '/0/playlist.m3u8');
    assert.match(variant.text, /URI="init\.mp4"/);
    assert.equal((await t.raw(dad, root + '/0/init.mp4')).text, 'init-data');
    const segment = await t.raw(dad, root + '/0/seg_0.m4s', { range: 'bytes=2-4' });
    assert.equal(segment.res.status, 206);
    assert.equal(segment.text, 'gme');
    assert.equal((await t.raw(dad, root + '/1/seg_0.m4s')).res.status, 404);
    assert.equal((await dad.req('DELETE', root)).status, 204);
    assert.equal((await t.raw(dad, root + '/0/init.mp4')).res.status, 404);
  });

  test('视频：详情带播放地址；实况照片带 live', async () => {
    const v = (await dad.req('GET', `/api/photos/${F.dadVideo.id}`)).body;
    assert.equal(v.kind, 'video');
    assert.equal(v.video.durationSec, 12.5);
    assert.equal(v.video.playback.hls, null);
    assert.match(v.video.playback.direct, /stream\?mode=direct$/);
    const l = (await dad.req('GET', `/api/photos/${F.live.photo.id}`)).body;
    assert.deepEqual(l.live, { video: `/api/photos/${F.live.photo.id}/live` });
  });
});

describe('Immich：取图', () => {
  test('HEIC 实况全尺寸遇到 Immich 302 时返回同源 JPEG 预览', async () => {
    const id = F.live.photo.id;
    t.im.state.assets.get(id).originalFileName = 'LIVE.HEIC';
    t.im.state.assets.get(id).originalMimeType = 'image/heic';
    t.im.state.fullsizeLocation = `/api/assets/${id}/thumbnail?size=preview`;
    const detail = await dad.req('GET', `/api/photos/${id}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.full);
    const { res, text } = await t.raw(dad, detail.body.full);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(text, `preview:${id}`);
  });

  test('全尺寸跟随相对 original 跳转并保留 Range', async () => {
    const id = F.dadPlain.id;
    t.im.state.fullsizeLocation = 'original';
    const { res, text } = await t.raw(dad, `/api/photos/${id}/image?size=full`, { range: 'bytes=0-7' });
    assert.equal(res.status, 206);
    assert.match(res.headers.get('content-range'), /^bytes 0-7\//);
    assert.equal(text, 'original');
  });

  test('全尺寸的跨源重定向不会发出第二个请求', async () => {
    const id = F.dadPlain.id;
    const foreign = await startImmichDouble();
    try {
      t.im.state.fullsizeLocation = `${foreign.url}/api/server/ping`;
      const { res } = await t.raw(dad, `/api/photos/${id}/image?size=full`);
      assert.equal(res.status, 502);
      assert.equal(foreign.count('/server/ping'), 0);
    } finally {
      await foreign.close();
    }
  });

  test('全尺寸最多跟随三次同源跳转', async () => {
    const id = F.dadPlain.id;
    const path = `/assets/${id}/thumbnail`;
    t.im.state.fullsizeLocation = '?size=fullsize';
    t.im.resetRequests();
    const { res } = await t.raw(dad, `/api/photos/${id}/image?size=full`);
    assert.equal(res.status, 502);
    assert.equal(t.im.count(path), 4);
  });

  test('四档尺寸对上 Immich 的三种缩略图和原件；带 v 的复核隐私状态后可返回 304，避免重复取图', async () => {
    const d = (await dad.req('GET', `/api/photos/${F.dadPlain.id}`)).body;
    t.im.resetRequests();
    const thumbPath = `/assets/${F.dadPlain.id}/thumbnail`;

    const a = await t.raw(dad, d.thumb);
    assert.equal(a.res.status, 200);
    assert.equal(a.text, `thumbnail:${F.dadPlain.id}`);
    assert.equal(a.res.headers.get('cache-control'), 'private, no-cache');
    const etag = a.res.headers.get('etag');
    assert.ok(etag);
    assert.equal(t.im.count(thumbPath), 1, '取一张图只问 Immich 一次');

    const b = await t.raw(dad, d.thumb, { 'if-none-match': etag });
    assert.equal(b.res.status, 304);
    assert.equal(t.im.count(thumbPath), 1, '命中缓存时一次也不问');

    assert.equal((await t.raw(dad, d.preview)).text, `preview:${F.dadPlain.id}`);
    assert.equal((await t.raw(dad, `/api/photos/${F.dadPlain.id}/image?size=full`)).text, `fullsize:${F.dadPlain.id}`);
    // 不带 v：短缓存
    assert.equal((await t.raw(dad, `/api/photos/${F.dadPlain.id}/image?size=thumb`)).res.headers.get('cache-control'), 'private, no-cache');

    const o = await t.raw(dad, `/api/photos/${F.dadPlain.id}/image?size=original`);
    assert.equal(o.res.status, 200);
    assert.equal(o.text, `original:${F.dadPlain.id}`);
    assert.equal(o.res.headers.get('content-disposition'), 'attachment');

    assert.equal((await dad.req('GET', `/api/photos/${F.dadPlain.id}/image?size=huge`)).status, 400);
    assert.equal((await dad.req('GET', `/api/photos/${F.dadPlain.id}/image?v=../x`)).status, 400);
  });

  test('伙伴的照片也取得到；不相干的人的取不到（404，不说原因）', async () => {
    assert.equal((await t.raw(dad, `/api/photos/${F.momA.id}/image?size=thumb`)).res.status, 200);
    const r = await dad.req('GET', `/api/photos/${F.strangerPhoto.id}/image?size=thumb`);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'media_not_found');
  });

  test('没绑定的成员：403 immich_not_bound；未登录 401', async () => {
    const kid = await t.login('kid');
    const r = await kid.req('GET', `/api/photos/${F.dadPlain.id}`);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    const anon = await t.nweb.app.request(`/api/photos/${F.dadPlain.id}`);
    assert.equal(anon.status, 401);
  });
});

describe('Immich：视频与实况', () => {
  test('Range 原样透传：206 + Content-Range，字节一致；整段 200', async () => {
    const part = await t.raw(dad, `/api/photos/${F.dadVideo.id}/stream`, { range: 'bytes=100-299' });
    assert.equal(part.res.status, 206);
    assert.equal(part.res.headers.get('content-range'), `bytes 100-299/${IMMICH_VIDEO_BYTES.length}`);
    assert.ok(part.buf.equals(IMMICH_VIDEO_BYTES.subarray(100, 300)));
    const all = await t.raw(dad, `/api/photos/${F.dadVideo.id}/stream?mode=direct`);
    assert.equal(all.res.status, 200);
    assert.equal(all.buf.length, IMMICH_VIDEO_BYTES.length);
    assert.equal((await dad.req('GET', `/api/photos/${F.dadVideo.id}/stream?mode=hls`)).status, 400);
  });

  test('实况：取到动的那一半；不是实况的照片 404', async () => {
    const r = await t.raw(dad, `/api/photos/${F.live.photo.id}/live`);
    assert.equal(r.res.status, 200);
    assert.ok(r.buf.equals(IMMICH_VIDEO_BYTES));
    assert.equal((await dad.req('GET', `/api/photos/${F.dadPlain.id}/live`)).status, 404);
  });

  test('播放进度：Immich 来源下恒 204，不转发', async () => {
    t.im.resetRequests();
    const r = await t.nweb.app.request(`/api/photos/${F.dadVideo.id}/progress`, { method: 'POST', headers: { cookie: dad.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ positionSec: 3 }) });
    assert.equal(r.status, 204);
    assert.equal(t.im.state.requests.length, 0);
  });
});

describe('Immich：收藏与已读', () => {
  test('收藏 = Immich 的心形，和 Immich App 互通；伙伴的照片 403 not_owner，Immich 那边没被改', async () => {
    const r = await dad.req('PUT', `/api/photos/${F.dadPlain.id}/fav`, { json: { fav: true } });
    assert.deepEqual(r.body, { id: F.dadPlain.id, fav: true });
    assert.equal(t.im.state.assets.get(F.dadPlain.id).isFavorite, true);
    assert.equal((await dad.req('GET', `/api/photos/${F.dadPlain.id}`)).body.fav, true);
    const p = await dad.req('PUT', `/api/photos/${F.momA.id}/fav`, { json: { fav: true } });
    assert.equal(p.status, 403);
    assert.equal(p.body.error.code, 'not_owner');
    assert.equal(t.im.state.assets.get(F.momA.id).isFavorite, false);
    assert.equal((await dad.req('PUT', `/api/photos/${F.dadPlain.id}/fav`, { json: { fav: 'yes' } })).status, 400);
  });

  test('已读存在 NWeb，每人一份；伙伴的照片也能标；Immich 不被改', async () => {
    t.im.resetRequests();
    const r = await dad.req('PUT', `/api/photos/${F.momA.id}/read`, { json: { read: true } });
    assert.deepEqual(r.body, { id: F.momA.id, read: true });
    assert.equal(t.im.count('/assets', 'PUT'), 0);
    assert.equal((await dad.req('GET', `/api/photos/${F.momA.id}`)).body.read, true);
    assert.equal((await mom.req('GET', `/api/photos/${F.momA.id}`)).body.read, false);
  });
});

describe('Immich：批量（新）', () => {
  test('收藏：自己的改、伙伴的跳过 not_owner、看不到的跳过 not_found；一次批量请求', async () => {
    t.im.resetRequests();
    const r = await dad.req('PUT', '/api/photos/batch', { json: { ids: [F.dadPlain.id, F.dadGps.id, F.momA.id, F.strangerPhoto.id], fav: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.updated, [F.dadPlain.id, F.dadGps.id]);
    assert.deepEqual(r.body.skipped, [{ id: F.momA.id, reason: 'not_owner' }, { id: F.strangerPhoto.id, reason: 'not_found' }]);
    assert.equal(t.im.state.assets.get(F.dadPlain.id).isFavorite, true);
    assert.equal(t.im.state.assets.get(F.dadGps.id).isFavorite, true);
    assert.equal(t.im.state.assets.get(F.momA.id).isFavorite, false);
    assert.equal(t.im.count('/assets', 'PUT'), 1);
    // 收藏视图的时间线跟着变
    assert.equal((await dad.req('GET', '/api/photos/timeline?fav=1')).body.total, 3);
  });

  test('已读：自己的和伙伴的都能标；同时给 fav 和 read 各按各的规则', async () => {
    const r = await dad.req('PUT', '/api/photos/batch', { json: { ids: [F.dadPlain.id, F.momA.id], read: true } });
    assert.deepEqual(r.body, { updated: [F.dadPlain.id, F.momA.id], skipped: [] });
    assert.equal((await dad.req('GET', `/api/photos/${F.momA.id}`)).body.read, true);
    const both = await dad.req('PUT', '/api/photos/batch', { json: { ids: [F.dadSep.id, F.momB.id], fav: true, read: true } });
    assert.deepEqual(both.body.updated, [F.dadSep.id]);
    assert.deepEqual(both.body.skipped, [{ id: F.momB.id, reason: 'not_owner' }]);
  });

  test('参数检查；照片来源不是 Immich 时 404 feature_unavailable', async () => {
    const bad = async (json) => (await dad.req('PUT', '/api/photos/batch', { json })).status;
    assert.equal(await bad({ ids: [] , fav: true }), 400);
    assert.equal(await bad({ ids: [F.dadPlain.id] }), 400);
    assert.equal(await bad({ ids: [F.dadPlain.id], fav: 1 }), 400);
    assert.equal(await bad({ ids: [F.dadPlain.id], fav: true, archived: 'true' }), 400); // BI2 已支持布尔归档；类型仍严格检查
    assert.equal(await bad({ ids: Array.from({ length: 501 }, () => F.dadPlain.id), fav: true }), 400);
    const admin = await t.login('boss');
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { source: null } })).status, 200);
    const r = await dad.req('PUT', '/api/photos/batch', { json: { ids: [F.dadPlain.id], fav: true } });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'feature_unavailable');
  });
});

describe('NWEB_IMMICH_URL', () => {
  const BASE = {
    NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb-dev.example', NWEB_DB_PATH: '/data/x.db',
    NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: randomBytes(32).toString('base64'),
  };
  test('可选，只当管理员设置页的预填值；去掉末尾的 / 和 /api；写错了启动就报', () => {
    assert.equal(loadConfig(BASE).media.immichUrlDefault, null);
    assert.equal(loadConfig({ ...BASE, NWEB_IMMICH_URL: 'http://10.0.0.1:2283/api/' }).media.immichUrlDefault, 'http://10.0.0.1:2283');
    assert.throws(() => loadConfig({ ...BASE, NWEB_IMMICH_URL: 'immich:2283' }), (e) => e instanceof ConfigError && e.message.includes('NWEB_IMMICH_URL'));
  });
});
