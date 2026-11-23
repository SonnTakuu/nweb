import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadBrandedConfig } from '../../src/brand.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { encrypt, decrypt } from '../../src/crypto.mjs';

const KEY_B64 = randomBytes(32).toString('base64');
const full = {
  NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb-dev.example', NWEB_DB_PATH: '/data/nweb.db',
  NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: KEY_B64,
};

test('配置齐全时正常解析，https 时 Cookie 加 Secure', () => {
  const c = loadConfig(full);
  assert.equal(c.port, 18080);
  assert.equal(c.cookieSecure, true);
  assert.equal(c.dataDir, '/data/files');
  assert.equal(c.dbPath, '/data/nweb.db');
  assert.equal(c.trustProxy, false);
  assert.equal('memosUrl' in c, false); // 不再有 Memos 地址
  assert.equal(loadConfig({ ...full, NWEB_TRUST_PROXY: 'on' }).trustProxy, true);
  assert.throws(() => loadConfig({ ...full, NWEB_TRUST_PROXY: 'yes' }), /NWEB_TRUST_PROXY/);
  assert.equal(c.secretKey.length, 32);
  assert.equal(c.postVisibility, 'workspace'); // 没设就是 workspace
  assert.deepEqual(c.nav.order, ['posts', 'photos', 'videos', 'chat']); // 没设保持原有顺序
  assert.deepEqual(loadConfig({ ...full, NWEB_NAV_ORDER: ' photos, videos, posts, chat ' }).nav.order,
    ['photos', 'videos', 'posts', 'chat']);
  assert.equal(loadConfig({ ...full, NWEB_POST_VISIBILITY: 'private' }).postVisibility, 'private');
  assert.throws(() => loadConfig({ ...full, NWEB_POST_VISIBILITY: 'family' }), ConfigError);
  for (const value of ['posts,photos,videos', 'posts,photos,videos,chat,extra', 'posts,photos,chat,chat', 'POSTS,photos,videos,chat']) {
    assert.throws(() => loadConfig({ ...full, NWEB_NAV_ORDER: value }), (error) => error instanceof ConfigError && /NWEB_NAV_ORDER/.test(error.message));
  }
  assert.equal(loadConfig({ ...full, NWEB_PUBLIC_ORIGIN: 'http://localhost:18080' }).cookieSecure, false);
});

test('缺键时用中文说明缺哪个键，不带出任何值', () => {
  for (const key of Object.keys(full)) {
    const env = { ...full };
    delete env[key];
    assert.throws(() => loadConfig(env), (e) => e instanceof ConfigError && e.message.includes(key) && /缺少/.test(e.message));
  }
  const bad = 'not-a-valid-key-but-secret-looking';
  assert.throws(() => loadConfig({ ...full, NWEB_SECRET_KEY: bad }), (e) => !e.message.includes(bad));
  assert.throws(() => loadConfig({ ...full, NWEB_ALLOW_DELETE: 'on' }), ConfigError);
  assert.throws(() => loadConfig({ ...full, NWEB_POST_VISIBILITY: 'PROTECTED' }), /NWEB_POST_VISIBILITY/);
});

test('AES-256-GCM 往返；密文被改、aad 不对、密钥不对都解不开', () => {
  const key = randomBytes(32);
  const ct = encrypt(key, 'memos_pat_abc', '7');
  assert.equal(decrypt(key, ct, '7'), 'memos_pat_abc');
  assert.ok(!ct.includes('memos_pat_abc'));
  assert.notEqual(encrypt(key, 'memos_pat_abc', '7'), ct); // iv 随机
  assert.throws(() => decrypt(key, ct, '8'));
  assert.throws(() => decrypt(randomBytes(32), ct, '7'));
  const parts = ct.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => decrypt(key, parts.join('.'), '7'));
});

test('.env.example 列全了 config.mjs 读的每个键；示例值（补上密钥后）能通过启动校验；新增的三个可选键', async () => {
  const { readFileSync } = await import('node:fs');
  const root = new URL('../../', import.meta.url);
  const example = readFileSync(new URL('.env.example', root), 'utf8');
  const listed = new Set([...example.matchAll(/^(NWEB_[A-Z0-9_]+)=/gm)].map((m) => m[1]));
  // 0.4.0：除 config.mjs 外，loadConfig 调用的各模块解析器（定位、聊天、外部图片代理）读的键也要列全
  const used = new Set();
  for (const file of ['src/config.mjs', 'src/geo/config.mjs', 'src/chat/config.mjs', 'src/img-proxy.mjs']) {
    const src = readFileSync(new URL(file, root), 'utf8');
    for (const m of [...src.matchAll(/'(NWEB_[A-Z0-9_]+)'/g), ...src.matchAll(/env\.(NWEB_[A-Z0-9_]+)/g)]) used.add(m[1]);
  }
  for (const svc of ['PHOTOS', 'VIDEOS', 'POSTS', 'CHAT']) used.add(`NWEB_SVC_${svc}_SLUG`);
  for (const k of used) assert.ok(listed.has(k), `.env.example 缺 ${k}`);
  // 0.6.3 删掉的旧写法：代码不读、.env.example 不提
  for (const k of ['NWEB_GEOAPIFY_KEY', 'NWEB_GEOAPIFY_DAILY_LIMIT', 'NWEB_STT_BRIDGE']) {
    assert.ok(!used.has(k), `代码还在读旧写法 ${k}`);
    assert.ok(!new RegExp(`\\b${k}\\b`).test(example), `.env.example 还提到旧写法 ${k}`);
  }
  for (const k of ['NWEB_GEO_PROVIDER', 'NWEB_GEO_CONTACT', 'NWEB_IMG_PROXY', 'NWEB_AGENT_TOKEN', 'NWEB_NOTIFY_TOKEN']) assert.ok(listed.has(k), k);
  // 密钥都标了【密钥】
  for (const k of ['NWEB_SECRET_KEY', 'NWEB_VAPID_PRIVATE', 'NWEB_GEO_GEOAPIFY_KEY', 'NWEB_AGENT_TOKEN', 'NWEB_ASSISTANT_TOKEN', 'NWEB_NOTIFY_TOKEN', 'NWEB_STT_TOKEN', 'NWEB_TTS_TOKEN']) {
    const lines = example.split('\n');
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    assert.ok(i > 0 && /【密钥】/.test(lines.slice(Math.max(0, i - 2), i).join('\n')), `${k} 上面要标【密钥】`);
    assert.equal(lines[i], `${k}=`, `${k} 的示例值必须是空的`);
  }
  const env = Object.fromEntries([...example.matchAll(/^(NWEB_[A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
  // 原样照抄示例（只补密钥）就能启动：推送三个键都空 = 关闭
  const c = loadBrandedConfig({ ...env, NWEB_SECRET_KEY: KEY_B64 });
  assert.equal(c.push.enabled, false);
  assert.equal(c.trustProxy, false);
  assert.equal(c.webDir, '/app/web');
  assert.equal(c.slugs.videos, 'videos');
  assert.equal(loadBrandedConfig({ ...env, NWEB_SECRET_KEY: KEY_B64, NWEB_SVC_VIDEOS: 'en:Cinema|zh:影院' }).slugs.videos, 'cinema');
  assert.deepEqual({ ...c.media }, { embyUrlDefault: 'http://media.example.test:8096', immichUrlDefault: null, readState: 'emby' });
  assert.deepEqual([c.geo.provider, c.geo.fallback, c.geo.cache, c.geo.dailyCreditCap, c.imgProxy.enabled], ['osm', 'off', 'db', 2400, true]);
  // 默认值
  const d = loadConfig(full);
  assert.match(d.webDir, /\/web$/);
  assert.ok(d.webDir.startsWith('/'));
  assert.deepEqual({ ...d.media }, { embyUrlDefault: null, immichUrlDefault: null, readState: 'emby' });
});
