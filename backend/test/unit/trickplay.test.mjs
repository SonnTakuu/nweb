import { test, beforeEach, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { makeNweb, browser, SHARP } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';
import { BifFormatError, TRICKPLAY_CACHE_TTL_MS, TRICKPLAY_MAX_BIF_BYTES, parseBif } from '../../src/media/trickplay.mjs';
import { readBoundedBif } from '../../src/media/service.mjs';
import { createTtlCache } from '../../src/media/util.mjs';

const ADMIN_PW = 'admin-nweb-password';
const ALICE_PW = 'alice-nweb-password';
const BOB_PW = 'bob-nweb-password';
const EMBY_ADMIN_PW = 'emby-admin-secret-pw';
const EMBY_ALICE_PW = 'emby-alice-secret-pw';
const EMBY_BOB_PW = 'emby-bob-secret-pw';
const guard = createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] });

// BIF v0 fixtures with complete JPEG frames. Using sharp avoids a parser test
// that accidentally passes only because its hand-built JPEG is malformed.
const JPEG_A = await SHARP({ create: { width: 320, height: 180, channels: 3, background: '#cc3333' } }).jpeg().toBuffer();
const JPEG_B = await SHARP({ create: { width: 320, height: 180, channels: 3, background: '#3366cc' } }).jpeg().toBuffer();

function bif(frames, intervalMs = 10_000) {
  const header = Buffer.alloc(64);
  Buffer.from([0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32LE(0, 8);
  header.writeUInt32LE(frames.length, 12);
  header.writeUInt32LE(intervalMs, 16);
  const index = Buffer.alloc((frames.length + 1) * 8);
  let offset = header.length + index.length;
  frames.forEach((frame, i) => {
    index.writeUInt32LE(i, i * 8);
    index.writeUInt32LE(offset, i * 8 + 4);
    offset += frame.length;
  });
  index.writeUInt32LE(0xffffffff, frames.length * 8);
  index.writeUInt32LE(offset, frames.length * 8 + 4);
  return Buffer.concat([header, index, ...frames]);
}

let emby;
let nweb;

async function setup({ now } = {}) {
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addUser({ name: 'embyadmin', pw: EMBY_ADMIN_PW, admin: true });
  emby.addUser({ name: 'alice', pw: EMBY_ALICE_PW, libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  emby.addUser({ name: 'bob', pw: EMBY_BOB_PW, libs: ['lib-movies'] });
  nweb = makeNweb({ media: { embyUrlDefault: 'http://10.0.0.1:8096', readState: 'emby' }, mediaGuard: guard, now });
  await nweb.addUser({ username: 'boss', password: ADMIN_PW, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: ALICE_PW });
  await nweb.addUser({ username: 'bob', password: BOB_PW });
  const admin = await login('boss', ADMIN_PW);
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }] } })).status, 200);
}

async function login(username, password) {
  const b = browser(nweb);
  const r = await b.req('POST', '/api/auth/signin', { json: { username, password } });
  assert.equal(r.status, 200, `login ${username}`);
  return b;
}

async function bound(username, nwebPassword, embyName, embyPassword) {
  const b = await login(username, nwebPassword);
  const r = await b.req('PUT', '/api/emby/binding', { json: { username: embyName, password: embyPassword } });
  assert.equal(r.status, 200, `bind ${username}`);
  return b;
}

async function teardown() {
  nweb?.cleanup();
  await emby?.close();
}

describe('Emby 进度缩略图 BIF', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('未生成时 200 空 BIF → 清单 available=false，取帧 404，不把正常状态报成上游错误', async () => {
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await alice.req('GET', '/api/videos/item/m-1/trickplay');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { available: false, intervalSeconds: 10, count: 0, width: 320, height: null });
    assert.equal((await alice.req('GET', '/api/videos/item/m-1/trickplay/0')).status, 404);
    const bifRequests = emby.state.requests.filter((x) => x.path === '/Videos/m-1/index.bif');
    assert.equal(bifRequests.length, 1);
    assert.equal(bifRequests[0].query.Width, '320');
  });

  test('正例：清单取出间隔/数量/尺寸；清单和多张单帧并发只拉一次 BIF，单帧长 private 缓存 + ETag', async () => {
    emby.state.trickplays.set('m-1', bif([JPEG_A, JPEG_B]));
    emby.state.trickplayDelayMs = 25;
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const [list, first, second] = await Promise.all([
      alice.req('GET', '/api/videos/item/m-1/trickplay'),
      alice.req('GET', '/api/videos/item/m-1/trickplay/0'),
      alice.req('GET', '/api/videos/item/m-1/trickplay/1'),
    ]);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, { available: true, intervalSeconds: 10, count: 2, width: 320, height: 180 });
    assert.equal(list.headers.get('vary'), 'Cookie, Authorization');
    assert.equal(first.status, 200);
    assert.deepEqual(first.bytes, JPEG_A);
    assert.equal(first.headers.get('content-type'), 'image/jpeg');
    assert.equal(first.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(first.headers.get('vary'), 'Cookie, Authorization');
    assert.equal(second.status, 200);
    assert.deepEqual(second.bytes, JPEG_B);
    assert.equal(second.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const bifRequests = emby.state.requests.filter((x) => x.path === '/Videos/m-1/index.bif');
    assert.equal(bifRequests.length, 1);

    const again = await alice.req('GET', '/api/videos/item/m-1/trickplay/0', { headers: { 'if-none-match': first.headers.get('etag') } });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(again.headers.get('vary'), 'Cookie, Authorization');
  });

  test('每个成员逐次做库授权；不可见库 404，已授权成员共享同一条目的 BIF', async () => {
    emby.state.trickplays.set('m-1', bif([JPEG_A]));
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    assert.equal((await alice.req('GET', '/api/videos/item/m-1/trickplay/0')).status, 200);
    assert.equal((await bob.req('GET', '/api/videos/item/m-1/trickplay/0')).status, 200);
    assert.equal((await bob.req('GET', '/api/videos/item/m-secret/trickplay')).status, 404);
    assert.equal(emby.state.requests.filter((x) => x.path === '/Videos/m-1/index.bif').length, 1);
    assert.equal(emby.state.requests.filter((x) => x.path === '/Videos/m-secret/index.bif').length, 0);
  });

  test('BIF 解析缓存按 TTL 失效', async () => {
    let clock = 1_000;
    await teardown();
    await setup({ now: () => clock });
    emby.state.trickplays.set('m-1', bif([JPEG_A]));
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    assert.equal((await alice.req('GET', '/api/videos/item/m-1/trickplay')).status, 200);
    clock += TRICKPLAY_CACHE_TTL_MS + 1;
    assert.equal((await alice.req('GET', '/api/videos/item/m-1/trickplay')).status, 200);
    assert.equal(emby.state.requests.filter((x) => x.path === '/Videos/m-1/index.bif').length, 2);
  });
});

test('BIF v0 空索引为 72 字节，解析保留 10 秒间隔', () => {
  const bytes = Buffer.alloc(72);
  Buffer.from([0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32LE(0, 8);
  bytes.writeUInt32LE(0, 12);
  bytes.writeUInt32LE(10_000, 16);
  const parsed = parseBif(bytes, { fallbackWidth: 320 });
  const { etag, ...withoutEtag } = parsed;
  assert.deepEqual(withoutEtag, {
    available: false, intervalSeconds: 10, count: 0, width: 320, height: null, frames: [], cacheBytes: 72,
  });
  assert.match(etag, /^[a-f0-9]{32}$/);
});

test('BIF 缓存的字节上限会淘汰旧项并拒绝超大单项', () => {
  const cache = createTtlCache({ max: 512, maxBytes: 10, sizeOf: (value) => value.length });
  cache.set('old', '123456');
  cache.set('new', '12345');
  assert.equal(cache.get('old'), undefined);
  assert.equal(cache.get('new'), '12345');
  cache.set('too-large', '12345678901');
  assert.equal(cache.get('too-large'), undefined);
  assert.equal(cache.bytes, 5);
});

test('Content-Length 超限先取消上游 body，再抛出 BIF 格式错误', async () => {
  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  const response = new Response(body, { headers: { 'content-length': String(TRICKPLAY_MAX_BIF_BYTES + 1) } });
  await assert.rejects(readBoundedBif(response), (err) => err instanceof BifFormatError);
  assert.equal(canceled, true);
});

test('超大或畸形 BIF 不泄露为 500，统一返回 502 emby_error', async () => {
  await setup();
  try {
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    emby.state.trickplays.set('m-1', bif([JPEG_A]));
    emby.state.trickplayContentLength = TRICKPLAY_MAX_BIF_BYTES + 1;
    let r = await alice.req('GET', '/api/videos/item/m-1/trickplay');
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'emby_error');

    emby.state.trickplayContentLength = null;
    emby.state.trickplays.set('m-1', Buffer.from('not-a-bif'));
    r = await alice.req('GET', '/api/videos/item/m-1/trickplay');
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'emby_error');
  } finally {
    await teardown();
  }
});
