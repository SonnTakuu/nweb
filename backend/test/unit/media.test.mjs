// 媒体来源（03-媒体来源.md）：NWeb（真代码，账户直连自己的库）↔ Emby 4.10 替身（test/unit/emby-double.mjs）。
// 合并进主干后：NWeb 用户直接建在库里（nweb.addUser），登录走 /api/auth/signin；不再有 Memos 替身。

import { readFileSync } from 'node:fs';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary, VIDEO_BYTES } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard, parseSourceUrl, checkIp, UrlRejected } from '../../src/media/net-guard.mjs';
import { normalizeLibraryType, normItem } from '../../src/media/emby.mjs';
import { rewritePlaylist } from '../../src/media/http.mjs';
import { decrypt } from '../../src/crypto.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { randomBytes } from 'node:crypto';

const ADMIN_PW = 'admin-nweb-password';
const ALICE_PW = 'alice-nweb-password';
const BOB_PW = 'bob-nweb-password';
const EMBY_ADMIN_PW = 'emby-admin-secret-pw';
const EMBY_ALICE_PW = 'emby-alice-secret-pw';
const EMBY_BOB_PW = 'emby-bob-secret-pw';

// 单测的 Emby 替身跑在 127.0.0.1：默认守卫会拒绝回环地址，这里注入一个允许回环、其余规则不变的守卫。
const testGuard = () => createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] });

let emby, nweb;

async function setup({ readState = 'emby', guard = 'test' } = {}) {
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addUser({ name: 'embyadmin', pw: EMBY_ADMIN_PW, admin: true });
  emby.addUser({ name: 'alice', pw: EMBY_ALICE_PW, libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  emby.addUser({ name: 'bob', pw: EMBY_BOB_PW, libs: ['lib-movies'] });
  emby.addUser({ name: 'plain', pw: 'plain-pw', admin: false });
  nweb = makeNweb({ media: { embyUrlDefault: 'http://10.0.0.1:8096', readState }, mediaGuard: guard === 'test' ? testGuard() : undefined });
  await nweb.addUser({ username: 'boss', password: ADMIN_PW, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: ALICE_PW });
  await nweb.addUser({ username: 'bob', password: BOB_PW });
}

async function teardown() {
  nweb?.cleanup();
  await emby?.close();
}

async function login(username, password) {
  const b = browser(nweb);
  const r = await b.req('POST', '/api/auth/signin', { json: { username, password } });
  assert.equal(r.status, 200, `login ${username}`);
  return b;
}

// 发请求并拿原始响应（图片、流、播放列表）。
async function raw(b, path, headers = {}) {
  const res = await nweb.app.request(path, { headers: { cookie: b.cookie, ...headers } });
  const buf = Buffer.from(await res.arrayBuffer());
  nweb.transcript.push(JSON.stringify([...res.headers]) + '\n' + buf.toString('latin1'));
  return { res, buf, text: buf.toString('utf8') };
}

// publicPhotos：照片库标 public；publicVideos：这些视频库标 public（未登录访客可只读浏览）。
async function configured({ photos = 'lib-photos', videos = ['lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'], publicPhotos = false, publicVideos = [] } = {}) {
  const admin = await login('boss', ADMIN_PW);
  const r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  if (photos !== undefined) assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: photos, public: publicPhotos } })).status, 200);
  if (videos) assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: videos.map((id) => ({ id, public: publicVideos.includes(id) })) } })).status, 200);
  return admin;
}

async function bound(username, nwebPw, embyName, embyPw) {
  const b = await login(username, nwebPw);
  const r = await b.req('PUT', '/api/emby/binding', { json: { username: embyName, password: embyPw } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return b;
}

function assertNoSecrets() {
  const all = [...nweb.transcript, ...nweb.logs].join('\n');
  for (const s of emby.state.secrets) assert.ok(!all.includes(s), '响应或日志里出现了 Emby 令牌或密码');
  const dump = JSON.stringify(nweb.db.prepare("SELECT * FROM nweb_instance_setting").all()) + JSON.stringify(nweb.db.prepare('SELECT * FROM nweb_emby_binding').all());
  for (const s of emby.state.secrets) assert.ok(!dump.includes(s), '库里出现了明文令牌或密码');
}

describe('环境变量', () => {
  const BASE = {
    NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb-dev.example', NWEB_DB_PATH: '/data/x.db',
    NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: randomBytes(32).toString('base64'),
  };
  test('NWEB_EMBY_URL 可选，只当预填值；NWEB_READ_STATE = emby（默认）| local | off（旧写法 on 0.6.3 起拒绝）', () => {
    assert.deepEqual({ ...loadConfig(BASE).media }, { embyUrlDefault: null, immichUrlDefault: null, readState: 'emby' });
    assert.deepEqual({ ...loadConfig({ ...BASE, NWEB_EMBY_URL: 'http://10.0.0.1:8096/', NWEB_READ_STATE: 'local' }).media }, { embyUrlDefault: 'http://10.0.0.1:8096', immichUrlDefault: null, readState: 'local' });
    assert.throws(() => loadConfig({ ...BASE, NWEB_READ_STATE: 'on' }), ConfigError);
    assert.equal(loadConfig({ ...BASE, NWEB_READ_STATE: 'off' }).media.readState, 'off');
    assert.throws(() => loadConfig({ ...BASE, NWEB_EMBY_URL: 'emby:8096' }), (e) => e instanceof ConfigError && e.message.includes('NWEB_EMBY_URL'));
    assert.throws(() => loadConfig({ ...BASE, NWEB_READ_STATE: 'yes' }), (e) => e instanceof ConfigError && e.message.includes('NWEB_READ_STATE'));
  });
});

describe('地址规则（SSRF）', () => {
  test('写法：只要 http/https，不带用户名密码、查询串；挡回环、元数据、NWeb 自己；允许私网', () => {
    const bad = {
      'ftp://10.0.0.1': 'protocol', 'file:///etc/passwd': 'protocol', 'http://u:p@10.0.0.1:8096': 'credentials',
      'http://10.0.0.1:8096/?api_key=x': 'query', 'http://localhost:8096': 'loopback', 'http://127.0.0.1:8096': 'loopback',
      'http://[::1]:8096': 'loopback', 'http://169.254.169.254/latest': 'metadata', 'http://metadata.google.internal': 'metadata',
      'http://100.100.100.200': 'metadata', 'http://[fe80::1]': 'metadata', 'http://[::ffff:127.0.0.1]': 'loopback',
      'http://0.0.0.0:8096': 'unspecified', 'http://nweb.test:8096': 'self', 'http://224.0.0.1': 'multicast',
    };
    for (const [u, why] of Object.entries(bad)) {
      assert.throws(() => parseSourceUrl(u, { selfHosts: ['nweb.test'] }), (e) => e instanceof UrlRejected && e.reason === why, u);
    }
    for (const u of ['http://10.0.0.1:8096', 'http://100.64.1.4:8096', 'https://media.example.test', 'http://192.168.42.23:8096/emby', 'http://172.16.0.9', 'http://[fd7a:115c::4]:8096']) {
      assert.doesNotThrow(() => parseSourceUrl(u, { selfHosts: ['nweb.test'] }), u);
    }
    assert.equal(parseSourceUrl('http://10.0.0.1:8096/emby/').base, 'http://10.0.0.1:8096/emby');
    assert.equal(checkIp('10.0.0.1'), null);
  });

  test('主机名解析出元数据或回环地址也拒绝（防 DNS 指向内部）', async () => {
    const guard = createNetGuard({ lookup: async (h) => (h === 'evil.example' ? [{ address: '169.254.169.254', family: 4 }] : [{ address: '10.0.0.1', family: 4 }]) });
    await assert.rejects(guard.check('http://evil.example:8096'), (e) => e.reason === 'metadata');
    assert.equal(await guard.check('http://media.example.test:8096'), 'http://media.example.test:8096');
    const g2 = createNetGuard({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    await assert.rejects(g2.check('http://sneaky.example'), (e) => e.reason === 'loopback');
  });
});

describe('适配器的归一', () => {
  test('库类型归一：movies/tvshows/homevideos/music，混合（null/空/mixed），其他', () => {
    assert.equal(normalizeLibraryType('movies'), 'movies');
    assert.equal(normalizeLibraryType('tvshows'), 'tvshows');
    assert.equal(normalizeLibraryType('homevideos'), 'homevideos');
    assert.equal(normalizeLibraryType('photos'), 'homevideos');
    assert.equal(normalizeLibraryType(null), 'mixed');
    assert.equal(normalizeLibraryType(undefined), 'mixed');
    assert.equal(normalizeLibraryType(''), 'mixed');
    assert.equal(normalizeLibraryType('mixed'), 'mixed');
    assert.equal(normalizeLibraryType('music'), 'music');
    for (const t of ['books', 'musicvideos', 'livetv', 'playlists', 'boxsets']) assert.equal(normalizeLibraryType(t), 'other');
  });

  test('条目归一：时长秒、用户数据、UserData 为数组也能读', () => {
    const it = normItem({ Id: '1', Type: 'Video', RunTimeTicks: 125_000_000, UserData: [{ Played: true, IsFavorite: true, PlaybackPositionTicks: 50_000_000 }] });
    assert.equal(it.kind, 'video');
    assert.equal(it.durationSec, 12.5);
    assert.deepEqual([it.user.played, it.user.fav, it.user.positionSec], [true, true, 5]);
  });

  test('播放列表改写：去掉 api_key，Emby 绝对地址改成 NWeb 前缀，别处的绝对地址删掉', () => {
    const out = rewritePlaylist('#EXTM3U\n#EXT-X-MAP:URI="/videos/9/hls1/init.mp4?api_key=SEC"\nmain.m3u8?a=1&api_key=SEC\nhttp://evil/x.ts\n/emby/videos/9/hls1/0.ts?x=1\n', { id: '9', prefix: '/api/videos/item/9/hls' });
    assert.ok(!out.includes('SEC'));
    assert.ok(out.includes('URI="/api/videos/item/9/hls/hls1/init.mp4"'));
    assert.ok(out.includes('main.m3u8?a=1'));
    assert.ok(!out.includes('evil'));
    assert.ok(out.includes('/api/videos/item/9/hls/hls1/0.ts?x=1'));
  });
});

describe('管理员设置', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('连通并保存：返回服务器名和版本；只存加密令牌，不存密码；密码和令牌不进响应和日志', async () => {
    const admin = await login('boss', ADMIN_PW);
    const before = await admin.req('GET', '/api/admin/media');
    assert.equal(before.status, 200);
    // 库里还没配置时，用 NWEB_EMBY_URL 预填地址
    assert.deepEqual(before.body.emby, { configured: false, connected: false, url: 'http://10.0.0.1:8096' });

    const r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: `${emby.url}/`, username: 'embyadmin', password: EMBY_ADMIN_PW } });
    assert.equal(r.status, 200);
    assert.equal(r.body.emby.connected, true);
    assert.equal(r.body.emby.serverName, 'example host');
    assert.equal(r.body.emby.version, '4.10.2.0');
    assert.equal(r.body.emby.url, emby.url);
    assert.equal(r.body.emby.serviceUser, 'embyadmin');
    assert.ok(!('serviceToken' in r.body.emby) && !('serviceTokenEnc' in r.body.emby));

    const row = nweb.db.prepare("SELECT value_json, updated_by FROM nweb_instance_setting WHERE key = 'media.emby'").get();
    const v = JSON.parse(row.value_json);
    assert.ok(v.serviceTokenEnc.startsWith('v1.'));
    assert.equal(v.serverId, 'srv-example-1');
    assert.ok(!row.value_json.includes(EMBY_ADMIN_PW));
    assert.equal(typeof row.updated_by, 'number');
    // 解密得到的就是 Emby 发的令牌（aad 绑定在这个键上）
    const tok = decrypt(nweb.config.secretKey, v.serviceTokenEnc, 'instance:media.emby');
    assert.ok(emby.state.tokens.has(tok));
    // 认证头里有固定的 DeviceId，令牌只走 X-Emby-Token 头，从不放进 URL
    assert.ok(emby.state.authHeaders.every((h) => /^Emby UserId="[^"]*", Client="NWeb", Device="NWeb", DeviceId="nweb-[0-9a-f]{12}-svc"/.test(h)));
    // 客户端版本跟着 package.json（0.4.0 起不再是手写常量）
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.ok(emby.state.authHeaders.every((h) => h.endsWith(`Version="${version}"`)));
    assert.ok(emby.state.requests.every((q) => !q.hasApiKey));
    assertNoSecrets();
  });

  test('密码不对、不是 Emby 管理员、地址不合规都拒绝，并且不保存', async () => {
    const admin = await login('boss', ADMIN_PW);
    let r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'wrong' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'emby_bad_credentials');
    r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'plain', password: 'plain-pw' } });
    assert.equal(r.body.error.code, 'emby_not_admin');
    r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: 'http://169.254.169.254', username: 'embyadmin', password: EMBY_ADMIN_PW } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_media_url');
    r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: 'http://u:p@10.0.0.1', username: 'embyadmin', password: EMBY_ADMIN_PW } });
    assert.equal(r.body.error.code, 'bad_media_url');
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_instance_setting').get().n, 0);
    assertNoSecrets();
  });

  test('默认守卫：指向回环地址（NWeb 自己）被拒绝', async () => {
    await teardown();
    await setup({ guard: 'default' });
    const admin = await login('boss', ADMIN_PW);
    const r = await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_media_url');
    assert.equal(emby.state.requests.length, 0);
  });

  test('库列表：全部库、类型归一、封面地址；不计数', async () => {
    const admin = await configured({ photos: undefined, videos: null });
    const r = await admin.req('GET', '/api/admin/media/emby/libraries');
    assert.equal(r.status, 200);
    const types = Object.fromEntries(r.body.items.map((l) => [l.id, l.type]));
    assert.deepEqual(types, {
      'lib-photos': 'homevideos', 'lib-movies': 'movies', 'lib-tv': 'tvshows', 'lib-mixed': 'mixed',
      'lib-home2': 'homevideos', 'lib-music': 'music', 'lib-secret': 'movies',
    });
    const photos = r.body.items.find((l) => l.id === 'lib-photos');
    assert.equal(photos.name, '家庭照片');
    assert.equal(photos.cover, '/api/admin/media/emby/libraries/lib-photos/image?v=t-lib-photos');
    assert.ok(r.body.items.every((l) => !('count' in l)));
    const img = await raw(admin, photos.cover);
    assert.equal(img.res.status, 200);
    assert.match(img.text, /^IMG:lib-photos:Primary/);
  });

  test('照片只能选一个 homevideos 库；视频库校验类型并保存顺序；按库的 public 标记（默认 false）', async () => {
    const admin = await configured({ photos: undefined, videos: null });
    let r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-movies' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_library_type');
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'nope' } });
    assert.equal(r.body.error.code, 'library_not_found');
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: ['lib-photos'] } });
    assert.equal(r.status, 400);
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.photos, { source: 'emby', libraryId: 'lib-photos', public: false, folderTop: 'auto', embyMergeTop: null });
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos', public: true } });
    assert.deepEqual(r.body.photos, { source: 'emby', libraryId: 'lib-photos', public: true, folderTop: 'auto', embyMergeTop: null });
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos', public: 'yes' } })).status, 400);
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos', extra: 1 } })).status, 400);

    r = await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-movies', 'lib-music'] } });
    assert.equal(r.body.error.code, 'bad_library_type');
    r = await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-movies', 'lib-movies'] } });
    assert.equal(r.status, 400);
    r = await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-home2', 'lib-mixed', 'lib-tv', 'lib-movies'] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.videos.libraries, [
      { id: 'lib-home2', order: 0, public: false }, { id: 'lib-mixed', order: 1, public: false }, { id: 'lib-tv', order: 2, public: false }, { id: 'lib-movies', order: 3, public: false },
    ]);
    r = await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-tv', public: true }, 'lib-movies'] } });
    assert.deepEqual(r.body.videos.libraries, [{ id: 'lib-tv', order: 0, public: true }, { id: 'lib-movies', order: 1, public: false }]);
    for (const bad of [[{ id: 'lib-tv', public: 1 }], [{ id: 'lib-tv', x: 1 }], [{ public: true }], [7]]) {
      assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: bad } })).status, 400, JSON.stringify(bad));
    }
    // 旧的全局开关接口已删除
    assert.equal((await admin.req('PUT', '/api/admin/media/options', { json: { guestViaService: true } })).status, 404);
    assert.equal('options' in r.body, false);
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: null } });
    assert.equal(r.body.photos, null);

    const got = await admin.req('GET', '/api/admin/media');
    assert.equal(got.body.videos.libraries[0].id, 'lib-tv');
    assert.equal(got.body.readState, 'emby');
  });

  test('非管理员改不了、也看不了媒体来源设置（403）', async () => {
    await configured();
    const alice = await login('alice', ALICE_PW);
    for (const [m, p, json] of [
      ['GET', '/api/admin/media'], ['PUT', '/api/admin/media/emby', { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW }],
      ['DELETE', '/api/admin/media/emby'], ['GET', '/api/admin/media/emby/libraries'],
      ['PUT', '/api/admin/media/photos', { libraryId: null }], ['PUT', '/api/admin/media/videos', { libraries: [] }],
    ]) {
      const r = await alice.req(m, p, json ? { json } : undefined);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.body.error.code, 'forbidden');
    }
    const anon = browser(nweb);
    assert.equal((await anon.req('GET', '/api/admin/media')).status, 401);
  });

  test('断开 Emby（0.6.3）：吊销服务令牌，删配置，连同照片库 / 视频库选择、免登录只读标记、所有用户的绑定一起清掉；重新连接（同一台）是干净状态', async () => {
    const admin = await configured({ publicPhotos: true, publicVideos: ['lib-tv'] });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    assert.equal((await alice.req('GET', '/api/media/config')).body.bound, true);
    assert.deepEqual((await browser(nweb).req('GET', '/api/config')).body.publicMedia, { photos: true, videos: true });
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_emby_binding').get().n, 1);
    const before = emby.state.tokens.size;
    const r = await admin.req('DELETE', '/api/admin/media/emby');
    assert.equal(r.status, 200);
    assert.equal(r.body.emby.configured, false);
    assert.equal(emby.state.tokens.size, before - 1);
    assert.equal(r.body.photos, null);
    assert.deepEqual(r.body.videos.libraries, []);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_emby_binding').get().n, 0);
    assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM nweb_instance_setting WHERE key IN ('media.emby', 'media.photos', 'media.videos')`).get().n, 0);
    assert.deepEqual((await browser(nweb).req('GET', '/api/config')).body.publicMedia, { photos: false, videos: false });
    // 同一台服务器重新连上：没选库、没人绑定、没有公开库
    await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } });
    const again = await admin.req('GET', '/api/admin/media');
    assert.equal(again.body.emby.configured, true);
    assert.equal(again.body.photos, null);
    assert.deepEqual(again.body.videos.libraries, []);
    const ac = await alice.req('GET', '/api/media/config');
    assert.equal(ac.body.bound, false);
    assert.equal((await alice.req('GET', '/api/emby/binding')).body.bound, false);
    assert.deepEqual((await browser(nweb).req('GET', '/api/public/media/config')).body, { photos: null, videos: { libraries: [] } });
    assertNoSecrets();
  });

  test('换了一台 Emby 服务器再连：清空库选择', async () => {
    const admin = await configured();
    emby.state.server.Id = 'srv-other';
    await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } });
    const now = await admin.req('GET', '/api/admin/media');
    assert.equal(now.body.photos, null);
    assert.deepEqual(now.body.videos.libraries, []);
  });
});

describe('绑定与 /api/media/config', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('绑定：密码不对 400；绑定后令牌加密存库；解绑吊销令牌', async () => {
    await configured();
    const alice = await login('alice', ALICE_PW);
    let r = await alice.req('GET', '/api/emby/binding');
    assert.deepEqual(r.body, { bound: false, embyUserName: null, serverName: 'example host', configured: true });
    r = await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'nope' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'emby_bad_credentials');
    r = await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: EMBY_ALICE_PW } });
    assert.equal(r.status, 200);
    assert.equal(r.body.bound, true);
    assert.equal(r.body.embyUserName, 'alice');
    const row = nweb.db.prepare('SELECT * FROM nweb_emby_binding').get();
    assert.equal(row.emby_user_id, 'eu-alice');
    assert.equal(row.server_id, 'srv-example-1');
    assert.ok(row.token_enc.startsWith('v1.'));
    // 每个 NWeb 用户自己的 DeviceId
    assert.ok(emby.state.authHeaders.some((h) => /DeviceId="nweb-[0-9a-f]{12}-u2"/.test(h)));
    const tokensBefore = emby.state.tokens.size;
    r = await alice.req('DELETE', '/api/emby/binding');
    assert.equal(r.body.bound, false);
    assert.equal(emby.state.tokens.size, tokensBefore - 1);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_emby_binding').get().n, 0);
    assertNoSecrets();
  });

  test('/api/media/config：照片库名、视频库按管理员顺序、按 Emby 权限隐藏看不到的库', async () => {
    const admin = await configured({ videos: ['lib-secret', 'lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'] });
    void admin;
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await alice.req('GET', '/api/media/config');
    assert.equal(r.status, 200);
    // Immich 接入（13 §6.1）在原有返回上只增不改：photos.source / photos.features、bindings、me。原有字段照旧逐项比。
    const { bindings, me, ...legacy } = r.body;
    assert.deepEqual({ source: legacy.photos.source, read: legacy.photos.features.read, timeline: legacy.photos.features.timeline, folders: legacy.photos.features.folders }, { source: 'emby', read: 'emby', timeline: false, folders: true });
    assert.deepEqual(bindings, { emby: { configured: true, bound: true, userName: 'alice' }, immich: { configured: false, bound: false, status: null, userName: null, email: null } });
    assert.deepEqual(me, { immichUserId: null });
    delete legacy.photos.source; delete legacy.photos.features;
    assert.deepEqual(legacy, {
      photos: { enabled: true, libraryName: '家庭照片' },
      videos: { libraries: [
        { id: 'lib-tv', name: '剧集', type: 'tvshows' }, { id: 'lib-movies', name: '电影', type: 'movies' },
        { id: 'lib-mixed', name: '混合', type: 'mixed' }, { id: 'lib-home2', name: 'VLOG', type: 'homevideos' },
      ],
      // 0.6.11：上传 / 截取 / 拍摄（管理员没选可上传的库、没有 ffmpeg 时：只有拍摄可用）
      upload: { enabled: false, chunkSize: 8 * 1024 * 1024, resumeHours: 24, libraries: [] }, clip: { enabled: false }, capture: { enabled: true, capsuleSec: 3, delaySec: 4 } },
      bound: true, canBrowse: true,
    });
    // 管理员激活了、但 alice 在 Emby 里看不到的库：不显示，直接访问 404
    const lib = await alice.req('GET', '/api/videos/library/lib-secret');
    assert.equal(lib.status, 404);
    assert.equal(lib.body.error.code, 'library_not_found');
    // 打开链接：片在、库被管理员激活、但 alice 没权限 → media_forbidden（网页给「没有权限」）；不存在的片 → media_not_found；状态码都是 404
    const noPerm = await alice.req('GET', '/api/videos/item/m-secret');
    assert.deepEqual([noPerm.status, noPerm.body.error.code], [404, 'media_forbidden']);
    const nothing = await alice.req('GET', '/api/videos/item/m-nonexistent');
    assert.deepEqual([nothing.status, nothing.body.error.code], [404, 'media_not_found']);
    // bob 只能看电影库：照片入口关着（不是报错），视频只有一栏
    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    const rb = await bob.req('GET', '/api/media/config');
    assert.deepEqual({ enabled: rb.body.photos.enabled, libraryName: rb.body.photos.libraryName }, { enabled: false, libraryName: null });
    assert.deepEqual(rb.body.videos.libraries.map((l) => l.id), ['lib-movies']);
    assert.equal((await bob.req('GET', '/api/photos')).body.error.code, 'photos_unavailable');
  });

  test('已登录未绑定：照片视频的所有登录版接口一律 emby_not_bound，库标了 public 也不给（不走服务账号）', async () => {
    await configured({ publicPhotos: true, publicVideos: ['lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'] });
    const bob = await login('bob', BOB_PW);
    const r = await bob.req('GET', '/api/media/config');
    assert.equal(r.body.bound, false);
    assert.equal(r.body.canBrowse, false);
    assert.equal(r.body.photos.enabled, false);
    assert.equal(r.body.videos.libraries.length, 4);
    const before = emby.state.requests.length;
    for (const [m, p, json] of [['GET', '/api/photos'], ['GET', '/api/photos/folders'], ['GET', '/api/photos/p-root1'], ['GET', '/api/photos/p-root1/image'],
      ['GET', '/api/photos/v-root1/stream'], ['PUT', '/api/photos/p-root1/read', { read: true }], ['PUT', '/api/photos/p-root1/fav', { fav: true }],
      ['GET', '/api/videos/home'], ['GET', '/api/videos/library/lib-movies'], ['GET', '/api/videos/item/m-1'], ['GET', '/api/videos/item/m-1/image/Primary'],
      ['GET', '/api/videos/item/m-1/stream'], ['GET', '/api/videos/series/s-1'], ['GET', '/api/videos/favorites'],
      ['POST', '/api/videos/item/m-1/progress', { positionSec: 10 }], ['PUT', '/api/videos/item/m-1/played', { played: true }],
      ['POST', '/api/photos/v-root1/progress', { positionSec: 10 }]]) {
      const x = await bob.req(m, p, json ? { json } : {});
      assert.equal(x.status, 403, p);
      assert.equal(x.body.error.code, 'emby_not_bound', p);
    }
    // 没有任何一个请求用服务账号去问 Emby 条目（/api/media/config 取库名除外）
    assert.ok(emby.state.requests.slice(before).every((q) => !/\/Items/.test(q.path) || /VirtualFolders/.test(q.path)), JSON.stringify(emby.state.requests.slice(before).map((q) => q.path)));
    // 也不能绕到公开入口去
    for (const p of ['/api/public/media/config', '/api/public/photos', '/api/public/videos/home']) {
      const x = await bob.req('GET', p);
      assert.equal(x.status, 403, p);
      assert.equal(x.body.error.code, 'emby_not_bound', p);
    }
    assertNoSecrets();
  });

  test('用户的 Emby 令牌失效：删掉绑定，提示重新绑定', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    for (const t of [...emby.state.tokens.entries()]) if (t[1].userId === 'eu-alice') emby.state.tokens.delete(t[0]);
    const r = await alice.req('GET', '/api/photos');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'emby_not_bound');
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_emby_binding').get().n, 0);
  });
});

describe('照片', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('时间线：照片和视频混排、拍摄时间倒序、视频带 duration；游标分页不重不漏；不返回总数，Emby 查询不计数', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const seen = [];
    let cursor = '';
    let pages = 0;
    do {
      const r = await alice.req('GET', `/api/photos?view=grid&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body).sort(), ['items', 'nextCursor']);
      seen.push(...r.body.items);
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    assert.equal(seen.length, 11); // 照片库里 9 张照片 + 2 段视频
    assert.equal(new Set(seen.map((x) => x.id)).size, 11);
    const sorted = [...seen].sort((a, b) => b.takenAt.localeCompare(a.takenAt));
    assert.deepEqual(seen.map((x) => x.id), sorted.map((x) => x.id));
    const v = seen.find((x) => x.id === 'v-root1');
    assert.deepEqual(v, { id: 'v-root1', kind: 'video', w: 1920, h: 1080, ratio: 1920 / 1080, takenAt: v.takenAt, thumb: '/api/photos/v-root1/image?size=thumb&v=t-v-root1', read: false, fav: false, duration: 12.5 });
    const p = seen.find((x) => x.id === 'p-root1');
    assert.equal(p.kind, 'photo');
    assert.ok(!('duration' in p));
    assert.equal(emby.state.countedQueries ?? 0, 0, '有 Emby 查询没有关掉 EnableTotalRecordCount');
    const bad = await alice.req('GET', '/api/photos?cursor=%%%');
    assert.equal(bad.status, 400);
  });

  test('时间线按种类筛（kind=photo|video）、收藏视图（view=fav）；相册本层条目也能按种类筛；匿名没有收藏视图', async () => {
    await configured({ publicPhotos: true });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const ph = await alice.req('GET', '/api/photos?view=grid&kind=photo&limit=50');
    assert.equal(ph.status, 200);
    assert.equal(ph.body.items.length, 9);
    assert.ok(ph.body.items.every((x) => x.kind === 'photo'));
    const vi = await alice.req('GET', '/api/photos?kind=video');
    assert.deepEqual(vi.body.items.map((x) => x.id).sort(), ['v-root1', 'v-trip']);
    assert.ok(emby.state.requests.some((q) => q.path.endsWith('/Items') && q.query.IncludeItemTypes === 'Video'), '种类交给 Emby 过滤');
    assert.equal((await alice.req('GET', '/api/photos?kind=music')).status, 400);
    // 收藏视图：只列收过藏的；视频也算
    assert.deepEqual((await alice.req('GET', '/api/photos?view=fav')).body.items, []);
    await alice.req('PUT', '/api/photos/p-trip2/fav', { json: { fav: true } });
    await alice.req('PUT', '/api/photos/v-root1/fav', { json: { fav: true } });
    const fv = await alice.req('GET', '/api/photos?view=fav');
    assert.equal(fv.status, 200);
    assert.deepEqual(fv.body.items.map((x) => x.id).sort(), ['p-trip2', 'v-root1']);
    assert.ok(fv.body.items.every((x) => x.fav === true));
    assert.deepEqual((await alice.req('GET', '/api/photos?view=fav&kind=photo')).body.items.map((x) => x.id), ['p-trip2']);
    assert.equal(emby.state.countedQueries ?? 0, 0);
    // 相册本层
    const trip = await alice.req('GET', `/api/photos/folders?path=${encodeURIComponent('2024/旅行')}&kind=video`);
    assert.deepEqual(trip.body.items.map((x) => x.id), ['v-trip']);
    assert.equal((await alice.req('GET', '/api/photos/folders?kind=x')).status, 400);
    // 匿名：时间线能按种类筛，收藏视图不存在
    const a = browser(nweb);
    const pv = await a.req('GET', '/api/public/photos?kind=video');
    assert.equal(pv.status, 200);
    assert.equal(pv.body.items.length, 2);
    assert.equal((await a.req('GET', '/api/public/photos?view=fav')).status, 400);
  });

  test('相册逐层：子文件夹 + 本层条目；封面最多 4 张、可来自更深层；不返回数量', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const root = await alice.req('GET', '/api/photos/folders');
    assert.equal(root.status, 200);
    assert.equal(root.body.path, '');
    assert.equal(root.body.parent, null);
    assert.deepEqual(root.body.folders.map((f) => f.name), ['2023', '2024', 'empty']);
    const f = Object.fromEntries(root.body.folders.map((x) => [x.name, x]));
    assert.equal(f['2024'].covers.length, 4);
    assert.ok(f['2024'].covers.every((u) => u.startsWith('/api/photos/') && u.includes('size=thumb')));
    assert.deepEqual(f['2023'].covers, ['/api/photos/p-deep/image?size=thumb&v=t-p-deep']);
    assert.deepEqual(f.empty.covers, []);
    assert.equal(f['2024'].path, '2024');
    assert.ok(root.body.folders.every((x) => Object.keys(x).sort().join() === 'covers,id,name,path'));
    assert.deepEqual(root.body.items.map((x) => x.id).sort(), ['p-root1', 'p-root2', 'v-root1']);

    const trip = await alice.req('GET', `/api/photos/folders?path=${encodeURIComponent('2024/旅行')}`);
    assert.equal(trip.status, 200);
    assert.equal(trip.body.parent, '2024');
    assert.equal(trip.body.items.length, 7);
    assert.deepEqual(trip.body.folders, []);
    const deep = await alice.req('GET', '/api/photos/folders?path=2023/a/b');
    assert.deepEqual(deep.body.items.map((x) => x.id), ['p-deep']);
    const none = await alice.req('GET', '/api/photos/folders?path=2024/nope');
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, 'folder_not_found');
    assert.equal((await alice.req('GET', '/api/photos/folders?path=2024/..')).status, 400);

    // 第二次打开同一层走缓存（60 秒），不再问 Emby 子文件夹和封面
    const n = emby.state.requests.length;
    await alice.req('GET', '/api/photos/folders');
    const extra = emby.state.requests.slice(n).filter((q) => q.path.endsWith('/Items'));
    assert.equal(extra.length, 2); // 只有本层条目那一页（按拍摄时间合并排序，两路各一次，0.6.29 videofix）
  });

  test('详情：文件名、相对路径、尺寸、相机；视频带时长、分辨率、编码、播放地址', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const p = await alice.req('GET', '/api/photos/p-root1');
    assert.equal(p.status, 200);
    assert.equal(p.body.fileName, 'IMG_0001.JPG');
    assert.equal(p.body.path, ''); // 0.5.0：path 只给目录（文件在库根下 = ''），文件名另见 fileName
    assert.equal(p.body.camera.make, 'Apple');
    assert.equal(p.body.preview, '/api/photos/p-root1/image?size=preview&v=t-p-root1');
    assert.ok(!('video' in p.body));
    const t = await alice.req('GET', '/api/photos/p-trip0');
    assert.equal(t.body.path, '2024/旅行'); // 0.5.0：只给目录（文件名见 fileName）
    const v = await alice.req('GET', '/api/photos/v-root1');
    assert.equal(v.body.kind, 'video');
    assert.equal(v.body.video.durationSec, 12.5);
    assert.equal(v.body.video.videoCodec, 'h264');
    assert.equal(v.body.video.w, 1920);
    assert.deepEqual(v.body.video.playback, {
      direct: '/api/photos/v-root1/stream?mode=direct', hls: '/api/photos/v-root1/hls/master.m3u8', directPlayable: true, auto: '/api/photos/v-root1/stream',
    });
  });

  test('图片代理：长缓存 + ETag，If-None-Match 回 304；原图；前端拿不到 Emby 地址和令牌', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const mark = nweb.transcript.length; // 之前是管理员设置页的响应（管理员本来就看得到 Emby 地址）
    const r = await raw(alice, '/api/photos/p-root1/image?size=thumb&v=t-p-root1');
    assert.equal(r.res.status, 200);
    assert.equal(r.res.headers.get('content-type'), 'image/jpeg');
    assert.equal(r.res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const etag = r.res.headers.get('etag');
    assert.equal(etag, '"p-root1.thumb.t-p-root1"');
    assert.equal(r.text, 'IMG:p-root1:Primary::640');
    const again = await raw(alice, '/api/photos/p-root1/image?size=thumb&v=t-p-root1', { 'if-none-match': etag });
    assert.equal(again.res.status, 304);
    const pv = await raw(alice, '/api/photos/p-root1/image?size=preview');
    assert.equal(pv.text, 'IMG:p-root1:Primary::2048');
    assert.equal(pv.res.headers.get('cache-control'), 'private, max-age=300');
    const orig = await raw(alice, '/api/photos/p-root1/image?size=original');
    assert.equal(orig.text, 'ORIG:p-root1');
    assert.equal((await raw(alice, '/api/photos/p-root1/image?size=huge')).res.status, 400);
    const all = nweb.transcript.slice(mark).join('\n');
    assert.ok(!all.includes(emby.url) && !all.includes('127.0.0.1:'));
    assertNoSecrets();
  });

  test('已读/收藏映射到 Emby 的 PlayedItems / FavoriteItems', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    let r = await alice.req('PUT', '/api/photos/p-root2/read', { json: { read: true } });
    assert.deepEqual(r.body, { id: 'p-root2', read: true });
    r = await alice.req('PUT', '/api/photos/p-root2/fav', { json: { fav: true } });
    assert.deepEqual(r.body, { id: 'p-root2', fav: true });
    assert.deepEqual([emby.ud('eu-alice', 'p-root2').Played, emby.ud('eu-alice', 'p-root2').IsFavorite], [true, true]);
    const grid = await alice.req('GET', '/api/photos');
    const p = grid.body.items.find((x) => x.id === 'p-root2');
    assert.deepEqual([p.read, p.fav], [true, true]);
    await alice.req('PUT', '/api/photos/p-root2/read', { json: { read: false } });
    assert.equal(emby.ud('eu-alice', 'p-root2').Played, false);
    assert.equal((await alice.req('PUT', '/api/photos/p-root2/read', { json: { read: 'yes' } })).status, 400);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_media_state').get().n, 0);
  });

  test('NWEB_READ_STATE=local：已读存 nweb_media_state，不写 Emby；收藏仍走 Emby', async () => {
    await teardown();
    await setup({ readState: 'local' });
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    await alice.req('PUT', '/api/photos/p-root1/read', { json: { read: true } });
    await alice.req('PUT', '/api/photos/p-root1/fav', { json: { fav: true } });
    assert.equal(emby.ud('eu-alice', 'p-root1').Played, false);
    assert.equal(emby.ud('eu-alice', 'p-root1').IsFavorite, true);
    assert.deepEqual(nweb.db.prepare('SELECT user_id, source, item_id, read FROM nweb_media_state').all().map((x) => ({ ...x })), [{ user_id: 2, source: 'emby', item_id: 'p-root1', read: 1 }]);
    const grid = await alice.req('GET', '/api/photos');
    assert.equal(grid.body.items.find((x) => x.id === 'p-root1').read, true);
    assert.equal(grid.body.items.find((x) => x.id === 'p-root2').read, false);
    assert.equal(emby.state.requests.filter((q) => q.path.includes('/PlayedItems/')).length, 0);
  });

  test('越权：用不在照片库里的条目 ID 取图、取流、看详情、标记，一律 404', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    for (const path of ['/api/photos/m-1/image?size=thumb', '/api/photos/m-1', '/api/photos/h-photo/image?size=original', '/api/photos/m-secret/stream', '/api/photos/m-1/hls/master.m3u8']) {
      const r = await raw(alice, path);
      assert.equal(r.res.status, 404, path);
    }
    assert.equal((await alice.req('PUT', '/api/photos/m-1/fav', { json: { fav: true } })).status, 404);
    assert.equal(emby.ud('eu-alice', 'm-1').IsFavorite, false);
    assert.equal((await raw(alice, '/api/photos/..%2F..%2FSystem/image')).res.status, 404);
  });

  test('照片库里的视频：能直通的直接转发（支持 Range），不能直通的 303 到 HLS', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await raw(alice, '/api/photos/v-root1/stream', { range: 'bytes=0-9' });
    assert.equal(r.res.status, 206);
    assert.deepEqual([...r.buf], [...VIDEO_BYTES.subarray(0, 10)]);
    const hevc = await nweb.app.request('/api/photos/v-trip/stream', { headers: { cookie: alice.cookie } });
    assert.equal(hevc.status, 303);
    assert.equal(hevc.headers.get('location'), '/api/photos/v-trip/hls/master.m3u8');
  });

  test('照片库里的视频：播放会话上报 POST /api/photos/:id/progress（/item/:id/progress 0.6.3 删了）；照片、别的库的条目 404', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    // v-root1 是 mp4：直通 → DirectPlay，PlaySessionId 和取流一致
    await raw(alice, '/api/photos/v-root1/stream', { range: 'bytes=0-9' });
    const sid = emby.state.requests.find((q) => q.path === '/Videos/v-root1/stream').query.PlaySessionId;
    let r = await alice.req('POST', '/api/photos/v-root1/progress', { json: { positionSec: 3.5, paused: false } });
    assert.deepEqual(r.body, { recorded: true });
    assert.deepEqual(emby.state.playback.map((p) => p.path), ['/Sessions/Playing', '/Sessions/Playing/Progress']);
    assert.deepEqual(emby.state.playback[0].body, { ItemId: 'v-root1', MediaSourceId: 'ms-v-root1', PlaySessionId: sid, PositionTicks: 35000000, IsPaused: false, PlayMethod: 'DirectPlay', CanSeek: true });
    // v-trip 是 HEVC MOV：HLS → Transcode，PlaySessionId 来自 PlaybackInfo；结束时停转码
    assert.equal((await raw(alice, '/api/photos/v-trip/hls/master.m3u8')).res.status, 200);
    assert.equal((await alice.req('POST', '/api/photos/item/v-trip/progress', { json: { positionSec: 1 } })).status, 404);
    r = await alice.req('POST', '/api/photos/v-trip/progress', { json: { positionSec: 1 } });
    assert.deepEqual(r.body, { recorded: true });
    assert.deepEqual([emby.state.playback.at(-1).body.PlayMethod, emby.state.playback.at(-1).body.PlaySessionId], ['Transcode', 'ps-1']);
    await alice.req('POST', '/api/photos/v-trip/progress', { json: { positionSec: 2, ended: true } });
    assert.equal(emby.state.playback.at(-1).path, '/Sessions/Playing/Stopped');
    assert.equal(emby.state.stoppedEncodings, 1);
    // 校验与越权
    const n = emby.state.playback.length;
    for (const [path, json, status, code] of [
      ['/api/photos/p-root1/progress', { positionSec: 1 }, 404, 'media_not_found'],      // 照片不是视频
      ['/api/photos/m-1/progress', { positionSec: 1 }, 404, 'media_not_found'],          // 不在照片库
      ['/api/photos/nope/progress', { positionSec: 1 }, 404, 'media_not_found'],
      ['/api/photos/v-root1/progress', { positionSec: 'x' }, 400, 'bad_request'],
      ['/api/photos/v-root1/progress', { positionSec: 1, paused: 'yes' }, 400, 'bad_request'],
      ['/api/photos/v-root1/progress', { positionSec: 1, playSessionId: 'a b' }, 400, 'bad_request'],
      ['/api/photos/v-root1/progress', { positionSec: 1, playMethod: 'x' }, 400, 'bad_request'],
    ]) {
      const x = await alice.req('POST', path, { json });
      assert.deepEqual([x.status, x.body.error?.code], [status, code], path);
    }
    assert.equal(emby.state.playback.length, n);
    const anonR = await browser(nweb).req('POST', '/api/photos/v-root1/progress', { json: { positionSec: 1 } });
    assert.equal(anonR.status, 401);
    assertNoSecrets();
  });
});

describe('视频', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('首页：每个激活库一栏「最新」，按管理员顺序；继续观看只来自激活库', async () => {
    await configured({ videos: ['lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'] });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    emby.ud('eu-alice', 'm-2').PlaybackPositionTicks = 600_000_000;
    emby.ud('eu-alice', 'm-2').LastPlayedDate = '2026-11-01T00:00:00Z';
    emby.ud('eu-alice', 'p-root1').PlaybackPositionTicks = 1; // 照片库不在视频激活库里，不出现在继续观看
    const r = await alice.req('GET', '/api/videos/home');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.latest.map((l) => [l.libraryId, l.libraryName, l.type]), [
      ['lib-tv', '剧集', 'tvshows'], ['lib-movies', '电影', 'movies'], ['lib-mixed', '混合', 'mixed'], ['lib-home2', 'VLOG', 'homevideos'],
    ]);
    assert.deepEqual(r.body.latest[0].items.map((i) => i.kind), ['episode', 'episode', 'episode']);
    assert.deepEqual(new Set(r.body.latest[1].items.map((i) => i.kind)), new Set(['movie']));
    assert.ok(r.body.latest[3].items.every((i) => i.kind === 'video'));
    assert.deepEqual(r.body.resume.map((i) => i.id), ['m-2']);
    assert.equal(r.body.resume[0].positionSec, 60);
    assert.equal(r.body.resume[0].libraryId, 'lib-movies');
    assert.equal(r.body.resume[0].progress, Math.round((60 / 7200) * 1000) / 1000);
  });

  test('四种库类型各自的列表形状', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const movies = await alice.req('GET', '/api/videos/library/lib-movies');
    assert.equal(movies.status, 200);
    assert.deepEqual(movies.body.library, { id: 'lib-movies', name: '电影', type: 'movies' });
    assert.deepEqual(movies.body.items.map((i) => [i.kind, i.title, i.year]), [['movie', 'Alpha', 2001], ['movie', 'Bravo', 2002], ['movie', 'Charlie', 2003]]);
    assert.equal(movies.body.items[0].poster, '/api/videos/item/m-1/image/Primary?v=t-m-1');
    assert.equal(movies.body.items[0].thumb, '/api/videos/item/m-1/image/Backdrop?index=0&v=b0');
    assert.equal(movies.body.parentId, null);
    const desc = await alice.req('GET', '/api/videos/library/lib-movies?sort=year&order=desc&limit=2');
    assert.deepEqual(desc.body.items.map((i) => i.year), [2003, 2002]);
    assert.ok(desc.body.nextCursor);
    const next = await alice.req('GET', `/api/videos/library/lib-movies?sort=year&order=desc&limit=2&cursor=${desc.body.nextCursor}`);
    assert.deepEqual(next.body.items.map((i) => i.year), [2001]);

    const tv = await alice.req('GET', '/api/videos/library/lib-tv');
    assert.deepEqual(tv.body.items.map((i) => [i.kind, i.title]), [['series', 'Show']]);

    // 0.6.29 videofix：混合 / 家庭视频默认是整理后的平铺，文件夹逐层要明说 view=folders
    const mixed = await alice.req('GET', '/api/videos/library/lib-mixed?view=folders');
    assert.equal(mixed.body.parentId, 'lib-mixed');
    assert.deepEqual(mixed.body.items.map((i) => i.kind).sort(), ['folder', 'series', 'video']);
    const sub = await alice.req('GET', '/api/videos/library/lib-mixed?view=folders&parentId=x-folder');
    assert.deepEqual(sub.body.items.map((i) => [i.kind, i.id]), [['movie', 'x-movie']]);
    // 别的库的文件夹不能拿来当 parentId
    assert.equal((await alice.req('GET', '/api/videos/library/lib-mixed?view=folders&parentId=h-folder')).status, 404);

    const home = await alice.req('GET', '/api/videos/library/lib-home2?view=folders');
    assert.deepEqual(home.body.items.map((i) => i.kind).sort(), ['folder', 'video']);
    assert.ok(!home.body.items.some((i) => i.id === 'h-photo'));
    assert.equal(home.body.items.find((i) => i.kind === 'video').thumb, '/api/videos/item/h-video/image/Primary?v=t-h-video');
    const deeper = await alice.req('GET', '/api/videos/library/lib-home2?view=folders&parentId=h-folder');
    assert.deepEqual(deeper.body.items.map((i) => i.id), ['h-video2']);
    const all = await alice.req('GET', '/api/videos/library/lib-home2?view=all');
    assert.deepEqual(all.body.items.map((i) => i.id).sort(), ['h-video', 'h-video2']);
    assert.equal((await alice.req('GET', '/api/videos/library/lib-movies?sort=bogus')).status, 400);
  });

  test('剧集：季与集', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await alice.req('GET', '/api/videos/series/s-1');
    assert.equal(r.status, 200);
    assert.equal(r.body.series.title, 'Show');
    assert.equal(r.body.series.overview, 'A show');
    assert.deepEqual(r.body.series.backdrops, ['/api/videos/item/s-1/image/Backdrop?index=0&v=sb0']);
    assert.deepEqual(r.body.seasons.map((s) => [s.name, s.index, s.episodes.map((e) => [e.season, e.episode, e.title])]), [
      ['Season 1', 1, [[1, 1, 'Pilot'], [1, 2, 'Second']]],
      ['Season 2', 2, [[2, 1, 'Return']]],
    ]);
    assert.equal((await alice.req('GET', '/api/videos/series/m-1')).status, 404);
  });

  test('成员权限：季、集、下一集和电影所属 BoxSet', async () => {
    await configured();
    emby.state.boxsets.set('bs-alpha', { name: 'Alpha Collection', ids: ['m-1', 'm-2', 'm-secret'] });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    let r = await alice.req('GET', '/api/videos/series/s-1/seasons');
    assert.deepEqual(r.body.seasons, [
      { id: 'se-1', index: 1, name: 'Season 1' },
      { id: 'se-2', index: 2, name: 'Season 2' },
    ]);
    emby.addItem({ Id: 'se-0', Name: 'Specials', Type: 'Season', IsFolder: true, ParentId: 's-1', IndexNumber: 0, SeriesId: 's-1', SeriesName: 'Show' });
    emby.addItem({ Id: 'e-0-1', Name: 'Special', Type: 'Episode', MediaType: 'Video', ParentId: 'se-0', SeasonId: 'se-0', SeriesId: 's-1', SeriesName: 'Show', ParentIndexNumber: 0, IndexNumber: 1, RunTimeTicks: 24_000_000_000 });
    r = await alice.req('GET', '/api/videos/season/se-1/episodes');
    assert.deepEqual(r.body.items.map((it) => [it.id, it.season, it.episode]), [[ 'e-1', 1, 1 ], [ 'e-2', 1, 2 ]]);
    r = await alice.req('GET', '/api/videos/item/e-1/next');
    assert.deepEqual([r.body.item.id, r.body.item.season, r.body.item.episode], ['e-2', 1, 2]);
    r = await alice.req('GET', '/api/videos/item/e-0-1/next');
    assert.deepEqual(r.body, { item: null });
    r = await alice.req('GET', '/api/videos/item/e-3/next');
    assert.deepEqual(r.body, { item: null });
    r = await alice.req('GET', '/api/videos/item/m-1/collection');
    assert.equal(r.body.collection.title, 'Alpha Collection');
    assert.deepEqual(r.body.items.map((it) => it.id), ['m-1', 'm-2']);

    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    assert.equal((await bob.req('GET', '/api/videos/series/s-1/seasons')).status, 404);
    assert.equal((await bob.req('GET', '/api/videos/season/se-1/episodes')).status, 404);
    assert.equal((await bob.req('GET', '/api/videos/item/e-1/next')).status, 404);
    r = await bob.req('GET', '/api/videos/item/m-1/collection');
    assert.deepEqual(r.body.items.map((it) => it.id), ['m-1', 'm-2']);
  });

  test('详情：简介、时长、章节、剧照、清晰度/音轨/字幕、播放地址', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await alice.req('GET', '/api/videos/item/m-1');
    assert.equal(r.status, 200);
    assert.equal(r.body.overview, 'Alpha overview');
    assert.equal(r.body.durationSec, 7200);
    assert.equal(r.body.backdrops.length, 3);
    assert.deepEqual(r.body.chapters, [
      { index: 0, startSec: 0, name: 'Opening', image: '/api/videos/item/m-1/image/Chapter?index=0&v=c0' },
      { index: 1, startSec: 600, name: 'Middle', image: '/api/videos/item/m-1/image/Chapter?index=1&v=c1' },
    ]);
    assert.equal(r.body.media.sourceId, 'ms-m-1');
    assert.deepEqual(r.body.media.audio.map((a) => a.lang), ['jpn']);
    assert.deepEqual(r.body.media.subtitles.map((s) => s.url), ['/api/videos/item/m-1/subtitles/2']);
    assert.deepEqual(r.body.qualities.map((q) => q.id), ['orig', '1080', '720', '480', '360']);
    assert.equal(r.body.playback.directPlayable, false); // mkv
    const sub = await raw(alice, '/api/videos/item/m-1/subtitles/2');
    assert.equal(sub.res.headers.get('content-type'), 'text/vtt');
    assert.match(sub.text, /^WEBVTT/);
    // T-387：mpv 带 Range 来取字幕：回 200 整份；Emby 给的 WebVTT 里被空行截断的字幕（孤块）整理掉，Emby 那边不收 Range
    emby.state.vttBody = readFileSync(new URL('../fixtures/subs/ypm-s02e04-head.emby.vtt', import.meta.url), 'utf8');
    const ranged = await raw(alice, '/api/videos/item/m-1/subtitles/2', { range: 'bytes=0-' });
    assert.equal(ranged.res.status, 200);
    assert.equal(ranged.res.headers.get('content-type'), 'text/vtt');
    const vblocks = ranged.text.trim().split(/\n{2,}/).slice(1);
    assert.equal(vblocks.length, 8);
    assert.ok(vblocks.every((b) => /^\d\d:\d\d\.\d{3} --> .+\n.+/s.test(b)), '每块都是时间轴＋文字，没有孤块');
    assert.ok(emby.state.vttRanges.every((x) => x === null), '不把 Range 转给 Emby');
    emby.state.vttBody = undefined;
    const chap = await raw(alice, '/api/videos/item/m-1/image/Chapter?index=1&v=c1');
    assert.equal(chap.text, 'IMG:m-1:Chapter:1:1280');
  });

  test('进度上报（HLS）：走 /Sessions/Playing 这组、JSON 体、PlayMethod=Transcode、PlaySessionId 来自 PlaybackInfo；ended 报结束并停转码；已看、收藏、收藏列表', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    // 先取 HLS master（m-1 是 mkv，不能直通）：NWeb 记下 PlaybackInfo 给的 PlaySessionId（ps-1），前端不传也能带上。
    const master = await raw(alice, '/api/videos/item/m-1/hls/master.m3u8');
    assert.equal(master.res.status, 200);
    let r = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 61.5, paused: false } });
    assert.deepEqual(r.body, { recorded: true });
    assert.deepEqual(emby.state.playback.map((p) => [p.kind, p.path]), [['start', '/Sessions/Playing'], ['progress', '/Sessions/Playing/Progress']]);
    const [start, prog] = emby.state.playback;
    assert.deepEqual(start.body, { ItemId: 'm-1', MediaSourceId: 'ms-m-1', PlaySessionId: 'ps-1', PositionTicks: 615000000, IsPaused: false, PlayMethod: 'Transcode', CanSeek: true });
    assert.deepEqual(prog.body, { ...start.body, EventName: 'TimeUpdate' });
    assert.deepEqual(prog.query, {}, '参数都在 JSON 体里，查询串里什么都没有（也没有令牌）');
    assert.match(prog.contentType, /^application\/json/);
    // 会话身份：上报的 X-Emby-Authorization 和登录、取流用的是同一个 DeviceId / Client / Device
    const dev = /DeviceId="([^"]*)"/.exec(prog.auth)?.[1];
    assert.equal(dev, prog.deviceId);
    assert.match(prog.auth, /Client="NWeb", Device="NWeb"/);
    const hlsReq = emby.state.requests.find((q) => q.path === '/Videos/m-1/master.m3u8');
    assert.equal(hlsReq.query.DeviceId, dev);
    assert.equal(hlsReq.query.PlaySessionId, 'ps-1');
    assert.equal(hlsReq.token, 'present');
    assert.equal(hlsReq.hasApiKey, false);
    // 暂停 / 继续 → EventName Pause / Unpause
    await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 70, paused: true } });
    await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 70, paused: false } });
    assert.deepEqual(emby.state.playback.slice(2).map((p) => [p.body.EventName, p.body.IsPaused]), [['Pause', true], ['Unpause', false]]);
    r = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 7199, ended: true } });
    assert.deepEqual(r.body, { recorded: true });
    const stop = emby.state.playback.at(-1);
    assert.equal(stop.path, '/Sessions/Playing/Stopped');
    assert.deepEqual(stop.body, { ItemId: 'm-1', MediaSourceId: 'ms-m-1', PlaySessionId: 'ps-1', PositionTicks: 71990000000 });
    assert.equal(emby.state.stoppedEncodings, 1);
    assert.deepEqual(emby.state.lastStopEncoding, { DeviceId: dev, PlaySessionId: 'ps-1' });
    assert.equal(emby.ud('eu-alice', 'm-1').PlaybackPositionTicks, 71990000000);
    assert.equal((await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: -1 } })).status, 400);
    const badMethod = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 1, playMethod: 'Transcode' } });
    assert.deepEqual([badMethod.status, badMethod.body.error.code], [400, 'bad_request']);
    // 不是视频的条目（剧集本身）→ 404
    const series = await alice.req('POST', '/api/videos/item/s-1/progress', { json: { positionSec: 1 } });
    assert.deepEqual([series.status, series.body.error.code], [404, 'media_not_found']);

    r = await alice.req('PUT', '/api/videos/item/m-2/played', { json: { played: true } });
    assert.deepEqual(r.body, { id: 'm-2', played: true });
    r = await alice.req('PUT', '/api/videos/item/s-1/fav', { json: { fav: true } });
    await alice.req('PUT', '/api/videos/item/m-3/fav', { json: { fav: true } });
    await alice.req('PUT', '/api/videos/item/h-video/fav', { json: { fav: true } });
    const fav = await alice.req('GET', '/api/videos/favorites');
    assert.deepEqual(fav.body.items.map((i) => [i.libraryId, i.id]), [['lib-tv', 's-1'], ['lib-movies', 'm-3'], ['lib-home2', 'h-video']]);
    assert.equal(fav.body.nextCursor, null);
    const p1 = await alice.req('GET', '/api/videos/favorites?limit=1');
    assert.equal(p1.body.items.length, 1);
    const p2 = await alice.req('GET', `/api/videos/favorites?limit=1&cursor=${p1.body.nextCursor}`);
    assert.deepEqual(p2.body.items.map((i) => i.id), ['m-3']);
  });

  test('进度上报（直通）：PlayMethod=DirectPlay；PlaySessionId 由 NWeb 生成，取流和上报带同一个；结束不停转码；前端可用 playMethod 指定', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    // e-1 是 mp4 + h264 + aac：能直通
    const s = await raw(alice, '/api/videos/item/e-1/stream?mode=direct', { range: 'bytes=0-9' });
    assert.equal(s.res.status, 206);
    const streamReqs = emby.state.requests.filter((q) => q.path === '/Videos/e-1/stream');
    const sid = streamReqs[0].query.PlaySessionId;
    assert.match(sid, /^nweb[0-9a-f]{24}$/);
    assert.equal(streamReqs[0].query.Static, 'true');
    await raw(alice, '/api/videos/item/e-1/stream?mode=direct', { range: 'bytes=10-19' });
    assert.equal(emby.state.requests.filter((q) => q.path === '/Videos/e-1/stream')[1].query.PlaySessionId, sid, '同一次播放的 Range 请求沿用同一个 PlaySessionId');
    let r = await alice.req('POST', '/api/videos/item/e-1/progress', { json: { positionSec: 12, paused: false, playMethod: 'direct' } });
    assert.deepEqual(r.body, { recorded: true });
    const [start, prog] = emby.state.playback;
    assert.deepEqual(start.body, { ItemId: 'e-1', MediaSourceId: 'ms-e-1', PlaySessionId: sid, PositionTicks: 120000000, IsPaused: false, PlayMethod: 'DirectPlay', CanSeek: true });
    assert.equal(prog.body.PlayMethod, 'DirectPlay');
    assert.equal(streamReqs[0].query.DeviceId, prog.deviceId, '取流的 DeviceId 和上报会话是同一个');
    assert.equal(/DeviceId="([^"]*)"/.exec(prog.auth)?.[1], prog.deviceId);
    r = await alice.req('POST', '/api/videos/item/e-1/progress', { json: { positionSec: 20, ended: true } });
    assert.equal(emby.state.playback.at(-1).body.PlaySessionId, sid);
    assert.equal(emby.state.stoppedEncodings ?? 0, 0, '直通没有转码任务，不用停');
    // 不传 playMethod：按 isDirectPlayable 推断（没取过流也行）；传 hls 以前端为准
    emby.state.playback.length = 0;
    await alice.req('POST', '/api/videos/item/e-1/progress', { json: { positionSec: 1 } });
    assert.equal(emby.state.playback[0].body.PlayMethod, 'DirectPlay');
    assert.match(emby.state.playback[0].body.PlaySessionId, /^nweb/);
    await alice.req('POST', '/api/videos/item/e-2/progress', { json: { positionSec: 1, playMethod: 'hls', playSessionId: 'ps-x' } });
    assert.deepEqual([emby.state.playback.at(-1).body.PlayMethod, emby.state.playback.at(-1).body.PlaySessionId], ['Transcode', 'ps-x']);
  });

  test('0.6.15：playMethod:"native"（iOS 外壳的原生播放器）按直通上报：PlayMethod=DirectPlay、用 NWeb 生成的 PlaySessionId、结束不停转码；照片库里的视频同样', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    emby.state.playback.length = 0;
    let r = await alice.req('POST', '/api/videos/item/e-2/progress', { json: { positionSec: 3, paused: false, playMethod: 'native' } });
    assert.deepEqual([r.status, r.body], [200, { recorded: true }]);
    const [start, prog] = emby.state.playback;
    assert.equal(start.body.PlayMethod, 'DirectPlay', '原生播放器直接播原文件：按直通报');
    assert.equal(prog.body.PlayMethod, 'DirectPlay');
    assert.match(prog.body.PlaySessionId, /^nweb[0-9a-f]{24}$/);
    r = await alice.req('POST', '/api/videos/item/e-2/progress', { json: { positionSec: 9, ended: true, playMethod: 'native' } });
    assert.equal(r.status, 200);
    assert.equal(emby.state.stoppedEncodings ?? 0, 0, '按直通算，不去停转码');
    r = await alice.req('POST', '/api/photos/v-root1/progress', { json: { positionSec: 2, playMethod: 'native' } });
    assert.deepEqual([r.status, r.body], [200, { recorded: true }]);
    assert.equal(emby.state.playback.at(-1).body.PlayMethod, 'DirectPlay');
  });

  test('上报失败不影响播放：Emby 报错或连不上 → 200 {recorded:false}，只记不含令牌的日志；之后恢复照常上报', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    emby.state.failPlayback = true;
    let r = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 5 } });
    assert.deepEqual([r.status, r.body], [200, { recorded: false }]);
    r = await alice.req('POST', '/api/photos/v-root1/progress', { json: { positionSec: 5, ended: true } });
    assert.deepEqual([r.status, r.body], [200, { recorded: false }]);
    const lines = nweb.logs.filter((l) => /播放上报失败/.test(l));
    assert.ok(lines.length >= 2, JSON.stringify(nweb.logs.slice(-5)));
    assert.ok(lines.every((l) => /event=(start|stop|progress) code=emby_error/.test(l) && !/m-1|v-root1|eu-alice/.test(l)), lines.join('\n'));
    emby.state.failPlayback = false;
    // 开始那次没报成，下一次进度前会再报开始
    r = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 6 } });
    assert.deepEqual(r.body, { recorded: true });
    assert.deepEqual(emby.state.playback.map((p) => p.kind), ['start', 'progress']);
    // 连不上
    emby.state.failNext = 'down';
    r = await alice.req('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 7 } });
    assert.deepEqual([r.status, r.body], [200, { recorded: false }]);
    assertNoSecrets();
  });

  test('越权：未激活库、看不到的库的条目 ID 取图/取流/看详情一律 404', async () => {
    await configured({ videos: ['lib-movies'] });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    for (const path of [
      '/api/videos/item/x-video', '/api/videos/item/x-video/image/Primary', '/api/videos/item/x-video/stream?mode=direct',
      '/api/videos/item/m-secret/image/Primary', '/api/videos/item/p-root1/stream', '/api/videos/item/h-video/hls/master.m3u8',
      '/api/videos/series/s-1',
    ]) {
      const r = await raw(alice, path);
      assert.equal(r.res.status, 404, path);
    }
    assert.equal((await raw(alice, '/api/videos/item/m-1/image/Primary')).res.status, 200);
    assert.equal((await alice.req('PUT', '/api/videos/item/x-video/fav', { json: { fav: true } })).status, 404);
    assert.equal(emby.ud('eu-alice', 'x-video').IsFavorite, false);
  });

  test('直通流：Range 原样转发（206、Content-Range），不落内存', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const r = await raw(alice, '/api/videos/item/h-video/stream', { range: 'bytes=10-19' });
    assert.equal(r.res.status, 206);
    assert.equal(r.res.headers.get('content-range'), `bytes 10-19/${VIDEO_BYTES.length}`);
    assert.equal(r.res.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual([...r.buf], [...VIDEO_BYTES.subarray(10, 20)]);
    const full = await raw(alice, '/api/videos/item/h-video/stream?mode=direct');
    assert.equal(full.res.status, 200);
    assert.equal(full.buf.length, VIDEO_BYTES.length);
    const q = emby.state.requests.filter((x) => x.path === '/Videos/h-video/stream').at(-1);
    assert.equal(q.query.Static, 'true');
    assert.equal(q.query.MediaSourceId, 'ms-h-video');
  });

  test('negotiated playback returns a usable direct URL with Range seeking', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const response = await alice.req('POST', '/api/photos/v-root1/playback', { json: {
      capabilities: { hevc: false, hevc10: false, av1: false, audio: ['aac'] }, startSec: 1.25,
    } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.playbackInfo, { mode: 'direct', reason: 'compatible' });
    assert.equal(response.body.startSec, 1.25);
    assert.equal((await raw(alice, response.body.url, { range: 'bytes=3-7' })).res.status, 206);
  });

  test('negotiated fMP4 remux proxies nested playlists, init and seekable media segments', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    // E-AC-3 copy keeps fMP4 segments (H.264 with AAC uses MPEG-TS).
    emby.state.items.get('m-1').MediaStreams[1].Codec = 'eac3';
    const prefix = '/api/videos/item/m-1';
    const response = await alice.req('POST', `${prefix}/playback`, { json: {
      capabilities: { hevc: false, hevc10: false, av1: false, audio: ['EAC3'] }, audio: 1, startSec: 123.5,
    } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.playbackInfo, { mode: 'remux', reason: 'container' });
    assert.equal((await raw(bob, response.body.url)).res.status, 404);
    const master = await raw(alice, response.body.url);
    assert.equal(master.res.status, 200);
    assert.equal(emby.state.lastPlaybackInfo.StartTimeTicks, 1235000000);
    assert.equal(emby.state.lastPlaybackInfo.DeviceProfile.TranscodingProfiles[0].Container, 'mp4');
    const upstream = emby.state.requests.find((q) => q.path === '/Videos/m-1/fmp4/master.m3u8').query;
    assert.equal(upstream.StartTimeTicks, '1235000000');
    assert.equal(upstream.AllowVideoStreamCopy, 'true');
    assert.equal(upstream.AllowAudioStreamCopy, 'true');
    // 0.6.37：不烧字幕时不带字幕序号（Emby 见到 -1 会烧字幕并整段转码）；页面能读到 Emby 实际的状态。
    assert.equal('SubtitleStreamIndex' in upstream, false);
    assert.equal('SubtitleMethod' in upstream, false);
    assert.equal(response.body.stateUrl, `${prefix}/playback/state`);
    const st = await alice.req('GET', response.body.stateUrl);
    assert.equal(st.status, 200);
    assert.deepEqual(st.body.playbackInfo, { mode: 'remux', reason: 'container' });
    assert.equal(st.body.source, 'emby');
    assert.deepEqual(st.body.video, { codec: 'h264', copied: true });
    assert.equal((await bob.req('GET', response.body.stateUrl)).body.playbackInfo, null);
    const variant = master.text.split('\n').find((l) => l.startsWith(prefix));
    assert.match(variant, /\/fmp4\/main\.m3u8\?PlaySessionId=ps-1$/);
    const main = await raw(alice, variant);
    const init = main.text.match(/URI="([^"]+)"/)[1];
    const resolve = (path) => new URL(path, `http://local.test${variant}`).pathname + new URL(path, `http://local.test${variant}`).search;
    const initResult = await raw(alice, resolve(init));
    assert.equal(initResult.res.headers.get('content-type'), 'video/mp4');
    assert.equal(initResult.text, 'FMP4:fmp4/init.mp4');
    const segment = resolve(main.text.split('\n').find((l) => l.startsWith('1.m4s')));
    const seek = await raw(alice, segment);
    assert.equal(seek.res.headers.get('content-type'), 'video/iso.segment');
    assert.equal(seek.text, 'FMP4:fmp4/1.m4s');
    await alice.req('DELETE', `${prefix}/hls`);
    assert.equal((await raw(alice, segment)).res.status, 404);
    assertNoSecrets();
  });

  test('禁用转码的 Emby 角色得到明确的 transcode_forbidden 错误', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const item = emby.state.items.get('m-1');
    const originalCodec = item.MediaStreams[0].Codec;
    const audioItem = emby.state.items.get('m-2');
    const originalAudioCodec = audioItem.MediaStreams[1].Codec;
    const policy = emby.state.users.find((user) => user.Name === 'alice').policy;
    item.MediaStreams[0].Codec = 'hevc';
    policy.EnableVideoPlaybackTranscoding = false;
    try {
      const response = await alice.req('POST', '/api/videos/item/m-1/playback', { json: {
        capabilities: { hevc: false, hevc10: false, av1: false, audio: ['aac'] },
      } });
      assert.equal(response.status, 403);
      assert.deepEqual(response.body.error, {
        code: 'transcode_forbidden', message: '这个 Emby 账号不允许转码，当前视频需要转码才能播放', part: 'video',
      });

      audioItem.MediaStreams[1].Codec = 'eac3';
      policy.EnableVideoPlaybackTranscoding = true;
      policy.EnableAudioPlaybackTranscoding = false;
      const audioResponse = await alice.req('POST', '/api/videos/item/m-2/playback', { json: {
        capabilities: { hevc: false, hevc10: false, av1: false, audio: ['aac'] },
      } });
      assert.equal(audioResponse.status, 403);
      assert.deepEqual(audioResponse.body.error, {
        code: 'transcode_forbidden', message: '这个 Emby 账号不允许转码，当前视频需要转码才能播放', part: 'audio',
      });
    } finally {
      item.MediaStreams[0].Codec = originalCodec;
      audioItem.MediaStreams[1].Codec = originalAudioCodec;
      policy.EnableVideoPlaybackTranscoding = true;
      policy.EnableAudioPlaybackTranscoding = true;
    }
  });

  test('negotiated playback burns selected PGS and keeps selected ASS external', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const item = emby.state.items.get('m-1');
    item.MediaStreams = [...item.MediaStreams, { Type: 'Subtitle', Codec: 'pgs', Index: 3 }, { Type: 'Subtitle', Codec: 'ass', Index: 4 }];
    const prefix = '/api/videos/item/m-1';
    const capabilities = { hevc: false, hevc10: false, av1: false, audio: ['aac'] };
    const negotiate = (json) => alice.req('POST', `${prefix}/playback`, { json: { capabilities, ...json } });
    const pgs = await negotiate({ subtitle: 3 });
    assert.deepEqual(pgs.body.playbackInfo, { mode: 'transcode', reason: 'subtitle-burn' });
    assert.equal(pgs.body.subtitleUrl, null);
    assert.equal((await raw(alice, pgs.body.url)).res.status, 200);
    assert.equal(emby.state.lastPlaybackInfo.SubtitleStreamIndex, 3);
    const upstream = emby.state.requests.find((q) => q.path === '/Videos/m-1/master.m3u8').query;
    assert.equal(upstream.SegmentContainer, 'ts');
    assert.equal(upstream.SubtitleMethod, 'Encode');
    assert.equal(upstream.SubtitleStreamIndex, '3');
    assert.equal(upstream.AllowVideoStreamCopy, 'false');
    assert.deepEqual((await alice.req('GET', pgs.body.stateUrl)).body.playbackInfo, { mode: 'transcode', reason: 'subtitle-burn' });
    const ass = await negotiate({ subtitle: 4 });
    assert.equal(ass.body.playbackInfo.mode, 'remux');
    assert.equal(ass.body.subtitleUrl, `${prefix}/subtitles/4?format=ass`);
    assert.equal((await raw(alice, ass.body.url)).res.status, 200);
    assert.equal(emby.state.lastPlaybackInfo.SubtitleStreamIndex, -1);
    const assUp = emby.state.requests.filter((q) => q.path === '/Videos/m-1/master.m3u8').at(-1).query;
    assert.equal('SubtitleStreamIndex' in assUp, false);
    assert.equal((await alice.req('GET', ass.body.stateUrl)).body.playbackInfo.mode, 'remux');
    assert.match((await raw(alice, ass.body.subtitleUrl)).text, /\\pos\(10,20\)/);
    assert.equal((await negotiate({ startSec: -1 })).status, 400);
    assert.equal((await negotiate({ quality: { toString: null } })).status, 400);
    assert.equal((await negotiate({ capabilities: { ...capabilities, hevc: 'true' } })).status, 400);
    assert.equal((await negotiate({ audio: 99 })).status, 400);
  });

  test('HLS：按清晰度请求 PlaybackInfo；播放列表去掉 api_key、地址改成 NWeb 的；分片经 NWeb 转发', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const auto = await nweb.app.request('/api/videos/item/m-1/stream', { headers: { cookie: alice.cookie } });
    assert.equal(auto.status, 303);
    const master = await raw(alice, '/api/videos/item/m-1/hls/master.m3u8?quality=720&audio=1');
    assert.equal(master.res.status, 200);
    assert.equal(emby.state.requests.filter((q) => q.path === '/Videos/m-1/master.m3u8').at(-1).query.MaxHeight, '720');
    assert.equal(master.res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    assert.equal(emby.state.lastPlaybackInfo.MaxStreamingBitrate, 4_000_000);
    assert.equal(emby.state.lastPlaybackInfo.AudioStreamIndex, 1);
    assert.match(master.text, /^main\.m3u8\?PlaySessionId=ps-1$/m);
    const main = await raw(alice, '/api/videos/item/m-1/hls/main.m3u8?PlaySessionId=ps-1');
    assert.ok(main.text.includes('URI="/api/videos/item/m-1/hls/hls1/main/init.mp4"'));
    assert.ok(main.text.includes('hls1/main/0.ts?PlaySessionId=ps-1'));
    assert.ok(!main.text.includes('10.0.0.1') && !main.text.includes('elsewhere'));
    const seg = await raw(alice, '/api/videos/item/m-1/hls/hls1/main/0.ts?PlaySessionId=ps-1');
    assert.equal(seg.res.status, 200);
    assert.equal(seg.text, 'TS:hls1/main/0.ts');
    assert.equal((await raw(alice, '/api/videos/item/m-1/hls/..%2F..%2Fx.ts')).res.status, 404);
    // T-037: a source already under the bitrate cap would keep its size, so the quality also caps the height.
    const masters = () => emby.state.requests.filter((q) => q.path === '/Videos/m-1/master.m3u8');
    assert.equal((await raw(alice, '/api/videos/item/m-1/hls/master.m3u8?quality=480')).res.status, 200);
    assert.equal(masters().at(-1).query.MaxHeight, '480');
    assert.equal((await raw(alice, '/api/videos/item/m-1/hls/master.m3u8?quality=orig')).res.status, 200);
    assert.equal('MaxHeight' in masters().at(-1).query, false);
    assert.equal((await raw(alice, '/api/videos/item/m-1/hls/master.m3u8?quality=8k')).res.status, 400);
    assert.ok(emby.state.requests.every((q) => !q.hasApiKey), 'NWeb 不应把 api_key 带给 Emby');
    assertNoSecrets();
  });
});

describe('合并进主干后：账户状态对媒体接口即时生效', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  test('停用用户：下一个请求起媒体接口一律 401，会话被删；Emby 绑定不受影响（重新启用后照常）', async () => {
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    assert.equal((await alice.req('GET', '/api/photos')).status, 200);
    const id = nweb.store.users.getAuth('alice').id;
    nweb.setUser(id, { rowStatus: 'ARCHIVED' });
    for (const p of ['/api/photos', '/api/media/config', '/api/videos/home', '/api/emby/binding']) {
      const r = await alice.req('GET', p);
      assert.equal(r.status, 401, p);
      assert.equal(r.body.error.code, 'unauthenticated');
    }
    assert.equal(nweb.app.store.db.prepare('SELECT count(*) AS n FROM nweb_session WHERE user_id = ?').get(id).n, 0);
    assert.ok(nweb.store.embyBindings.get(id), '绑定行保留');
    nweb.setUser(id, { rowStatus: 'NORMAL' });
    const again = await login('alice', ALICE_PW);
    assert.equal((await again.req('GET', '/api/emby/binding')).body.bound, true);
  });

  test('角色变更：降级后管理员媒体设置立即 403；升级后立即可用；未登录 401', async () => {
    const admin = await configured();
    assert.equal((await admin.req('GET', '/api/admin/media')).status, 200);
    const bossId = nweb.store.users.getAuth('boss').id;
    nweb.setUser(bossId, { role: 'USER' });
    const r = await admin.req('GET', '/api/admin/media');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'forbidden');
    // 普通用户的媒体接口照常（会话仍有效）
    assert.equal((await admin.req('GET', '/api/media/config')).status, 200);
    const alice = await login('alice', ALICE_PW);
    assert.equal((await alice.req('GET', '/api/admin/media')).status, 403);
    nweb.setUser(nweb.store.users.getAuth('alice').id, { role: 'ADMIN' });
    assert.equal((await alice.req('GET', '/api/admin/media')).status, 200);
    const anon = browser(nweb);
    for (const p of ['/api/admin/media', '/api/media/config', '/api/photos', '/api/videos/home', '/api/emby/binding']) {
      assert.equal((await anon.req('GET', p)).status, 401, p);
    }
  });

  test('「当前用户」是 NWeb 库里的 user.id：绑定行、已读行、设置的 updated_by 都记这个 id', async () => {
    await teardown();
    await setup({ readState: 'local' });
    await configured();
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const aliceId = nweb.store.users.getAuth('alice').id;
    const bossId = nweb.store.users.getAuth('boss').id;
    assert.equal(nweb.db.prepare('SELECT user_id FROM nweb_emby_binding').get().user_id, aliceId);
    assert.ok(nweb.db.prepare('SELECT updated_by FROM nweb_instance_setting').all().every((r) => r.updated_by === bossId));
    const first = (await alice.req('GET', '/api/photos')).body.items[0];
    assert.equal((await alice.req('PUT', `/api/photos/${first.id}/read`, { json: { read: true } })).status, 200);
    assert.equal(nweb.db.prepare('SELECT user_id FROM nweb_media_state').get().user_id, aliceId);
  });
});

describe('免登录只读（按库 public）', () => {
  beforeEach(() => setup());
  afterEach(teardown);
  const anon = () => browser(nweb);

  test('可见性矩阵：{已绑定, 未绑定, 匿名} × {public 库, 非 public 库}', async () => {
    await configured({ videos: ['lib-tv', 'lib-movies'], publicVideos: ['lib-tv'], publicPhotos: true });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const bob = await login('bob', BOB_PW);
    const a = anon();
    // [public 库的条目, 非 public 库的条目]
    const cases = { pub: { item: 'e-1', lib: 'lib-tv' }, priv: { item: 'm-1', lib: 'lib-movies' } };
    for (const [which, { item, lib }] of Object.entries(cases)) {
      for (const sub of ['', '/image/Primary', '/stream?mode=direct']) {
        const ra = await alice.req('GET', `/api/videos/item/${item}${sub}`);
        assert.equal(ra.status, 200, `已绑定 ${which} ${sub}`);
        const rb = await bob.req('GET', `/api/videos/item/${item}${sub}`);
        assert.equal(rb.status, 403, `未绑定 ${which} ${sub}`);
        assert.equal(rb.body.error.code, 'emby_not_bound');
        const rn = await a.req('GET', `/api/public/videos/item/${item}${sub}`);
        assert.equal(rn.status, which === 'pub' ? 200 : 404, `匿名 ${which} ${sub}`);
        if (which === 'priv') assert.equal(rn.body.error.code, 'media_not_found');
      }
      assert.equal((await alice.req('GET', `/api/videos/library/${lib}`)).status, 200);
      assert.equal((await bob.req('GET', `/api/videos/library/${lib}`)).status, 403);
      const rl = await a.req('GET', `/api/public/videos/library/${lib}`);
      assert.equal(rl.status, which === 'pub' ? 200 : 404, `匿名列库 ${which}`);
    }
    // 照片：public 时匿名能看；改成非 public 立即 404
    assert.equal((await a.req('GET', '/api/public/photos')).status, 200);
    const admin = await login('boss', ADMIN_PW);
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos', public: false } })).status, 200);
    const gone = await a.req('GET', '/api/public/photos');
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error.code, 'photos_unavailable');
    assert.equal((await alice.req('GET', '/api/photos')).status, 200); // 登录绑定的照常
    assert.equal((await bob.req('GET', '/api/photos')).status, 403);
  });

  test('匿名：没有任何写接口、收藏列表、继续观看、原图；不显示服务账号的已读/收藏/进度；不带账户信息和 GPS；不碰 Emby 的写接口', async () => {
    await configured({ publicPhotos: true, publicVideos: ['lib-tv', 'lib-movies', 'lib-mixed', 'lib-home2'] });
    const svc = emby.state.users.find((u) => u.Name === 'embyadmin');
    Object.assign(emby.ud(svc.Id, 'p-root1'), { Played: true, IsFavorite: true });
    Object.assign(emby.ud(svc.Id, 'm-1'), { PlaybackPositionTicks: 10_000_000, Played: true, IsFavorite: true, LastPlayedDate: '2026-01-01T00:00:00Z' });
    emby.state.items.get('p-root1').Latitude = 34.69;
    const mark = nweb.transcript.length; // 之后只有匿名请求
    const a = anon();
    for (const [m, p, json] of [
      ['PUT', '/api/public/photos/p-root1/read', { read: true }], ['PUT', '/api/public/photos/p-root1/fav', { fav: true }],
      ['POST', '/api/public/videos/item/m-1/progress', { positionSec: 5 }], ['PUT', '/api/public/videos/item/m-1/played', { played: true }],
      ['PUT', '/api/public/videos/item/m-1/fav', { fav: true }], ['GET', '/api/public/videos/favorites'],
      ['PUT', '/api/public/media/config', {}], ['DELETE', '/api/public/photos/p-root1'],
    ]) {
      const x = await a.req(m, p, json ? { json } : {});
      assert.equal(x.status, 404, `${m} ${p}`);
    }
    // 照片库里的视频：匿名只读库不上报，200 {recorded:false}，不碰 Emby；请求体照样校验
    const ap = await a.req('POST', '/api/public/photos/v-root1/progress', { json: { positionSec: 5 } });
    assert.deepEqual([ap.status, ap.body], [200, { recorded: false }]);
    assert.equal((await a.req('POST', '/api/public/photos/item/v-root1/progress', { json: { positionSec: 5 } })).status, 404);
    assert.equal((await a.req('POST', '/api/public/photos/v-root1/progress', { json: {} })).status, 400);
    const orig = await a.req('GET', '/api/public/photos/p-root1/image?size=original');
    assert.equal(orig.status, 400);
    assert.equal((await a.req('GET', '/api/public/photos/p-root1/image?size=preview')).status, 200);
    const grid = await a.req('GET', '/api/public/photos');
    const p = grid.body.items.find((x) => x.id === 'p-root1');
    assert.deepEqual([p.read, p.fav], [false, false]);
    assert.match(p.thumb, /^\/api\/public\/photos\/p-root1\/image\?size=thumb/);
    const d = await a.req('GET', '/api/public/photos/p-root1');
    assert.equal(d.body.original, null);
    assert.equal(d.body.camera.lat, null);
    assert.equal(d.body.camera.lon, null);
    assert.equal(d.body.camera.make, 'Apple');
    const v = await a.req('GET', '/api/public/photos/v-root1');
    assert.match(v.body.video.playback.hls, /^\/api\/public\/photos\/v-root1\/hls\//);
    const home = await a.req('GET', '/api/public/videos/home');
    assert.equal(home.body.layout, 'rows');
    assert.deepEqual(home.body.resume, []);
    const m1 = await a.req('GET', '/api/public/videos/item/m-1');
    assert.deepEqual([m1.body.played, m1.body.fav, m1.body.positionSec, m1.body.progress], [false, false, 0, null]);
    assert.match(m1.body.playback.direct, /^\/api\/public\/videos\/item\/m-1\/stream/);
    assert.ok(m1.body.media.subtitles.every((s) => s.url.startsWith('/api/public/videos/item/m-1/subtitles/')));
    assert.equal((await a.req('GET', '/api/public/videos/library/lib-movies?played=true')).status, 400);
    assert.equal((await a.req('GET', '/api/public/videos/item/m-1/subtitles/2')).status, 200);
    const text = nweb.transcript.slice(mark).join('\n');
    for (const s of ['embyadmin', 'eu-embyadmin', 'boss', '/srv/example/photo', 'srv-example-1']) assert.ok(!text.includes(s), `匿名响应里出现了 ${s}`);
    assert.ok(!emby.state.requests.some((q) => /PlayedItems|FavoriteItems|PlayingItems|\/Sessions\/Playing/.test(q.path)), '匿名请求不应写 Emby');
    assert.equal(emby.state.playback.length, 0);
    assertNoSecrets();
  });

  test('取消 public 立即不可见（越权缓存不等 10 分钟）；/api/config 的 publicMedia；/api/public/media/config 只列 public 库', async () => {
    const admin = await configured({ videos: ['lib-tv', 'lib-movies'], publicVideos: ['lib-tv', 'lib-movies'] });
    const a = anon();
    let cfg = await a.req('GET', '/api/config');
    assert.deepEqual(cfg.body.publicMedia, { photos: false, videos: true });
    let pm = await a.req('GET', '/api/public/media/config');
    assert.deepEqual(pm.body, { photos: null, videos: { libraries: [{ id: 'lib-tv', name: '剧集', type: 'tvshows' }, { id: 'lib-movies', name: '电影', type: 'movies' }] } });
    assert.equal((await a.req('GET', '/api/public/videos/item/m-1/image/Primary')).status, 200); // 进了越权缓存
    await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-tv', public: true }, { id: 'lib-movies', public: false }] } });
    assert.equal((await a.req('GET', '/api/public/videos/item/m-1/image/Primary')).status, 404);
    assert.equal((await a.req('GET', '/api/public/videos/item/m-1')).status, 404);
    pm = await a.req('GET', '/api/public/media/config');
    assert.deepEqual(pm.body.videos.libraries.map((l) => l.id), ['lib-tv']);
    await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos', public: true } });
    cfg = await a.req('GET', '/api/config');
    assert.deepEqual(cfg.body.publicMedia, { photos: true, videos: true });
    await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv'] } });
    assert.deepEqual((await a.req('GET', '/api/config')).body.publicMedia, { photos: true, videos: false });
    assert.deepEqual((await a.req('GET', '/api/public/videos/home')).body, { layout: 'rows', resume: [], latest: [] });
    await admin.req('DELETE', '/api/admin/media/emby');
    assert.deepEqual((await a.req('GET', '/api/config')).body.publicMedia, { photos: false, videos: false });
    assert.deepEqual((await a.req('GET', '/api/public/media/config')).body, { photos: null, videos: { libraries: [] } });
  });

  test('视频首页 layout：可见库只有 1 个 → single（该库一页 + 游标）；多个 → rows；继续观看仍在最前', async () => {
    const admin = await configured({ videos: ['lib-movies'], publicVideos: ['lib-movies'] });
    const alice = await bound('alice', ALICE_PW, 'alice', EMBY_ALICE_PW);
    const aliceEmby = emby.state.users.find((u) => u.Name === 'alice');
    Object.assign(emby.ud(aliceEmby.Id, 'm-2'), { PlaybackPositionTicks: 10_000_000, LastPlayedDate: '2026-01-02T00:00:00Z' });
    let h = await alice.req('GET', '/api/videos/home?limit=2');
    assert.equal(h.body.layout, 'single');
    assert.deepEqual(Object.keys(h.body).sort(), ['items', 'layout', 'library', 'nextCursor', 'order', 'parentId', 'resume', 'sort', 'total', 'view']);
    assert.equal(h.body.library.id, 'lib-movies');
    assert.deepEqual(h.body.items.map((x) => x.id), ['m-1', 'm-2']);
    assert.ok(h.body.nextCursor);
    assert.deepEqual(h.body.resume.map((x) => x.id), ['m-2']);
    const next = await alice.req('GET', `/api/videos/library/lib-movies?limit=2&cursor=${h.body.nextCursor}`);
    assert.deepEqual(next.body.items.map((x) => x.id), ['m-3']);
    const an = await anon().req('GET', '/api/public/videos/home');
    assert.equal(an.body.layout, 'single');
    assert.deepEqual(an.body.resume, []);
    assert.equal(an.body.items.length, 3);
    // bob 在 Emby 里只看得到 lib-movies：管理员激活两个库时，他看到的也只有 1 个 → single
    await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv', 'lib-movies'] } });
    h = await alice.req('GET', '/api/videos/home');
    assert.equal(h.body.layout, 'rows');
    assert.deepEqual(h.body.latest.map((l) => l.libraryId), ['lib-tv', 'lib-movies']);
    const bob = await bound('bob', BOB_PW, 'bob', EMBY_BOB_PW);
    assert.equal((await bob.req('GET', '/api/videos/home')).body.layout, 'single');
  });

  test('限速：列表/详情每来源每分钟 120 次、图片 600 次（分开计）；视频流每来源同时 4 个连接；超了 429', async () => {
    await configured({ publicPhotos: true, publicVideos: ['lib-movies'] });
    const { PUBLIC_MEDIA_API_PER_MIN, PUBLIC_MEDIA_IMAGES_PER_MIN, PUBLIC_MEDIA_STREAMS_PER_ADDR } = await import('../../src/routes/media.mjs');
    assert.deepEqual([PUBLIC_MEDIA_API_PER_MIN, PUBLIC_MEDIA_IMAGES_PER_MIN, PUBLIC_MEDIA_STREAMS_PER_ADDR], [120, 600, 4]);
    const req = (p, headers) => nweb.app.request(p, { headers });
    // 流：占满 4 个（不读正文），第 5 个 429；放掉一个后又能开
    const open = [];
    for (let i = 0; i < PUBLIC_MEDIA_STREAMS_PER_ADDR; i++) {
      const res = await req('/api/public/videos/item/m-1/stream?mode=direct');
      assert.equal(res.status, 200);
      open.push(res);
    }
    const fifth = await req('/api/public/videos/item/m-1/stream?mode=direct');
    assert.equal(fifth.status, 429);
    assert.equal((await fifth.json()).error.code, 'rate_limited');
    await open.pop().body.cancel();
    const again = await req('/api/public/videos/item/m-1/stream?mode=direct');
    assert.equal(again.status, 200);
    await again.arrayBuffer();
    for (const r of open) await r.arrayBuffer();
    // 列表/详情（含上面流以外的请求）
    let last;
    for (let i = 0; i < PUBLIC_MEDIA_API_PER_MIN; i++) last = await req('/api/public/media/config');
    assert.equal(last.status, 200);
    const over = await req('/api/public/photos');
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    // 图片另算，还能取
    const img = await req('/api/public/photos/p-root1/image?size=thumb');
    assert.equal(img.status, 200);
    await img.arrayBuffer();
    // 公开动态的限速不受影响（另一组计数）
    assert.equal((await req('/api/public/posts')).status, 200);
  });
});
