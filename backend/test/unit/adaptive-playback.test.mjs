// T-037 PB1: NWEB turns Emby's single-rendition HLS responses into a lazy
// multi-rendition master. Only the variant selected by the client starts an
// upstream session; switching keeps the existing one-transcode-per-viewer
// policy and makes the old session's fragments fail closed.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const ADMIN_PW = 'admin-nweb-password';
const ALICE_PW = 'alice-nweb-password';
const EMBY_ADMIN_PW = 'emby-admin-secret-pw';
const EMBY_ALICE_PW = 'emby-alice-secret-pw';

let emby;
let nweb;

const guard = () => createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] });

async function setup() {
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addUser({ name: 'embyadmin', pw: EMBY_ADMIN_PW, admin: true });
  emby.addUser({ name: 'alice', pw: EMBY_ALICE_PW, libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  nweb = makeNweb({ media: { embyUrlDefault: 'http://media.example.test:8096', readState: 'emby' }, mediaGuard: guard() });
  await nweb.addUser({ username: 'boss', password: ADMIN_PW, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: ALICE_PW });
}

async function login(username, password) {
  const b = browser(nweb);
  assert.equal((await b.req('POST', '/api/auth/signin', { json: { username, password } })).status, 200);
  return b;
}

async function configuredAndBound() {
  const admin = await login('boss', ADMIN_PW);
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies', public: false }] } })).status, 200);
  const alice = await login('alice', ALICE_PW);
  assert.equal((await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: EMBY_ALICE_PW } })).status, 200);
  return alice;
}

async function raw(b, path) {
  const res = await nweb.app.request(path, { headers: { cookie: b.cookie } });
  return { res, text: Buffer.from(await res.arrayBuffer()).toString('utf8') };
}

function variants(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF:')) out.push({ attrs: lines[i], url: lines[i + 1] });
  }
  return out;
}

beforeEach(setup);
afterEach(async () => { nweb?.cleanup(); await emby?.close(); });

test('adaptive master lazily starts variants and preserves one active Emby transcode', async () => {
  const alice = await configuredAndBound();
  const prefix = '/api/videos/item/m-1';
  const capabilities = { hevc: false, hevc10: false, av1: false, audio: ['aac'] };
  const negotiated = await alice.req('POST', `${prefix}/playback`, { json: { capabilities, adaptive: true, startSec: 123.5 } });
  assert.equal(negotiated.status, 200);
  assert.deepEqual(negotiated.body.playbackInfo, { mode: 'remux', reason: 'container' });
  assert.match(negotiated.body.url, /master\.m3u8\?plan=[a-f0-9]{32}&adaptive=1$/);
  assert.equal(emby.state.requests.filter((x) => x.path === '/Items/m-1/PlaybackInfo').length, 0, 'master must not start every quality');

  const master = await raw(alice, negotiated.body.url);
  assert.equal(master.res.status, 200);
  const list = variants(master.text);
  assert.equal(list.length, 5);
  assert.match(list[0].attrs, /BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+,RESOLUTION=640x360/);
  assert.match(list.at(-1).attrs, /RESOLUTION=1920x1080/);
  assert.equal(emby.state.requests.filter((x) => x.path === '/Items/m-1/PlaybackInfo').length, 0);

  const low = await raw(alice, new URL(list[0].url, 'http://nweb.test').pathname + new URL(list[0].url, 'http://nweb.test').search);
  assert.equal(low.res.status, 200);
  assert.equal(emby.state.requests.filter((x) => x.path === '/Items/m-1/PlaybackInfo').length, 1);
  assert.equal(emby.state.lastPlaybackInfo.MaxStreamingBitrate, 800_000);
  assert.equal(emby.state.lastPlaybackInfo.StartTimeTicks, 1_235_000_000);
  assert.doesNotMatch(low.text, /#EXT-X-STREAM-INF:/, 'variant URL must resolve to a media playlist, not a nested master');
  const lowSegment = low.text.split('\n').find((line) => line.includes('/0.ts'));
  assert.ok(lowSegment);
  assert.equal((await raw(alice, new URL(lowSegment, `http://nweb.test${list[0].url}`).pathname + new URL(lowSegment, `http://nweb.test${list[0].url}`).search)).res.status, 200);

  const high = await raw(alice, new URL(list.at(-1).url, 'http://nweb.test').pathname + new URL(list.at(-1).url, 'http://nweb.test').search);
  assert.equal(high.res.status, 200);
  assert.equal(emby.state.requests.filter((x) => x.path === '/Items/m-1/PlaybackInfo').length, 2);
  assert.equal(emby.state.lastPlaybackInfo.MaxStreamingBitrate, 140_000_000);
  assert.equal(emby.state.stoppedEncodings, 1, 'switching variant must stop the previous Emby session');
  assert.equal((await raw(alice, new URL(lowSegment, `http://nweb.test${list[0].url}`).pathname + new URL(lowSegment, `http://nweb.test${list[0].url}`).search)).res.status, 200, 'stale old variant fragments restart that same quality serially');
  assert.equal(emby.state.peakTranscodes, 1, 'stale segment relay must not restart another transcode');
  assert.equal(emby.state.lastPlaybackInfo.MaxStreamingBitrate, 800_000, 'old variant restart keeps its own quality');
  assert.ok(emby.state.requests.filter((x) => x.path === '/Videos/m-1/master.m3u8').length >= 3, 'restarted variant opens its upstream master before the cached segment');

  await alice.req('DELETE', `${prefix}/hls`);
  assert.equal(emby.state.stoppedEncodings, 3);
  assert.equal((await raw(alice, list[0].url)).res.status, 404, 'a delayed rendition request after leaving does not restart Emby');
});

test('adaptive negotiation falls back at the caller boundary when transcoding is disabled', async () => {
  const alice = await configuredAndBound();
  const policy = emby.state.users.find((user) => user.Name === 'alice').policy;
  policy.EnableVideoPlaybackTranscoding = false;
  const response = await alice.req('POST', '/api/videos/item/m-1/playback', { json: {
    capabilities: { hevc: false, hevc10: false, av1: false, audio: ['aac'] }, adaptive: true,
  } });
  // The adaptive master is rejected before any upstream PlaybackInfo request;
  // the web caller can then attach its existing direct URL as the safe fallback.
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'transcode_forbidden');
  assert.equal(emby.state.requests.filter((x) => x.path === '/Items/m-1/PlaybackInfo').length, 0);
});


