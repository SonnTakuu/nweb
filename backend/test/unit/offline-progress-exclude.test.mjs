import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProgress } from '../../src/media/playback.mjs';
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

test('offline progress preserves playedAt and does not start a playback session', async (t) => {
  const { emby, app, alice, userId } = await setup(t);
  const playedAt = Date.now() - 7 * 3600000;
  emby.ud('eu-alice', 'rm-03').IsFavorite = true;
  const p = parseProgress({ positionSec: 400, paused: true, ended: true, offline: true, playedAt, playMethod: 'native' });
  assert.equal(p.offline, true);
  assert.equal(p.playedAt, playedAt);
  const res = await alice.req('POST', '/api/videos/item/rm-03/progress', { json: { positionSec: 400, paused: true, ended: true, offline: true, playedAt, playMethod: 'native', tzOffsetMin: 0 } });
  assert.equal(res.status, 200);
  assert.equal(res.body.recorded, true);
  assert.deepEqual(emby.state.playback, []);
  assert.equal(emby.ud('eu-alice', 'rm-03').LastPlayedDate, new Date(playedAt).toISOString());
  assert.equal(emby.ud('eu-alice', 'rm-03').Played, true);
  assert.equal(emby.ud('eu-alice', 'rm-03').IsFavorite, true);
  const repeated = await alice.req('POST', '/api/videos/item/rm-03/progress', { json: { positionSec: 400, ended: true, offline: true, playedAt } });
  assert.equal(repeated.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-03').PlayCount, 1);
  await app.app.reco.flush();
  const event = app.app.reco._store.events(userId)[0];
  assert.equal(app.app.reco._store.events(userId).filter((e) => e.itemId === 'rm-03').length, 1);
  assert.equal(event.startedAt, playedAt);
  assert.equal(event.hour, new Date(playedAt).getUTCHours());
  const partial = await alice.req('POST', '/api/videos/item/rm-04/progress', { json: { positionSec: 123, paused: true, offline: true, playedAt, playMethod: 'native', tzOffsetMin: 0 } });
  assert.equal(partial.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-04').PlaybackPositionTicks, 1230000000);
  await app.app.reco.flush();
  const partialEvent = app.app.reco._store.events(userId).find((e) => e.itemId === 'rm-04');
  assert.equal(partialEvent.startedAt, playedAt);
  assert.ok(partialEvent.completion > 0);
  assert.equal(emby.state.playback.some((x) => x.kind === 'start'), false);
  const older = await alice.req('POST', '/api/videos/item/rm-04/progress', { json: { positionSec: 1, offline: true, playedAt: playedAt - 1000 } });
  assert.equal(older.body.recorded, true);
  assert.equal(emby.ud('eu-alice', 'rm-04').PlaybackPositionTicks, 1230000000);
  emby.state.failPlayback = true;
  const failed = await alice.req('POST', '/api/videos/item/rm-04/progress', { json: { positionSec: 200, offline: true, playedAt: playedAt + 1000 } });
  assert.equal(failed.body.recorded, false);
});

test('offline exclusion happens before budget and list truncation', async (t) => {
  const { alice } = await setup(t);
  const base = await alice.req('GET', '/api/videos/reco/offline?budgetMb=5000&limit=1');
  assert.equal(base.status, 200);
  const first = base.body.entries[0];
  assert.ok(first);
  const excluded = await alice.req('GET', `/api/videos/reco/offline?budgetMb=5000&limit=1&exclude=${first.id}`);
  assert.equal(excluded.status, 200);
  assert.equal(excluded.body.entries.length, 1);
  assert.notEqual(excluded.body.entries[0].id, first.id);
  assert.equal(excluded.body.usedBytes, excluded.body.entries[0].sizeBytes);
});
