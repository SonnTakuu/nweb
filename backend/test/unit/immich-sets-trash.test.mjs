// T-423：刷完一套后「删掉没收藏的」+ Immich 实况行自动备货。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

// T-386 之后软删除不再受 allowTrash 管（进回收站可找回）；套图删除只看 Immich 服务端的回收站有没有开。
test('Immich 回收站没开：套图的 trash 查询 available=false，POST 409，不动任何照片', async () => {
  const t = await setupImmich();
  try {
    t.im.state.features.trash = false;
    await t.connect(); const dad = await t.bound('dad');
    const set = (await dad.req('POST', '/api/sets', { json: { mode: 'mixed' } })).body;
    const q = await dad.req('GET', `/api/sets/${set.id}/trash`);
    assert.equal(q.status, 200); assert.deepEqual(q.body, { available: false });
    const r = await dad.req('POST', `/api/sets/${set.id}/trash`, { json: {} });
    assert.equal(r.status, 409); assert.equal(r.body.error.code, 'trash_unavailable');
    assert.equal(t.im.state.requests.filter((x) => x.method === 'DELETE' && x.path === '/assets').length, 0);
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('开了回收站：N 扣掉收藏、发过动态、不是自己的；确认后只把 N 张放进回收站（force:false），收藏和动态的还在，这套标已读完', async () => {
  const t = await setupImmich();
  try {
    const admin = await t.connect(); const dad = await t.bound('dad'); const F = t.fam;
    await t.grantFamilyLibrary();
    await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', allowTrash: true } });
    const set = (await dad.req('POST', '/api/sets', { json: { mode: 'mixed' } })).body;
    const detail = (await dad.req('GET', `/api/sets/${set.id}`)).body;
    const ids = detail.items.map((x) => x.id);
    assert.ok(ids.includes(F.dadFav.id) && ids.includes(F.dadGps.id));
    const v = t.nweb.app.media.immich.viewer(t.users.dad.id);
    t.nweb.store.photoProtect.addRefs('immich', v.serverId, 'post-t423', [F.dadGps.id]);
    const favN = detail.items.filter((x) => x.fav && x.id !== F.dadGps.id).length;
    const q = (await dad.req('GET', `/api/sets/${set.id}/trash`)).body;
    assert.equal(q.available, true);
    assert.equal(q.total, ids.length);
    assert.equal(q.keep.fav, favN);
    assert.equal(q.keep.posted, 1);
    assert.equal(q.keep.foreign, 0);
    assert.equal(q.n, ids.length - favN - 1);
    assert.ok('retentionDays' in q);
    // n 对不上 → 409，不删
    const bad = await dad.req('POST', `/api/sets/${set.id}/trash`, { json: { n: q.n + 1 } });
    assert.equal(bad.status, 409); assert.equal(bad.body.error.code, 'trash_plan_changed');
    assert.equal(t.im.state.requests.filter((x) => x.method === 'DELETE' && x.path === '/assets').length, 0);
    const r = await dad.req('POST', `/api/sets/${set.id}/trash`, { json: { n: q.n } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.trashed, q.n);
    assert.equal(r.body.set.state, 'done');
    const writes = t.im.state.requests.filter((x) => x.method === 'DELETE' && x.path === '/assets');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.force, false);
    assert.equal(writes[0].body.ids.length, q.n);
    assert.ok(!writes[0].body.ids.includes(F.dadFav.id) && !writes[0].body.ids.includes(F.dadGps.id));
    assert.equal(F.dadFav.isTrashed, false); assert.equal(F.dadGps.isTrashed, false);
    for (const id of writes[0].body.ids) assert.equal(t.im.state.assets.get(id).isTrashed, true);
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('书架：Immich 的实况行自动备货（打开书架就有一套）；库里没有实况照片时这一行没有套', async () => {
  const t = await setupImmich();
  try {
    await t.connect(); const dad = await t.bound('dad');
    const row = (await dad.req('GET', '/api/sets')).body.modes.find((m) => m.mode === 'live');
    assert.ok(row && row.available);
    assert.ok(row.sets.length >= 1, JSON.stringify(row));
    const d = (await dad.req('GET', `/api/sets/${row.sets[0].id}`)).body;
    assert.ok(d.items.length > 0 && d.items.every((x) => x.live === true));
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('手动「再要一套」：Immich 上惊喜、随机、混合、实况每一行都能要（不限实况）', async () => {
  const t = await setupImmich();
  try {
    await t.connect(); const dad = await t.bound('dad');
    for (const mode of ['surprise', 'random', 'mixed', 'live']) {
      const r = await dad.req('POST', '/api/sets', { json: { mode } });
      assert.equal(r.status, 201, `${mode}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.mode, mode);
    }
  } finally { t.assertNoSecrets(); await t.teardown(); }
});
