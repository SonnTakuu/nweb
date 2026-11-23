// Immich's native partner ACL is authoritative for every NWeb read surface.
// NWeb family sharing may add access, but a posts-only setting must not remove
// an asset already visible to the viewer's Immich account.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const ROOT = '/api/photos';
const MONTH = '2026-12-01';
const sortIds = (ids) => [...new Set(ids)].sort();
const idsOf = (body) => body.items.map((item) => item.id);

async function makeFixture({ bindPartner }) {
  const t = await setupImmich();
  t.im.state.features.ocr = true;
  await t.connect();
  const dad = await t.bound('dad');
  if (bindPartner) {
    await t.bound('mom');
    const level = await dad.req('PUT', `/api/settings/family-sharing/${t.users.mom.id}`, { json: { level: 'posts' } });
    assert.equal(level.status, 200, JSON.stringify(level.body));
  }

  // Same month and metadata make every route below produce the same expected
  // two-ID set. Owner B is a native Immich partner from seedFamily(); in the first
  // case she has no NWeb binding, and in the second she is NWeb-bound with only
  // the posts level.
  const common = {
    fileCreatedAt: '2026-12-20T00:00:00.000Z',
    city: `NativePartnerCity-${bindPartner ? 'posts' : 'unbound'}`,
    country: 'Japan',
    description: `native-partner-description-${bindPartner ? 'posts' : 'unbound'}`,
    originalFileName: `native-partner-regression-${bindPartner ? 'posts' : 'unbound'}`,
    localOffsetHours: 0,
  };
  const own = t.im.addAsset(t.fam.dad, { ...common, originalFileName: `${common.originalFileName}-own.jpg`, latitude: 35.11, longitude: 139.11 });
  const partner = t.im.addAsset(t.fam.mom, { ...common, originalFileName: `${common.originalFileName}-partner.jpg`, latitude: 35.12, longitude: 139.12 });
  own.exif.ocr = partner.exif.ocr = `native-partner-ocr-${bindPartner ? 'posts' : 'unbound'}`;

  // The queried person belongs to the viewer; no private person owned by Owner B
  // is used as an authorization shortcut.
  const person = t.im.addPerson(t.fam.dad, { name: 'Viewer Person', assets: [own, partner] });
  const memory = t.im.addMemory(t.fam.dad, { assets: [own, partner] });
  const album = t.im.addAlbum(t.fam.dad, { name: `Native partner ${bindPartner ? 'posts' : 'unbound'}`, assets: [own, partner] });
  return { t, dad, own, partner, person, memory, album, common };
}

async function monthIds(dad, query = '') {
  const response = await dad.req('GET', `${ROOT}/timeline/${MONTH}${query ? `?${query}` : ''}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return idsOf(response.body);
}

async function searchIds(dad, body) {
  const response = await dad.req('POST', `${ROOT}/search`, { json: body });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return idsOf(response.body);
}

async function mapIds(dad, partners) {
  const query = new URLSearchParams({ takenAfter: '2026-12-19T00:00:00Z', takenBefore: '2026-12-21T00:00:00Z' });
  if (partners !== undefined) query.set('partners', partners);
  const response = await dad.req('GET', `${ROOT}/map/markers?${query}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return idsOf(response.body);
}

for (const bindPartner of [false, true]) {
  const label = bindPartner ? '已绑定但只共享动态' : '未绑定 NWEB';
  test(`原生伙伴 ${label} 在时间线、搜索、人物、地图、回忆、相册中保持相同样本集`, async () => {
    const f = await makeFixture({ bindPartner });
    const { t, dad, own, partner, person, memory, album, common } = f;
    const expected = sortIds([own.id, partner.id]);
    try {
      const overview = await dad.req('GET', `${ROOT}/timeline`);
      assert.equal(overview.status, 200, JSON.stringify(overview.body));
      assert.equal(overview.body.buckets.find((bucket) => bucket.key === MONTH)?.count, 2);
      assert.deepEqual(sortIds(await monthIds(dad)), expected, 'timeline');

      assert.deepEqual(sortIds(await searchIds(dad, { filters: { city: common.city, partners: true }, limit: 100 })), expected, 'city search');
      assert.deepEqual(sortIds(await searchIds(dad, { q: 'native-partner-regression', mode: 'filename', limit: 100 })), expected, 'filename search');
      assert.deepEqual(sortIds(await searchIds(dad, { q: partner.exif.ocr, mode: 'ocr', limit: 100 })), expected, 'OCR search');
      assert.deepEqual(sortIds(await searchIds(dad, { q: common.description, mode: 'smart', limit: 100 })), expected, 'smart search');
      const places = await dad.req('GET', '/api/photos/search/places?partners=1&limit=100');
      assert.equal(places.status, 200, JSON.stringify(places.body));
      assert.ok(places.body.items.some((item) => item.city === common.city && expected.includes(item.assetId)), 'places');
      const people = await dad.req('GET', '/api/photos/search/people?partners=1&limit=100');
      assert.equal(people.status, 200, JSON.stringify(people.body));
      assert.equal(people.body.items.find((item) => item.id === person.id)?.count, 2, 'people count');
      assert.deepEqual(sortIds(await monthIds(dad, `personId=${person.id}`)), expected, 'person timeline');

      assert.deepEqual(sortIds(await mapIds(dad)), expected, 'map');
      const memoryItems = await dad.req('GET', `${ROOT}/memories/${memory.id}/items?limit=100`);
      assert.equal(memoryItems.status, 200, JSON.stringify(memoryItems.body));
      assert.deepEqual(sortIds(idsOf(memoryItems.body)), expected, 'memory');
      assert.deepEqual(sortIds(await monthIds(dad, `albumId=${album.id}`)), expected, 'album items');
      const albumDetail = await dad.req('GET', `${ROOT}/albums/${album.id}`);
      assert.equal(albumDetail.status, 200, JSON.stringify(albumDetail.body));
      assert.equal(albumDetail.body.count, 2, 'album count');

      // Explicit opt-out is a request-level negative: native partner access is
      // not used when the caller asks for own-only results.
      assert.deepEqual(sortIds(await monthIds(dad, 'partners=0')), [own.id], 'timeline partners=0');
      assert.deepEqual(sortIds(await searchIds(dad, { filters: { city: common.city, partners: false }, limit: 100 })), [own.id], 'search partners=false');
      assert.deepEqual(sortIds(await mapIds(dad, '0')), [own.id], 'map partners=0');

      // Populate the detail cache before revoking the native relationship. A
      // subsequent detail request must still reject the now-unshared asset;
      // no test-only service cache clearing is allowed here.
      assert.equal((await dad.req('GET', `${ROOT}/${partner.id}`)).status, 200);
      t.im.state.partners = t.im.state.partners.filter((row) => !(
        row.sharedById === t.fam.mom.id && row.sharedWithId === t.fam.dad.id));
      assert.equal((await dad.req('GET', `${ROOT}/${partner.id}`)).status, 404, 'revoked native partner detail');

      const stranger = t.im.addAsset(t.fam.stranger, {
        ...common,
        originalFileName: `${common.originalFileName}-stranger.jpg`,
        city: `${common.city}-stranger`,
        latitude: 35.13,
        longitude: 139.13,
      });
      stranger.exif.ocr = `${partner.exif.ocr}-stranger`;
      assert.equal((await dad.req('GET', `${ROOT}/${stranger.id}`)).status, 404, 'unrelated stranger detail');
    } finally {
      t.assertNoSecrets();
      await t.teardown();
    }
  });
}
