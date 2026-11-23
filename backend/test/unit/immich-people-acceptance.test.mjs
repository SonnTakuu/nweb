import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { setupImmich } from './immich-helpers.mjs';
import { browser } from './helpers.mjs';
import { KEY_PERMISSIONS_REQUIRED } from '../../src/media/immich.mjs';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';

async function fixture(fn, options = {}) {
  const t = await setupImmich(options);
  try {
    await fn(t);
  } finally {
    try {
      t.assertNoSecrets();
      assert.ok(![...t.nweb.transcript, ...t.nweb.logs].join('\n').includes('thumbnailPath'));
    } finally {
      await t.teardown();
    }
  }
}

const features = (body) => {
  const f = body.photos.features;
  return [f.people, f.peopleEdit, f.faces, f.map];
};

async function bindKey(t, permissions) {
  const key = t.im.issueKey(t.fam.dad, { permissions });
  const dad = await t.login('dad');
  const r = await dad.req('PUT', '/api/immich/binding', { json: { apiKey: key.secret } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return dad;
}

test('feature flags: each permission and all, plus missing update', async () => {
  await fixture(async (t) => {
    await t.connect();
    const base = [...KEY_PERMISSIONS_REQUIRED, 'apiKey.read'];
    const cases = [
      [[], [false, false, false, false]],
      [['person.read'], [false, false, false, false]],
      [['person.statistics'], [false, false, false, false]],
      [['person.read', 'person.statistics'], [true, false, false, false]],
      [['person.read', 'person.statistics', 'person.update'], [true, true, false, false]],
      [['person.read', 'person.statistics', 'face.read'], [true, false, true, false]],
      [['map.read'], [false, false, false, true]],
      [['all'], [true, true, true, true]],
    ];
    for (const [extra, expected] of cases) {
      const dad = await bindKey(t, [...base, ...extra]);
      const config = await dad.req('GET', '/api/media/config');
      assert.deepEqual(features(config.body), expected, extra.join(','));
      if (extra.length === 2 && extra.includes('person.statistics')) {
        const person = t.im.addPerson(t.fam.dad);
        const result = await dad.req('PATCH', `/api/photos/people/${person.id}`, { json: { name: 'x' } });
        assert.equal(result.status, 403);
        assert.equal(result.body.error.code, 'immich_key_insufficient');
        assert.deepEqual(result.body.error.missing, ['person.update']);
      }
    }
  });
});

test('server feature switches turn off dependent flags', async () => {
  await fixture(async (t) => {
    t.im.state.features.facialRecognition = false;
    t.im.state.features.map = false;
    await t.connect();
    const dad = await t.bound('dad');
    assert.deepEqual(features((await dad.req('GET', '/api/media/config')).body), [false, false, false, false]);
  });
});

test('Emby source rejects all six new endpoints', async () => {
  await fixture(async (t) => {
    const emby = await startEmbyDouble();
    try {
      seedLibrary(emby);
      emby.addUser({ name: 'admin', pw: 'emby-admin-test-pw', admin: true });
      emby.addUser({ name: 'dad', pw: 'emby-dad-test-pw' });
      const admin = await t.connect({ source: false });
      let configured = await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'admin', password: 'emby-admin-test-pw' } });
      assert.equal(configured.status, 200);
      configured = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'emby', libraryId: 'lib-photos', public: false } });
      assert.equal(configured.status, 200);
      const dad = await t.bound('dad');
      assert.equal((await dad.req('PUT', '/api/emby/binding', { json: { username: 'dad', password: 'emby-dad-test-pw' } })).status, 200);
      const p = t.im.addPerson(t.fam.dad);
      assert.deepEqual(features((await dad.req('GET', '/api/media/config')).body), [false, false, false, false]);
      const endpoints = [
        ['GET', '/api/photos/people'], ['GET', `/api/photos/people/${p.id}`],
        ['GET', `/api/photos/people/${p.id}/thumb?v=x`], ['PATCH', `/api/photos/people/${p.id}`],
        ['GET', `/api/photos/${t.fam.dadFav.id}/faces`], ['GET', '/api/photos/map/markers'],
      ];
      for (const [method, path] of endpoints) {
        const r = await dad.req(method, path, method === 'PATCH' ? { json: { name: 'x' } } : {});
        assert.equal(r.status, 404, path);
        assert.equal(r.body.error.code, 'feature_unavailable', path);
      }
    } finally {
      await emby.close();
    }
  });
});

test('signed cursor is bound to member, limit and hidden; tampering is rejected', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    t.im.addPerson(t.fam.dad);
    t.im.addPerson(t.fam.dad, { isHidden: true });
    const first = await dad.req('GET', '/api/photos/people?hidden=only&limit=1');
    assert.deepEqual(first.body.items, []);
    const cursor = first.body.nextCursor;
    assert.ok(cursor);
    const changed = cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A');
    for (const [client, query] of [
      [dad, `hidden=only&limit=1&cursor=${changed}`],
      [mom, `hidden=only&limit=1&cursor=${cursor}`],
      [dad, `hidden=only&limit=2&cursor=${cursor}`],
      [dad, `hidden=include&limit=1&cursor=${cursor}`],
    ]) {
      const r = await client.req('GET', `/api/photos/people?${query}`);
      assert.equal(r.status, 400, query);
      assert.equal(r.body.error.code, 'bad_cursor');
    }
  });
});

test('statistics failure is isolated, successes cached and concurrent requests bounded', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const people = Array.from({ length: 15 }, () => t.im.addPerson(t.fam.dad, { assets: [t.fam.dadFav] }));
    t.im.state.failPersonStats.add(people[0].id);
    t.im.state.statsDelayMs = 30;
    t.im.resetRequests();
    const first = await dad.req('GET', '/api/photos/people?limit=100');
    assert.equal(first.status, 200);
    assert.equal(first.body.items.find(x => x.id === people[0].id).count, null);
    assert.equal(first.body.items.find(x => x.id === people[1].id).count, 1);
    assert.ok(t.im.state.statsMaxInFlight > 1);
    assert.ok(t.im.state.statsMaxInFlight <= 6, `peak ${t.im.state.statsMaxInFlight}`);
    t.im.resetRequests();
    await dad.req('GET', '/api/photos/people?limit=100');
    assert.ok(t.im.state.requests.filter(x => x.path.endsWith('/statistics')).length <= 1);
  });
});

test('person statistics expire after ten minutes', async () => {
  let clock = Date.now();
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { assets: [t.fam.dadFav] });
    const path = `/api/photos/people/${p.id}`;
    assert.equal((await dad.req('GET', path)).body.count, 1);
    p.assetIds.push(t.fam.dadGps.id);
    clock += 599_000;
    assert.equal((await dad.req('GET', path)).body.count, 1);
    clock += 2_000;
    assert.equal((await dad.req('GET', path)).body.count, 2);
  }, { nwebOpts: { now: () => clock } });
});

test('birthday boundaries, Unicode names and empty patch', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad);
    const patch = (json) => dad.req('PATCH', `/api/photos/people/${p.id}`, { json });
    const now = Date.now() + 14 * 3600_000;
    const today = new Date(now).toISOString().slice(0, 10);
    const tomorrow = new Date(now + 86400_000).toISOString().slice(0, 10);
    for (const birthDate of ['1900-01-01', '2000-02-29', today, null]) {
      assert.equal((await patch({ birthDate })).status, 200, String(birthDate));
    }
    for (const birthDate of ['1899-12-31', '1900-02-29', '2026-02-30', tomorrow]) {
      const r = await patch({ birthDate });
      assert.equal(r.status, 400, birthDate);
      assert.equal(r.body.error.field, 'birthDate');
    }
    assert.equal((await patch({ name: '😀'.repeat(100) })).status, 200);
    const long = await patch({ name: '😀'.repeat(101) });
    assert.equal(long.status, 400);
    assert.equal(long.body.error.field, 'name');
    assert.equal((await patch({})).status, 400);
  });
});

test('mutation invalidates face and detail caches; ownership is enforced', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { name: 'before', assets: [t.fam.dadFav] });
    const other = t.im.addPerson(t.fam.mom);
    t.im.addFace(t.fam.dadFav, { person: p, imageWidth: 300, imageHeight: 300, boundingBoxX1: 1, boundingBoxY1: 2, boundingBoxX2: 100, boundingBoxY2: 200 });
    t.im.addFace(t.fam.dadFav, { imageWidth: 0 });
    t.im.addFace(t.fam.dadFav, { imageWidth: 100, imageHeight: 100 });
    const path = `/api/photos/${t.fam.dadFav.id}`;
    await dad.req('GET', path);
    const before = await dad.req('GET', `${path}/faces`);
    assert.equal(before.body.faces.length, 2);
    assert.equal(before.body.faces.find(x => x.person === null).person, null);
    assert.deepEqual(before.body.faces.find(x => x.person?.id === p.id).box, { x1: 0.0033, y1: 0.0067, x2: 0.3333, y2: 0.6667 });
    const changed = await dad.req('PATCH', `/api/photos/people/${p.id}`, { json: { name: 'after', hidden: true, fav: true } });
    assert.equal(changed.status, 200);
    const read = await dad.req('GET', `/api/photos/people/${p.id}`);
    assert.deepEqual([read.body.name, read.body.hidden, read.body.fav], ['after', true, true]);
    assert.deepEqual((await dad.req('GET', path)).body.people, []);
    assert.equal((await dad.req('GET', `${path}/faces`)).body.faces.length, 1);
    assert.equal((await dad.req('GET', `/api/photos/people/${other.id}`)).status, 404);
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.strangerPhoto.id}/faces`)).status, 404);
  });
});

test('bbox filters actual assets, validates bounds and incompatible filters', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad);
    const hit = await dad.req('GET', '/api/photos/timeline/2026-11-01?bbox=139,35,140,36');
    assert.equal(hit.status, 200);
    assert.deepEqual(hit.body.items.map(x => x.id), [t.fam.dadGps.id]);
    assert.equal((await dad.req('GET', '/api/photos/timeline?bbox=0,0,90,90')).status, 200);
    for (const query of ['bbox=0,0,90.01,1', 'bbox=0,0,1,90.01', 'bbox=170,0,-170,1', `bbox=139,35,140,36&personId=${p.id}`, `bbox=139,35,140,36&albumId=${t.fam.album.id}`, `personId=${p.id}&albumId=${t.fam.album.id}`]) {
      assert.equal((await dad.req('GET', `/api/photos/timeline?${query}`)).status, 400, query);
    }
  });
});

test('map applies favorites, dates, partner and shared-album filters', async () => {
  await fixture(async (t) => {
    await t.connect({ withPartners: true });
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const own = t.im.addAsset(t.fam.dad, { latitude: 35, longitude: 139, isFavorite: true, fileCreatedAt: '2026-11-14T00:00:00.000Z' });
    const partner = t.im.addAsset(t.fam.mom, { latitude: 36, longitude: 140, fileCreatedAt: '2026-11-14T00:00:00.000Z' });
    const shared = t.im.addAsset(t.fam.stranger, { latitude: 37, longitude: 141, fileCreatedAt: '2026-11-14T00:00:00.000Z' });
    const privateAsset = t.im.addAsset(t.fam.stranger, { latitude: 38, longitude: 142, fileCreatedAt: '2026-11-14T00:00:00.000Z' });
    t.im.addAlbum(t.fam.stranger, { name: 'shared', assets: [shared], users: [{ userId: t.fam.dad.id, role: 'viewer' }] });
    const ids = async (query) => {
      const r = await dad.req('GET', `/api/photos/map/markers?${query}`);
      assert.equal(r.status, 200);
      return r.body.items.map(x => x.id);
    };
    assert.deepEqual(await ids('fav=1&partners=0'), [own.id]);
    const selected = await ids('partners=1&sharedAlbums=1&takenAfter=2026-11-13T23%3A00%3A00.000Z&takenBefore=2026-11-14T01%3A00%3A00.000Z');
    // 妈妈是显式 library 且有相识关系；陌生人虽在 Immich 共享相册中，
    // 仍不是 NWeb 家人，不能借相册绕过关系授权。
    assert.deepEqual(new Set(selected), new Set([own.id, partner.id]));
    assert.ok(!selected.includes(privateAsset.id));
    assert.ok(!(await ids('partners=0&sharedAlbums=0')).includes(partner.id));
    for (const query of ['takenAfter=invalid', 'takenAfter=2026-12-01T00:00:00Z&takenBefore=2026-11-01T00:00:00Z']) {
      assert.equal((await dad.req('GET', `/api/photos/map/markers?${query}`)).status, 400);
    }
  });
});

test('administrator can prevent partner markers and bbox results', async () => {
  await fixture(async (t) => {
    await t.connect({ withPartners: false });
    const dad = await t.bound('dad');
    const partner = t.im.addAsset(t.fam.mom, { latitude: 35.5, longitude: 139.5 });
    const markers = await dad.req('GET', '/api/photos/map/markers?partners=1');
    assert.ok(!markers.body.items.some(x => x.id === partner.id));
    const bucket = await dad.req('GET', '/api/photos/timeline/2026-11-01?bbox=139,35,140,36&partners=1');
    assert.ok(!bucket.body.items.some(x => x.id === partner.id));
  });
});

test('map truncates at 50000, has member-isolated weak ETags and gzip negotiation', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    t.im.state.mapMarkersOverride = Array.from({ length: 50000 }, (_, i) => ({ id: String(i), lat: 35, lon: 139 }));
    const a = await dad.req('GET', '/api/photos/map/markers?partners=0');
    assert.equal(a.body.total, 50000);
    assert.equal(a.body.truncated, false);
    assert.match(a.headers.get('etag'), /^W\//);
    t.im.state.mapMarkersOverride.push({ id: 'overflow', lat: 35, lon: 139 });
    const b = await mom.req('GET', '/api/photos/map/markers?partners=0');
    assert.equal(b.body.total, 50000);
    assert.equal(b.body.truncated, true);
    const zipped = await t.raw(mom, '/api/photos/map/markers?partners=0', { 'accept-encoding': 'gzip' });
    assert.equal(zipped.res.headers.get('content-encoding'), 'gzip');
    assert.match(zipped.res.headers.get('vary'), /accept-encoding/i);
    assert.equal(JSON.parse(gunzipSync(zipped.buf)).total, 50000);
    const nozip = await t.raw(mom, '/api/photos/map/markers?partners=0', { 'accept-encoding': 'gzip;q=0' });
    assert.notEqual(nozip.res.headers.get('content-encoding'), 'gzip');
  });
});

test('PAT read/write scopes protect people, faces and map', async () => {
  await fixture(async (t) => {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad);
    async function token(scope) {
      const r = await dad.req('POST', '/api/tokens', { json: { name: scope, expiresInDays: null, scopes: [scope] } });
      assert.equal(r.status, 201);
      return browser(t.nweb, { headers: { authorization: `Bearer ${r.body.secret}` } });
    }
    const read = await token('photos:read');
    const write = await token('photos:write');
    const unrelated = await token('posts:read');
    for (const path of ['/api/photos/people', `/api/photos/people/${p.id}`, `/api/photos/${t.fam.dadFav.id}/faces`, '/api/photos/map/markers']) {
      assert.equal((await read.req('GET', path)).status, 200, path);
      assert.equal((await unrelated.req('GET', path)).body.error.code, 'token_scope', path);
    }
    assert.equal((await read.req('PATCH', `/api/photos/people/${p.id}`, { json: { name: 'no' } })).body.error.code, 'token_scope');
    assert.equal((await write.req('PATCH', `/api/photos/people/${p.id}`, { json: { name: 'yes' } })).status, 200);
  });
});
