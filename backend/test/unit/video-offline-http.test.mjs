import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

async function setup(t) {
  const emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.state.items.get('m-1').MediaStreams.push({ Type: 'Subtitle', Codec: 'hdmv_pgs_subtitle', Index: 3 });
  emby.addUser({ name: 'admin', pw: 'fake-admin-password', admin: true });
  emby.addUser({ name: 'alice', pw: 'fake-alice-password', libs: ['lib-movies'] });
  emby.addUser({ name: 'bob', pw: 'fake-bob-password', libs: ['lib-tv'] });
  const calls = [];
  const ff = { available: async () => true, offline: async (args) => {
    calls.push(args);
    writeFileSync(args.output, 'fake-mp4');
    return { ok: true };
  } };
  const nweb = makeNweb({ mediaGuard: createNetGuard({ allowLoopback: true }), videoOpts: { ff } });
  t.after(async () => {
    await nweb.app.offline?.idle();
    nweb.app.hub.stop();
    nweb.cleanup();
    await emby.close();
  });
  emby.state.items.get('m-1').Path = join(nweb.dataDir, 'movie.mkv');
  writeFileSync(emby.state.items.get('m-1').Path, 'fake-source');
  await nweb.addUser({ username: 'boss', password: 'boss-password', role: 'admin' });
  await nweb.addUser({ username: 'alice', password: 'alice-password' });
  await nweb.addUser({ username: 'bob', password: 'bob-password' });
  const boss = browser(nweb), alice = browser(nweb), bob = browser(nweb);
  for (const [b, username] of [[boss, 'boss'], [alice, 'alice'], [bob, 'bob']]) {
    assert.equal((await b.req('POST', '/api/auth/signin', { json: { username, password: `${username}-password` } })).status, 200);
  }
  assert.equal((await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'admin', password: 'fake-admin-password' } })).status, 200);
  await boss.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }, { id: 'lib-tv' }] } });
  for (const [b, name] of [[alice, 'alice'], [bob, 'bob']]) {
    await b.req('PUT', '/api/emby/binding', { json: { username: name, password: `fake-${name}-password` } });
  }
  return { nweb, alice, bob, emby, calls };
}

test('detail omits offline when the local source disappears and retains direct playback', async (t) => {
  const { alice, emby } = await setup(t);
  const before = await alice.req('GET', '/api/videos/item/m-1');
  assert.ok(before.body.offline);
  rmSync(emby.state.items.get('m-1').Path);
  const after = await alice.req('GET', '/api/videos/item/m-1');
  assert.equal(after.status, 200);
  assert.equal(after.body.offline, undefined);
  assert.equal(after.body.playback.direct, before.body.playback.direct);
});

test('offline HTTP advertises versions, prepares, resumes, checks access on every fetch', async (t) => {
  const { nweb, alice, bob, calls } = await setup(t);
  const detail = await alice.req('GET', '/api/videos/item/m-1');
  assert.deepEqual(detail.body.offline, { url: '/api/videos/item/m-1/offline', qualities: ['orig', '1080', '720', '480'] });
  const first = await alice.req('GET', detail.body.offline.url);
  assert.equal(first.status, 202);
  assert.equal(first.headers.get('retry-after'), '10');
  assert.ok(first.body.progress >= 0 && first.body.progress <= 1);
  await nweb.app.offline.idle();
  const ready = await alice.req('GET', detail.body.offline.url);
  assert.equal(ready.status, 200);
  assert.equal(ready.body.mode, 'remux');
  assert.equal(calls.length, 1);
  const recommended = await alice.req('GET', '/api/videos/reco/offline?budgetMb=65536');
  const recItem = recommended.body.entries.find((entry) => entry.id === 'm-1');
  assert.ok(recItem);
  assert.equal(recItem.sizeBytes, 8);
  assert.equal(recItem.sizeEstimated, false);
  const file = await alice.req('GET', ready.body.url, { headers: { range: 'bytes=2-4' } });
  assert.equal(file.status, 206);
  assert.equal(file.bytes.toString(), 'ke-');
  assert.equal(file.headers.get('content-length'), '3');
  assert.ok(file.headers.get('repr-digest'));
  assert.equal((await bob.req('GET', ready.body.url)).status, 404);
  assert.equal((await browser(nweb).req('GET', ready.body.url)).status, 401);
  assert.equal((await alice.req('GET', ready.body.url, { headers: { 'if-none-match': file.headers.get('etag') } })).status, 304);
  assert.equal((await alice.req('HEAD', ready.body.url)).headers.get('content-length'), '8');
  for (const query of ['quality=360', 'audio=-1', 'audio=99', 'subtitles=1000', 'subtitles=1,2,3,4,5,6,7,8,9']) {
    assert.equal((await alice.req('GET', `/api/videos/item/m-1/offline?${query}`)).status, 400);
  }
  assert.equal((await alice.req('GET', '/api/videos/item/m-1/offline?subtitles=3')).status, 415);
});
