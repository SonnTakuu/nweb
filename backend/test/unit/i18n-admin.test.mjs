// 多语言、服务名、公开配置、管理员用户管理（01-架构.md「字典、多语言、服务名、管理员」）。
// NWeb（真代码）在临时库上跑（直连库）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_ICONS, ICON_COLORS } from '../../src/chat/session-meta.mjs';
import { randomBytes } from 'node:crypto';
import { loadConfig, parseServiceName, ConfigError } from '../../src/config.mjs';
import { makeNweb, browser, login as loginAs } from './helpers.mjs';

const BASE_ENV = {
  NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb-dev.example', NWEB_DB_PATH: '/data/nweb.db',
  NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: randomBytes(32).toString('base64'),
};

describe('配置：服务名、默认语言、助手 agent', () => {
  test('服务名：一个名字各语言通用；分语言写法；缺的语言回退到 en，再回退到 null', () => {
    assert.equal(parseServiceName(undefined), null);
    assert.equal(parseServiceName('   '), null);
    assert.deepEqual(parseServiceName('VLOG'), { en: 'VLOG', zh: 'VLOG', ja: 'VLOG' });
    assert.deepEqual(parseServiceName('  我的 影院 '), { en: '我的 影院', zh: '我的 影院', ja: '我的 影院' });
    assert.deepEqual(parseServiceName('en:Cinema|zh:影院|ja:シアター'), { en: 'Cinema', zh: '影院', ja: 'シアター' });
    assert.deepEqual(parseServiceName(' zh : 影院 | en: Cinema '), { en: 'Cinema', zh: '影院', ja: 'Cinema' });
    assert.deepEqual(parseServiceName('en:Cinema'), { en: 'Cinema', zh: 'Cinema', ja: 'Cinema' });
    // 没写 en：其他语言回退不到 en，就是 null（前端用该语言字典里的默认名）
    assert.deepEqual(parseServiceName('zh:影院'), { en: null, zh: '影院', ja: null });
    assert.deepEqual(parseServiceName('zh:影院|ja:シアター'), { en: null, zh: '影院', ja: 'シアター' });
    // 名字里的冒号（第一个冒号之后）保留
    assert.deepEqual(parseServiceName('en:A:B|zh:甲'), { en: 'A:B', zh: '甲', ja: 'A:B' });
    // 不以「两个字母:」开头的冒号不触发分语言写法
    assert.deepEqual(parseServiceName('Cine: Club'), { en: 'Cine: Club', zh: 'Cine: Club', ja: 'Cine: Club' });
  });

  test('服务名：非法写法启动时报错，说清是哪个键，不带出值', () => {
    const bad = ['fr:Cinéma', 'en:Cinema|fr:Cinéma', 'en:Cinema|影院', 'en:|zh:影院', 'en:A|en:B', 'en:A||zh:B',
      'VLOG|影院', 'a{svc.x}', 'x'.repeat(41), 'bad\u0001name'];
    for (const v of bad) {
      assert.throws(() => loadConfig({ ...BASE_ENV, NWEB_SVC_VIDEOS: v }), (e) => e instanceof ConfigError
        && e.message.includes('NWEB_SVC_VIDEOS') && (v.length < 4 || !e.message.includes(v)), v);
    }
  });

  test('loadConfig：四个服务名、默认语言（默认 en）、助手 agent', () => {
    const c = loadConfig({
      ...BASE_ENV, NWEB_SVC_VIDEOS: 'en:Cinema|zh:影院|ja:シアター', NWEB_SVC_POSTS: 'VLOG',
      NWEB_DEFAULT_LANG: 'ja', NWEB_ASSISTANT_AGENT: 'sora',
    });
    assert.deepEqual(c.services, {
      photos: null, videos: { en: 'Cinema', zh: '影院', ja: 'シアター' }, posts: { en: 'VLOG', zh: 'VLOG', ja: 'VLOG' }, chat: null,
    });
    assert.equal(c.defaultLang, 'ja');
    assert.equal(c.assistantAgent, 'sora');
    const d = loadConfig(BASE_ENV);
    assert.equal(d.defaultLang, 'en');
    assert.equal(d.assistantAgent, null);
    assert.deepEqual(d.services, { photos: null, videos: null, posts: null, chat: null });
    assert.throws(() => loadConfig({ ...BASE_ENV, NWEB_DEFAULT_LANG: 'fr' }), /NWEB_DEFAULT_LANG/);
    assert.throws(() => loadConfig({ ...BASE_ENV, NWEB_DEFAULT_LANG: 'EN' }), /NWEB_DEFAULT_LANG/);
    assert.throws(() => loadConfig({ ...BASE_ENV, NWEB_ASSISTANT_AGENT: 'so ra' }), /NWEB_ASSISTANT_AGENT/);
  });
});

const ADMIN_PW = 'admin-password-123';
const USER_PW = 'bob-password-123';
let nweb, admin, bob, host;

beforeEach(async () => {
  nweb = makeNweb({ features: { family: true } });
  admin = await nweb.addUser({ username: 'admin', password: ADMIN_PW, role: 'admin', nickname: '管理员' });
  bob = await nweb.addUser({ username: 'bob', password: USER_PW });
  host = await nweb.addUser({ username: 'host', password: 'host-password-123' });
  nweb.setUser(host.id, { role: 'HOST' }); // 0.26 之前的管理员角色名
});

afterEach(() => nweb.cleanup());

const login = (username, password, n = nweb) => loginAs(n, username, password);
const langRow = (id, n = nweb) => n.db.prepare(`SELECT value FROM nweb_user_setting WHERE user_id = ? AND key = 'lang'`).get(id);

describe('GET /api/config', () => {
  test('不需登录；公开字段含 product（默认 null）；每个服务都有 slug，未设置的服务 names 为 null', async () => {
    const other = makeNweb({
      defaultLang: 'zh',
      services: { photos: null, videos: { en: 'Cinema', zh: '影院', ja: 'シアター' }, posts: { en: null, zh: '动态', ja: null }, chat: null },
    });
    try {
      const r = await browser(other).req('GET', '/api/config');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, {
        langs: ['en', 'zh', 'ja'],
        defaultLang: 'zh',
        services: {
          photos: { slug: 'photos', names: null },
          videos: { slug: 'cinema', names: { en: 'Cinema', zh: '影院', ja: 'シアター' } },
          posts: { slug: 'posts', names: { en: null, zh: '动态', ja: null } },
          chat: { slug: 'chat', names: null },
        },
        routing: 'path',
        workspace: { name: { en: '', zh: '', ja: '' } },
        nav: { order: ['posts', 'photos', 'videos', 'chat'] },
        // 0.6.11：视频上传 / 截取 / 拍摄 / 嵌入的开关（没连 Emby 时全关）
        video: { upload: { enabled: false }, clip: { enabled: false }, capture: { enabled: false, capsuleSec: 3 }, embed: { enabled: false } },
        push: { enabled: false, vapidPublicKey: null },
        theme: { name: 'default', glass: 15 }, // 0.6.6：管理员按项目统一设置的主题色（只存名字）；fx2：glass 液态玻璃色调浓度 0–100，新默认 15
        geo: { enabled: true, map: true },
        posts: {
          reactions: ['👍', '👎', '❤️', '🎉', '😄', '😕', '😢', '😡'], allowComments: true, allowReactions: true,
          contentLengthLimit: 8192, disallowPublicVisibility: false, enableDoubleClickEdit: false, imgProxy: true,
        },
        chat: {
          enabled: true, assistant: { icons: SESSION_ICONS, iconColors: ICON_COLORS, enabled: false, available: false, name: { en: 'Home Assistant', zh: '家庭助手', ja: 'ホームアシスタント' }, avatarUrl: '', intro: { en: '', zh: '', ja: '' }, mode: 'off' }, transcription: false, maxVoiceSec: 300, maxVoiceBytes: 8 * 1024 * 1024,
          maxUploadBytes: 30 * 1024 * 1024, voiceMimes: ['audio/mp4', 'audio/webm', 'audio/ogg'], notifyInbound: false,
          liveLocation: true, // 0.6.5：实时定位共享（实例设置 nweb.chatLiveLocation）与它的地图瓦片（位置功能关着也给）
          liveLocationMap: {
            tileProvider: 'osm', attribution: '© OpenStreetMap contributors',
            tiles: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', styles: { light: 'osm', dark: 'css-invert' }, retina: false, maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin' },
          },
        },
        publicMedia: { photos: false, videos: false },
        instance: { description: '', logoUrl: '', weekStartDayOffset: 0, disallowChangeUsername: false, disallowChangeNickname: false }, // 第三批
        auth: { idps: [], passwordAuthForUsers: true, rss: false }, // 第四批
        needsSetup: true,
        product: null,
      });
      await other.addUser({ username: 'x', password: 'x-password-1' });
      assert.equal((await browser(other).req('GET', '/api/config')).body.needsSetup, false);
    } finally {
      other.cleanup();
    }
  });

  test('不泄露其他配置（密钥、库路径、数据目录、助手 agent……）；停用的用户也算「有用户」', async () => {
    nweb.setUser(admin.id, { rowStatus: 'ARCHIVED' });
    const r = await browser(nweb).req('GET', '/api/config');
    assert.deepEqual(Object.keys(r.body).sort(), ['auth', 'chat', 'defaultLang', 'features', 'geo', 'instance', 'langs', 'nav', 'needsSetup', 'posts', 'product', 'publicMedia', 'push', 'routing', 'services', 'theme', 'video', 'workspace']);
    assert.equal(r.body.needsSetup, false);
    const text = JSON.stringify(r.body);
    for (const s of [nweb.config.secretKey.toString('base64'), nweb.config.secretKey.toString('hex'), nweb.config.dbPath, nweb.config.dataDir]) {
      assert.ok(!text.includes(s));
    }
    const ja = await nweb.app.request('/api/config', { headers: { 'accept-language': 'ja-JP' } });
    assert.deepEqual(await ja.json(), r.body);
  });
});

describe('用户设置 lang 与 /api/auth/me', () => {
  test('lang 默认取 NWEB_DEFAULT_LANG；可读写；非法值 400 且不改', async () => {
    const b = await login('bob', USER_PW);
    assert.equal((await b.req('GET', '/api/settings')).body.settings.lang, 'en');
    const me = await b.req('GET', '/api/auth/me');
    assert.deepEqual(me.body.user, { id: bob.id, username: 'bob', displayName: 'bob', role: 'user', isAdmin: false, lang: 'en', avatarUrl: '' });

    const put = await b.req('PUT', '/api/settings', { json: { lang: 'ja' } });
    assert.equal(put.status, 200);
    assert.equal((await b.req('GET', '/api/auth/me')).body.user.lang, 'ja');
    for (const bad of ['fr', 'JA', '', null, 1, ['en']]) {
      const r = await b.req('PUT', '/api/settings', { json: { lang: bad } });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.body.error.code, 'bad_setting');
    }
    assert.equal((await b.req('GET', '/api/settings')).body.settings.lang, 'ja');

    const zh = makeNweb({ defaultLang: 'zh' });
    try {
      await zh.addUser({ username: 'bob', password: USER_PW });
      const b2 = await login('bob', USER_PW, zh);
      assert.equal((await b2.req('GET', '/api/settings')).body.settings.lang, 'zh');
    } finally {
      zh.cleanup();
    }
  });

  test('isAdmin：库里的 ADMIN 和 HOST 是管理员，USER 不是', async () => {
    assert.equal((await (await login('admin', ADMIN_PW)).req('GET', '/api/auth/me')).body.user.isAdmin, true);
    assert.equal((await (await login('host', 'host-password-123')).req('GET', '/api/auth/me')).body.user.isAdmin, true);
    assert.equal((await (await login('bob', USER_PW)).req('GET', '/api/auth/me')).body.user.isAdmin, false);
  });
});

describe('管理员接口', () => {
  test('未登录 401；非管理员 403，什么都没改', async () => {
    const calls = [
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'x1', displayName: 'X', password: 'pw-x-12345', lang: 'en' } }],
      ['PATCH', `/api/admin/users/${bob.id}`, { json: { displayName: '改名' } }],
      ['POST', `/api/admin/users/${admin.id}/password`, { json: { password: 'hijacked-pw-1' } }],
    ];
    const anon = browser(nweb);
    for (const [m, p, o] of calls) assert.equal((await anon.req(m, p, o)).status, 401, `${m} ${p}`);
    const b = await login('bob', USER_PW);
    for (const [m, p, o] of calls) {
      const r = await b.req(m, p, o);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.body.error.code, 'forbidden');
    }
    assert.equal(nweb.store.users.count(), 3);
    assert.equal(nweb.store.users.getById(bob.id).displayName, 'bob');
    await login('admin', ADMIN_PW); // 管理员密码没被改
  });

  test('列出用户：包括停用的；id、用户名、显示名、角色、是否停用、lang', async () => {
    const a = await login('admin', ADMIN_PW);
    nweb.setUser(bob.id, { rowStatus: 'ARCHIVED' });
    nweb.db.prepare(`INSERT INTO nweb_user_setting (user_id, key, value, updated_ts) VALUES (?, 'lang', '"ja"', 0)`).run(bob.id);
    const r = await a.req('GET', '/api/admin/users');
    assert.equal(r.status, 200);
    assert.equal(r.body.nextCursor, null);
    const byName = Object.fromEntries(r.body.items.map((u) => [u.username, u]));
    assert.deepEqual(byName.admin, { id: admin.id, username: 'admin', displayName: '管理员', role: 'admin', disabled: false, lang: 'en', animal: null, birthday: null });
    assert.deepEqual(byName.bob, { id: bob.id, username: 'bob', displayName: 'bob', role: 'user', disabled: true, lang: 'ja', animal: null, birthday: null });
    assert.equal(byName.host.role, 'admin');
  });

  test('建用户：直写 user 表（bcrypt $2a$10$），lang 同一事务写入；新用户能登录；管理员角色', async () => {
    const a = await login('admin', ADMIN_PW);
    const pw = 'carol-new-password-9';
    const r = await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'carol', displayName: ' 卡罗尔 ', password: pw, lang: 'zh' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const row = nweb.db.prepare(`SELECT * FROM user WHERE username = 'carol'`).get();
    assert.deepEqual(r.body.user, { id: row.id, username: 'carol', displayName: '卡罗尔', role: 'user', disabled: false, lang: 'zh', animal: 'animal.bear', birthday: null });
    assert.equal(row.role, 'USER');
    assert.equal(row.nickname, '卡罗尔');
    assert.equal(row.row_status, 'NORMAL');
    assert.match(row.password_hash, /^\$2a\$10\$[./A-Za-z0-9]{53}$/);
    assert.equal(JSON.parse(langRow(row.id).value), 'zh');
    assert.ok(!nweb.transcript.join('\n').includes(pw));
    const c = await login('carol', pw);
    assert.equal((await c.req('GET', '/api/auth/me')).body.user.lang, 'zh');

    const adm = await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'dave', displayName: 'Dave', password: 'dave-pw-1234', role: 'admin', lang: 'ja' } });
    assert.equal(adm.status, 201);
    assert.equal(adm.body.user.role, 'admin');
    assert.equal(nweb.db.prepare(`SELECT role FROM user WHERE username = 'dave'`).get().role, 'ADMIN');
  });

  test('建用户：没选语言用 NWEB_DEFAULT_LANG；用户名查重不区分大小写 409；非法输入 400 且不建', async () => {
    const other = makeNweb({ defaultLang: 'ja' });
    try {
      await other.addUser({ username: 'admin', password: ADMIN_PW, role: 'admin' });
      await other.addUser({ username: 'bob', password: USER_PW });
      const a = await login('admin', ADMIN_PW, other);
      const r = await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'erin', displayName: 'Erin', password: 'erin-pw-1234' } });
      assert.equal(r.status, 201);
      assert.equal(r.body.user.lang, 'ja');
      for (const name of ['Bob', 'BOB', 'erin', 'ERIN']) {
        const dup = await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: name, displayName: 'B', password: 'x-pw-12345' } });
        assert.equal(dup.status, 409, name);
        assert.equal(dup.body.error.code, 'username_taken');
      }
      const n = other.store.users.count();
      const good = { username: 'frank', displayName: 'Frank', password: 'frank-pw-123', lang: 'en' };
      for (const [patch, code] of [
        [{ username: '-bad-' }, 'bad_username'], [{ username: 'a'.repeat(33) }, 'bad_username'], [{ username: 'a b' }, 'bad_username'],
        [{ displayName: '  ' }, 'bad_display_name'], [{ displayName: undefined }, 'bad_display_name'], [{ displayName: 'x'.repeat(65) }, 'bad_display_name'],
        [{ password: '' }, 'bad_password'], [{ password: 123 }, 'bad_password'], [{ password: 'short7!' }, 'password_too_short'],
        [{ password: '密'.repeat(25) }, 'password_too_long'],
        [{ role: 'root' }, 'bad_role'], [{ role: 'ADMIN' }, 'bad_role'], [{ lang: 'fr' }, 'bad_lang'],
      ]) {
        const res = await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', ...good, ...patch } });
        assert.equal(res.status, 400, JSON.stringify(patch));
        assert.equal(res.body.error.code, code, JSON.stringify(patch));
      }
      assert.equal((await a.req('POST', '/api/admin/users', { json: [1] })).status, 400);
      assert.equal(other.store.users.count(), n);
    } finally {
      other.cleanup();
    }
  });

  test('改用户：显示名、lang、角色；停用/启用（ARCHIVED）后不能登录、已有会话立即失效；一个不对就都不改', async () => {
    const a = await login('admin', ADMIN_PW);
    const b = await login('bob', USER_PW);
    const r = await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { displayName: '鲍勃', lang: 'ja' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.user, { id: bob.id, username: 'bob', displayName: '鲍勃', role: 'user', disabled: false, lang: 'ja', animal: null, birthday: null });

    const off = await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { disabled: true } });
    assert.equal(off.body.user.disabled, true);
    assert.equal(nweb.db.prepare('SELECT row_status FROM user WHERE id = ?').get(bob.id).row_status, 'ARCHIVED');
    assert.equal((await b.req('GET', '/api/auth/me')).status, 401); // 已有会话立即失效
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_session WHERE user_id = ?').get(bob.id).n, 0);
    const blocked = await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'bob', password: USER_PW } });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'login_forbidden');
    const on = await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { disabled: false } });
    assert.equal(on.body.user.disabled, false);
    await login('bob', USER_PW);

    // 升为管理员 → 立即能用管理员接口；降回去 → 立即 403
    const b2 = await login('bob', USER_PW);
    assert.equal((await b2.req('GET', '/api/admin/users')).status, 403);
    assert.equal((await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { role: 'admin' } })).body.user.role, 'admin');
    assert.equal((await b2.req('GET', '/api/admin/users')).status, 200);
    assert.equal((await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { role: 'user' } })).body.user.role, 'user');
    assert.equal((await b2.req('GET', '/api/admin/users')).status, 403);
    assert.equal((await b2.req('GET', '/api/auth/me')).body.user.isAdmin, false);

    for (const [body, status] of [[{}, 400], [{ username: 'x' }, 400], [{ disabled: 'yes' }, 400], [{ lang: 'fr' }, 400], [{ displayName: '' }, 400],
      [{ displayName: 'ok', lang: 'fr' }, 400], [{ role: 'root' }, 400], [{ displayName: 'ok', role: 'x' }, 400]]) {
      assert.equal((await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: body })).status, status, JSON.stringify(body));
    }
    assert.equal(nweb.store.users.getById(bob.id).displayName, '鲍勃');
    assert.equal((await a.req('PATCH', '/api/admin/users/999', { json: { lang: 'en' } })).status, 404);
    assert.equal((await a.req('PATCH', '/api/admin/users/abc', { json: { lang: 'en' } })).status, 404);
    assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM nweb_user_setting WHERE user_id = 999`).get().n, 0);
  });

  test('不能停用自己；不能把最后一个启用的管理员降级或停用；有别的管理员时可以', async () => {
    const a = await login('admin', ADMIN_PW);
    const self = await a.req('PATCH', `/api/admin/users/${admin.id}`, { json: { disabled: true } });
    assert.equal(self.status, 400);
    assert.equal(self.body.error.code, 'cannot_disable_self');
    // host 也是管理员：先停用 host，admin 就成了最后一个
    assert.equal((await a.req('PATCH', `/api/admin/users/${host.id}`, { json: { disabled: true } })).status, 200);
    const demote = await a.req('PATCH', `/api/admin/users/${admin.id}`, { json: { role: 'user' } });
    assert.equal(demote.status, 400);
    assert.equal(demote.body.error.code, 'last_admin');
    assert.equal(nweb.store.users.getById(admin.id).role, 'admin');
    // 把 bob 升为管理员后，admin 可以降级自己；之后 bob 是最后一个，不能被降级或停用
    await a.req('PATCH', `/api/admin/users/${bob.id}`, { json: { role: 'admin' } });
    assert.equal((await a.req('PATCH', `/api/admin/users/${admin.id}`, { json: { role: 'user' } })).status, 200);
    assert.equal((await a.req('GET', '/api/admin/users')).status, 403); // 立即失去管理员权限
    const b = await login('bob', USER_PW);
    assert.equal((await b.req('PATCH', `/api/admin/users/${bob.id}`, { json: { role: 'user' } })).body.error.code, 'last_admin');
    assert.equal((await b.req('PATCH', `/api/admin/users/${bob.id}`, { json: { disabled: true } })).body.error.code, 'cannot_disable_self');
  });

  test('管理员重置密码：不需旧密码；新密码规则；被重置的人所有会话失效；旧密码不能再用', async () => {
    const a = await login('admin', ADMIN_PW);
    const b = await login('bob', USER_PW);
    assert.equal((await a.req('POST', `/api/admin/users/${bob.id}/password`, { json: { password: 'short' } })).body.error.code, 'password_too_short');
    assert.equal((await a.req('POST', '/api/admin/users/999/password', { json: { password: 'whatever-123' } })).status, 404);
    const r = await a.req('POST', `/api/admin/users/${bob.id}/password`, { json: { password: 'bob-new-pass-1' } });
    assert.deepEqual(r.body, { ok: true });
    assert.equal((await b.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'bob', password: USER_PW } })).status, 401);
    await login('bob', 'bob-new-pass-1');
    // 给自己重置：保留当前这台设备
    const r2 = await a.req('POST', `/api/admin/users/${admin.id}/password`, { json: { password: 'admin-new-pass-1' } });
    assert.equal(r2.status, 200);
    assert.equal((await a.req('GET', '/api/auth/me')).status, 200);
  });

  test('没有删除用户的接口（§4.1-13）', async () => {
    const a = await login('admin', ADMIN_PW);
    assert.equal((await a.req('DELETE', `/api/admin/users/${bob.id}`)).status, 404);
    assert.ok(nweb.store.users.getById(bob.id));
  });

  test('密码不出现在任何日志输出里（抓 console）', async () => {
    const captured = [];
    const names = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
    const saved = Object.fromEntries(names.map((n) => [n, console[n]]));
    const loud = makeNweb({ log: (...args) => console.log(...args) });
    const pw = 'very-secret-new-user-pw-42';
    try {
      await loud.addUser({ username: 'admin', password: ADMIN_PW, role: 'admin' });
      for (const n of names) console[n] = (...args) => captured.push(args.map(String).join(' '));
      const a = browser(loud);
      await a.req('POST', '/api/auth/signin', { json: { username: 'admin', password: 'wrong-admin-pw-77' } });
      await a.req('POST', '/api/auth/signin', { json: { username: 'admin', password: ADMIN_PW } });
      await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'gina', displayName: 'Gina', password: pw, lang: 'ja' } });
      await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'gina', displayName: 'Gina', password: pw, lang: 'ja' } }); // 409
      await a.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: '-x-', displayName: 'X', password: pw } }); // 400
      await a.req('GET', '/api/admin/users');
      const g = browser(loud);
      await g.req('POST', '/api/auth/signin', { json: { username: 'gina', password: pw } });
      await g.req('GET', '/api/auth/me');
      await g.req('POST', '/api/auth/password', { json: { oldPassword: pw, newPassword: `${pw}-2` } });
    } finally {
      for (const n of names) console[n] = saved[n];
      loud.cleanup();
    }
    assert.ok(captured.length >= 9, `应当抓到访问日志，实际 ${captured.length} 行`);
    const all = captured.join('\n');
    for (const s of [pw, `${pw}-2`, ADMIN_PW, 'wrong-admin-pw-77', ...loud.secrets]) assert.ok(!all.includes(s), '控制台输出里出现了密码或会话 ID');
    for (const line of captured) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['method', 'ms', 'path', 'status', 'time', 'userId']);
    const responses = loud.transcript.join('\n');
    for (const s of [pw, `${pw}-2`, ADMIN_PW]) assert.ok(!responses.includes(s), '响应里出现了密码');
    assert.ok(!responses.includes('$2a$'), '响应里出现了密码哈希');
  });
});

describe('服务路径名（slug）', () => {
  const slugsOf = (env) => loadConfig({ ...BASE_ENV, ...env }).slugs;
  test('由英文名生成：小写、非字母数字换成 -、去首尾 -；纯中文或没设退回默认；最长 32 位', () => {
    assert.deepEqual({ ...slugsOf({}) }, { photos: 'photos', videos: 'videos', posts: 'posts', chat: 'chat' });
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: 'en:Cinema|zh:影院|ja:シアター' }).videos, 'cinema');
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: 'VLOG' }).videos, 'vlog');
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: '  My  Home   Movies ' }).videos, 'my-home-movies');
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: 'Kids & Cats!! (2025)' }).videos, 'kids-cats-2025');
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: '-_Café Ünïcode_-' }).videos, 'caf-n-code');
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: '影院' }).videos, 'videos'); // 单名写法：纯中文
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: 'zh:影院|ja:シアター' }).videos, 'videos'); // 没写 en
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: '🎬🎬' }).videos, 'videos');
    const long = slugsOf({ NWEB_SVC_VIDEOS: 'a'.repeat(31) + ' b' + 'c'.repeat(5) }).videos;
    assert.ok(long.length <= 32 && !long.endsWith('-'), long);
  });

  test('显式指定 NWEB_SVC_<ID>_SLUG；非法值拒绝启动并指明键', () => {
    assert.equal(slugsOf({ NWEB_SVC_VIDEOS: 'Cinema', NWEB_SVC_VIDEOS_SLUG: 'movies-2' }).videos, 'movies-2');
    assert.equal(slugsOf({ NWEB_SVC_CHAT_SLUG: 'talk' }).chat, 'talk');
    for (const bad of ['Cinema', 'a b', 'a/b', 'x'.repeat(33), '影院', 'a_b', 'a.b']) {
      assert.throws(() => slugsOf({ NWEB_SVC_VIDEOS_SLUG: bad }), (e) => e instanceof ConfigError && e.message.includes('NWEB_SVC_VIDEOS_SLUG'), bad);
    }
  });

  test('互相冲突、撞保留字时拒绝启动，并指明是哪个键；不带出其他环境变量的值', () => {
    assert.throws(() => slugsOf({ NWEB_SVC_VIDEOS: 'Media Box', NWEB_SVC_PHOTOS: 'media-box' }),
      (e) => e instanceof ConfigError && e.message.includes('NWEB_SVC_PHOTOS') && e.message.includes('NWEB_SVC_VIDEOS') && !e.message.includes(BASE_ENV.NWEB_SECRET_KEY));
    assert.throws(() => slugsOf({ NWEB_SVC_POSTS: 'Chat' }), (e) => e instanceof ConfigError && /NWEB_SVC_POSTS/.test(e.message) && /NWEB_SVC_CHAT/.test(e.message));
    assert.throws(() => slugsOf({ NWEB_SVC_VIDEOS_SLUG: 'photos' }), (e) => /NWEB_SVC_VIDEOS_SLUG/.test(e.message));
    for (const r of ['api', 'settings', 'setup', 'login', 'public', 'admin', 'assets', 'static']) {
      assert.throws(() => slugsOf({ NWEB_SVC_CHAT: r }), (e) => e instanceof ConfigError && e.message.includes('NWEB_SVC_CHAT') && e.message.includes('保留字'), r);
      assert.throws(() => slugsOf({ NWEB_SVC_CHAT_SLUG: r }), (e) => e.message.includes('NWEB_SVC_CHAT_SLUG'), r);
    }
  });
});
