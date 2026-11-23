import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.mjs';
import { normalizeShareOrigin } from '../../src/media/immich-service.mjs';
import { setupImmich } from './immich-helpers.mjs';

async function fixture(t) {
  const f = await setupImmich();
  t.after(() => f.teardown());
  const admin = await f.connect();
  const dad = await f.bound('dad');
  await f.grantFamilyLibrary();
  return { ...f, admin, dad };
}

test('shared links are disabled by default and expose only the safe admin shape', async (t) => {
  const { admin, dad, fam } = await fixture(t);
  assert.deepEqual((await admin.req('GET', '/api/admin/media/share-links')).body, { enabled: false, publicOrigin: null });
  assert.equal((await dad.req('GET', '/api/public/immich/share-links/gate')).status, 403);
  const list = await dad.req('GET', '/api/photos/shared-links');
  assert.deepEqual(list.body, { items: [] });
  const blocked = await dad.req('POST', '/api/photos/shared-links', { json: { type: 'INDIVIDUAL', assetIds: [fam.dadFav.id] } });
  assert.equal(blocked.status, 404);
  assert.equal(blocked.body.error.code, 'feature_unavailable');
});

test('native individual and album links map to the frontend contract and preserve omitted passwords', async (t) => {
  const { admin, dad, fam } = await fixture(t);
  const enabled = await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: true, publicOrigin: 'https://photos.example.test' } });
  assert.deepEqual(enabled.body, { enabled: true, publicOrigin: 'https://photos.example.test' });
  assert.equal((await dad.req('GET', '/api/public/immich/share-links/gate', { headers: { 'x-forwarded-host': 'photos.example.test' } })).status, 204);
  assert.equal((await dad.req('GET', '/api/public/immich/share-links/gate', { headers: { 'x-forwarded-host': 'old-photos.example.test' } })).status, 403);

  const made = await dad.req('POST', '/api/photos/shared-links', { json: {
    type: 'INDIVIDUAL', assetIds: [fam.dadFav.id, fam.dadGps.id], description: 'Trip', password: 'secret',
    slug: 'trip-photos', expiresAt: '2027-01-01T00:00:00Z', allowDownload: true, allowUpload: false, showMetadata: false,
  } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body, {
    id: made.body.id, type: 'INDIVIDUAL', url: 'https://photos.example.test/s/trip-photos', albumName: null,
    assetCount: 2, description: 'Trip', slug: 'trip-photos', expiresAt: '2027-01-01T00:00:00.000Z', hasPassword: true,
    allowDownload: true, allowUpload: false, showMetadata: false,
  });

  const changed = await dad.req('PATCH', `/api/photos/shared-links/${made.body.id}`, { json: { description: 'Trip updated' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.description, 'Trip updated');
  assert.equal(changed.body.hasPassword, true, 'omitted password keeps the existing password');
  const cleared = await dad.req('PATCH', `/api/photos/shared-links/${made.body.id}`, { json: { password: null } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.hasPassword, false);

  const albumLink = await dad.req('POST', '/api/photos/shared-links', { json: { type: 'ALBUM', albumId: fam.album.id } });
  assert.equal(albumLink.status, 201, JSON.stringify(albumLink.body));
  assert.equal(albumLink.body.type, 'ALBUM');
  assert.match(albumLink.body.url, /^https:\/\/photos\.example\.test\/share\/share-/);
  assert.equal(albumLink.body.albumName, 'Trip');
  assert.equal(albumLink.body.assetCount, 2);
  assert.equal((await dad.req('GET', '/api/photos/shared-links')).body.items.length, 2);
});

test('disabling the public origin blocks create/edit but keeps list and revoke available', async (t) => {
  const { admin, dad, fam } = await fixture(t);
  await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: true, publicOrigin: 'https://photos.example.test' } });
  const made = await dad.req('POST', '/api/photos/shared-links', { json: { type: 'INDIVIDUAL', assetIds: [fam.dadPlain.id] } });
  assert.equal(made.status, 201);
  const id = made.body.id;
  await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: false, publicOrigin: 'https://photos.example.test' } });
  assert.equal((await dad.req('GET', '/api/public/immich/share-links/gate', { headers: { 'x-forwarded-host': 'photos.example.test' } })).status, 403);
  assert.equal((await dad.req('GET', '/api/photos/shared-links')).body.items[0].url, null);
  assert.equal((await dad.req('POST', '/api/photos/shared-links', { json: { type: 'INDIVIDUAL', assetIds: [fam.dadGps.id] } })).status, 404);
  assert.equal((await dad.req('PATCH', `/api/photos/shared-links/${id}`, { json: { description: 'blocked' } })).status, 404);
  const removed = await dad.req('DELETE', `/api/photos/shared-links/${id}`);
  assert.deepEqual(removed.body, { id, deleted: true });
  assert.deepEqual((await dad.req('GET', '/api/photos/shared-links')).body, { items: [] });
});

test('link management remains owner-scoped', async (t) => {
  const { admin, dad, fam, login } = await fixture(t);
  await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: true, publicOrigin: 'https://photos.example.test' } });
  const made = await dad.req('POST', '/api/photos/shared-links', { json: { type: 'INDIVIDUAL', assetIds: [fam.dadPlain.id] } });
  assert.equal(made.status, 201);
  const mom = await login('mom');
  assert.deepEqual((await mom.req('GET', '/api/photos/shared-links')).body, { items: [] });
  const forbidden = await mom.req('DELETE', `/api/photos/shared-links/${made.body.id}`);
  assert.equal(forbidden.status, 404);
  assert.equal(forbidden.body.error.code, 'media_not_found');
});

test('admin share origin rejects internal and non-HTTPS endpoints', async (t) => {
  const { admin } = await fixture(t);
  for (const publicOrigin of [
    'http://photos.example.test', 'https://localhost', 'https://127.0.0.1', 'https://photos.example.test/path',
    'https://photos.internal', 'https://photos.example.invalid', 'https://nweb.test',
  ]) {
    const r = await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: true, publicOrigin } });
    assert.equal(r.status, 400, publicOrigin);
  }
  const publicIpv6 = await admin.req('PUT', '/api/admin/media/share-links', { json: { enabled: true, publicOrigin: 'https://photos6.example.com' } });
  assert.equal(publicIpv6.status, 200);
});

test('deployment hostname policy rejects private share origins and preserves the public exception', () => {
  const env = {
    NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://app.example.test',
    NWEB_DB_PATH: ':memory:', NWEB_DATA_DIR: '.', NWEB_SECRET_KEY: 'ab'.repeat(32),
    NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN: String.raw`(?<!6)\.team\.example$`,
  };
  const { privateShareHostPattern } = loadConfig(env);
  assert.equal(normalizeShareOrigin('https://photos.team.example', privateShareHostPattern), null);
  assert.equal(normalizeShareOrigin('https://photos6.team.example', privateShareHostPattern), 'https://photos6.team.example');
  assert.throws(() => loadConfig({ ...env, NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN: '[' }), /NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN/);
});
