import { PHOTO_INTEL_MIGRATION } from '../../src/store/photo-intel-schema.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPhotoIntel } from '../../src/store/photo-intel.mjs';
import { Hono } from 'hono';
import { photosIntelRoutes } from '../../src/routes/photos-intel.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const sql of PHOTO_INTEL_MIGRATION.statements) db.exec(sql);
  let time = 1_000_000_000;
  return { db, store: createPhotoIntel(db, { now: () => time }), advance: (ms) => { time += ms; } };
}

test('intel persists raw rev and resolves binding in either arrival order', () => {
  const { db, store } = fixture();
  try {
    store.putIntel(1, 'phone', [{ localId: 'a', rev: { vision: 2 }, src: 'ios', aes: 0.2 }]);
    store.bindAsset({ userId: 1, deviceId: 'phone', localId: 'a', assetId: 'asset' });
    assert.equal(store.getIntel(1, 'phone', 'a').assetId, 'asset');
    assert.deepEqual(store.getIntel(1, 'phone', 'a').rev, { vision: 2 });
    assert.equal(store.getIntel(2, 'phone', 'a'), null);
    store.bindAsset({ userId: 1, deviceId: 'phone', localId: 'b', assetId: 'asset-b' });
    store.putIntel(1, 'phone', [{ localId: 'b', rev: [1, 2], src: 'mac' }]);
    assert.equal(store.getIntel(1, 'phone', 'b').assetId, 'asset-b');
    assert.deepEqual(store.getIntel(1, 'phone', 'b').rev, [1, 2]);
    assert.throws(() => store.putIntel(1, 'phone', Array(501).fill({ localId: 'x' })));
    assert.deepEqual(store.putIntel(1, 'phone', [{ localId: 'x', faces: Array(9).fill({}) }]).rejected, ['x']);
    assert.deepEqual(store.putIntel(1, 'phone', [{ localId: 'x', fp: 'a'.repeat(8193) }]).rejected, ['x']);
    assert.equal(store.getIntel(1, 'phone', 'x'), null);
  } finally { db.close(); }
});

test('Mac write is atomic against iOS and late iOS intel is preferred for asset reads', () => {
  const {db, store} = fixture();
  try {
    assert.deepEqual(store.putAssetIntel(1, 'asset-race', {rev: {aes: 1}, aes: 0.1}).state, 'written');
    store.bindAsset({userId: 1, deviceId: '__backup__', localId: 'phone-late', assetId: 'asset-race'});
    store.putIntel(1, 'phone', [{localId: 'phone-late', src: 'ios', rev: {aes: 2}, aes: 0.9}]);
    assert.equal(store.putAssetIntel(1, 'asset-race', {rev: {aes: 3}, aes: 0.2}).state, 'ios_result');
    assert.equal(db.prepare("SELECT src FROM nweb_photo_intel WHERE user_id=1 AND asset_id='asset-race' ORDER BY updated_at DESC, CASE WHEN src='ios' THEN 0 ELSE 1 END LIMIT 1").get().src, 'ios');
    assert.equal(store.getIntel(1, 'phone', 'phone-late').aes, 0.9);
  } finally { db.close(); }
});

test('cards deduplicate by event, protect ignored and track snooze', () => {
  const { db, store, advance } = fixture();
  try {
    const card = { id: 'm', kind: 'memory', eventId: 'event', start: 1, end: 2, localIds: ['a'], status: 'pending', version: 1, origin: 'mac' };
    store.syncCards(1, 'desktop', [card]);
    store.syncCards(1, 'phone', [{ ...card, id: 'i', origin: 'ios', version: 2 }]);
    assert.deepEqual(store.listCards(1).map((c) => c.id), ['i']);
    assert.deepEqual(store.listCards(2), []);
    store.processCard(1, 'i', { action: 'snooze' });
    assert.ok(store.listCards(1)[0].snoozedUntil > 0);
    store.processCard(1, 'i', { action: 'dismiss' });
    store.syncCards(1, 'phone', [{ ...card, id: 'i', origin: 'ios', version: 3 }]);
    assert.deepEqual(store.listCards(1), []);
    advance(15 * 86400000);
  } finally { db.close(); }
});

test('card lifecycle preserves partial work, version and publication boundary', () => {
  const { db, store, advance } = fixture();
  const card = { id: 'x', kind: 'cull', eventId: 'e', start: 1, end: 2, localIds: ['a', 'b'], status: 'pending', version: 1, origin: 'ios' };
  try {
    store.syncCards(1, 'd', [card]);
    store.processCard(1, 'x', { action: 'partial', localIds: ['b'] });
    assert.equal(store.listCards(1)[0].status, 'partial');
    assert.deepEqual(store.listCards(1)[0].localIds, ['b']);
    store.syncCards(1, 'd', [{ ...card, version: 1 }]);
    assert.deepEqual(store.listCards(1)[0].localIds, ['b']);
    store.syncCards(1, 'd', [{ ...card, version: 2 }]);
    assert.equal(store.listCards(1)[0].version, 2);
    assert.equal(store.listCards(1)[0].status, 'partial');
    assert.deepEqual(store.listCards(1)[0].localIds, ['b']);
    store.processCard(1, 'x', { action: 'publish', postId: 'p' });
    assert.equal(store.listCards(1).length, 0);
    store.syncCards(1, 'd', [{ ...card, version: 5, localIds: ['b', 'c'] }]);
    assert.equal(store.listCards(1)[0].needsFollowup, true);
    store.processCard(1, 'x', { action: 'publish' });
    assert.equal(store.listCards(1).length, 0);
    advance(3 * 86400000 + 1000);
    store.syncCards(1, 'd', [{ ...card, version: 100 }]);
    assert.equal(db.prepare('SELECT version FROM nweb_photo_cards WHERE id=?').get('x').version, 5);
    store.syncCards(1, 'd', [{ ...card, id: 'y', eventId: 'e2' }]);
    advance(14 * 86400000);
    assert.equal(store.listCards(1, { archived: true })[0].id, 'y');
  } finally { db.close(); }
});

test('web actions do not consume the next native content version', () => {
  const { db, store } = fixture();
  const card = { id: 'native', kind: 'cull', eventId: 'event', start: 1, end: 2, localIds: ['a'], status: 'new', version: 1 };
  try {
    store.syncCards(1, 'phone', [card]);
    for (let i = 0; i < 5; i++) store.processCard(1, card.id, { action: 'open' });
    store.processCard(1, card.id, { action: 'snooze' });
    const deferredUntil = store.listCards(1)[0].snoozedUntil;
    store.syncCards(1, 'phone', [{ ...card, version: 2, localIds: ['a', 'b'] }]);
    const updated = store.listCards(1)[0];
    assert.equal(updated.version, 2);
    assert.deepEqual(updated.localIds, ['a', 'b']);
    assert.equal(updated.snoozedUntil, deferredUntil);
    for (const version of [0, 1, 2]) {
      store.syncCards(1, 'phone', [{ ...card, version, localIds: ['stale'] }]);
      assert.deepEqual(store.listCards(1)[0].localIds, ['a', 'b']);
    }
  } finally { db.close(); }
});

test('iOS replacement keeps its own content version rather than the Mac version', () => {
  const { db, store } = fixture();
  const card = { id: 'mac', kind: 'memory', eventId: 'event', start: 1, end: 2, localIds: ['a'], status: 'new', version: 100, origin: 'mac' };
  try {
    store.syncCards(1, 'desktop', [card]);
    store.syncCards(1, 'phone', [{ ...card, id: 'ios', version: 1, origin: 'ios' }]);
    assert.equal(store.listCards(1)[0].version, 1);
    store.syncCards(1, 'phone', [{ ...card, id: 'ios', version: 2, origin: 'ios', localIds: ['a', 'b'] }]);
    assert.deepEqual(store.listCards(1)[0].localIds, ['a', 'b']);
  } finally { db.close(); }
});

test('HTTP checks sessions, PAT scopes, and bound backup device', async () => {
  const { db, store } = fixture();
  let viewer = null;
  const sessions = {
    hasCookie: () => viewer?.via === 'session',
    current: () => viewer,
    pat: { authenticate: () => viewer ? { viewer } : null },
  };
  const media = { backup: { authenticateDevice: () => ({ auth: { userId: 1, deviceId: 'd' } }) } };
  const app = new Hono();
  app.route('/api/photos', photosIntelRoutes({ store: { photoIntel: store, users: { getById: (id) => id === 1 ? { id, disabled: false } : null } }, sessions, media, config: {} }));
  const post = (headers, body) => app.request('/api/photos/intel', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({}, { deviceId: 'd', items: [{ localId: 'x' }] })).status, 401);
    viewer = { userId: 1, via: 'session' };
    assert.equal((await post({}, { deviceId: 'd', items: [{ localId: 'x' }] })).status, 200);
    viewer = { userId: 1, via: 'token', scopes: ['photos:read'] };
    assert.equal((await post({ authorization: 'Bearer example' }, { deviceId: 'd', items: [{ localId: 'x' }] })).status, 403);
    assert.equal((await app.request('/api/photos/cards', { headers: { authorization: 'Bearer example' } })).status, 200);
    viewer = null;
    assert.equal((await post({ authorization: 'Bearer nweb_dev_example' }, { deviceId: 'other', items: [{ localId: 'x' }] })).status, 400);
    assert.equal((await post({ authorization: 'Bearer nweb_dev_example' }, { deviceId: 'd', items: [{ localId: 'x' }] })).status, 200);
  } finally { db.close(); }
});
