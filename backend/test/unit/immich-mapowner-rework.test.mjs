import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

for (const mode of ['one-bad', 'all-bad']) test(`坏伙伴缺项不误推归属：${mode}`, async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    const r = await fetch(url, opts);
    if (!String(url).includes('/api/partners')) return r;
    const b = await r.json();
    return Response.json(b.map((p, i) => mode === 'all-bad' || i === 1 ? { ...p, id: 'bad' } : p));
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPartner(t.fam.stranger, t.fam.dad);
    const a = t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 });
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    // Immich 伙伴列表不替代 NWeb 家人关系；陌生人照片必须被过滤。
    assert.equal(r.body.items.some(p => p.id === a.id), false);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
  } finally { await t.teardown(); }
});

test('整次地图请求受250次软上限，未知无授权点不显示且不逐图', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/map/markers') && u.searchParams.get('withPartners') === 'false') return Response.json([]);
    const r = await fetch(url, opts);
    if (!u.pathname.endsWith('/search/metadata')) return r;
    const b = await r.json();
    b.assets.items = [];
    return Response.json(b);
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.im.addPartner(t.fam.stranger, t.fam.dad, { inTimeline: false });
    const assets = Array.from({ length: 211 }, () => t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 }));
    t.im.addAlbum(t.fam.stranger, { assets, users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    t.im.state.mapMarkersOverride = Array.from({ length: 50000 }, (_, i) => ({ id: assets[i % assets.length].id, lat: 35, lon: 139 }));
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 0);
    assert.ok(t.im.state.requests.length <= 250);
    assert.equal(detailCalls(t).length, 0);
    assert.equal(r.body.items.some(p => p.ownerId === t.fam.stranger.id), false);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
  } finally { await t.teardown(); }
});

for (const failure of [404, 502]) test(`仅补图例名字失败${failure}仍保留已知归属和空名`, async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    if (/\/assets\/[^/]+$/.test(new URL(url).pathname)) return Response.json({}, { status: failure });
    return fetch(url, opts);
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.fam.stranger.name = '';
    const a = t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 });
    t.im.addAlbum(t.fam.stranger, { assets: [a], users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    const r = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
  } finally { await t.teardown(); }
});

const detailCalls = t => t.im.state.requests.filter(q => /^\/assets\/[^/]+$/.test(q.path));

test('伙伴列表混坏id仅丢弃坏项，仍按有效伙伴归属', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    const r = await fetch(url, opts);
    if (!String(url).includes('/api/partners')) return r;
    return Response.json([...(await r.json()), { id: 'bad' }, null]);
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const a = t.im.addAsset(t.fam.mom, { latitude: 35, longitude: 139 });
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.find(p => p.id === a.id).ownerId, t.fam.mom.id);
  } finally { await t.teardown(); }
});

test('多名伙伴按批量元数据归属，未知归属过滤且不逐图请求', async () => {
  let active = 0, peak = 0;
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    if (!/\/assets\/[^/]+$/.test(new URL(url).pathname)) return fetch(url, opts);
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 2));
      return await fetch(url, opts);
    } finally { active--; }
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    t.im.addPartner(t.fam.stranger, t.fam.dad, { inTimeline: false });
    for (let i = 0; i < 211; i++) t.im.addAsset(i % 2 ? t.fam.mom : t.fam.stranger, { latitude: 35, longitude: 139 });
    t.im.resetRequests();
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.equal(detailCalls(t).length, 0);
    assert.equal(r.body.items.filter(p => p.ownerId === null).length, 0);
    assert.equal(r.body.items.filter(p => p.ownerId === t.fam.mom.id).length, 105);
    assert.equal(r.body.items.some(p => p.ownerId === t.fam.stranger.id), false);
    assert.ok(r.body.owners.every(p => p.id !== null && p.id !== t.fam.stranger.id));
    assert.equal(peak, 0, `unexpected per-item detail calls: peak=${peak}`);
    // 新参数绕过地图缓存，但批量元数据缓存复用已确认归属，不逐图补查。
    t.im.resetRequests();
    const again = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(again.status, 200);
    assert.equal(detailCalls(t).length, 0);
    assert.ok(again.body.items.every(p => [t.fam.dad.id, t.fam.mom.id].includes(p.ownerId)));
    assert.ok(again.body.items.some(p => p.ownerId === t.fam.mom.id));
  } finally { await t.teardown(); }
});

test('图例名字取不到时，未知归属不列图例', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.fam.stranger.name = '';
    const asset = t.im.addAsset(t.fam.stranger, { latitude: 35, longitude: 139 });
    t.im.addAlbum(t.fam.stranger, { assets: [asset], users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    const r = await dad.req('GET', '/api/photos/map/markers?sharedAlbums=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.owners.some(p => p.id === t.fam.stranger.id), false);
  } finally { await t.teardown(); }
});
