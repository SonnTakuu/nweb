import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('地图自己的点带 Immich ownerId，图例优先 NWEB 显示名并缓存', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addAsset(t.fam.dad, { latitude: 35, longitude: 139 });
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers?partners=0');
    assert.equal(r.status, 200);
    assert.ok(r.body.items.length > 0);
    assert.ok(r.body.items.every(p => p.ownerId === t.fam.dad.id));
    assert.deepEqual(r.body.owners, [{ id: t.fam.dad.id, name: 'dad', mine: true }]);
    const cached = await dad.req('GET', '/api/photos/map/markers?partners=0', { headers: { 'if-none-match': r.headers.get('etag') } });
    assert.equal(cached.status, 304);
    assert.equal(t.im.count('/map/markers'), 1);
    assert.equal(t.im.count('/search/metadata'), 0);
  } finally { await t.teardown(); }
});

test('地图一个伙伴用两份地图差集归属，Immich 名称作图例后备', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const own = t.im.addAsset(t.fam.dad, { latitude: 35, longitude: 139 });
    const other = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.find(p => p.id === own.id).ownerId, t.fam.dad.id);
    assert.equal(r.body.items.find(p => p.id === other.id).ownerId, t.fam.mom.id);
    // NWeb 的显示名优先于 Immich 名称；绑定后默认显示用户名 mom。
    assert.deepEqual(r.body.owners.find(p => !p.mine), { id: t.fam.mom.id, name: t.users.mom.username, mine: false });
    assert.equal(t.im.count('/map/markers'), 2);
    assert.equal(t.im.count('/search/metadata'), 1);
    assert.ok(t.im.state.requests.filter(q => q.path === '/search/metadata').every(q => q.body.size <= 1000));
    assert.deepEqual((await dad.req('GET', '/api/photos/map/markers')).body, r.body);
    assert.equal(t.im.count('/map/markers'), 2);
  } finally { await t.teardown(); }
});

test('地图多个伙伴按批量资产归属区分，非时间线伙伴按 NWeb 档位授权', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.im.state.partners.find(p => p.sharedById === t.fam.mom.id).inTimeline = false;
    t.im.addPartner(t.fam.stranger, t.fam.dad);
    const a = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    const b = t.im.addAsset(t.fam.stranger, { latitude: 37, longitude: 141 });
    t.im.resetRequests();
    let r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.find(p => p.id === a.id).ownerId, t.fam.mom.id);
    // 未绑定者依原生伙伴授权可见；妈妈未并入时间线，使用已绑定的额外授权查归属。
    assert.equal(r.body.items.find(p => p.id === b.id)?.ownerId, t.fam.stranger.id);
    assert.equal(t.im.count('/search/metadata'), 2);
    assert.ok(t.im.state.requests.filter(q => q.path === '/search/metadata').every(q => q.body.size <= 1000));
    assert.equal(t.im.count(`/assets/${b.id}`), 0);
    // 地图包含未并入时间线的伙伴，搜索不包含；仍需准确取归属。
    t.im.state.partners.find(p => p.sharedById === t.fam.stranger.id).inTimeline = false;
    r = await dad.req('GET', '/api/photos/map/markers?fav=1');
    b.isFavorite = true;
    r = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.some(p => p.id === b.id), false);
    assert.equal(t.im.count(`/assets/${b.id}`), 0);
  } finally { await t.teardown(); }
});

for (const mode of ['single', 'revoked', 'admin-off']) test(`地图伙伴关闭共享/总开关：${mode}`, async () => {
  const t = await setupImmich();
  try {
    await t.connect({ withPartners: mode !== 'admin-off' });
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    if (mode !== 'admin-off') t.im.state.partners = [];
    const other = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    const r = await dad.req('GET', '/api/photos/map/markers?partners=1');
    assert.equal(r.status, 200);
    assert.ok(!r.body.items.some(p => p.id === other.id));
    assert.ok(r.body.items.every(p => p.ownerId === t.fam.dad.id));
    assert.ok(r.body.owners.every(p => p.mine));
    assert.equal(t.im.count('/map/markers'), mode === 'admin-off' ? 1 : 2);
    assert.equal(t.im.count('/search/metadata'), 0);
  } finally { await t.teardown(); }
});

test('地图共享相册不把非伙伴的照片误归为本人或唯一伙伴', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const other = t.im.addAsset(t.fam.stranger, { latitude: 37, longitude: 141 });
    t.im.addAlbum(t.fam.stranger, { name: 'shared', assets: [other], users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    const r = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.some(p => p.id === other.id), false);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
  } finally { await t.teardown(); }
});

test('地图大批点按批量元数据归属，单批不超过1000且总请求受限', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const own = t.im.addAsset(t.fam.dad, { latitude: 35, longitude: 139 });
    const partner = Array.from({ length: 50001 }, () => t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 }));
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.ok(r.body.total <= 50000);
    assert.equal(r.body.truncated, true);
    assert.ok(r.body.items.some(p => p.ownerId === t.fam.mom.id));
    const calls = t.im.state.requests.filter(q => q.path === '/search/metadata');
    assert.equal(calls.length, 50);
    assert.ok(calls.every(q => q.body.size <= 1000 && q.body.filter.or.length <= 1000));
    assert.ok(t.im.state.requests.length <= 250);
    assert.equal(t.im.count(`/assets/${own.id}`), 0);
    assert.equal(partner.length, 50001);
  } finally { await t.teardown(); }
});

for (const body of [{}]) test('异常伙伴响应明确失败，不把未知照片归本人', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: (url, opts) => String(url).includes('/api/partners')
    ? Promise.resolve(Response.json(body)) : fetch(url, opts) } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    assert.equal((await dad.req('GET', '/api/photos/map/markers')).status, 502);
  } finally { await t.teardown(); }
});

test('共享相册大批不同资产按相册批量查，详情补查仍有界', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const assets = Array.from({ length: 1001 }, () => t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 }));
    t.im.addAlbum(t.fam.stranger, { name: 'shared', assets, users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers?partners=0&sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.some(p => p.ownerId === t.fam.stranger.id), false);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
    assert.equal(t.im.state.requests.filter(q => /^\/assets\/[^/]+$/.test(q.path)).length, 0);
    assert.equal(t.im.count('/albums'), 1);
    const batches = t.im.state.requests.filter(q => q.path === '/search/metadata');
    assert.ok(batches.every(q => q.body.size <= 1000));
    assert.equal(batches.filter(q => q.body.filter.albumIds).length, 2);
  } finally { await t.teardown(); }
});

test('多伙伴仅一个未并入时间线且超过200点，非关系照片被过滤且详情预算有界', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPartner(t.fam.stranger, t.fam.dad, { inTimeline: false });
    for (let i = 0; i < 201; i++) t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 });
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.some(p => p.ownerId === t.fam.stranger.id), false);
    assert.equal(t.im.state.requests.filter(q => /^\/assets\/[^/]+$/.test(q.path)).length, 0);
    // 新规则下地图仍需取一次伙伴差集，以便先识别原生 shared-with 候选再套 NWeb ACL。
    assert.equal(t.im.count('/map/markers'), 2);
  } finally { await t.teardown(); }
});

test('地图缓存到期后撤销伙伴共享不再留旧点和图例', async () => {
  let now = Date.now();
  const t = await setupImmich({ nwebOpts: { now: () => now } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const other = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    assert.ok((await dad.req('GET', '/api/photos/map/markers')).body.items.some(p => p.id === other.id));
    t.im.state.partners = [];
    now += 300001;
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.ok(!r.body.items.some(p => p.id === other.id));
    assert.ok(r.body.owners.every(p => p.mine));
  } finally { await t.teardown(); }
});

test('地图本人成员显示名、空地图及伙伴禁用的共享相册名字', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.nweb.store.users.update(t.users.dad.id, { displayName: '爸爸' });
    let r = await dad.req('GET', '/api/photos/map/markers?partners=0');
    assert.equal(r.body.owners[0].name, '爸爸');
    r = await dad.req('GET', '/api/photos/map/markers?takenAfter=2099-01-01T00:00:00Z');
    assert.deepEqual(r.body, { items: [], total: 0, truncated: false, owners: [] });
    const other = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    t.im.addAlbum(t.fam.mom, { name: 'shared', assets: [other], users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    r = await dad.req('GET', '/api/photos/map/markers?partners=0&sharedAlbums=1');
    assert.equal(r.body.owners.find(p => p.id === t.fam.mom.id).name, t.users.mom.username);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('地图批量响应意外有后页时明确失败，不继续无限翻页', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    const res = await fetch(url, opts);
    if (!String(url).endsWith('/search/metadata')) return res;
    const body = await res.json();
    body.assets.nextCursor = 'unexpected';
    return Response.json(body);
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140 });
    t.im.addPartner(t.fam.stranger, t.fam.dad);
    assert.equal((await dad.req('GET', '/api/photos/map/markers')).status, 502);
    assert.equal(t.im.count('/search/metadata'), 1);
  } finally { await t.teardown(); }
});
