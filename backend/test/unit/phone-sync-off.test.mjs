import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.mjs';
import { checkGroupChanges, groupView } from '../../src/instance-schema.mjs';
import { makeNweb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { setupImmich } from './immich-helpers.mjs';
import {readFileSync} from 'node:fs';
const golden=JSON.parse(readFileSync(new URL('./phone-sync-off.golden.json',import.meta.url),'utf8'));

const env = { NWEB_PORT: '3000', NWEB_PUBLIC_ORIGIN: 'https://example.test', NWEB_DB_PATH: '/tmp/test.db', NWEB_DATA_DIR: '/tmp', NWEB_SECRET_KEY: 'ab'.repeat(32) };
test('phone sync startup flag defaults off and validates', () => {
  assert.equal(loadConfig(env).phoneSync, false);
  assert.equal(loadConfig({ ...env, NWEB_PHONE_SYNC: 'on' }).phoneSync, true);
  assert.equal(loadConfig({ ...env, NWEB_PHONE_SYNC: 'off' }).phoneSync, false);
  assert.throws(() => loadConfig({ ...env, NWEB_PHONE_SYNC: 'yes' }), /NWEB_PHONE_SYNC/);
});
test('administrator threshold default and validation', () => {
  const key = 'photos.phoneSync.largeBatchThreshold';
  assert.equal(groupView('nweb', {}).values[key], 100);
  for (const n of [1, 1000]) assert.deepEqual(checkGroupChanges('nweb', { [key]: n }).changes, { [key]: n });
  for (const n of [0, 1001, 1.5, '100']) assert.ok(checkGroupChanges('nweb', { [key]: n }).error);
});
test('v61 migration is recorded and repeatable with flag off', () => {
  const n = makeNweb({ sharp: null });
  try {
    assert.ok(n.db.prepare("SELECT value FROM nweb_meta WHERE key='migration:61'").get());
    migrate(n.db);
    assert.ok(n.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='nweb_phone_device'").get());
  } finally { n.cleanup(); }
});
test('off prefix rejects even CORS preflight before authentication', async () => {
  const n = makeNweb({ corsOrigins: ['https://client.test'], sharp: null });
  try {
    assert.equal(n.app.media.phoneSync, undefined);
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const r = await n.app.request('/api/photos/phone-sync/devices', { method, headers: { origin: 'https://client.test', 'access-control-request-method': 'POST' } });
      assert.equal(r.status, 404);
      assert.equal((await r.json()).error.code, 'feature_unavailable');
    }
  } finally { n.cleanup(); }
});
test('on constructs service and mounts P before generic photo routes', async () => {
  const n = makeNweb({ sharp: null });
  try {
    n.config.phoneSync = true;
    const app = n.reopen();
    assert.ok(app.media.phoneSync);
    const r = await app.request('/api/photos/phone-sync/devices');
    assert.equal(r.status, 401);
  } finally { n.cleanup(); }
});
test('on exposes capability only to bound Immich members and tracks setting', async () => {
  const t = await setupImmich({ nwebOpts: { sharp: null } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const kid = await t.login('kid');
    t.nweb.config.phoneSync = true;
    const capability = () => dad.req('GET', '/api/media/config');
    assert.deepEqual((await capability()).body.photos.features.phoneSync, { version: 1, pending: true, freeUpSpace: true, largeBatchThreshold: 100 });
    assert.equal((await kid.req('GET', '/api/media/config')).body.photos.features.phoneSync, undefined);
    t.nweb.store.nwebInstance.putGroup('nweb', { photos: { phoneSync: { largeBatchThreshold: 7 } } });
    assert.equal((await capability()).body.photos.features.phoneSync.largeBatchThreshold, 7);
  } finally { await t.teardown(); }
});
test('off full responses match same-code flag-off golden fixture', async()=>{
 const {captureOffResponses}=await import('./phone-sync-off-capture.mjs');
 assert.deepEqual(await captureOffResponses(),golden);
});
