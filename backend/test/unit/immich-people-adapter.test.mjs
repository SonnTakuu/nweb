import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImmichSource } from '../../src/media/immich.mjs';
import { startImmichDouble } from './immich-double.mjs';

async function setup(t) {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const user = im.addUser({ email: 'people@test.local', password: 'test' });
  const cred = { apiKey: im.issueKey(user).secret, userId: user.id };
  const source = createImmichSource({
    baseUrl: im.url,
    guard: {
      check: async () => {}
    }
  });
  return { im, user, cred, source };
}

test('people list and detail retain raw DTO and account isolation', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const person = im.addPerson(user, { name: 'Baby', birthDate: '2025-01-01' });
  const hidden = im.addPerson(user, { isHidden: true });
  const other = im.addUser({ email: 'other@test.local', password: 'test' });
  im.addPerson(other, { name: 'Other' });
  const list = await source.people(cred, { withHidden: false, page: 1, size: 1 });
  assert.equal(list.people[0].id, person.id);
  assert.equal(list.total, 1);
  assert.equal(list.hidden, 1);
  assert.equal((await source.people(cred, { withHidden: true, page: 2, size: 1 })).people[0].id, hidden.id);
  assert.equal((await source.person(cred, person.id)).birthDate, '2025-01-01');
});

test('person update statistics and thumbnail stream', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const a = im.addAsset(user);
  const p = im.addPerson(user, { assets: [a] });
  assert.equal((await source.updatePerson(cred, p.id, { name: 'New', isHidden: true })).name, 'New');
  assert.deepEqual(await source.personStats(cred, p.id), { assets: 1 });
  const thumb = await source.personThumb(cred, p.id, {
    headers: { range: 'bytes=0-2' }
  });
  assert.equal(thumb.status, 206);
  assert.equal((await thumb.text()).length, 3);
  im.state.failPersonStats.add(p.id);
  await assert.rejects(source.personStats(cred, p.id), { kind: 'upstream' });
});

test('faces and asset detail retain raw people', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const a = im.addAsset(user);
  const p = im.addPerson(user, { assets: [a] });
  const face = im.addFace(a, { person: p, imageWidth: 100, imageHeight: 80, boundingBoxX1: 10 });
  const faces = await source.faces(cred, a.id);
  assert.equal(faces[0].id, face.id);
  assert.equal(faces[0].person.id, p.id);
  assert.equal((await source.getItem(cred, a.id)).people[0].id, p.id);
});

test('timeline and search filter people and bounding boxes', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const a = im.addAsset(user, { latitude: 35, longitude: 139 });
  im.addAsset(user, { latitude: 40, longitude: 140 });
  const p = im.addPerson(user, { assets: [a] });
  const opts = { personId: p.id, withPartners: true };
  assert.equal((await source.timelineBuckets(cred, opts))[0].count, 1);
  assert.equal(im.state.requests.at(-1).query.withPartners, 'true');
  assert.deepEqual((await source.timelineBucket(cred, '2026-11-01', opts)).map(x => x.id), [a.id]);
  assert.deepEqual((await source.searchPage(cred, opts)).items.map(x => x.id), [a.id]);
  assert.deepEqual(im.state.requests.at(-1).body.filter.personIds.any, [p.id]);
  assert.equal((await source.timelineBuckets(cred, { bbox: '138,34,139,35' }))[0].count, 1);
});

test('map markers forward filters and support override', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const a = im.addAsset(user, { latitude: 35, longitude: 139, isFavorite: true });
  im.addAsset(user, { latitude: 36, longitude: 140 });
  assert.deepEqual((await source.mapMarkers(cred, { isFavorite: true })).map(x => x.id), [a.id]);
  im.state.mapMarkersOverride = [{ id: a.id, lat: 999, lon: 140 }];
  assert.equal((await source.mapMarkers(cred, {}))[0].lat, 999);
});

test('search cannot use a partner person ID to expose partner assets', async (t) => {
  const { im, user, cred, source } = await setup(t);
  const partner = im.addUser({ email: 'partner@test.local', password: 'test' });
  im.addPartner(partner, user);
  const a = im.addAsset(partner);
  const p = im.addPerson(partner, { assets: [a] });
  assert.deepEqual((await source.searchPage(cred, { personId: p.id })).items, []);
});

test('capabilities and permission failures are exposed', async (t) => {
  const { im, user, source } = await setup(t);
  assert.equal(source.capabilities.people, true);
  assert.equal(source.capabilities.faces, true);
  assert.equal(source.capabilities.map, true);
  const cred = {
    apiKey: im.issueKey(user, { permissions: ['asset.read'] }).secret
  };
  await assert.rejects(source.people(cred), { kind: 'forbidden' });
  await assert.rejects(source.mapMarkers(cred), { kind: 'forbidden' });
  await assert.rejects(source.faces(cred, im.addAsset(user).id), { kind: 'forbidden' });
});
