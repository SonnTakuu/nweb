// 首次启动引导、登录 / 登出 / 会话、改密码、登录限速、Bearer 桩。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login } from './helpers.mjs';
import { LOGIN_MAX_PER_USER, LOGIN_MAX_PER_ADDR, LOGIN_WINDOW_MS } from '../../src/routes/auth.mjs';

const SETUP = { username: 'Admin', displayName: '示例管理员', password: 'first-admin-pw', lang: 'zh' };

describe('首次启动引导 POST /api/setup', () => {
  let nweb;
  beforeEach(() => { nweb = makeNweb(); });
  afterEach(() => nweb.cleanup());

  test('空库：建管理员并直接登录；lang 写入；禁止自助注册是开着的；之后永久 409 setup_done', async () => {
    const b = browser(nweb);
    assert.equal((await b.req('GET', '/api/config')).body.needsSetup, true);
    const r = await b.req('POST', '/api/setup', { json: SETUP });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.user, { id: 1, username: 'Admin', displayName: '示例管理员', role: 'admin', isAdmin: true, lang: 'zh', avatarUrl: '' });
    assert.ok(b.cookie.startsWith('nweb_sid='));
    assert.equal((await b.req('GET', '/api/auth/me')).body.user.username, 'Admin');
    const row = nweb.db.prepare('SELECT * FROM user').get();
    assert.equal(row.role, 'ADMIN');
    assert.match(row.password_hash, /^\$2a\$10\$/);
    assert.equal(nweb.db.prepare(`SELECT value FROM system_setting WHERE name = 'GENERAL'`).get().value, '{"disallowUserRegistration":true}');
    assert.equal((await b.req('GET', '/api/config')).body.needsSetup, false);

    for (const body of [SETUP, { ...SETUP, username: 'other' }, {}]) {
      const again = await browser(nweb).req('POST', '/api/setup', { json: body });
      assert.equal(again.status, 409);
      assert.equal(again.body.error.code, 'setup_done');
    }
    assert.equal(nweb.store.users.count(), 1);
    // 不带 lang：用默认语言
    const n2 = makeNweb({ defaultLang: 'ja' });
    try {
      const r2 = await browser(n2).req('POST', '/api/setup', { json: { ...SETUP, lang: undefined } });
      assert.equal(r2.body.user.lang, 'ja');
    } finally { n2.cleanup(); }
  });

  test('GENERAL 里 disallowUserRegistration 被关掉的库：引导时重新打开（其他 GENERAL 字段保留）', async () => {
    nweb.store.instance.put('GENERAL', { disallowUserRegistration: false, weekStartDayOffset: 1 });
    assert.equal((await browser(nweb).req('POST', '/api/setup', { json: SETUP })).status, 201);
    assert.equal(nweb.db.prepare(`SELECT value FROM system_setting WHERE name = 'GENERAL'`).get().value, '{"disallowUserRegistration":true,"weekStartDayOffset":1}');
  });

  test('校验：用户名、显示名、密码至少 8 位、语言；不合格不建用户', async () => {
    for (const [patch, code] of [
      [{ username: '-x' }, 'bad_username'], [{ username: '' }, 'bad_username'], [{ displayName: ' ' }, 'bad_display_name'],
      [{ password: '1234567' }, 'password_too_short'], [{ password: 'x'.repeat(73) }, 'password_too_long'], [{ password: null }, 'bad_password'],
      [{ lang: 'fr' }, 'bad_lang'],
    ]) {
      const r = await browser(nweb).req('POST', '/api/setup', { json: { ...SETUP, ...patch } });
      assert.equal(r.status, 400, JSON.stringify(patch));
      assert.equal(r.body.error.code, code);
    }
    assert.equal((await browser(nweb).req('POST', '/api/setup', { json: [1] })).status, 400);
    assert.equal(nweb.store.users.count(), 0);
  });

  test('并发抢注：同时来的多个请求只有一个成功，其余 409', async () => {
    const results = await Promise.all(['a1', 'a2', 'a3', 'a4'].map((u) => browser(nweb).req('POST', '/api/setup', { json: { ...SETUP, username: u } })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
    assert.equal(nweb.store.users.count(), 1);
  });
});

describe('登录、登出、会话', () => {
  let nweb, alice;
  const PW = 'alice-password-1';
  beforeEach(async () => {
    nweb = makeNweb();
    alice = await nweb.addUser({ username: 'alice', password: PW, nickname: '爱丽丝' });
    await nweb.addUser({ username: 'old', password: 'old-password-1', disabled: true });
  });
  afterEach(() => nweb.cleanup());

  test('正确登录：返回当前用户；Cookie 属性；库里只存会话 ID 的哈希；旧路径 /login /logout 已删（0.6.3）', async () => {
    const b = browser(nweb);
    const r = await b.req('POST', '/api/auth/signin', { json: { username: 'alice', password: PW } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.user, { id: alice.id, username: 'alice', displayName: '爱丽丝', role: 'user', isAdmin: false, lang: 'en', avatarUrl: '' });
    const sc = r.setCookie.find((c) => c.startsWith('nweb_sid='));
    for (const attr of [/HttpOnly/, /SameSite=Lax/, /Secure/, /Path=\//, /Max-Age=2592000/]) assert.match(sc, attr);
    const sid = b.cookie.split('=')[1];
    const rows = nweb.db.prepare('SELECT * FROM nweb_session').all();
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id_hash, sid);
    assert.ok(!JSON.stringify(rows).includes(sid));
    // 用户名不区分大小写也能登（唯一匹配时）
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'ALICE', password: PW } })).status, 200);
    const old = browser(nweb);
    assert.equal((await old.req('POST', '/api/auth/login', { json: { username: 'alice', password: PW } })).status, 404);
    assert.equal((await old.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await b.req('POST', '/api/auth/logout')).status, 404);
    assert.equal((await b.req('POST', '/api/auth/signout')).status, 200);
    assert.equal((await b.req('GET', '/api/auth/me')).status, 401);
  });

  test('失败：用户名不存在和密码错是同一个错误码；停用账号（密码对）403；空输入 400；都不发会话', async () => {
    const b = browser(nweb);
    const wrong = await b.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'wrong-password' } });
    const unknown = await b.req('POST', '/api/auth/signin', { json: { username: 'nobody', password: 'whatever-pw' } });
    assert.deepEqual(wrong.body, { error: { code: 'bad_credentials', message: '用户名或密码不对' } });
    assert.deepEqual(unknown.body, wrong.body);
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    const archivedWrong = await b.req('POST', '/api/auth/signin', { json: { username: 'old', password: 'nope-nope' } });
    assert.equal(archivedWrong.status, 401); // 密码不对时不暴露「已停用」
    const archived = await b.req('POST', '/api/auth/signin', { json: { username: 'old', password: 'old-password-1' } });
    assert.equal(archived.status, 403);
    assert.equal(archived.body.error.code, 'login_forbidden');
    for (const body of [{ username: '', password: '' }, { username: 'alice' }, null, { username: 1, password: 2 }]) {
      assert.equal((await b.req('POST', '/api/auth/signin', { json: body })).status, 400);
    }
    assert.equal(b.cookie, '');
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_session').get().n, 0);
  });

  test('登出后会话失效（库里删掉、旧 Cookie 也不行）；伪造 Cookie 401；没登录时登出也 ok', async () => {
    const b = await login(nweb, 'alice', PW);
    const oldCookie = b.cookie;
    assert.deepEqual((await b.req('POST', '/api/auth/signout')).body, { ok: true });
    assert.equal(b.cookie, '');
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_session').get().n, 0);
    b.cookie = oldCookie;
    assert.equal((await b.req('GET', '/api/auth/me')).status, 401);
    b.cookie = 'nweb_sid=forged';
    assert.equal((await b.req('GET', '/api/posts')).status, 401);
    assert.deepEqual((await browser(nweb).req('POST', '/api/auth/signout')).body, { ok: true });
  });

  test('会话过期、用户在库里被停用或删除：立即 401，并删掉会话行', async () => {
    const b = await login(nweb, 'alice', PW);
    nweb.db.prepare('UPDATE nweb_session SET expires_at = 1').run();
    assert.equal((await b.req('GET', '/api/auth/me')).status, 401);
    const b2 = await login(nweb, 'alice', PW);
    nweb.setUser(alice.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await b2.req('GET', '/api/posts')).status, 401);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_session WHERE user_id = ? AND expires_at > 1').get(alice.id).n, 0);
    nweb.setUser(alice.id, { rowStatus: 'NORMAL' });
    const b3 = await login(nweb, 'alice', PW);
    nweb.db.prepare('DELETE FROM user WHERE id = ?').run(alice.id);
    assert.equal((await b3.req('GET', '/api/auth/me')).status, 401);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_session').get().n, 0);
  });

  test('改密码：必须验旧密码；新密码规则；成功后其他设备的会话失效、当前设备保留；旧密码不能再登', async () => {
    const phone = await login(nweb, 'alice', PW);
    const laptop = await login(nweb, 'alice', PW);
    const bad = await laptop.req('POST', '/api/auth/password', { json: { oldPassword: 'not-my-password', newPassword: 'alice-new-pass-1' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'wrong_password');
    assert.equal((await laptop.req('POST', '/api/auth/password', { json: { oldPassword: PW, newPassword: 'short' } })).body.error.code, 'password_too_short');
    assert.equal((await laptop.req('POST', '/api/auth/password', { json: { newPassword: 'alice-new-pass-1' } })).status, 400);
    assert.equal((await browser(nweb).req('POST', '/api/auth/password', { json: { oldPassword: PW, newPassword: 'alice-new-pass-1' } })).status, 401);
    const ok = await laptop.req('POST', '/api/auth/password', { json: { oldPassword: PW, newPassword: 'alice-new-pass-1' } });
    assert.deepEqual(ok.body, { ok: true });
    assert.equal((await laptop.req('GET', '/api/auth/me')).status, 200);
    assert.equal((await phone.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'alice', password: PW } })).status, 401);
    await login(nweb, 'alice', 'alice-new-pass-1');
  });

  test('迁移来的旧短密码（不足 8 位）照常能登录', async () => {
    await nweb.addUser({ username: 'legacy', password: 'abc' });
    await login(nweb, 'legacy', 'abc');
  });

  test('Bearer 令牌：第四批起启用，无效的统一 401 bad_token（不再是 token_auth_disabled）；有有效 Cookie 时以 Cookie 为准', async () => {
    const anon = browser(nweb, { headers: { authorization: 'Bearer memos_pat_xxx' } });
    for (const p of ['/api/auth/me', '/api/posts', '/api/public/posts']) {
      const r = await anon.req('GET', p);
      assert.equal(r.status, p === '/api/public/posts' ? 200 : 401, p);
      if (p !== '/api/public/posts') assert.equal(r.body.error.code, 'bad_token');
    }
    const b = await login(nweb, 'alice', PW);
    assert.equal((await b.req('GET', '/api/auth/me', { headers: { authorization: 'Bearer x' } })).status, 200);
  });
});

describe('登录失败限速', () => {
  let nweb, clock;
  const PW = 'alice-password-1';
  beforeEach(async () => {
    clock = { t: 1_800_000_000_000 };
    nweb = makeNweb({ now: () => clock.t, trustProxy: true });
    await nweb.addUser({ username: 'alice', password: PW });
    await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  });
  afterEach(() => nweb.cleanup());
  const attempt = (username, password, ip = '203.0.113.1') => browser(nweb, { headers: { 'x-forwarded-for': `10.0.0.1, ${ip}` } })
    .req('POST', '/api/auth/signin', { json: { username, password } });

  test(`同一用户名 ${LOGIN_MAX_PER_USER} 次失败后锁定到窗口结束（密码对也 429，带 Retry-After）；不区分大小写；别的用户名不受影响；窗口过去就恢复`, async () => {
    for (let i = 0; i < LOGIN_MAX_PER_USER; i++) assert.equal((await attempt(i % 2 ? 'ALICE' : 'alice', 'wrong-pw', `198.51.100.${i}`)).status, 401);
    const locked = await attempt('alice', PW, '198.51.100.99');
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, 'rate_limited');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    assert.equal((await attempt('bob', 'bob-password-1', '198.51.100.99')).status, 200);
    clock.t += LOGIN_WINDOW_MS;
    assert.equal((await attempt('alice', PW)).status, 200);
  });

  test('登录成功清掉该用户名的失败计数', async () => {
    for (let i = 0; i < LOGIN_MAX_PER_USER - 1; i++) await attempt('alice', 'wrong-pw');
    assert.equal((await attempt('alice', PW)).status, 200);
    for (let i = 0; i < LOGIN_MAX_PER_USER - 1; i++) assert.equal((await attempt('alice', 'wrong-pw')).status, 401);
    assert.equal((await attempt('alice', PW)).status, 200);
  });

  test(`同一来源 ${LOGIN_MAX_PER_ADDR} 次失败（换着用户名）后该来源被挡；别的来源不受影响`, async () => {
    for (let i = 0; i < LOGIN_MAX_PER_ADDR; i++) await attempt(`user${i}`, 'wrong-pw', '192.0.2.7');
    assert.equal((await attempt('bob', 'bob-password-1', '192.0.2.7')).status, 429);
    assert.equal((await attempt('bob', 'bob-password-1', '192.0.2.8')).status, 200);
  });

  test('改密码时旧密码错 5 次后 429', async () => {
    const b = await login(nweb, 'alice', PW);
    for (let i = 0; i < LOGIN_MAX_PER_USER; i++) {
      assert.equal((await b.req('POST', '/api/auth/password', { json: { oldPassword: 'wrong-pw', newPassword: 'whatever-new-1' } })).status, 400);
    }
    assert.equal((await b.req('POST', '/api/auth/password', { json: { oldPassword: PW, newPassword: 'whatever-new-1' } })).status, 429);
  });
});
