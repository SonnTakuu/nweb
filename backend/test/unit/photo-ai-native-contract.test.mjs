import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PHOTO_INTEL_MIGRATION } from '../../src/store/photo-intel-schema.mjs';
import { createPhotoIntel } from '../../src/store/photo-intel.mjs';
import { Hono } from 'hono';
import { photosIntelRoutes } from '../../src/routes/photos-intel.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const sql of PHOTO_INTEL_MIGRATION.statements) db.exec(sql);
  let clock = 1_800_000_000_000;
  return { db, store: createPhotoIntel(db, { now: () => clock }), advance: ms => { clock += ms; } };
}

// PhotoAIEngine.intelItem: failed requests and unmatched face measurements use NSNull.
test('native nullable measurements and slightly out-of-frame faces are accepted per item', () => {
  const { db, store } = fixture();
  const item = {
    localId: 'native/L0/001', resource: 'photo', takenAt: '2026-11-17T01:00:00+09:00',
    w: 4032, h: 3024, burst: null, burstPick: null, subtypes: [], favorite: false,
    rev: { aes: 1, fp: 2 }, dev: 'ane', aes: null, utility: null, utilityLike: false,
    fp: null, fpDim: null, fpEnc: 'f16le', ph: null, sharp: null,
    faces: [{ x: -0.01, y: 0.95, w: 0.2, h: 0.1, q: null, ear: null,
      closed: null, ciClosed: null, smile: null, yaw: null, roll: null }],
    faceCount: 1, humans: null, backs: null, labels: [], ms: null,
    errors: { aes: 'request failed' },
  };
  try {
    const result = store.putIntel(1, 'phone', [item, { localId: 'bad', aes: 2 }, { localId: 'good', aes: 0.5 }]);
    assert.equal(result.accepted, 2);
    assert.deepEqual(result.rejected, ['bad']);
    const saved = store.getIntel(1, 'phone', item.localId);
    assert.equal(saved.aes, undefined);
    assert.equal(saved.humans, undefined);
    assert.equal(saved.faces[0].q, undefined);
    assert.equal(saved.faces[0].x, 0);
    assert.ok(saved.faces[0].y + saved.faces[0].h <= 1);
    assert.equal(store.getIntel(1, 'phone', 'bad'), null);
    assert.equal(store.getIntel(1, 'phone', 'good').aes, 0.5);
    assert.deepEqual(store.putIntel(1, 'phone', [{ localId: 'far', faces: [{ x: -0.2 }] }]).rejected, ['far']);
  } finally { db.close(); }
});

test('published updates accept the next native version through exactly three days', () => {
  const { db, store, advance } = fixture();
  try {
    store.syncCards(1, 'phone', [{ ...card('memory'), kind: 'memory' }]);
    const published = store.processCard(1, 'memory', { action: 'publish', postId: 'post' });
    for (let i = 0; i < 3; i++) store.processCard(1, 'memory', { action: 'open' });
    advance(3 * 86400000);
    store.syncCards(1, 'phone', [{ ...card('memory', 2), kind: 'memory', localIds: ['a', 'b'] }]);
    const updated = store.listCards(1)[0];
    assert.equal(updated.version, 2);
    assert.equal(updated.postId, 'post');
    assert.equal(updated.publishedAt, published.publishedAt);
    assert.equal(updated.needsFollowup, true);
    store.processCard(1, 'memory', { action: 'publish' });
    advance(1000);
    store.syncCards(1, 'phone', [{ ...card('memory', 3), kind: 'memory', localIds: ['a', 'b', 'c'] }]);
    assert.equal(store.listCards(1).length, 0);
    assert.equal(db.prepare('SELECT version FROM nweb_photo_cards').get().version, 2);
  } finally { db.close(); }
});

test('HTTP next-version sync survives repeated opens and reports item rejections', async () => {
  const { db, store } = fixture();
  const viewer = { userId: 1, via: 'session' };
  const sessions = { hasCookie: () => true, current: () => viewer };
  const app = new Hono();
  app.route('/api/photos', photosIntelRoutes({ store: { photoIntel: store, users: { getById: (id) => id === 1 ? { id, disabled: false } : null } }, sessions, media: {}, config: {} }));
  async function post(path, body) {
    const response = await app.request('/api/photos/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const sync = cards => post('cards/sync', { deviceId: 'phone', cards });
  try {
    const intel = await post('intel', { deviceId: 'phone', items: [{ localId: 'null', humans: null, fp: null, aes: null }, { localId: 'bad', aes: 9 }] });
    assert.equal(intel.accepted, 1);
    assert.deepEqual(intel.rejected, ['bad']);
    const result = await sync([card('http'), { ...card('bad'), localIds: Array(501).fill('a') }]);
    assert.deepEqual(result, { accepted: 1, rejected: ['bad'] });
    for (let i = 0; i < 5; i++) await post('cards/http/process', { action: 'open', deviceId: 'phone' });
    await sync([{ ...card('http', 2), localIds: ['a', 'b'] }]);
    await sync([{ ...card('http', 1), localIds: ['stale'] }]);
    const cards = (await (await app.request('/api/photos/cards')).json()).cards;
    assert.equal(cards[0].version, 2);
    assert.deepEqual(cards[0].localIds, ['a', 'b']);
    await sync([{ ...card('http', 3), localIds: ['a', 'b'], status: 'done' }]);
    assert.equal((await (await app.request('/api/photos/cards')).json()).cards.length, 0);
  } finally { db.close(); }
});

test('backup device token cannot process another device card', async () => {
  const { db, store } = fixture();
  const app = new Hono();
  const media = { backup: { authenticateDevice: () => ({ auth: { userId: 1, deviceId: 'phone' } }) } };
  app.route('/api/photos', photosIntelRoutes({ store: { photoIntel: store }, sessions: {}, media, config: {} }));
  async function process(body) {
    return app.request('/api/photos/cards/same/process', { method: 'POST', headers: { authorization: 'Bearer nweb_dev_example', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  try {
    store.syncCards(1, 'phone', [card('same')]);
    store.syncCards(1, 'other', [card('same')]);
    assert.equal((await process({ action: 'dismiss', deviceId: 'other' })).status, 400);
    assert.equal((await process({ action: 'dismiss' })).status, 200);
    assert.deepEqual(store.listCards(1).map(c => c.deviceId), ['other']);
  } finally { db.close(); }
});

test('reviewed history and card batches keep their declared bounds', () => {
  const { db, store } = fixture();
  try {
    assert.throws(() => store.syncCards(1, 'phone', Array(501).fill(card('too-many'))));
    const ids = Array.from({ length: 500 }, (_, i) => 'photo-' + i);
    assert.equal(store.syncCards(1, 'phone', [{ ...card('full'), localIds: ids }]).accepted, 1);
    store.processCard(1, 'full', { action: 'complete' });
    const result = store.syncCards(1, 'phone', [{ ...card('full', 2), localIds: ['extra'] }, card('neighbour')]);
    assert.deepEqual(result, { accepted: 1, rejected: ['full'] });
    assert.deepEqual(store.listCards(1).map(c => c.id), ['neighbour']);
  } finally { db.close(); }
});

const card = (id, version = 1) => ({ id, eventId: id, kind: 'cull', start: 1, end: 2, localIds: ['a'], status: 'new', version });

test('cards reject only the oversized entry and isolate same id on different devices', () => {
  const { db, store } = fixture();
  try {
    const result = store.syncCards(1, 'phone', [card('same'), { ...card('huge'), localIds: Array(501).fill('a') }]);
    assert.equal(result.accepted, 1);
    assert.deepEqual(result.rejected, ['huge']);
    store.syncCards(1, 'second', [{ ...card('same'), localIds: ['other'] }]);
    assert.equal(store.listCards(1).length, 2);
    assert.throws(() => store.processCard(1, 'same', { action: 'dismiss' }), TypeError);
    store.processCard(1, 'same', { action: 'dismiss', deviceId: 'phone' });
    assert.deepEqual(store.listCards(1).map(c => c.localIds), [['other']]);
  } finally { db.close(); }
});

test('completed cull reappears only for newly added source photos', () => {
  const { db, store, advance } = fixture();
  try {
    store.syncCards(1, 'phone', [{ ...card('c'), localIds: ['a', 'b'] }]);
    store.processCard(1, 'c', { action: 'partial', localIds: ['b'] });
    store.syncCards(1, 'phone', [{ ...card('c', 2), localIds: ['a', 'b'], status: 'partial' }]);
    assert.deepEqual(store.listCards(1)[0].localIds, ['b']);
    store.processCard(1, 'c', { action: 'complete' });
    store.syncCards(1, 'phone', [{ ...card('c', 3), localIds: ['a'] }]);
    assert.equal(store.listCards(1).length, 0);
    store.syncCards(1, 'phone', [{ ...card('c', 4), localIds: ['a', 'b'] }]);
    assert.equal(store.listCards(1).length, 0);
    advance(15 * 86400000);
    store.syncCards(1, 'phone', [{ ...card('c', 5), localIds: ['a', 'b', 'new'] }]);
    assert.deepEqual(store.listCards(1)[0].localIds, ['new']);
    assert.equal(store.listCards(1)[0].version, 5);
    store.processCard(1, 'c', { action: 'dismiss' });
    store.syncCards(1, 'phone', [{ ...card('c', 4), localIds: ['another'] }]);
    assert.equal(store.listCards(1).length, 0);
  } finally { db.close(); }
});
