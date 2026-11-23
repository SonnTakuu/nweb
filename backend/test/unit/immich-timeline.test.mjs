// Immich 接入 · 时间线（13 §6.2、§6.3）：按月的桶、一桶的条目、伙伴合并且不带归属、旧的游标式网格、后路、请求次数。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { leaves } from './helpers.mjs';

let t, dad, mom, F;
beforeEach(async () => {
  t = await setupImmich();
  await t.connect();
  dad = await t.bound('dad');
  mom = await t.bound('mom');
  await t.grantFamilyLibrary();
  F = t.fam;
});
afterEach(async () => { await t.teardown(); });

const ids = (r) => r.body.items.map((x) => x.id);

describe('Immich：时间线的桶', () => {
  test('全家合并：自己的 + 并入时间线的伙伴的；归档、回收站、上锁、实况的视频那一半、不相干的人都不算', async () => {
    const r = await dad.req('GET', '/api/photos/timeline');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { buckets: [{ key: '2026-11-01', count: 6 }, { key: '2026-10-01', count: 4 }, { key: '2026-09-01', count: 1 }], total: 11 });
    // 妈妈看到的是同一条合并时间线（她自己的归档也不在时间线里）
    assert.deepEqual((await mom.req('GET', '/api/photos/timeline')).body, r.body);
  });

  test('筛选：只看自己的、收藏、相册、只看照片 / 视频、正序', async () => {
    const get = async (qs) => (await dad.req('GET', `/api/photos/timeline?${qs}`)).body;
    assert.deepEqual(await get('partners=0'), { buckets: [{ key: '2026-11-01', count: 4 }, { key: '2026-10-01', count: 3 }, { key: '2026-09-01', count: 1 }], total: 8 });
    assert.deepEqual(await get('fav=1'), { buckets: [{ key: '2026-11-01', count: 1 }], total: 1 });
    assert.deepEqual(await get(`albumId=${F.album.id}`), { buckets: [{ key: '2026-11-01', count: 1 }, { key: '2026-09-01', count: 1 }], total: 2 });
    assert.deepEqual(await get('kind=video'), { buckets: [{ key: '2026-11-01', count: 1 }, { key: '2026-10-01', count: 1 }], total: 2 });
    assert.deepEqual(await get('kind=photo'), { buckets: [{ key: '2026-11-01', count: 5 }, { key: '2026-10-01', count: 3 }, { key: '2026-09-01', count: 1 }], total: 9 });
    assert.deepEqual(await get('kind=video&partners=0'), { buckets: [{ key: '2026-11-01', count: 1 }], total: 1 });
    assert.deepEqual((await get('order=asc')).buckets.map((b) => b.key), ['2026-09-01', '2026-10-01', '2026-11-01']);
    // 桶里的张数和取一桶得到的条数一致（每种筛选）
    for (const qs of ['', 'partners=0', 'fav=1', 'kind=video', 'kind=photo', `albumId=${F.album.id}`, `albumId=${F.album.id}&kind=photo`]) {
      const tl = await get(qs);
      for (const b of tl.buckets) {
        const one = await dad.req('GET', `/api/photos/timeline/${b.key}?${qs}`);
        assert.equal(one.body.items.length, b.count, `${qs} ${b.key}`);
      }
    }
    for (const qs of ['kind=audio', 'order=up', 'fav=yes', 'partners=maybe']) assert.equal((await dad.req('GET', `/api/photos/timeline?${qs}`)).status, 400, qs);
  });

  test('管理员关掉「并入伙伴」：所有人只看到自己的，partners=1 也不放开', async () => {
    const admin = await t.login('boss');
    await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', withPartners: false } });
    assert.equal((await dad.req('GET', '/api/photos/timeline')).body.total, 8);
    assert.equal((await dad.req('GET', '/api/photos/timeline?partners=1')).body.total, 8);
    assert.equal((await dad.req('GET', '/api/media/config')).body.photos.features.partners, false);
  });

  test('弱 ETag：没变回 304；收藏变了之后收藏视图的桶跟着变', async () => {
    const r = await dad.req('GET', '/api/photos/timeline?fav=1');
    const etag = r.headers.get('etag');
    assert.match(etag, /^W\/"/);
    assert.equal(r.headers.get('cache-control'), 'private, no-cache');
    const again = await dad.req('GET', '/api/photos/timeline?fav=1', { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    await dad.req('PUT', `/api/photos/${F.dadPlain.id}/fav`, { json: { fav: true } });
    const changed = await dad.req('GET', '/api/photos/timeline?fav=1', { headers: { 'if-none-match': etag } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.total, 2);
  });

  test('打开本人时间线首屏：对 Immich 的请求不超过 3 个（实际 2 个：桶清单 + 第一桶）', async () => {
    t.im.resetRequests();
    const tl = await dad.req('GET', '/api/photos/timeline?partners=0');
    await dad.req('GET', `/api/photos/timeline/${tl.body.buckets[0].key}?partners=0`);
    assert.ok(t.im.state.requests.length <= 3, JSON.stringify(t.im.state.requests.map((q) => q.path)));
    assert.deepEqual(t.im.state.requests.map((q) => q.path), ['/timeline/buckets', '/timeline/bucket']);
    assert.ok(t.im.state.requests.every((q) => q.auth === 'key'));
  });

  test('Immich 给的桶名原样送回去（它给 ISO 时间写法时也一样）', async () => {
    t.im.state.bucketFormat = 'iso';
    const tl = await dad.req('GET', '/api/photos/timeline?partners=0');
    assert.deepEqual(tl.body.buckets.map((b) => b.key), ['2026-11-01', '2026-10-01', '2026-09-01']);
    const one = await dad.req('GET', '/api/photos/timeline/2026-10-01?partners=0');
    assert.equal(one.body.items.length, 3);
    assert.equal(t.im.state.requests.at(-1).query.timeBucket, '2026-10-01T00:00:00.000Z');
  });
});

describe('Immich：一桶的条目（GridItem）', () => {
  test('形状：按拍摄时间排好；没有任何归属字段，只有 mine；视频带 duration、实况带 live、有 GPS 才带 lat/lng', async () => {
    const r = await dad.req('GET', '/api/photos/timeline/2026-11-01');
    assert.equal(r.status, 200);
    assert.equal(r.body.key, '2026-11-01');
    assert.deepEqual(ids(r), [F.dadFav.id, F.dadGps.id, F.dadPlain.id, F.dadVideo.id, F.momA.id, F.momB.id]);
    const [fav, gps, plain, video, momA, momB] = r.body.items;
    assert.deepEqual(Object.keys(plain).sort(), ['city', 'fav', 'h', 'id', 'kind', 'live', 'mine', 'ratio', 'read', 'stack', 'takenAt', 'thumb', 'thumbhash', 'tzOffsetHours', 'w']);
    assert.deepEqual({ ...plain, thumb: null, thumbhash: null }, {
      id: F.dadPlain.id, kind: 'photo', ratio: 4032 / 3024, w: 1333, h: 1000, takenAt: '2026-11-12T02:00:00.000Z', tzOffsetHours: 9,
      thumb: null, thumbhash: null, read: false, fav: false, live: false, stack: null, mine: true, city: null,
    });
    // 缩略图地址：带版本号 v（thumbhash 转成能放进地址的写法）
    assert.match(plain.thumb, new RegExp(`^/api/photos/${F.dadPlain.id}/image\\?size=thumb&v=[A-Za-z0-9_-]+$`));
    assert.equal(plain.thumbhash, F.dadPlain.thumbhash);
    assert.equal(fav.fav, true);
    assert.deepEqual([gps.lat, gps.lng, gps.city], [35.68, 139.76, 'Tokyo']);
    assert.deepEqual([video.kind, video.duration, video.mine], ['video', 12.5, true]);
    assert.deepEqual([momA.mine, momB.mine], [false, false]);
    assert.ok(Math.abs(momB.ratio - 0.75) < 1e-9);
    assert.deepEqual([momB.w, momB.h], [750, 1000]);
    // 网格里不标照片是谁的：整份响应里没有 owner 之类的键，也没有任何人的名字、邮箱、Immich 用户 id
    const { keys, strings } = leaves(r.body);
    for (const k of ['owner', 'ownerId', 'ownerName', 'user', 'userId']) assert.ok(!keys.includes(k), k);
    for (const s of ['Owner A', 'Owner B', 'owner-a@example.invalid', 'owner-b@example.invalid', F.dad.id, F.mom.id]) assert.ok(!strings.some((x) => x.includes(s)), s);
    // 10 月：实况照片
    const oct = await dad.req('GET', '/api/photos/timeline/2026-10-01');
    assert.deepEqual(ids(oct), [F.live.photo.id, F.dadFive.id, F.dadRejected.id, F.momVideo.id]);
    assert.equal(oct.body.items[0].live, true);
    assert.equal(oct.body.items[0].kind, 'photo');
  });

  test('已读每人一份：爸爸标的已读妈妈看不到；伙伴的照片也能标已读', async () => {
    assert.equal((await dad.req('PUT', `/api/photos/${F.momA.id}/read`, { json: { read: true } })).status, 200);
    assert.equal((await dad.req('PUT', `/api/photos/${F.dadPlain.id}/read`, { json: { read: true } })).status, 200);
    const d = await dad.req('GET', '/api/photos/timeline/2026-11-01');
    assert.deepEqual(d.body.items.filter((x) => x.read).map((x) => x.id), [F.dadPlain.id, F.momA.id]);
    const m = await mom.req('GET', '/api/photos/timeline/2026-11-01');
    assert.deepEqual(m.body.items.filter((x) => x.read).map((x) => x.id), []);
    // 妈妈那边 mine 反过来
    assert.deepEqual(m.body.items.filter((x) => x.mine).map((x) => x.id), [F.momA.id, F.momB.id]);
  });

  test('桶的写法不对 400；没有照片的月份给空数组', async () => {
    assert.equal((await dad.req('GET', '/api/photos/timeline/2026-11')).status, 400);
    assert.equal((await dad.req('GET', '/api/photos/timeline/2026-13-01')).status, 400);
    assert.deepEqual((await dad.req('GET', '/api/photos/timeline/2020-01-01')).body, { key: '2020-01-01', items: [] });
  });

  test('超大单月按游标分页，不在第 10200 张静默截断', async () => {
    const owner = t.im.state.users.find((u) => u.email === 'owner-a@example.invalid');
    for (let i = 0; i < 10_250; i++) t.im.addAsset(owner, { fileCreatedAt: '2026-08-15T02:00:00.000Z' });
    const seen = new Set();
    let cursor = '';
    let pages = 0;
    do {
      const qs = `?partners=0&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await dad.req('GET', `/api/photos/timeline/2026-08-01${qs}`);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      assert.ok(page.body.items.length <= 200);
      for (const item of page.body.items) assert.ok(!seen.has(item.id), `重复 ${item.id}`), seen.add(item.id);
      cursor = page.body.nextCursor || '';
      pages++;
    } while (cursor);
    assert.equal(seen.size, 10_250);
    assert.ok(pages > 50);
  });
});

describe('Immich：旧的游标式网格（现在的前端不改也能用）', () => {
  test('一页页翻完：不重不漏、顺序和时间线一致；kind 与 view=fav 照常', async () => {
    const seen = [];
    let cursor = null; let pages = 0;
    do {
      const r = await dad.req('GET', `/api/photos?view=grid&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.items.length <= 3);
      seen.push(...ids(r));
      cursor = r.body.nextCursor; pages += 1;
    } while (cursor && pages < 20);
    assert.equal(seen.length, 11);
    assert.equal(new Set(seen).size, 11);
    assert.deepEqual(seen, [F.dadFav.id, F.dadGps.id, F.dadPlain.id, F.dadVideo.id, F.momA.id, F.momB.id, F.live.photo.id, F.dadFive.id, F.dadRejected.id, F.momVideo.id, F.dadSep.id]);
    assert.equal(pages, 4);
    // 旧前端要的字段都在
    const first = (await dad.req('GET', '/api/photos?limit=1')).body.items[0];
    for (const k of ['id', 'kind', 'w', 'h', 'takenAt', 'thumb', 'read', 'fav']) assert.ok(k in first, k);
    assert.deepEqual(ids(await dad.req('GET', '/api/photos?view=fav')), [F.dadFav.id]);
    assert.deepEqual(ids(await dad.req('GET', '/api/photos?kind=video')), [F.dadVideo.id, F.momVideo.id]);
    assert.equal((await dad.req('GET', '/api/photos?kind=video')).body.nextCursor, null);
    assert.equal((await dad.req('GET', '/api/photos?cursor=!!!')).body.error.code, 'bad_cursor');
    assert.equal((await dad.req('GET', '/api/photos?view=albums')).status, 400);
  });
});

describe('Immich：时间线接口不可用时的后路', () => {
  test('/timeline/* 回 404：改用搜索接口按月切，NWeb 两个接口的形状和内容不变', async () => {
    const normal = { tl: (await dad.req('GET', '/api/photos/timeline')).body, nov: (await dad.req('GET', '/api/photos/timeline/2026-11-01')).body, own: (await dad.req('GET', '/api/photos/timeline?partners=0')).body,
      photos: (await dad.req('GET', '/api/photos/timeline?kind=photo')).body, fav: (await dad.req('GET', '/api/photos/timeline?fav=1')).body };
    // 另起一个实例（缓存是空的），时间线接口坏掉
    t.nweb.reopen();
    const d2 = await t.login('dad');
    t.im.state.timelineGone = true;
    t.im.resetRequests();
    assert.deepEqual((await d2.req('GET', '/api/photos/timeline')).body, normal.tl);
    assert.ok(t.im.count('/search/metadata') >= 1);
    const nov = (await d2.req('GET', '/api/photos/timeline/2026-11-01')).body;
    assert.deepEqual(nov.items.map((x) => x.id), normal.nov.items.map((x) => x.id));
    // 后路里搜索结果带真实宽高；其余字段一致
    const strip = (x) => ({ ...x, w: 0, h: 0 });
    assert.deepEqual(nov.items.map(strip), normal.nov.items.map(strip));
    assert.deepEqual((await d2.req('GET', '/api/photos/timeline?partners=0')).body, normal.own);
    assert.deepEqual((await d2.req('GET', '/api/photos/timeline?kind=photo')).body, normal.photos);
    assert.deepEqual((await d2.req('GET', '/api/photos/timeline?fav=1')).body, normal.fav);
    // 坏掉之后不再每次都去撞时间线接口
    const hits = t.im.count('/timeline/');
    await d2.req('GET', '/api/photos/timeline/2026-10-01');
    assert.equal(t.im.count('/timeline/'), hits);
    assert.ok(t.nweb.logs.some((l) => String(l).includes('后路')));
    t.assertNoSecrets();
  });
});
