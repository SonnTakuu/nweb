import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetGuard } from '../../src/media/net-guard.mjs';
import { startEmbyDouble } from './emby-double.mjs';
import { seedRecoLibrary } from './reco-fixtures.mjs';
import { makeNweb, browser } from './helpers.mjs';

async function setup(t) {
  const emby = await startEmbyDouble();
  seedRecoLibrary(emby, { now: Date.now() });
  emby.addUser({ name: 'admin', pw: 'fake-admin-password', admin: true });
  emby.addUser({ name: 'alice', pw: 'fake-alice-password', libs: ['lib-movies', 'lib-tv'] });
  const app = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }) });
  t.after(async () => { await app.app.reco.flush(); app.app.hub.stop(); app.cleanup(); await emby.close(); });
  await app.addUser({ username: 'boss', password: 'boss-password', role: 'admin' });
  await app.addUser({ username: 'alice', password: 'alice-password' });
  const boss = browser(app), alice = browser(app);
  await boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'boss-password' } });
  const login = await alice.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'alice-password' } });
  await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'admin', password: 'fake-admin-password' } });
  await boss.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-movies', 'lib-tv'].map((id) => ({ id })) } });
  await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'fake-alice-password' } });
  return { emby, app, alice, userId: login.body.user?.id ?? login.body.id };
}

test('future offline playedAt beyond five minutes is clamped for Emby and recommendation', async (t) => {
  const { emby, app, alice, userId } = await setup(t);
  const before = Date.now();
  const res = await alice.req('POST', '/api/videos/item/rm-03/progress', { json: { positionSec: 40, offline: true, playedAt: before + 3600000 } });
  const after = Date.now();
  assert.equal(res.body.recorded, true);
  const played = Date.parse(emby.ud('eu-alice', 'rm-03').LastPlayedDate);
  assert.ok(played >= before && played <= after, `Emby timestamp ${played} outside ${before}..${after}`);
  await app.app.reco.flush();
  const event = app.app.reco._store.events(userId)[0];
  assert.ok(event.startedAt >= before && event.startedAt <= Date.now());
});

test('offline progress older than recommendation retention still updates Emby', async (t) => {
  const { emby, app, alice, userId } = await setup(t);
  const post = (id, playedAt) => alice.req('POST', `/api/videos/item/${id}/progress`, { json: { positionSec: 40, offline: true, playedAt } });
  await post('rm-03', Date.now());
  await app.app.reco.flush();
  const old = Date.now() - 366 * 86400_000;
  const res = await post('rm-04', old);
  assert.equal(res.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-04').LastPlayedDate, new Date(old).toISOString());
  await app.app.reco.flush();
  assert.equal(app.app.reco._store.events(userId).filter(e => e.itemId === 'rm-04').length, 0);
});

test('offline short progress does not create a recommendation event', async (t) => {
  const { emby, app, alice, userId } = await setup(t);
  const res = await alice.req('POST', '/api/videos/item/rm-03/progress', { json: { positionSec: 19, offline: true, playedAt: Date.now() } });
  assert.equal(res.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-03').PlaybackPositionTicks, 190000000);
  await app.app.reco.flush();
  assert.equal(app.app.reco._store.events(userId).length, 0);
});

test('offline threshold and ended exception record recommendation events', async (t) => {
  const { app, alice, userId } = await setup(t);
  for (const [id, positionSec, ended] of [['rm-03', 20, false], ['rm-04', 0, true]]) {
    const res = await alice.req('POST', `/api/videos/item/${id}/progress`, { json: { positionSec, ended, offline: true, playedAt: Date.now() } });
    assert.equal(res.body.recorded, true);
  }
  await app.app.reco.flush();
  const events = app.app.reco._store.events(userId);
  assert.ok(events.some(e => e.itemId === 'rm-03'));
  assert.ok(events.some(e => e.itemId === 'rm-04' && e.ended));
});

test('offline timestamps within five minutes remain unchanged', async (t) => {
  const { emby, app, alice, userId } = await setup(t);
  const playedAt = Date.now() + 4 * 60_000;
  const res = await alice.req('POST', '/api/videos/item/rm-03/progress', { json: { positionSec: 20, offline: true, playedAt } });
  assert.equal(res.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-03').LastPlayedDate, new Date(playedAt).toISOString());
  await app.app.reco.flush();
  assert.equal(app.app.reco._store.events(userId)[0].startedAt, playedAt);
});
