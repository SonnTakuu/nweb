import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

// 这两条旧档位用例要单独验证 NWeb 的 library / graph-face 授权。
// 保留替身时间线里的候选照片，只把伙伴列表标成未并入时间线，避免把
// Immich shared-with 的原生授权和 NWeb 档位边界混在一个断言里。
const nwebOnlyPartners = async (url, opts) => {
  const response = await fetch(url, opts);
  if (new URL(url).pathname !== '/api/partners') return response;
  const partners = await response.json();
  return Response.json(partners.map((partner) => ({ ...partner, inTimeline: false })));
};

test('library timeline and map use one batched people metadata lookup, not asset detail requests', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: nwebOnlyPartners } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.bound('mom');
    const grant = await t.grantFamilyLibrary({ date: '2026-01-01' });
    const recent = t.im.addAsset(t.fam.mom, {
      fileCreatedAt: '2026-11-20T02:00:00.000Z', latitude: 35.7, longitude: 139.7,
    });
    const old = t.im.addAsset(t.fam.mom, {
      fileCreatedAt: '2025-12-20T02:00:00.000Z', latitude: 35.8, longitude: 139.8,
    });

    t.im.resetRequests();
    const map = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(map.status, 200, JSON.stringify(map.body));
    assert.ok(map.body.items.some((item) => item.id === recent.id));
    assert.ok(!map.body.items.some((item) => item.id === old.id));
    const mapMetadata = t.im.state.requests.filter((request) => request.path === '/search/metadata');
    assert.equal(mapMetadata.length, 1);
    assert.equal(mapMetadata[0].body.withPeople, true);
    assert.equal(t.im.state.requests.filter((request) => /^\/assets\/[^/]+$/.test(request.path)).length, 0);

    // 图谱脸独立于两两档位：把旧照片中的妈妈人物对应到图谱节点，再切回 posts。
    const oldPerson = t.im.addPerson(t.fam.mom, { name: 'Owner B in old photo', assets: [old] });
    t.nweb.db.prepare(`INSERT INTO nweb_person_face
      (person_id,server_id,immich_user_id,immich_person_id,linked_by,linked_at)
      VALUES (?,?,?,?,?,?)`).run(grant.nodes.to.id, t.im.url, t.fam.mom.id, oldPerson.id, t.users.dad.id, 1_700_000_000);
    const posts = await dad.req('PUT', `/api/settings/family-sharing/${t.users.mom.id}`, { json: { level: 'posts' } });
    assert.equal(posts.status, 200, JSON.stringify(posts.body));
    t.nweb.store.familySharing.invalidate();
    t.nweb.app.media.immich.clearCaches();
    t.im.resetRequests();
    const faceMap = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(faceMap.status, 200, JSON.stringify(faceMap.body));
    assert.ok(faceMap.body.items.some((item) => item.id === old.id));
    assert.ok(!faceMap.body.items.some((item) => item.id === recent.id));
    assert.equal(t.im.state.requests.filter((request) => request.path === '/search/metadata').length, 1);
    assert.equal(t.im.state.requests.filter((request) => /^\/assets\/[^/]+$/.test(request.path)).length, 0);
    const library = await dad.req('PUT', `/api/settings/family-sharing/${t.users.mom.id}`, { json: { level: 'library' } });
    assert.equal(library.status, 200, JSON.stringify(library.body));
    t.nweb.db.prepare('DELETE FROM nweb_person_face WHERE immich_person_id = ?').run(oldPerson.id);
    t.nweb.store.familySharing.invalidate();
    t.nweb.app.media.immich.clearCaches();

    // 权限缓存命中时也要重新检查停用状态，不让旧地图结果继续显示。
    t.nweb.setUser(t.users.mom.id, { rowStatus: 'ARCHIVED' });
    const disabledMap = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(disabledMap.status, 200);
    assert.ok(!disabledMap.body.items.some((item) => item.id === recent.id));
    t.nweb.setUser(t.users.mom.id, { rowStatus: 'NORMAL' });
    t.nweb.store.familySharing.invalidate();
    t.nweb.app.media.immich.clearCaches();

    t.im.resetRequests();
    const summary = await dad.req('GET', '/api/photos/timeline');
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.ok(summary.body.buckets.some((bucket) => bucket.key === '2026-11-01'));
    assert.ok(!summary.body.buckets.some((bucket) => bucket.key === '2025-12-01'));
    assert.equal(t.im.state.requests.filter((request) => request.path === '/timeline/buckets').length, 2);

    t.im.resetRequests();
    const bucket = await dad.req('GET', '/api/photos/timeline/2026-11-01');
    assert.equal(bucket.status, 200, JSON.stringify(bucket.body));
    assert.ok(bucket.body.items.some((item) => item.id === recent.id));
    assert.ok(!bucket.body.items.some((item) => item.id === old.id));
    const timelineMetadata = t.im.state.requests.filter((request) => request.path === '/search/metadata');
    assert.equal(timelineMetadata.length, 1);
    assert.equal(timelineMetadata[0].body.withPeople, true);
    assert.equal(t.im.state.requests.filter((request) => /^\/assets\/[^/]+$/.test(request.path)).length, 0);
  } finally {
    await t.teardown();
  }
});

test('multiple upstream partners and graph faces keep exact cross-month counts from one shared index', async () => {
  const t = await setupImmich({ nwebOpts: { mediaFetch: nwebOnlyPartners } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.bound('mom');
    const grant = await t.grantFamilyLibrary({ date: '2026-01-01' });
    t.im.addPartner(t.fam.stranger, t.fam.dad);
    const recent = t.im.addAsset(t.fam.mom, { fileCreatedAt: '2026-11-20T02:00:00.000Z' });
    const old = t.im.addAsset(t.fam.mom, { fileCreatedAt: '2025-12-20T02:00:00.000Z' });
    const unknown = t.im.addAsset(t.fam.stranger, { fileCreatedAt: '2026-11-21T02:00:00.000Z' });
    const face = t.im.addPerson(t.fam.mom, { name: 'Owner B graph face', assets: [old] });
    t.nweb.db.prepare(`INSERT INTO nweb_person_face
      (person_id,server_id,immich_user_id,immich_person_id,linked_by,linked_at)
      VALUES (?,?,?,?,?,?)`).run(grant.nodes.to.id, t.im.url, t.fam.mom.id, face.id, t.users.dad.id, 1_700_000_000);
    const posts = await dad.req('PUT', `/api/settings/family-sharing/${t.users.mom.id}`, { json: { level: 'posts' } });
    assert.equal(posts.status, 200, JSON.stringify(posts.body));
    t.nweb.store.familySharing.invalidate();
    t.nweb.app.media.immich.clearCaches();

    t.im.resetRequests();
    const summary = await dad.req('GET', '/api/photos/timeline');
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.ok(summary.body.buckets.some((bucket) => bucket.key === '2025-12-01'));
    // 11 月的 4 张仍是爸爸自己的；伙伴候选仍在上游，但 posts 不能把最近的妈妈照片加进来。
    assert.equal(summary.body.buckets.find((bucket) => bucket.key === '2026-11-01')?.count, 4);
    const metadata = t.im.state.requests.filter((request) => request.path === '/search/metadata');
    assert.equal(metadata.length, 1);
    assert.equal(metadata[0].body.withPeople, true);
    assert.equal(t.im.state.requests.filter((request) => /^\/assets\/[^/]+$/.test(request.path)).length, 0);

    for (const key of ['2025-12-01', '2026-11-01']) {
      const bucket = await dad.req('GET', `/api/photos/timeline/${key}`);
      assert.equal(bucket.status, 200, JSON.stringify(bucket.body));
      if (key === '2025-12-01') assert.ok(bucket.body.items.some((item) => item.id === old.id));
      else assert.ok(!bucket.body.items.some((item) => item.id === recent.id));
      assert.ok(!bucket.body.items.some((item) => item.id === unknown.id));
    }
    assert.equal(t.im.state.requests.filter((request) => request.path === '/search/metadata').length, 1);
  } finally {
    await t.teardown();
  }
});
