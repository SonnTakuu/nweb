// 第四批：个人访问令牌（pat.mjs、routes/tokens.mjs、鉴权中间件的 Bearer 分支）与 CORS。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeNweb, browser, login, post, leaves } from './helpers.mjs';
import { PAT_TOUCH_INTERVAL_MS, PAT_PER_MIN, PAT_FAIL_PER_MIN, requirementOf, satisfies } from '../../src/pat.mjs';
import { decodeProto } from '../../src/store/codec.mjs';

const PW = 'alice-password-1';
let nweb, alice, A, M, clock;
const bearer = (token, extra = {}) => browser(nweb, { headers: { authorization: `Bearer ${token}`, ...extra } });
const mk = async (b, body) => b.req('POST', '/api/tokens', { json: { name: 't', expiresInDays: null, scopes: ['read'], ...body } });

beforeEach(async () => {
  clock = { t: Date.parse('2026-11-13T00:00:00Z') };
  nweb = makeNweb({ now: () => clock.t });
  alice = await nweb.addUser({ username: 'alice', password: PW, nickname: 'Alice' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', PW);
  M = await login(nweb, 'boss', 'boss-password-1');
});
afterEach(() => nweb.cleanup());

describe('创建、列出、撤销', () => {
  test('令牌只在创建时出现一次；库里只有 SHA-256（0.26.2 的 user_setting PERSONAL_ACCESS_TOKENS 编码）；列表不含令牌', async () => {
    const r = await mk(A, { name: '快捷指令', expiresInDays: 30, scopes: ['posts:write', 'read', 'read'] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const { secret, token } = r.body;
    assert.match(secret, /^nweb_pat_[0-9A-Za-z]{40}$/);
    assert.deepEqual(token.scopes, ['read', 'posts:write']);
    assert.equal(token.name, '快捷指令');
    assert.equal(token.expiresAt, new Date(clock.t + 30 * 86400_000).toISOString().replace('.000Z', '.000Z'));
    assert.equal(token.legacy, false);
    const row = nweb.db.prepare(`SELECT value FROM user_setting WHERE user_id = ? AND key = 'PERSONAL_ACCESS_TOKENS'`).get(alice.id);
    assert.ok(!row.value.includes(secret) && !row.value.includes(secret.slice(9)));
    const raw = JSON.parse(row.value);
    assert.equal(raw.tokens[0].tokenHash, createHash('sha256').update(secret).digest('hex'));
    assert.match(raw.tokens[0].createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/); // protojson 的 Timestamp
    assert.deepEqual(Object.keys(raw.tokens[0]), ['tokenId', 'tokenHash', 'description', 'expiresAt', 'createdAt', 'nwebScopes']);
    const list = await A.req('GET', '/api/tokens');
    assert.equal(list.body.items.length, 1);
    assert.ok(!JSON.stringify(list.body).includes(secret) && !leaves(list.body).keys.includes('tokenHash'));
    assert.ok(!list.body.limits.scopes.includes('admin'));
    // 撤销立即失效
    assert.equal((await bearer(secret).req('GET', '/api/posts')).status, 200);
    assert.equal((await A.req('DELETE', `/api/tokens/${token.id}`)).status, 200);
    assert.equal((await bearer(secret).req('GET', '/api/posts')).body.error.code, 'bad_token');
    assert.equal((await A.req('DELETE', `/api/tokens/${token.id}`)).status, 404);
    // 日志里没有令牌
    assert.ok(!nweb.logs.some((l) => l.includes(secret)));
  });

  test('校验：名称、有效期只能是预设或 null、范围不认识 / 空 / admin（未开放）→ 400；每人最多 20 个', async () => {
    for (const [body, code] of [[{ name: '' }, 'bad_token_name'], [{ expiresInDays: 3 }, 'bad_expiry'], [{ scopes: [] }, 'bad_scope'], [{ scopes: ['root'] }, 'bad_scope'],
      [{ scopes: ['admin'] }, 'bad_scope'], [{ extra: 1 }, 'bad_request']]) {
      const r = await mk(A, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, code);
    }
    assert.equal((await mk(M, { scopes: ['admin'] })).body.error.code, 'bad_scope', '默认谁都不能建 admin 范围');
    for (let i = 0; i < 20; i++) assert.equal((await mk(A, { name: `t${i}` })).status, 201);
    assert.equal((await mk(A, { name: 'x' })).body.error.code, 'token_limit');
  });

  test('令牌不能管令牌、不能改密码 / 资料 / 已登录设备 / SSO 绑定 / webhook / 推送，也不建立 Cookie 会话', async () => {
    const { secret } = (await mk(A, { scopes: ['write'] })).body;
    const T = bearer(secret);
    const cases = [['GET', '/api/tokens'], ['POST', '/api/tokens'], ['POST', '/api/auth/password'], ['PATCH', '/api/auth/profile'], ['GET', '/api/auth/profile'],
      ['GET', '/api/auth/sessions'], ['GET', '/api/auth/sso/bindings'], ['GET', '/api/webhooks'], ['POST', '/api/webhooks'], ['GET', '/api/emby/binding']];
    for (const [m, p] of cases) {
      const r = await T.req(m, p, m === 'GET' ? {} : { json: {} });
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.body.error.code, 'token_not_allowed', `${m} ${p}`);
      assert.equal(r.setCookie.length, 0);
    }
    const me = await T.req('GET', '/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.id, alice.id);
    assert.equal(me.setCookie.length, 0);
  });
});

describe('范围', () => {
  test('read 只能读；posts:read 只能读动态；写接口要 write；没列出的路径默认拒绝', async () => {
    const R = bearer((await mk(A, { scopes: ['read'] })).body.secret);
    const P = bearer((await mk(A, { scopes: ['posts:read'] })).body.secret);
    const W = bearer((await mk(A, { scopes: ['posts:write'] })).body.secret);
    assert.equal((await R.req('GET', '/api/posts')).status, 200);
    assert.equal((await R.req('GET', '/api/settings')).status, 200);
    assert.equal((await R.req('PUT', '/api/settings', { json: { theme: 'dark' } })).body.error.code, 'token_scope');
    assert.equal((await post(R, 'hi')).body.error.code, 'token_scope');
    assert.equal((await P.req('GET', '/api/posts')).status, 200);
    assert.equal((await P.req('GET', '/api/photos/timeline')).body.error.code, 'token_scope');
    assert.equal((await P.req('GET', '/api/settings')).body.error.code, 'token_scope', '个人设置只认 read / write');
    const created = await post(W, '用令牌发的 #pat');
    assert.equal(created.status, 201);
    assert.equal(created.body.post.authorId, alice.id);
    assert.equal((await W.req('GET', '/api/chat/conversations?section=people')).body.error.code, 'token_scope');
    assert.equal((await W.req('GET', '/api/nothing-here')).status, 404);
    // 纯函数
    assert.deepEqual(requirementOf('GET', '/api/posts/x'), { kind: 'scope', module: 'posts', access: 'read' });
    assert.deepEqual(requirementOf('POST', '/api/sets/x'), { kind: 'scope', module: 'photos', access: 'write' });
    assert.deepEqual(requirementOf('GET', '/api/unknown'), { kind: 'deny' });
    assert.deepEqual(requirementOf('POST', '/api/admin/users/3/password'), { kind: 'deny' });
    assert.deepEqual(requirementOf('GET', '/api/admin/idps'), { kind: 'deny' });
    for (const p of ['/api/push/subscribe', '/api/tokens', '/api/webhooks/x', '/api/auth/password', '/api/emby/binding', '/api/agent/updates']) assert.deepEqual(requirementOf('POST', p), { kind: 'deny' }, p);
    assert.equal(satisfies(['videos:read'], requirementOf('GET', '/api/media/config')), true);
    assert.equal(satisfies(['chat:read'], requirementOf('GET', '/api/media/config')), false);
  });

  test('管理员接口：默认不接受令牌（管理员自己的 write 令牌也按普通用户处理）；NWEB_PAT_ADMIN_SCOPE=on 时管理员可建 admin 范围，但仍不能重置密码、不能管 SSO', async () => {
    const T = bearer((await mk(M, { scopes: ['write'] })).body.secret);
    assert.equal((await T.req('GET', '/api/admin/users')).body.error.code, 'token_scope');
    // isAdmin 为 false：删不了别人的动态
    const p = (await post(A, 'alice 的', { visibility: 'workspace' })).body.post;
    assert.equal((await T.req('DELETE', `/api/posts/${p.id}`)).status, 403);
    assert.equal((await M.req('DELETE', `/api/posts/${p.id}`)).status, 200, '会话照常');
    nweb.cleanup();
    nweb = makeNweb({ patAdminScope: true });
    await nweb.addUser({ username: 'alice', password: PW });
    const boss = await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
    const A2 = await login(nweb, 'alice', PW);
    const M2 = await login(nweb, 'boss', 'boss-password-1');
    assert.equal((await mk(A2, { scopes: ['admin'] })).body.error.code, 'bad_scope', '普通用户仍不能建');
    assert.ok((await M2.req('GET', '/api/tokens')).body.limits.scopes.includes('admin'));
    const AD = bearer((await mk(M2, { scopes: ['admin', 'read'] })).body.secret);
    assert.equal((await AD.req('GET', '/api/admin/users')).status, 200);
    assert.equal((await AD.req('POST', `/api/admin/users/${boss.id}/password`, { json: { password: 'x-password-123' } })).body.error.code, 'token_not_allowed');
    assert.equal((await AD.req('GET', '/api/admin/idps')).body.error.code, 'token_not_allowed');
    // 主人被降级后 admin 范围立即失效
    nweb.setUser(boss.id, { role: 'USER' });
    assert.equal((await AD.req('GET', '/api/admin/users')).body.error.code, 'token_scope');
  });
});

describe('过期、停用、迁移来的旧令牌、最近使用、限速', () => {
  test('过期后 401；用户停用后 401（恢复后又能用）', async () => {
    const user = alice;
    const { secret } = (await mk(A, { expiresInDays: 7 })).body;
    const T = bearer(secret);
    assert.equal((await T.req('GET', '/api/posts')).status, 200);
    nweb.setUser(user.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await T.req('GET', '/api/posts')).body.error.code, 'bad_token');
    nweb.setUser(user.id, { rowStatus: 'NORMAL' });
    assert.equal((await T.req('GET', '/api/posts')).status, 200);
    clock.t += 7 * 86400_000 + 1000;
    assert.equal((await T.req('GET', '/api/posts')).body.error.code, 'bad_token');
    assert.equal((await A.req('GET', '/api/tokens')).body.items[0].expired, true);
  });

  test('0.26.2 的 memos_pat_ 令牌按哈希兼容：能读写动态（legacy = posts:write），别的模块和管理员接口都不行', async () => {
    const old = `memos_pat_${'A1b2C3d4'.repeat(4)}`;
    const value = JSON.stringify({ tokens: [{ tokenId: '1f0e4c1a-0000-4000-8000-000000000001', tokenHash: createHash('sha256').update(old).digest('hex'),
      description: 'old script', createdAt: '2025-01-02T03:04:05.123456789Z' }] });
    nweb.db.prepare(`INSERT INTO user_setting (user_id, key, value) VALUES (?, 'PERSONAL_ACCESS_TOKENS', ?)`).run(alice.id, value);
    const T = bearer(old);
    assert.equal((await T.req('GET', '/api/posts')).status, 200);
    assert.equal((await post(T, 'from old token')).status, 201);
    assert.equal((await T.req('GET', '/api/settings')).body.error.code, 'token_scope');
    const item = (await A.req('GET', '/api/tokens')).body.items[0];
    assert.deepEqual([item.legacy, item.scopes, item.createdAt, item.name], [true, ['posts:write'], '2025-01-02T03:04:05.000Z', 'old script']);
  });

  test('最近使用时间与地址前缀：最多每 5 分钟写一次库', async () => {
    const { secret, token } = (await mk(A, {})).body;
    const T = bearer(secret, { 'x-forwarded-for': '203.0.113.9' });
    const lastUsed = () => decodeProto('PersonalAccessTokensUserSetting',
      nweb.db.prepare(`SELECT value FROM user_setting WHERE user_id = ? AND key = 'PERSONAL_ACCESS_TOKENS'`).get(alice.id).value).tokens[0].lastUsedAt;
    await T.req('GET', '/api/posts');
    const first = lastUsed();
    assert.equal(first, Math.floor(clock.t / 1000));
    clock.t += 60_000;
    await T.req('GET', '/api/posts');
    assert.equal(lastUsed(), first, '5 分钟内不再写');
    clock.t += PAT_TOUCH_INTERVAL_MS;
    await T.req('GET', '/api/posts');
    assert.equal(lastUsed(), Math.floor(clock.t / 1000));
    const it = (await A.req('GET', '/api/tokens')).body.items.find((x) => x.id === token.id);
    assert.equal(it.lastUsedAt, new Date(lastUsed() * 1000).toISOString());
  });

  test('限速：每个令牌每分钟 600 次；每个来源每分钟 20 次认证失败', async () => {
    const T = bearer((await mk(A, {})).body.secret);
    for (let i = 0; i < PAT_PER_MIN; i++) await T.req('GET', '/api/auth/me');
    const r = await T.req('GET', '/api/auth/me');
    assert.equal(r.status, 429);
    assert.ok(r.headers.get('retry-after'));
    const bad = bearer('nweb_pat_' + 'x'.repeat(40));
    for (let i = 0; i < PAT_FAIL_PER_MIN; i++) assert.equal((await bad.req('GET', '/api/posts')).status, 401);
    assert.equal((await bad.req('GET', '/api/posts')).status, 429);
    clock.t += 61_000;
    assert.equal((await bad.req('GET', '/api/posts')).status, 401);
  });
});

describe('CORS', () => {
  test('默认不开（没有 Access-Control-Allow-Origin）；列了来源才回，永远不回 Allow-Credentials；预检 204', async () => {
    const { secret } = (await mk(A, {})).body;
    let r = await bearer(secret, { origin: 'https://tools.example.com' }).req('GET', '/api/posts');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    nweb.cleanup();
    nweb = makeNweb({ corsOrigins: ['https://tools.example.com'] });
    await nweb.addUser({ username: 'alice', password: PW });
    const A2 = await login(nweb, 'alice', PW);
    const s2 = (await mk(A2, {})).body.secret;
    r = await bearer(s2, { origin: 'https://tools.example.com' }).req('GET', '/api/posts');
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://tools.example.com');
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
    r = await bearer(s2, { origin: 'https://evil.example.com' }).req('GET', '/api/posts');
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    const pre = await nweb.app.request('/api/posts', { method: 'OPTIONS', headers: { origin: 'https://tools.example.com', 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
  });
});
