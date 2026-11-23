// Immich 接入 · 套图（13 §2.3）与「发进动态的照片」的保护（13 §4.2，产品决定）。
// 动态那一侧（引用怎么存）不在这条线：这里直接调提供方钩子 media.photoRefs.*，就是动态存储发布成功后会调的那几个函数。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

let t, dad, mom, F, refs;
beforeEach(async () => {
  t = await setupImmich();
  await t.connect();
  dad = await t.bound('dad');
  mom = await t.bound('mom');
  await t.grantFamilyLibrary();
  F = t.fam;
  refs = t.nweb.app.media.photoRefs;
});
afterEach(async () => { t.assertNoSecrets(); await t.teardown(); });

const setIds = async (b, mode) => {
  const r = await b.req('POST', '/api/sets', { json: { mode } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const d = (await b.req('GET', `/api/sets/${r.body.id}`)).body;
  return { id: r.body.id, ids: d.items.map((x) => x.id).sort(), items: d.items };
};
const sorted = (...a) => a.map((x) => x.id).sort();
const ref = (a) => ({ source: 'library', id: a.id, type: 'photo' });

describe('Immich：套图的四个模式', () => {
  test('智能：没有审美评分时书架明示随机降级；已有套图沿用本地评分缓存', async () => {
    const firstResponse = await dad.req('GET', '/api/sets');
    const first = firstResponse.body;
    const firstSmart = first.modes.find((m) => m.mode === 'smart');
    assert.equal(firstSmart.available, true);
    assert.equal(firstSmart.degraded, true);
    assert.ok(firstSmart.sets?.[0], JSON.stringify(firstSmart));

    // The first shelf already created a Smart set. Add one score afterwards
    // and ensure the next shelf reads the persisted index instead of forcing a
    // new Immich sample or discarding the existing set.
    await t.nweb.app.photoSets.idle();
    const detail = (await dad.req('GET', `/api/sets/${firstSmart.sets[0].id}`)).body;
    assert.ok(detail.items[0]?.id);
    t.nweb.store.photoIntel.putAssetIntel(t.users.dad.id, detail.items[0].id, { aes: 0.8, resource: 'photo' });
    const requests = t.im.state.requests.length;
    const secondResponse = await dad.req('GET', '/api/sets', { headers: { 'if-none-match': firstResponse.headers.get('etag') } });
    assert.equal(secondResponse.status, 200, '评分缓存改变了降级状态，书架 ETag 不能继续命中旧缓存');
    assert.notEqual(secondResponse.headers.get('etag'), firstResponse.headers.get('etag'));
    const second = secondResponse.body;
    const secondSmart = second.modes.find((m) => m.mode === 'smart');
    assert.equal(secondSmart.degraded, undefined);
    assert.equal(secondSmart.sets.some((set) => set.id === firstSmart.sets[0].id), true);
    assert.equal(t.im.state.requests.length, requests, '已有套图和评分缓存不应重新取 Immich 候选');
  });

  test('随机（清理模式）：只抽自己的照片，排除收藏和评分 5；混合不看评分；惊喜 = 收藏 + 未读（未读部分同样排除评分 5）', async () => {
    const own = sorted(F.dadFav, F.dadGps, F.dadPlain, F.live.photo, F.dadFive, F.dadRejected, F.dadSep);
    const r = await setIds(dad, 'random');
    assert.deepEqual(r.ids, sorted(F.dadGps, F.dadPlain, F.live.photo, F.dadRejected, F.dadSep));
    assert.ok(r.items.every((x) => x.kind === 'photo'));
    const m = await setIds(dad, 'mixed');
    assert.deepEqual(m.ids, own, '混合：自己的全部照片，评分 5 和收藏也在');
    const s = await setIds(dad, 'surprise');
    assert.ok(s.ids.includes(F.dadFav.id), '惊喜里应该有收藏');
    assert.ok(!s.ids.includes(F.dadFive.id), '惊喜的未读部分不该有评分 5');
    // 伙伴、不相干的人、归档、回收站、上锁、视频都不进任何一套
    for (const x of [...r.ids, ...m.ids, ...s.ids]) assert.ok(own.includes(x));
  });

  test('未读不够时放宽（可能抽到已读的），但收藏、评分 5、保护名单在放宽档也照样排除', async () => {
    for (const a of [F.dadGps, F.dadPlain, F.live.photo, F.dadRejected, F.dadSep]) await dad.req('PUT', `/api/photos/${a.id}/read`, { json: { read: true } });
    const r = await setIds(dad, 'random');
    assert.ok(r.ids.length > 0, '全读完了也照样能成套（放宽）');
    assert.ok(!r.ids.includes(F.dadFav.id) && !r.ids.includes(F.dadFive.id));
  });

  test('智能：只用 aes 排序，高分最多 10、低分最多 5，中档随机至少 25；没有 aes 的来源明示随机降级', async () => {
    const scored = [];
    for (let i = 0; i < 60; i++) {
      const asset = t.im.addAsset(t.im.state.users.find((u) => u.email === 'owner-a@example.invalid'), { fileCreatedAt: `2026-08-${String((i % 28) + 1).padStart(2, '0')}T02:00:00.000Z` });
      const aes = i < 10 ? 1 : i >= 55 ? -1 : 0;
      t.nweb.store.photoIntel.putAssetIntel(t.users.dad.id, asset.id, { aes, resource: 'photo' });
      scored.push({ id: asset.id, aes });
    }
    const row = (await dad.req('GET', '/api/sets')).body.modes.find((m) => m.mode === 'smart');
    assert.equal(row.available, true);
    assert.equal(row.degraded, undefined);
    assert.ok(row.sets?.[0], JSON.stringify(row));
    const detail = (await dad.req('GET', `/api/sets/${row.sets[0].id}`)).body;
    assert.equal(detail.items.length, 40);
    const byId = new Map(scored.map((x) => [x.id, x.aes]));
    assert.equal(detail.items.filter((x) => byId.get(x.id) === 1).length, 10);
    assert.equal(detail.items.filter((x) => byId.get(x.id) === -1).length, 5);
    assert.ok(detail.items.filter((x) => byId.get(x.id) === 0 || !byId.has(x.id)).length >= 25);
  });
});

describe('Immich：发进动态的照片受保护', () => {
  test('发布：自己的照片评分写成 5；伙伴的写不了，只进保护名单；两个人的随机都不再抽到；详情里能看到被哪条动态用着', async () => {
    const s = await refs.onPostReferences(101, t.users.dad.id, { added: [ref(F.dadPlain), ref(F.dadRejected), ref(F.momA), ref(F.dadFive)] });
    assert.deepEqual(s, { protected: 4, rated: 3, pending: 0 });
    assert.equal(t.im.state.assets.get(F.dadPlain.id).exif.rating, 5);
    assert.equal(t.im.state.assets.get(F.dadRejected.id).exif.rating, 5, '原来是 -1 也升成 5');
    assert.equal(t.im.state.assets.get(F.momA.id).exif.rating, null, '伙伴的照片评分不动');

    const dr = await setIds(dad, 'random');
    assert.ok(!dr.ids.includes(F.dadPlain.id) && !dr.ids.includes(F.dadRejected.id));
    const mr = await setIds(mom, 'random');
    assert.ok(mr.ids.length > 0);
    assert.ok(!mr.ids.includes(F.momA.id), '妈妈自己的清理模式也不该抽到被爸爸发进动态的那张');

    const d = (await mom.req('GET', `/api/photos/${F.momA.id}`)).body;
    assert.deepEqual(d.protected, { byPost: true, posts: ['101'] });
  });

  test('删除前的拦截：仍被动态引用 → 409 used_in_post（带动态号）；带 force 放行；动态删了以后不再拦，但评分和名单都不撤', async () => {
    await refs.onPostReferences(102, t.users.dad.id, { added: [ref(F.dadGps)] });
    assert.throws(() => refs.assertNotUsed(F.dadGps.id, 'immich'), (e) => e.status === 409 && e.code === 'used_in_post');
    refs.assertNotUsed(F.dadGps.id, 'immich', { force: true });
    refs.assertNotUsed(F.dadSep.id, 'immich'); // 没被引用的不拦
    refs.assertNotUsed(F.dadGps.id, 'emby'); // 别的提供方不归这里管
    refs.onPostDeleted(102);
    refs.assertNotUsed(F.dadGps.id, 'immich');
    assert.equal(t.im.state.assets.get(F.dadGps.id).exif.rating, 5);
    assert.ok(!(await setIds(dad, 'random')).ids.includes(F.dadGps.id));
  });

  test('和 app-071 的入口对接：assetsUsedInPost(refs, {memoUid, userId}) 只处理 immich 的引用', async () => {
    const s = await refs.assetsUsedInPost([{ provider: 'immich', id: F.dadSep.id, type: 'photo' }, { provider: 'emby', id: 'abc', type: 'photo' }], { memoUid: 'memo-uid-1', userId: t.users.dad.id });
    assert.deepEqual(s, { protected: 1, rated: 1, pending: 0 });
    assert.equal(t.im.state.assets.get(F.dadSep.id).exif.rating, 5);
    assert.throws(() => refs.assertNotUsed(F.dadSep.id, 'immich'), (e) => e.code === 'used_in_post');
    assert.deepEqual(await refs.assetsUsedInPost([{ provider: 'emby', id: 'abc', type: 'photo' }], { memoUid: 'x', userId: t.users.dad.id }), { protected: 0, rated: 0, pending: 0 });
  });

  test('Immich 暂时写不进去：发布照样成功（名单兜着），之后重试补上评分', async () => {
    t.im.state.failUpdate = true;
    const s = await refs.onPostReferences(103, t.users.dad.id, { added: [ref(F.dadPlain)] });
    assert.deepEqual(s, { protected: 1, rated: 0, pending: 1 });
    assert.equal(t.im.state.assets.get(F.dadPlain.id).exif.rating, null);
    assert.ok(!(await setIds(dad, 'random')).ids.includes(F.dadPlain.id), '评分没写上，靠名单也不抽');
    t.im.state.failUpdate = false;
    assert.deepEqual(await refs.retryPendingRatings(), { written: 1, failed: 0 });
    assert.equal(t.im.state.assets.get(F.dadPlain.id).exif.rating, 5);
    assert.deepEqual(await refs.retryPendingRatings(), { written: 0, failed: 0 });
  });

  test('发布前校验：自己和伙伴的都能引用；上锁、回收站、看不到的 → 400 bad_reference', async () => {
    const ok = await refs.resolveReferences(t.users.dad.id, [ref(F.dadGps), ref(F.momA)]);
    assert.deepEqual(ok.map((x) => x.id), [F.dadGps.id, F.momA.id]);
    assert.equal(ok[0].provider, 'immich');
    assert.equal(ok[0].lat, 35.68);
    for (const a of [F.dadLocked, F.dadTrashed, F.strangerPhoto]) {
      await assert.rejects(() => refs.resolveReferences(t.users.dad.id, [ref(a)]), (e) => e.status === 400 && e.code === 'bad_reference');
    }
  });

  test('按动态代取：用发帖人的绑定取（看的人不需要绑定）；引用里钉的服务器对不上 → 404', async () => {
    const [r] = await refs.resolveReferences(t.users.dad.id, [ref(F.momA)]);
    const res = await refs.fetchForPost(t.users.dad.id, r, { size: 'thumb' }, { headers: {} });
    assert.equal(res.status, 200);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), `thumbnail:${F.momA.id}`);
    await assert.rejects(() => refs.fetchForPost(t.users.dad.id, { ...r, serverId: 'other-server' }, { size: 'thumb' }, { headers: {} }), (e) => e.status === 404);
    await assert.rejects(() => refs.fetchForPost(t.users.kid.id, { ...r, addedBy: undefined, bindingUserId: undefined }, { size: 'thumb' }, { headers: {} }), (e) => e.status === 404);
  });
});
