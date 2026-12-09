// 家庭中心（login-hub）：TYDD 当 OpenID 提供方（src/oidc-provider.mjs ← digitaq-core oidc）＋跨 App 接口（connect v1）。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login } from './helpers.mjs';
import { createOidcClient } from '#digitaq-core/oidc/client.mjs';
import { createConnectClient } from '#digitaq-core/connect/index.mjs';

const CB = 'https://sora.test/api/auth/sso/callback';
let nweb, alice;
beforeEach(async () => {
  nweb = makeNweb({ oidcProvider: { enabled: true, brand: 'TYDD', clients: [{ clientId: 'sora', name: 'Sora', redirectUris: [CB], secret: 'sora-secret-for-tests-0001', firstParty: true }] } });
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1', nickname: 'Alice' });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1', nickname: 'Bob' });
  await nweb.addUser({ username: 'gone', password: 'gone-password-1', disabled: true });
});
afterEach(() => nweb.cleanup());
const fetchImpl = (url, init = {}) => { const u = new URL(url); return nweb.app.request(u.pathname + u.search, { ...init, signal: undefined }); };
const client = () => createOidcClient({ issuer: 'https://nweb.test', clientId: 'sora', clientSecret: 'sora-secret-for-tests-0001', redirectUri: CB, scopes: ['openid', 'profile', 'offline_access', 'family:read', 'notes:read', 'notes:write'], fetchImpl });

async function signInVia(b, c) {
  const s = await c.start();
  const u = new URL(s.url);
  let r = await b.req('GET', u.pathname + u.search);
  if (r.status === 200) {
    const html = r.bytes.toString();
    assert.match(html, /class="lgg"/);
    const f = Object.fromEntries([...html.matchAll(/name="(rid|csrf)" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    r = await b.req('POST', '/oauth/login', { form: new URLSearchParams({ ...f, username: 'alice', password: 'alice-password-1' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 303);
    r = await b.req('GET', r.headers.get('location'));
  }
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location'));
  return c.callback({ state: back.searchParams.get('state'), cookieState: s.state, code: back.searchParams.get('code') });
}

test('发现文档、登录页登录后带码回跳；已登录的会话直接回跳；登录页登录同时是 TYDD 的会话', async () => {
  const d = await nweb.app.request('/.well-known/openid-configuration');
  assert.equal((await d.json()).issuer, 'https://nweb.test');
  const b = browser(nweb);
  const r = await signInVia(b, client());
  assert.equal(r.claims.sub, String(alice.id));
  assert.equal(r.claims.name, 'Alice');
  assert.equal((await b.req('GET', '/api/auth/me')).body.user.username, 'alice');
  const r2 = await signInVia(b, client());
  assert.equal(r2.claims.sub, String(alice.id));
  // 已用密码登录 TYDD 的浏览器也直接回跳
  const a = await login(nweb, 'alice', 'alice-password-1');
  assert.equal((await signInVia(a, client())).claims.sub, String(alice.id));
});

test('访问令牌当 Bearer：notes 范围能读写动态、不能碰管理与令牌接口；跨 App 家人名单与家族日历', async () => {
  const r = await signInVia(browser(nweb), client());
  const bearer = { authorization: `Bearer ${r.tokens.accessToken}` };
  const p = await nweb.app.request('/api/posts', { method: 'POST', headers: bearer, body: (() => { const f = new FormData(); f.set('content', '今天的日报 #日报'); f.set('visibility', 'workspace'); return f; })() });
  assert.equal(p.status, 201, await p.clone().text());
  assert.equal((await nweb.app.request('/api/posts', { headers: bearer })).status, 200);
  assert.equal((await nweb.app.request('/api/tokens', { headers: bearer })).status, 403);
  assert.equal((await nweb.app.request('/api/admin/users', { headers: bearer })).status, 403);
  const cc = createConnectClient({ tyddUrl: 'https://nweb.test', tokenFor: async () => r.tokens.accessToken, fetchImpl });
  const fam = await cc.family(1);
  assert.deepEqual(fam.map((m) => m.username), ['alice', 'bob']);
  const B = await login(nweb, 'bob', 'bob-password-1');
  const add = await B.req('POST', '/api/connect/v1/calendar', { json: { title: '家长会', start: '2026-12-03T18:00:00+09:00', end: '2026-12-03T19:00:00+09:00', visibility: 'family' } });
  assert.equal(add.status, 201);
  await B.req('POST', '/api/connect/v1/calendar', { json: { title: '体检', start: '2026-12-04', end: '2026-12-05', allDay: true, visibility: 'busy' } });
  const ev = await cc.calendar(1, { from: '2026-12-01T00:00:00Z', to: '2026-12-10T00:00:00Z' });
  assert.deepEqual(ev.map((e) => e.title), ['家长会', '有安排']);
  // 没带令牌 → 401；改坏的令牌 → 401
  assert.equal((await nweb.app.request('/api/connect/v1/family')).status, 401);
  assert.equal((await nweb.app.request('/api/posts', { headers: { authorization: `Bearer ${r.tokens.accessToken.slice(0, -4)}AAAA` } })).status, 401);
});

test('没开 NWEB_OIDC_PROVIDER 时这些路径都不存在', async () => {
  const off = makeNweb();
  try {
    assert.notEqual((await off.app.request('/.well-known/openid-configuration')).headers.get('content-type')?.includes('json'), true);
    assert.equal((await off.app.request('/api/connect/v1/family')).status, 404);
  } finally { off.cleanup(); }
});
