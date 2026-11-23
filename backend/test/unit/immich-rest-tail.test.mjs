import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const nwebOnlyPartners = async (url, opts) => {
  const response = await fetch(url, opts);
  if (new URL(url).pathname !== '/api/partners') return response;
  const partners = await response.json();
  return Response.json(partners.map((partner) => ({ ...partner, inTimeline: false })));
};

async function fixture(t) {
  const f = await setupImmich();
  t.after(() => f.teardown());
  await f.connect();
  const b = await f.bound('dad');
  await f.grantFamilyLibrary();
  return { ...f, b };
}

test('时间线支持原生 orderBy=createdAt，并将桶时长毫秒换成秒', async (t) => {
  const { b, fam, im, nweb } = await fixture(t);
  const added = im.addAsset(fam.dad, { fileCreatedAt: '2020-01-02T00:00:00.000Z', createdAt: '2026-01-20T00:00:00.000Z' });
  const lateVideo = im.addAsset(fam.dad, { type: 'VIDEO', fileCreatedAt: '2020-01-03T00:00:00.000Z', createdAt: '2026-02-20T00:00:00.000Z' });
  const latePhoto = im.addAsset(fam.dad, { fileCreatedAt: '2020-01-04T00:00:00.000Z', createdAt: '2026-02-21T00:00:00.000Z' });
  im.state.assets.get(fam.dadVideo.id).duration = 12500;
  const recent = await b.req('GET', '/api/photos/timeline?orderBy=createdAt&partners=0');
  assert.equal(recent.status, 200, JSON.stringify(recent.body));
  assert.ok(recent.body.buckets.some((bucket) => bucket.key === '2026-01-01'));
  const page = await b.req('GET', '/api/photos/timeline/2026-01-01?orderBy=createdAt&partners=0');
  assert.equal(page.status, 200);
  assert.ok(page.body.items.some((item) => item.id === added.id && item.createdAt === '2026-01-20T00:00:00.000Z'));
  const lateVideoPage = await b.req('GET', '/api/photos/timeline/2026-02-01?orderBy=createdAt&partners=0&kind=video');
  assert.deepEqual(lateVideoPage.body.items.map((item) => item.id), [lateVideo.id]);
  const latePhotoPage = await b.req('GET', '/api/photos/timeline/2026-02-01?orderBy=createdAt&partners=0&kind=photo');
  assert.deepEqual(latePhotoPage.body.items.map((item) => item.id), [latePhoto.id]);
  im.state.timelineGone = true;
  nweb.app.media.immich.clearCaches();
  const fallback = await b.req('GET', '/api/photos/timeline/2026-02-01?orderBy=createdAt&partners=0&kind=video');
  assert.deepEqual(fallback.body.items.map((item) => item.id), [lateVideo.id]);
  const taken = await b.req('GET', '/api/photos/timeline/2026-11-01?orderBy=takenAt&partners=0');
  assert.equal(taken.body.items.find((item) => item.id === fam.dadVideo.id).duration, 12.5);
});

test('单图和批量元数据写入遵守主人权限', async (t) => {
  const { b, fam, im } = await fixture(t);
  const own = fam.dadPlain.id;
  const one = await b.req('PATCH', `/api/photos/${own}/metadata`, { json: {
    description: 'updated by nweb', dateTimeOriginal: '2026-11-12T03:00:00.000Z', timeZone: 'Asia/Tokyo', rating: 4,
    latitude: 35.1, longitude: 139.1,
  } });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(im.state.assets.get(own).exif.description, 'updated by nweb');
  assert.equal(im.state.assets.get(own).exif.rating, 4);
  const batch = await b.req('PATCH', '/api/photos/batch', { json: {
    ids: [own, fam.momA.id, fam.strangerPhoto.id], description: 'batch', dateTimeRelative: 2,
  } });
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  assert.deepEqual(batch.body.updated, [own]);
  assert.deepEqual(batch.body.skipped, [
    { id: fam.momA.id, reason: 'not_owner' },
    { id: fam.strangerPhoto.id, reason: 'not_found' },
  ]);
  assert.equal(im.state.assets.get(own).exif.description, 'batch');
  assert.equal((await b.req('PATCH', `/api/photos/${fam.momA.id}/metadata`, { json: { description: 'nope' } })).body.error.code, 'not_owner');
});

test('评分只接受未评或 1–5 星，旧的 -1 读回为未评', async (t) => {
  const { b, fam, im } = await fixture(t);
  im.state.assets.get(fam.dadPlain.id).exif.rating = -1;
  const detail = await b.req('GET', `/api/photos/${fam.dadPlain.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.rating, null);

  const rejected = await b.req('PATCH', `/api/photos/${fam.dadPlain.id}/metadata`, { json: { rating: -1 } });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'bad_request');
  assert.equal(rejected.body.error.field, 'rating');
  assert.equal(im.state.assets.get(fam.dadPlain.id).exif.rating, -1, '旧值不能被非法新写入覆盖');

  for (const rating of [1, 5, null]) {
    const changed = await b.req('PATCH', `/api/photos/${fam.dadPlain.id}/metadata`, { json: { rating } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(im.state.assets.get(fam.dadPlain.id).exif.rating, rating);
  }
});

test('编辑地点候选与发现页地名列表分路由', async (t) => {
  const { b, im } = await fixture(t);
  const found = await b.req('GET', '/api/photos/places?name=Tokyo');
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(found.body.items, [{ name: 'Tokyo', latitude: 35.6812, longitude: 139.7671, admin1name: 'Tokyo', admin2name: 'Chiyoda' }]);
  assert.equal(im.state.requests.at(-1).path, '/search/places');
  const landing = await b.req('GET', '/api/photos/search/places?limit=20&partners=0');
  assert.equal(landing.status, 200);
  assert.notEqual(im.state.requests.at(-1).path, '/search/places');
  assert.equal((await b.req('GET', '/api/photos/places')).status, 400);
});

test('createdAt 分桶仍按拍摄日判 family library 授权', async (t) => {
  const f = await setupImmich({ nwebOpts: { mediaFetch: nwebOnlyPartners } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  await f.bound('mom');
  await f.grantFamilyLibrary({ date: '2026-01-01' });
  const old = f.im.addAsset(f.fam.mom, {
    fileCreatedAt: '2020-01-03T00:00:00.000Z', createdAt: '2026-02-20T00:00:00.000Z', type: 'VIDEO',
  });
  const recent = f.im.addAsset(f.fam.mom, {
    fileCreatedAt: '2026-02-03T00:00:00.000Z', createdAt: '2026-02-21T00:00:00.000Z', type: 'VIDEO',
  });
  const summary = await dad.req('GET', '/api/photos/timeline?orderBy=createdAt&kind=video');
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.equal(summary.body.buckets.find((bucket) => bucket.key === '2026-02-01')?.count, 1);
  const bucket = await dad.req('GET', '/api/photos/timeline/2026-02-01?orderBy=createdAt&kind=video');
  assert.deepEqual(bucket.body.items.map((item) => item.id), [recent.id]);
  assert.notEqual(recent.id, old.id);
});

test('相似照片、360 projection、批量与整册下载、设为头像', async (t) => {
  const { b, fam, im } = await fixture(t);
  im.state.assets.get(fam.dadGps.id).exif.projectionType = 'EQUIRECTANGULAR';
  const detail = await b.req('GET', `/api/photos/${fam.dadGps.id}`);
  assert.equal(detail.body.projectionType, 'EQUIRECTANGULAR');
  assert.equal(detail.body.panorama, true);
  const similar = await b.req('GET', `/api/photos/${fam.dadPlain.id}/similar?limit=2`);
  assert.equal(similar.status, 200, JSON.stringify(similar.body));
  assert.ok(similar.body.items.every((item) => item.id !== fam.dadPlain.id));

  const info = await b.req('POST', '/api/photos/download/info', { json: { ids: [fam.dadPlain.id, fam.dadGps.id] } });
  assert.equal(info.status, 200, JSON.stringify(info.body));
  assert.deepEqual(info.body.archives[0].assetIds, [fam.dadPlain.id, fam.dadGps.id]);
  const archive = await b.req('POST', '/api/photos/download/archive', {
    form: new URLSearchParams(`ids=${encodeURIComponent(fam.dadPlain.id)}&ids=${encodeURIComponent(fam.dadGps.id)}`),
  });
  assert.equal(archive.status, 200, archive.bytes.toString());
  assert.match(archive.headers.get('content-disposition'), /attachment; filename="photos\.zip"/);
  assert.match(archive.bytes.toString(), new RegExp(`${fam.dadPlain.id}.*${fam.dadGps.id}`));

  const albumInfo = await b.req('POST', `/api/photos/albums/${fam.album.id}/download/info`, { json: {} });
  assert.equal(albumInfo.status, 200, JSON.stringify(albumInfo.body));
  const albumArchive = await b.req('POST', `/api/photos/albums/${fam.album.id}/download`, { json: {} });
  assert.equal(albumArchive.status, 200, albumArchive.bytes.toString());
  const avatar = await b.req('POST', `/api/photos/${fam.dadPlain.id}/profile-image`, { json: {} });
  assert.equal(avatar.status, 200, JSON.stringify(avatar.body));
  assert.equal(fam.dad.profileImagePath, `/profile/${fam.dad.id}.jpg`);
});

test('旧绑定缺头像权限时保留入口并返回可辨识的重新连接错误', async (t) => {
  const { b, fam, im, nweb, users } = await fixture(t);
  const row = nweb.db.prepare('SELECT key_perms_json FROM nweb_immich_binding WHERE user_id = ?').get(users.dad.id);
  const permissions = JSON.parse(row.key_perms_json).filter((permission) => permission !== 'userProfileImage.update');
  nweb.db.prepare('UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?').run(JSON.stringify(permissions), users.dad.id);
  for (const key of im.state.keys.values()) {
    if (key.userId === fam.dad.id) key.permissions = key.permissions.filter((permission) => permission !== 'userProfileImage.update');
  }
  const response = await b.req('POST', `/api/photos/${fam.dadPlain.id}/profile-image`, { json: {} });
  assert.equal(response.status, 403, JSON.stringify(response.body));
  assert.equal(response.body.error.code, 'immich_key_insufficient');
  assert.deepEqual(response.body.error.missing, ['userProfileImage.update']);
});



