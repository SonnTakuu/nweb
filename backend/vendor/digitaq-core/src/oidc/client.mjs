// OpenID 登录方（Relying Party）：Sora、Digitaq Dev 的「用 TYDD 登录」。思路同 NWEB 的 sso.mjs（标准授权码、state 绑 Cookie、
// PKCE S256、nonce、验 id_token），改成标准 OIDC 发现＋只认一个提供方（家庭中心），并多了刷新令牌（给跨 App 接口用）。
//
// createOidcClient({ issuer, clientId, clientSecret, redirectUri, scopes, fetchImpl }) →
//   start({ mode, userId }) → { url, state }              302 去的授权地址；state 放进 HttpOnly Cookie（STATE_COOKIE）
//   callback({ state, cookieState, code, error, iss }) → { mode, userId, claims, tokens }
//   refresh(refreshToken) → tokens；revoke(token)；logoutUrl({ idToken, postLogoutRedirectUri })
//   verifyAccessToken(raw, { scope }) → payload       资源方（Dev）验 TYDD 发的访问令牌（JWKS 缓存 10 分钟）
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { verifyJwt, checkClaims, decodeJwt, JwtError } from './jwt.mjs';

export const STATE_COOKIE = 'dq_oidc';
export const FLOW_TTL_MS = 10 * 60 * 1000;
const CACHE_MS = 10 * 60 * 1000;
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256b64u = (s) => b64u(createHash('sha256').update(s).digest());

export class OidcLoginError extends Error {
  constructor(code, mode = 'login') { super(code); this.code = code; this.mode = mode; }
}

export function createOidcClient({ issuer, clientId, clientSecret = null, redirectUri, scopes = ['openid', 'profile', 'offline_access'], fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 10_000 }) {
  const iss = String(issuer || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(iss)) throw new Error('TYDD 地址（issuer）要是 http(s) 地址');
  const flows = new Map();
  let disco = null, jwksCache = null;
  const sec = () => Math.floor(now() / 1000);

  async function getJson(url, init = {}) {
    let res;
    try { res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), ...init, headers: { accept: 'application/json', ...(init.headers || {}) } }); }
    catch { throw new OidcLoginError('sso_idp_unreachable'); }
    const json = await res.json().catch(() => null);
    return { ok: res.ok && json && typeof json === 'object', status: res.status, json };
  }
  async function discovery() {
    if (disco && now() - disco.at < CACHE_MS) return disco.doc;
    const r = await getJson(`${iss}/.well-known/openid-configuration`);
    if (!r.ok || r.json.issuer !== iss) throw new OidcLoginError('sso_discovery_failed');
    disco = { at: now(), doc: r.json };
    return r.json;
  }
  async function jwks(force = false) {
    if (!force && jwksCache && now() - jwksCache.at < CACHE_MS) return jwksCache.keys;
    const r = await getJson((await discovery()).jwks_uri);
    if (!r.ok || !Array.isArray(r.json.keys)) throw new OidcLoginError('sso_id_token_invalid');
    jwksCache = { at: now(), keys: r.json };
    return r.json;
  }
  // 签名不对时先刷新一次公钥（提供方换了钥匙）。
  async function verifyWithJwks(raw) {
    try { return verifyJwt(raw, await jwks()); }
    catch (e) { if (e instanceof JwtError && (e.reason === 'kid' || e.reason === 'signature')) return verifyJwt(raw, await jwks(true)); throw e; }
  }
  const clientAuth = () => (clientSecret ? { authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64') } : {});
  async function tokenCall(form) {
    if (!clientSecret) form.set('client_id', clientId);
    const r = await getJson((await discovery()).token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...clientAuth() }, body: form.toString() });
    if (!r.ok || typeof r.json.access_token !== 'string') return { ok: false, error: r.json?.error || `status_${r.status}` };
    return { ok: true, tokens: { accessToken: r.json.access_token, refreshToken: r.json.refresh_token ?? null, idToken: r.json.id_token ?? null, expiresAt: sec() + (Number(r.json.expires_in) || 600), scope: r.json.scope ?? '' } };
  }

  function prune() { const t = now(); for (const [k, f] of flows) if (t - f.at > FLOW_TTL_MS) flows.delete(k); while (flows.size > 1000) flows.delete(flows.keys().next().value); }

  // mode：login（登录）| link（已登录的人把账号连到 TYDD）；prompt：'none' 时静默（已在 TYDD 登录就不出页面）。
  async function start({ mode = 'login', userId = null, prompt = null, returnTo = '/' } = {}) {
    prune();
    const d = await discovery();
    const state = b64u(randomBytes(32)), verifier = b64u(randomBytes(32)), nonce = b64u(randomBytes(16));
    flows.set(sha256b64u(state), { verifier, nonce, mode, userId, at: now(), returnTo });
    const u = new URL(d.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: scopes.join(' '), state, nonce, code_challenge: sha256b64u(verifier), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
    if (prompt) u.searchParams.set('prompt', prompt);
    return { url: u.href, state };
  }

  async function callback({ state, cookieState, code, error, iss: issParam }) {
    if (typeof state !== 'string' || !state || state.length > 200 || typeof cookieState !== 'string' || cookieState.length !== state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(cookieState))) throw new OidcLoginError('sso_state_invalid');
    const k = sha256b64u(state);
    const flow = flows.get(k);
    flows.delete(k);
    if (!flow || now() - flow.at > FLOW_TTL_MS) throw new OidcLoginError('sso_state_invalid');
    const fail = (c) => new OidcLoginError(c, flow.mode);
    if (error) throw fail(error === 'access_denied' ? 'sso_cancelled' : error === 'login_required' || error === 'consent_required' ? 'sso_login_required' : 'sso_idp_error');
    if (issParam && issParam !== iss) throw fail('sso_idp_error'); // RFC 9207
    if (typeof code !== 'string' || !code || code.length > 4096) throw fail('sso_idp_error');
    const t = await tokenCall(new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: flow.verifier }));
    if (!t.ok || !t.tokens.idToken) throw fail('sso_exchange_failed');
    let claims;
    try { claims = checkClaims((await verifyWithJwks(t.tokens.idToken)).payload, { issuer: iss, audience: clientId, nonce: flow.nonce, nowSec: sec() }); }
    catch (e) { if (e instanceof JwtError || e instanceof OidcLoginError) throw fail('sso_id_token_invalid'); throw e; }
    return { mode: flow.mode, userId: flow.userId, returnTo: flow.returnTo, claims, tokens: t.tokens };
  }

  async function refresh(refreshToken) {
    const t = await tokenCall(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }));
    return t.ok ? t.tokens : null;
  }
  async function revoke(token) {
    const d = await discovery();
    if (!d.revocation_endpoint) return;
    const form = new URLSearchParams({ token });
    if (!clientSecret) form.set('client_id', clientId);
    try { await fetchImpl(d.revocation_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...clientAuth() }, body: form.toString(), signal: AbortSignal.timeout(timeoutMs) }); } catch { /* 尽力 */ }
  }
  async function logoutUrl({ idToken = null, postLogoutRedirectUri = null, everywhere = false } = {}) {
    const d = await discovery();
    if (!d.end_session_endpoint) return null;
    const u = new URL(d.end_session_endpoint);
    u.searchParams.set('client_id', clientId);
    if (idToken) u.searchParams.set('id_token_hint', idToken);
    if (postLogoutRedirectUri) u.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    if (everywhere) u.searchParams.set('everywhere', '1');
    return u.href;
  }
  // 资源方：验 TYDD 发的访问令牌（任何登记过的客户端拿到的都算，只看签名、iss、有效期和范围）。
  async function verifyAccessToken(raw, { scope } = {}) {
    let payload;
    try {
      const { header, payload: p } = await verifyWithJwks(raw);
      if (header.typ !== 'at+jwt') throw new JwtError('typ');
      payload = checkClaims(p, { issuer: iss, nowSec: sec(), leeway: 30 });
    } catch (e) { if (e instanceof JwtError || e instanceof OidcLoginError) throw new AppError(401, 'bad_token', '访问令牌无效或已过期'); throw e; }
    if (scope && !String(payload.scope || '').split(' ').includes(scope)) throw new AppError(403, 'token_scope', '这个令牌的权限范围不包括这个操作');
    return payload;
  }

  return { issuer: iss, clientId, redirectUri, discovery, start, callback, refresh, revoke, logoutUrl, verifyAccessToken, flowsSize: () => flows.size, peek: decodeJwt };
}

// ---- 登录方的本地存储：TYDD 身份 ↔ 本地用户，和每人一份令牌（加密，刷新令牌自动续） ----
export const RP_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS dq_oidc_link (user_id INTEGER PRIMARY KEY, issuer TEXT NOT NULL, sub TEXT NOT NULL, tokens_sealed TEXT, linked_at INTEGER NOT NULL, refreshed_at INTEGER, UNIQUE (issuer, sub))`,
];

// secrets：{ seal(text, aad), open(text, aad) }（宿主的 secret-box；没有密钥时宿主不要开这个功能）。
export function createOidcLinks({ db, client, secrets, now = () => Date.now() }) {
  for (const s of RP_TABLE_SQL) db.exec(s);
  const sec = () => Math.floor(now() / 1000);
  const aad = (uid) => `dq_oidc_link:${uid}:tokens`;
  const bySub = (sub) => db.prepare('SELECT * FROM dq_oidc_link WHERE issuer=? AND sub=?').get(client.issuer, String(sub)) ?? null;
  const byUser = (uid) => db.prepare('SELECT * FROM dq_oidc_link WHERE user_id=?').get(uid) ?? null;
  function link(userId, sub, tokens) {
    const other = bySub(sub);
    if (other && other.user_id !== userId) throw new AppError(409, 'sso_already_linked', '这个 TYDD 账号已经连着另一个账号');
    db.prepare(`INSERT INTO dq_oidc_link (user_id, issuer, sub, tokens_sealed, linked_at, refreshed_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET issuer=excluded.issuer, sub=excluded.sub, tokens_sealed=excluded.tokens_sealed, refreshed_at=excluded.refreshed_at`)
      .run(userId, client.issuer, String(sub), tokens ? secrets.seal(JSON.stringify(tokens), aad(userId)) : null, sec(), sec());
  }
  const saveTokens = (userId, tokens) => db.prepare('UPDATE dq_oidc_link SET tokens_sealed=?, refreshed_at=? WHERE user_id=?').run(secrets.seal(JSON.stringify(tokens), aad(userId)), sec(), userId);
  const tokensOf = (row) => { try { return row?.tokens_sealed ? JSON.parse(secrets.open(row.tokens_sealed, aad(row.user_id))) : null; } catch { return null; } };
  const inflight = new Map();
  // 给跨 App 接口用：拿一张还有效的访问令牌（快过期就用刷新令牌换新，同一人并发只换一次）。没连或被撤销 → null。
  async function accessToken(userId) {
    const row = byUser(userId);
    const t = tokensOf(row);
    if (!t) return null;
    if (t.expiresAt - 60 > sec()) return t.accessToken;
    if (!t.refreshToken) return null;
    if (!inflight.has(userId)) inflight.set(userId, (async () => {
      try {
        const n = await client.refresh(t.refreshToken);
        if (!n) { db.prepare('UPDATE dq_oidc_link SET tokens_sealed=NULL WHERE user_id=?').run(userId); return null; }
        saveTokens(userId, { ...n, refreshToken: n.refreshToken ?? t.refreshToken });
        return n.accessToken;
      } finally { inflight.delete(userId); }
    })());
    return inflight.get(userId);
  }
  accessToken.forget = (userId) => db.prepare('UPDATE dq_oidc_link SET refreshed_at=0 WHERE user_id=?').run(userId);
  async function unlink(userId) {
    const t = tokensOf(byUser(userId));
    if (t?.refreshToken) await client.revoke(t.refreshToken);
    db.prepare('DELETE FROM dq_oidc_link WHERE user_id=?').run(userId);
  }
  const idTokenOf = (userId) => tokensOf(byUser(userId))?.idToken ?? null;
  return { bySub, byUser, link, saveTokens, accessToken, unlink, idTokenOf, status: (uid) => { const r = byUser(uid); return r ? { linked: true, sub: r.sub, issuer: r.issuer, hasToken: Boolean(r.tokens_sealed), linkedAt: r.linked_at } : { linked: false }; } };
}
