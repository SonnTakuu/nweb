import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { randomUUID } from 'node:crypto';

test('OCR 用本人绑定读取可见照片并保留四角坐标', async () => {
  const t = await setupImmich();
  try {
    t.im.state.features.ocr = true;
    await t.connect();
    const dad = await t.bound('dad');
    const asset = t.fam.dadPlain;
    const entry = { id: 'ocr-1', assetId: asset.id, text: '你好', boxScore: 0.9, textScore: 0.8, x1: 0.1, y1: 0.2, x2: 0.7, y2: 0.2, x3: 0.7, y3: 0.4, x4: 0.1, y4: 0.4 };
    t.im.state.ocr = new Map([[asset.id, [entry]]]);
    const r = await dad.req('GET', `/api/photos/${asset.id}/ocr`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { id: asset.id, items: [entry] });
    const cropped = { ...entry, x1: -0.2, x4: -0.2, x2: 1.2, x3: 1.2 };
    t.im.state.ocr.set(asset.id, [cropped]);
    const crop = await dad.req('GET', `/api/photos/${asset.id}/ocr`);
    assert.equal(crop.status, 200, '裁剪变换后的有限坐标不能视为损坏');
    assert.deepEqual(crop.body.items, [cropped]);
  } finally {
    await t.teardown();
  }
});

test('OCR 权限、关闭和损坏数据不伪装为空结果', async () => {
  const t = await setupImmich();
  try {
    t.im.state.features.ocr = true;
    await t.connect();
    const dad = await t.bound('dad');
    const kid = await t.login('kid');
    const id = t.fam.dadPlain.id;
    assert.equal((await kid.req('GET', `/api/photos/${id}/ocr`)).body.error.code, 'immich_not_bound');
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.strangerPhoto.id}/ocr`)).status, 404);
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.dadTrashed.id}/ocr`)).status, 404);
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.dadLocked.id}/ocr`)).status, 404);
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.live.video.id}/ocr`)).status, 404);
    assert.deepEqual((await dad.req('GET', `/api/photos/${id}/ocr`)).body.items, []);
    t.im.state.ocr = new Map([[id, [{ assetId: id, text: 'bad' }]]]);
    assert.equal((await dad.req('GET', `/api/photos/${id}/ocr`)).status, 502);
    t.im.state.features.ocr = false;
    await t.nweb.app.media.immich.adminView({ live: true });
    assert.equal((await dad.req('GET', `/api/photos/${id}/ocr`)).body.error.code, 'feature_unavailable');
  } finally {
    await t.teardown();
  }
});

test('实况抽样空转最多三轮', async () => {
  let calls = 0;
  let owner;
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    if (!String(url).endsWith('/api/search/random')) return fetch(url, opts);
    calls++;
    const size = JSON.parse(opts.body).size;
    const items = Array.from({ length: size }, () => ({
      id: randomUUID(), ownerId: owner, type: 'IMAGE', visibility: 'timeline',
      livePhotoVideoId: randomUUID()
    }));
    return Response.json(items);
  } } });
  try {
    owner = t.fam.mom.id;
    await t.connect();
    const dad = await t.bound('dad');
    const r = await dad.req('POST', '/api/sets', { json: { mode: 'live' } });
    assert.equal(r.body.error.code, 'sets_empty');
    assert.equal(calls, 3);
  } finally {
    await t.teardown();
  }
});

test('实况模式只抽本人的实况照片并使用 Immich motion 筛选', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addLivePhoto(t.fam.mom);
    const r = await dad.req('POST', '/api/sets', { json: { mode: 'live' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const detail = await dad.req('GET', `/api/sets/${r.body.id}`);
    assert.deepEqual(detail.body.items.map((item) => item.id), [t.fam.live.photo.id]);
    assert.equal(detail.body.items[0].live, true);
    const requests = t.im.state.requests.filter((q) => q.path === '/search/random');
    assert.ok(requests.length > 0 && requests.length <= 3);
    assert.deepEqual(requests[0].body.filter, {
      isMotion: { eq: true }, type: { eq: 'IMAGE' }, visibility: { eq: 'timeline' }, trashedAt: { eq: null }
    });
  } finally {
    await t.teardown();
  }
});
