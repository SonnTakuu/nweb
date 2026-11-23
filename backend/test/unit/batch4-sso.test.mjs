// 第四批：SSO（sso.mjs、jwt.mjs、routes/sso.mjs、store/idps.mjs）。
// 用一个进程内的假身份提供方（发现、授权、令牌、用户信息、JWKS 五个端点；校验 client 密钥、redirect_uri、PKCE，一次性授权码，
// RS256 签 id_token）跑通完整流程和各失败分支。出站请求经注入的假连接送到假 IdP，绝不出网。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, sign as cryptoSign, randomBytes } from 'node:crypto';
import { makeNweb, browser, login, leaves } from './helpers.mjs';
import { fakeIdp } from './idp-double.mjs';
import { verifyJws, checkIdTokenClaims, JwtError } from '../../src/jwt.mjs';
import { decodeProto } from '../../src/store/codec.mjs';
import { open as openSecret } from '../../src/secret-box.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const S256 = (v) => b64u(createHash('sha256').update(v).digest());

let nweb, idp, alice, admin, A, M, idpId;
const PW = 'alice-password-1';
const cookieOf = (res, name) => res.headers.getSetCookie().map((s) => s.split(';')[0]).find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;

function makeEnv() {
  idp = fakeIdp();
  const dns = new Map([[idp.host, idp.address], ['lan-idp.example.com', '192.168.5.5']]);
  nweb = makeNweb({ outboundOpts: {
    resolve: async (h) => { const a = dns.get(h); if (!a) throw new Error('nx'); return [{ address: a, family: 4 }]; },
    connect: async (o) => {
      if (o.host !== idp.host && o.host !== 'lan-idp.example.com') throw new Error('unexpected host');
      const r = idp.handle({ method: o.method, path: o.path, headers: o.headers, body: o.body });
      return { status: r.status, headers: r.headers ?? {}, body: (async function* () { yield Buffer.from(r.body); })(), destroy() {} };
    },
  } });
}

const idpBody = (extra = {}) => ({ title: '家里的 Authentik', clientId: idp.clientId, clientSecret: idp.clientSecret, issuer: idp.issuer, scopes: ['openid', 'profile', 'email'],
  fieldMapping: { identifier: 'sub', displayName: 'name', email: 'email' }, verifyIdToken: true, ...extra });

// 走一遍登录：→ { res（回调的响应）, location, sid }
async function ssoLogin(sub, { cookie: extraCookie = '', stateCookie, error, id = idpId } = {}) {
  const start = await nweb.app.request(`/api/auth/sso/${id}/start`);
  assert.equal(start.status, 302, await start.clone().text());
  const state = stateCookie === undefined ? cookieOf(start, 'nweb_sso') : stateCookie;
  const cb = idp.authorize(start.headers.get('location'), sub, { error });
  const cookie = [state ? `nweb_sso=${state}` : '', extraCookie].filter(Boolean).join('; ');
  const res = await nweb.app.request(cb, { headers: cookie ? { cookie } : {} });
  return { res, location: res.headers.get('location'), sid: cookieOf(res, 'nweb_sid'), start, cb };
}

beforeEach(async () => {
  makeEnv();
  alice = await nweb.addUser({ username: 'alice', password: PW, nickname: 'Alice' });
  admin = await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', PW);
  M = await login(nweb, 'boss', 'boss-password-1');
  const r = await M.req('POST', '/api/admin/idps', { json: idpBody() });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  idpId = r.body.idp.id;
  idp.users.set('sub-alice-001', { name: 'Alice at IdP', email: 'alice@example.com', preferred_username: 'alice' });
  idp.users.set('sub-mallory-666', { name: 'boss', email: 'boss@example.com', preferred_username: 'boss' });
});
afterEach(() => nweb.cleanup());

describe('配置（管理员）', () => {
  test('填 issuer 自动发现端点；clientSecret 只写不回显、加密存在 idp.config（0.26.2 的 OAuth2Config 编码）；公开列表没有任何密钥', async () => {
    const v = (await M.req('GET', `/api/admin/idps/${idpId}`)).body.idp;
    assert.deepEqual([v.authUrl, v.tokenUrl, v.userInfoUrl, v.jwksUrl, v.issuer], [`${idp.issuer}/authorize`, `${idp.issuer}/token`, `${idp.issuer}/userinfo`, `${idp.issuer}/jwks`, idp.issuer]);
    assert.equal(v.hasClientSecret, true);
    assert.equal(v.redirectUri, 'https://nweb.test/api/auth/sso/callback');
    assert.deepEqual(v.warnings, []);
    const all = JSON.stringify((await M.req('GET', '/api/admin/idps')).body);
    assert.ok(!all.includes(idp.clientSecret));
    const row = nweb.db.prepare('SELECT name, type, identifier_filter, config FROM idp WHERE id = ?').get(idpId);
    assert.equal(row.type, 'OAUTH2');
    const cfg = JSON.parse(row.config);
    assert.deepEqual(Object.keys(cfg), ['clientId', 'clientSecret', 'authUrl', 'tokenUrl', 'userInfoUrl', 'scopes', 'fieldMapping', 'nweb']);
    assert.ok(cfg.clientSecret.startsWith('nweb:v1.') && !row.config.includes(idp.clientSecret));
    assert.equal(openSecret(nweb.config.secretKey, cfg.clientSecret, `idp:${idpId}:clientSecret`), idp.clientSecret);
    const pub = await browser(nweb).req('GET', '/api/auth/idps');
    assert.deepEqual(pub.body, { items: [{ id: idpId, title: '家里的 Authentik' }] });
    assert.deepEqual((await browser(nweb).req('GET', '/api/config')).body.auth.idps, [{ id: idpId, title: '家里的 Authentik' }]);
    // 普通用户、令牌都不能管
    assert.equal((await A.req('GET', '/api/admin/idps')).status, 403);
    // 不带 clientSecret 的修改不动密钥；identifier 不是 sub 时给警告
    const p = await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { fieldMapping: { identifier: 'email' } } });
    assert.deepEqual(p.body.idp.warnings, ['identifier_not_sub']);
    assert.equal(openSecret(nweb.config.secretKey, JSON.parse(nweb.db.prepare('SELECT config FROM idp WHERE id = ?').get(idpId).config).clientSecret, `idp:${idpId}:clientSecret`), idp.clientSecret);
    assert.ok(!nweb.logs.some((l) => l.includes(idp.clientSecret)));
  });

  test('0.26.2 的明文旧配置照常能登录；下次保存时转成密文', async () => {
    const legacy = JSON.stringify({ clientId: idp.clientId, clientSecret: idp.clientSecret, authUrl: `${idp.issuer}/authorize`, tokenUrl: `${idp.issuer}/token`,
      userInfoUrl: `${idp.issuer}/userinfo`, scopes: ['profile'], fieldMapping: { identifier: 'sub', displayName: 'name' } });
    const id = Number(nweb.db.prepare(`INSERT INTO idp (name, type, identifier_filter, config) VALUES ('旧的', 'OAUTH2', '', ?)`).run(legacy).lastInsertRowid);
    assert.deepEqual((await M.req('GET', `/api/admin/idps/${id}`)).body.idp.warnings, ['secret_not_encrypted']);
    await M.req('PUT', `/api/admin/idps/${id}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    const r = await ssoLogin('sub-alice-001', { id });
    assert.equal(r.location, '/login/#sso=ok');
    await M.req('PATCH', `/api/admin/idps/${id}`, { json: { title: '旧的（改名）' } });
    const cfg = decodeProto('OAuth2Config', nweb.db.prepare('SELECT config FROM idp WHERE id = ?').get(id).config);
    assert.ok(cfg.clientSecret.startsWith('nweb:v1.'));
  });

  test('校验：必填项、地址协议、scopes、identifierFilter 正则、verifyIdToken 的前提；发现文档 issuer 不一致拒绝；测试连通只测可达', async () => {
    for (const [extra, field] of [[{ clientId: '' }, 'clientId'], [{ authUrl: 'javascript:alert(1)', issuer: '' }, 'authUrl'], [{ scopes: ['a b'] }, 'scopes'],
      [{ identifierFilter: '(' }, 'identifierFilter'], [{ verifyIdToken: true, issuer: '', authUrl: `${idp.issuer}/a`, tokenUrl: `${idp.issuer}/t`, userInfoUrl: `${idp.issuer}/u` }, 'verify'],
      [{ nope: 1 }, 'unknown'], [{ fieldMapping: { identifier: 'a b' } }, 'fieldMapping'], [{ type: 'saml' }, 'type'], [{ type: 'OAUTH2' }, 'type case'], [{ type: null }, 'type null']]) {
      const r = await M.req('POST', '/api/admin/idps', { json: idpBody(extra) });
      assert.equal(r.status, 400, field);
      assert.equal(r.body.error.code, 'bad_idp');
    }
    // type（0.6.3）：schema 里有，接口也收；只能是 oauth2，可以不带；GET 回来的形状原样 PATCH 回去也行
    const schema = (await M.req('GET', '/api/admin/idps/schema')).body.fields;
    assert.deepEqual(schema.find((x) => x.key === 'type').options.map((o) => o.value), ['oauth2']);
    const typed = await M.req('POST', '/api/admin/idps', { json: idpBody({ type: 'oauth2', title: '带 type' }) });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    assert.equal(typed.body.idp.type, 'oauth2');
    assert.equal((await M.req('PATCH', `/api/admin/idps/${typed.body.idp.id}`, { json: { type: 'oauth2', title: '改名' } })).body.idp.title, '改名');
    assert.equal((await M.req('PATCH', `/api/admin/idps/${typed.body.idp.id}`, { json: { type: 'oidc' } })).body.error.code, 'bad_idp');
    assert.equal(nweb.db.prepare('SELECT type FROM idp WHERE id = ?').get(Number(typed.body.idp.id)).type, 'OAUTH2');
    await M.req('DELETE', `/api/admin/idps/${typed.body.idp.id}`);
    idp.opts.discoveryIssuer = 'https://evil.example.com';
    const d = await M.req('POST', '/api/admin/idps/discover', { json: { issuer: idp.issuer } });
    assert.deepEqual([d.status, d.body.error.code, d.body.error.reason], [502, 'idp_discovery_failed', 'issuer_mismatch']);
    delete idp.opts.discoveryIssuer;
    const t = await M.req('POST', `/api/admin/idps/${idpId}/test`);
    assert.equal(t.body.ok, true);
    assert.deepEqual(t.body.checks.map((x) => x.endpoint), ['discovery', 'authUrl', 'tokenUrl', 'userInfoUrl', 'jwksUrl']);
    assert.ok(!idp.log.some((x) => x.body.includes('client_secret')), '测试不带密钥、不走登录');
  });

  test('IdP 在内网：默认拒绝；打开 ssoAllowPrivateNetwork 后可以（和 webhook 的开关分开）', async () => {
    const lan = idpBody({ issuer: '', authUrl: 'https://lan-idp.example.com/authorize', tokenUrl: 'https://lan-idp.example.com/token', userInfoUrl: 'https://lan-idp.example.com/userinfo', verifyIdToken: false, scopes: ['profile'] });
    const id = (await M.req('POST', '/api/admin/idps', { json: lan })).body.idp.id;
    await M.req('PUT', `/api/admin/idps/${id}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    let t = await M.req('POST', `/api/admin/idps/${id}/test`);
    assert.deepEqual(t.body.checks.map((x) => x.reason), ['dns_private', 'dns_private', 'dns_private']);
    assert.equal((await ssoLogin('sub-alice-001', { id })).location, '/login/#sso=error&code=sso_exchange_failed');
    await M.req('PUT', '/api/admin/instance/nweb', { json: { webhookAllowPrivateNetwork: true } });
    assert.equal((await M.req('POST', `/api/admin/idps/${id}/test`)).body.ok, false, 'webhook 的开关不管 SSO');
    await M.req('PUT', '/api/admin/instance/nweb', { json: { ssoAllowPrivateNetwork: true } });
    t = await M.req('POST', `/api/admin/idps/${id}/test`);
    assert.equal(t.body.ok, true);
  });
});

describe('登录流程', () => {
  test('完整流程：state + PKCE(S256) + nonce，id_token 验签；管理员预先绑定的用户登进去，建立 NWeb 自己的会话', async () => {
    assert.equal((await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } })).status, 200);
    const r = await ssoLogin('sub-alice-001');
    assert.equal(r.res.status, 302);
    assert.equal(r.location, '/login/#sso=ok');
    const u = new URL(r.start.headers.get('location'));
    assert.deepEqual([u.searchParams.get('response_type'), u.searchParams.get('client_id'), u.searchParams.get('code_challenge_method'), u.searchParams.get('scope')],
      ['code', idp.clientId, 'S256', 'openid profile email']);
    assert.ok(u.searchParams.get('nonce') && u.searchParams.get('state').length >= 43);
    assert.equal(u.searchParams.get('redirect_uri'), 'https://nweb.test/api/auth/sso/callback');
    const sc = r.start.headers.getSetCookie().find((s) => s.startsWith('nweb_sso='));
    assert.match(sc, /HttpOnly/i);
    assert.match(sc, /Path=\/api\/auth\/sso/);
    assert.match(sc, /SameSite=Lax/i);
    assert.ok(r.sid);
    const b = browser(nweb);
    b.cookie = `nweb_sid=${r.sid}`;
    assert.equal((await b.req('GET', '/api/auth/me')).body.user.id, alice.id);
    // 换令牌时带了 code_verifier 和 client 密钥（请求体里，同 0.26.2）
    const tokenReq = idp.log.find((x) => x.path === '/token');
    assert.ok(tokenReq.body.includes('code_verifier=') && tokenReq.body.includes('client_secret='));
    // 日志里没有授权码、令牌、用户信息
    const code = new URL(r.cb, 'https://x').searchParams.get('code');
    assert.ok(!nweb.logs.some((l) => l.includes(code) || l.includes('alice@example.com') || l.includes('sub-alice-001')));
    // 最近登录时间
    assert.ok((await M.req('GET', `/api/admin/idps/${idpId}/bindings`)).body.items[0].lastLoginAt);
  });

  test('未绑定 → sso_not_bound（绝不按用户名 / 邮箱自动对应或建号）；用户停用 → sso_user_disabled', async () => {
    const before = nweb.store.users.count();
    // IdP 那边这个人自称 boss（用户名、显示名都是 boss），但 sub 没绑定 → 不能登进 boss
    let r = await ssoLogin('sub-mallory-666');
    assert.equal(r.location, '/login/#sso=error&code=sso_not_bound');
    assert.equal(r.sid, null);
    assert.equal(nweb.store.users.count(), before, '没有自动建号');
    await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    nweb.setUser(alice.id, { rowStatus: 'ARCHIVED' });
    r = await ssoLogin('sub-alice-001');
    assert.equal(r.location, '/login/#sso=error&code=sso_user_disabled');
    assert.equal(r.sid, null);
  });

  test('state：没有 Cookie / Cookie 不一致 / 用过一次 → sso_state_invalid；IdP 报错 / 用户取消', async () => {
    await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    assert.equal((await ssoLogin('sub-alice-001', { stateCookie: null })).location, '/login/#sso=error&code=sso_state_invalid');
    assert.equal((await ssoLogin('sub-alice-001', { stateCookie: 'x'.repeat(43) })).location, '/login/#sso=error&code=sso_state_invalid');
    const ok = await ssoLogin('sub-alice-001');
    assert.equal(ok.location, '/login/#sso=ok');
    const state = new URL(ok.cb, 'https://x').searchParams.get('state');
    const replay = await nweb.app.request(ok.cb, { headers: { cookie: `nweb_sso=${state}` } });
    assert.equal(replay.headers.get('location'), '/login/#sso=error&code=sso_state_invalid');
    assert.equal((await ssoLogin('sub-alice-001', { error: 'access_denied' })).location, '/login/#sso=error&code=sso_cancelled');
    assert.equal((await ssoLogin('sub-alice-001', { error: 'server_error' })).location, '/login/#sso=error&code=sso_idp_error');
  });

  test('PKCE 对不上 → 换令牌失败；id_token 签名错 / nonce 错 / sub 和 userinfo 不一致 → sso_id_token_invalid；userinfo 失败；identifierFilter 拒绝', async () => {
    await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    // PKCE：改掉授权码登记的 challenge，模拟攻击者拿着截获的 code 但没有 verifier
    const start = await nweb.app.request(`/api/auth/sso/${idpId}/start`);
    const cb = idp.authorize(start.headers.get('location'), 'sub-alice-001');
    for (const v of idp.codes.values()) v.challenge = S256('attacker-verifier');
    const r0 = await nweb.app.request(cb, { headers: { cookie: `nweb_sso=${cookieOf(start, 'nweb_sso')}` } });
    assert.equal(r0.headers.get('location'), '/login/#sso=error&code=sso_exchange_failed');
    idp.opts.badSig = true;
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_id_token_invalid');
    idp.opts = { wrongNonce: true };
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_id_token_invalid');
    idp.opts = { idSub: 'someone-else' };
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_id_token_invalid');
    idp.opts = { userinfoStatus: 500 };
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_userinfo_failed');
    idp.opts = {};
    await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { identifierFilter: '^sub-bob-' } });
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_identifier_rejected');
    // 停用的提供方：start 404、不出现在列表里
    await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { enabled: false, identifierFilter: '' } });
    assert.equal((await nweb.app.request(`/api/auth/sso/${idpId}/start`)).status, 404);
    assert.deepEqual((await browser(nweb).req('GET', '/api/auth/idps')).body.items, []);
  });

  test('用户自己绑定（密码登录后）：回调时必须还是发起时的那个会话；已被别人绑定的主体拒绝；解绑', async () => {
    const r = await A.req('POST', `/api/auth/sso/${idpId}/bind`);
    assert.equal(r.status, 200);
    const state = cookieOf({ headers: { getSetCookie: () => r.setCookie } }, 'nweb_sso');
    const cb = idp.authorize(r.body.url, 'sub-alice-001');
    // 换了会话（别的浏览器 / 已退出）→ sso_session_changed
    const other = await login(nweb, 'alice', PW);
    let res = await nweb.app.request(cb, { headers: { cookie: `nweb_sso=${state}; ${other.cookie}` } });
    assert.equal(res.headers.get('location'), '/settings/#sso=error&code=sso_session_changed');
    // 同一个会话 → 绑定成功
    const r2 = await A.req('POST', `/api/auth/sso/${idpId}/bind`);
    const st2 = cookieOf({ headers: { getSetCookie: () => r2.setCookie } }, 'nweb_sso');
    res = await nweb.app.request(idp.authorize(r2.body.url, 'sub-alice-001'), { headers: { cookie: `nweb_sso=${st2}; ${A.cookie}` } });
    assert.equal(res.headers.get('location'), '/settings/#sso=bound');
    const mine = (await A.req('GET', '/api/auth/sso/bindings')).body.items;
    assert.deepEqual(mine.map((x) => [x.idpId, x.subjectHint]), [[idpId, 'sub-…']]);
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=ok');
    // boss 想绑 alice 已经绑过的主体 → sso_subject_taken
    const r3 = await M.req('POST', `/api/auth/sso/${idpId}/bind`);
    const st3 = cookieOf({ headers: { getSetCookie: () => r3.setCookie } }, 'nweb_sso');
    res = await nweb.app.request(idp.authorize(r3.body.url, 'sub-alice-001'), { headers: { cookie: `nweb_sso=${st3}; ${M.cookie}` } });
    assert.equal(res.headers.get('location'), '/settings/#sso=error&code=sso_subject_taken');
    assert.equal((await A.req('DELETE', `/api/auth/sso/bindings/${idpId}`)).status, 200);
    assert.equal((await ssoLogin('sub-alice-001')).location, '/login/#sso=error&code=sso_not_bound');
  });
});

describe('禁止密码登录（disallowPasswordAuth）', () => {
  test('没有可用的提供方 / 没有管理员绑定 → 拒绝打开；打开后普通用户密码登录 403、管理员照常；提供方都停用后自动失效', async () => {
    await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { enabled: false } });
    let r = await M.req('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: true } });
    assert.deepEqual([r.status, r.body.error.code, r.body.error.reason], [409, 'cannot_disallow_password_auth', 'no_idp']);
    await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { enabled: true } });
    r = await M.req('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: true } });
    assert.deepEqual([r.status, r.body.error.reason], [409, 'no_sso_admin']);
    await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${admin.id}`, { json: { subject: 'sub-boss-1' } });
    r = await M.req('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: true } });
    assert.equal(r.status, 200);
    const bad = await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'alice', password: PW } });
    assert.deepEqual([bad.status, bad.body.error.code], [403, 'password_auth_disabled']);
    const wrong = await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'wrong-password' } });
    assert.equal(wrong.body.error.code, 'bad_credentials', '密码不对时不暴露这一点');
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'boss-password-1' } })).status, 200);
    assert.equal((await browser(nweb).req('GET', '/api/config')).body.auth.passwordAuthForUsers, false);
    // 普通用户不能解绑最后一个登录方式
    await M.req('PUT', `/api/admin/idps/${idpId}/bindings/${alice.id}`, { json: { subject: 'sub-alice-001' } });
    assert.equal((await A.req('DELETE', `/api/auth/sso/bindings/${idpId}`)).body.error.code, 'sso_last_binding');
    // 提供方停用 → 自动失效（不把人锁在外面）
    await M.req('PATCH', `/api/admin/idps/${idpId}`, { json: { enabled: false } });
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'alice', password: PW } })).status, 200);
  });
});

describe('jwt.mjs', () => {
  test('只收非对称算法；kid 选钥匙；声明检查（iss / aud / azp / exp / nonce / sub）', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e1' };
    const mkTok = (header, payload) => {
      const h = b64u(JSON.stringify(header));
      const p = b64u(JSON.stringify(payload));
      return `${h}.${p}.${b64u(cryptoSign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }))}`;
    };
    const now = 1_800_000_000;
    const claims = { iss: 'https://i', aud: 'c', sub: 's', exp: now + 60, iat: now, nonce: 'n' };
    const t = mkTok({ alg: 'ES256', kid: 'e1' }, claims);
    assert.deepEqual(verifyJws(t, { keys: [jwk] }), claims);
    const reason = (fn) => { try { fn(); return 'ok'; } catch (e) { assert.ok(e instanceof JwtError); return e.reason; } };
    assert.equal(reason(() => verifyJws(mkTok({ alg: 'none' }, claims), { keys: [jwk] })), 'alg');
    assert.equal(reason(() => verifyJws(mkTok({ alg: 'HS256', kid: 'e1' }, claims), { keys: [jwk] })), 'alg');
    assert.equal(reason(() => verifyJws(mkTok({ alg: 'ES256', kid: 'other' }, claims), { keys: [jwk] })), 'no_key');
    assert.equal(reason(() => verifyJws(`${t.slice(0, -4)}AAAA`, { keys: [jwk] })), 'signature');
    assert.equal(reason(() => verifyJws('a.b', { keys: [jwk] })), 'format');
    const chk = (p, o = {}) => reason(() => checkIdTokenClaims({ ...claims, ...p }, { issuer: 'https://i', clientId: 'c', nonce: 'n', nowSec: now, ...o }));
    assert.equal(chk({}), 'ok');
    assert.equal(chk({ iss: 'https://x' }), 'iss');
    assert.equal(chk({ aud: 'd' }), 'aud');
    assert.equal(chk({ aud: ['c', 'd'] }), 'azp');
    assert.equal(chk({ aud: ['c', 'd'], azp: 'c' }), 'ok');
    assert.equal(chk({ exp: now - 500 }), 'exp');
    assert.equal(chk({ nonce: 'x' }), 'nonce');
    assert.equal(chk({ sub: '' }), 'sub');
    assert.ok(!leaves({}).keys.length);
  });
});
