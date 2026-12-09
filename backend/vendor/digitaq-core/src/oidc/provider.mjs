// OpenID 提供方（OpenID Provider）：TYDD（底座 NWEB）当「家庭中心」，Sora、Digitaq Dev 用「用 TYDD 登录」。
// 标准授权码流程 + PKCE（S256，必须）、id_token 与访问令牌都是 RS256 JWT、刷新令牌轮换（旧的再用一次 → 整串作废）。
// 存储：宿主的 SQLite（表名 dq_oidc_*，OIDC_TABLE_SQL 放进宿主自己的迁移，只建表）。会话、密码校验、用户资料由宿主给（见 provider-routes.mjs）。
//
// 范围（scope）：
//   openid profile        登录本身（sub、用户名、显示名、头像）
//   notes:read notes:write 读写 TYDD 的笔记（动态）；宿主按自己的令牌规则映射（NWEB：posts:read／posts:write）
//   family:read           家人名单、家族日历（connect 接口）
//   chat:read chat:write  读写 TYDD 的聊天（只开「我和妻子」「我和 Sora」两条；connect 接口 /chat，T-372）
//   tickets:read          Digitaq Dev 里分给我的工单（资源方是 Dev，用 TYDD 的公钥验这张访问令牌）
//   offline_access        要刷新令牌
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { writeTx } from '../db.mjs';
import { generateSigningKey, signJwt, verifyJwt, checkClaims, looksLikeJwt, JwtError } from './jwt.mjs';

export const OIDC_SCOPES = Object.freeze(['openid', 'profile', 'offline_access', 'notes:read', 'notes:write', 'family:read', 'calendar:read', 'tickets:read', 'chat:read', 'chat:write']);
export const CODE_TTL_SEC = 120;
export const ACCESS_TTL_SEC = 15 * 60;
export const ID_TTL_SEC = 15 * 60;
export const REFRESH_TTL_SEC = 60 * 24 * 3600;

export const OIDC_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS dq_oidc_key (kid TEXT PRIMARY KEY, private_sealed TEXT NOT NULL, public_jwk TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS dq_oidc_client (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, secret_hash TEXT, redirect_uris TEXT NOT NULL, post_logout_uris TEXT NOT NULL DEFAULT '[]', scopes TEXT NOT NULL, first_party INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS dq_oidc_consent (user_id INTEGER NOT NULL, client_id TEXT NOT NULL, scopes TEXT NOT NULL, granted_at INTEGER NOT NULL, PRIMARY KEY (user_id, client_id))`,
  `CREATE TABLE IF NOT EXISTS dq_oidc_code (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id INTEGER NOT NULL, redirect_uri TEXT NOT NULL, scopes TEXT NOT NULL, nonce TEXT, challenge TEXT NOT NULL, auth_time INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS dq_oidc_grant (grant_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id INTEGER NOT NULL, scopes TEXT NOT NULL, auth_time INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS dq_oidc_refresh (token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS dq_oidc_refresh_grant ON dq_oidc_refresh (grant_id)`,
  `CREATE INDEX IF NOT EXISTS dq_oidc_grant_user ON dq_oidc_grant (user_id)`,
];

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => randomBytes(n).toString('base64url');
const eq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const parseScopes = (s) => [...new Set(String(s ?? '').split(/\s+/).filter(Boolean))];
const oauthError = (status, code, description) => new AppError(status, code, description, undefined, { oauth: true });

// 由 OAuth 的错误码组装重定向（授权端点出错且 redirect_uri 可信时，错误回给登录方）。
export function errorRedirect(redirectUri, state, error, description) {
  const u = new URL(redirectUri);
  u.searchParams.set('error', error);
  if (description) u.searchParams.set('error_description', description);
  if (state) u.searchParams.set('state', state);
  return u.href;
}

// issuer：对外的 https 源（如 https://tydd.example）；users.get(id) → {id, username, displayName, avatarUrl, disabled}；
// secrets（可选）：{ seal(text, aad), open(text, aad) }，私钥加密存库（宿主的 secret-box）。
export function createOidcProvider({ db, issuer, users, secrets = null, now = () => Date.now() }) {
  if (!/^https?:\/\/[^/]+$/.test(String(issuer || ''))) throw new Error('issuer 要是不带路径的 http(s) 源');
  for (const s of OIDC_TABLE_SQL) db.exec(s);
  const sec = () => Math.floor(now() / 1000);
  const seal = (t, aad) => (secrets ? secrets.seal(t, aad) : t);
  const unseal = (t, aad) => (secrets ? secrets.open(t, aad) : t);

  // ---- 签名密钥 ----
  let cached = null;
  function signingKey() {
    if (cached) return cached;
    let row = db.prepare('SELECT * FROM dq_oidc_key WHERE retired_at IS NULL ORDER BY created_at DESC LIMIT 1').get();
    if (!row) {
      const k = generateSigningKey();
      db.prepare('INSERT INTO dq_oidc_key (kid, private_sealed, public_jwk, created_at) VALUES (?,?,?,?)').run(k.kid, seal(k.privatePem, `oidc-key:${k.kid}`), JSON.stringify(k.publicJwk), sec());
      row = db.prepare('SELECT * FROM dq_oidc_key WHERE kid=?').get(k.kid);
    }
    cached = { kid: row.kid, privatePem: unseal(row.private_sealed, `oidc-key:${row.kid}`) };
    return cached;
  }
  const jwks = () => ({ keys: db.prepare('SELECT public_jwk FROM dq_oidc_key ORDER BY created_at DESC').all().map((r) => JSON.parse(r.public_jwk)) });

  const discovery = () => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    userinfo_endpoint: `${issuer}/oauth/userinfo`,
    jwks_uri: `${issuer}/oauth/jwks`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    end_session_endpoint: `${issuer}/oauth/logout`,
    scopes_supported: [...OIDC_SCOPES],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'name', 'preferred_username', 'picture', 'family'],
  });

  // ---- 客户端登记 ----
  const clientRow = (id) => {
    const r = db.prepare('SELECT * FROM dq_oidc_client WHERE client_id=?').get(String(id ?? ''));
    return r ? { ...r, redirect_uris: JSON.parse(r.redirect_uris), post_logout_uris: JSON.parse(r.post_logout_uris), scopes: JSON.parse(r.scopes), firstParty: Boolean(r.first_party) } : null;
  };
  // 登记或更新（幂等；全家桶部署时按环境变量自动登记）。secret 不给 → 公开客户端（原生 App，只靠 PKCE）。
  // firstParty：同一家的 App（Sora、Dev），首次登录不弹「同意」页（家庭中心自己的 App）；第三方要同意。
  function upsertClient({ clientId, name, redirectUris, postLogoutUris = [], scopes = OIDC_SCOPES, secret = null, firstParty = false }) {
    if (!/^[A-Za-z0-9._-]{2,64}$/.test(String(clientId || ''))) throw new AppError(400, 'bad_client', 'client_id 只能用字母、数字、._-');
    const uris = [...new Set(redirectUris ?? [])];
    if (!uris.length || uris.some((u) => { try { const x = new URL(u); return !['https:', 'http:'].includes(x.protocol) && !/^[a-z][a-z0-9.+-]*:$/.test(x.protocol) || x.hash; } catch { return true; } })) throw new AppError(400, 'bad_client', '回调地址不对');
    const bad = scopes.find((s) => !OIDC_SCOPES.includes(s));
    if (bad) throw new AppError(400, 'bad_client', `不认识的范围 ${bad}`);
    db.prepare(`INSERT INTO dq_oidc_client (client_id, name, secret_hash, redirect_uris, post_logout_uris, scopes, first_party, created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(client_id) DO UPDATE SET name=excluded.name, secret_hash=excluded.secret_hash, redirect_uris=excluded.redirect_uris, post_logout_uris=excluded.post_logout_uris, scopes=excluded.scopes, first_party=excluded.first_party`)
      .run(clientId, String(name || clientId).slice(0, 64), secret ? sha(secret) : null, JSON.stringify(uris), JSON.stringify(postLogoutUris), JSON.stringify(scopes), firstParty ? 1 : 0, sec());
    return clientRow(clientId);
  }
  // 新登记一个并生成密钥（只返回这一次）。
  function registerClient(opts) {
    const secret = opts.public ? null : rand(32);
    const c = upsertClient({ ...opts, secret });
    return { clientId: c.client_id, clientSecret: secret };
  }
  const listClients = () => db.prepare('SELECT client_id FROM dq_oidc_client ORDER BY created_at').all().map((r) => publicClient(clientRow(r.client_id)));
  const publicClient = (c) => ({ clientId: c.client_id, name: c.name, redirectUris: c.redirect_uris, scopes: c.scopes, firstParty: c.firstParty, confidential: Boolean(c.secret_hash) });
  const removeClient = (id) => writeTx(db, () => {
    db.prepare('UPDATE dq_oidc_grant SET revoked_at=? WHERE client_id=? AND revoked_at IS NULL').run(sec(), id);
    db.prepare('DELETE FROM dq_oidc_consent WHERE client_id=?').run(id);
    return db.prepare('DELETE FROM dq_oidc_client WHERE client_id=?').run(id).changes > 0;
  });

  // 客户端认证（令牌、撤销端点）：Basic 或表单里的 client_id/client_secret；公开客户端只要 client_id。
  function authClient(form, authorization) {
    let id = form.get('client_id'), secret = form.get('client_secret');
    const m = /^Basic\s+(\S+)$/i.exec(authorization || '');
    if (m) {
      const [u, p] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
      id = decodeURIComponent(u || ''); secret = decodeURIComponent(p || '');
    }
    const c = clientRow(id);
    if (!c) throw oauthError(401, 'invalid_client', '不认识这个客户端');
    if (c.secret_hash ? !eq(sha(secret ?? ''), c.secret_hash) : secret) throw oauthError(401, 'invalid_client', '客户端密钥不对');
    return c;
  }

  // ---- 授权 ----
  // 校验授权请求 → { client, req }；redirect_uri 不可信时抛 AppError（不回跳），可信时出错返回 { errorUrl }。
  function checkAuthorize(q) {
    const client = clientRow(q.client_id);
    if (!client) throw new AppError(400, 'invalid_client', '不认识这个应用（client_id）');
    const redirectUri = String(q.redirect_uri ?? '');
    if (!client.redirect_uris.includes(redirectUri)) throw new AppError(400, 'invalid_redirect_uri', '回调地址没有登记');
    const state = typeof q.state === 'string' ? q.state.slice(0, 512) : '';
    const fail = (e, d) => ({ errorUrl: errorRedirect(redirectUri, state, e, d) });
    if (q.response_type !== 'code') return fail('unsupported_response_type', '只支持 code');
    const scopes = parseScopes(q.scope);
    if (!scopes.includes('openid')) return fail('invalid_scope', '要有 openid');
    const unknown = scopes.find((s) => !OIDC_SCOPES.includes(s) || !client.scopes.includes(s));
    if (unknown) return fail('invalid_scope', `不允许的范围 ${unknown}`);
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(String(q.code_challenge ?? ''))) return fail('invalid_request', '要用 PKCE（S256）');
    const prompt = parseScopes(q.prompt);
    return { client, req: { clientId: client.client_id, redirectUri, state, scopes, nonce: typeof q.nonce === 'string' ? q.nonce.slice(0, 256) : null, challenge: q.code_challenge, prompt } };
  }
  const consented = (userId, client, scopes) => {
    if (client.firstParty) return true;
    const r = db.prepare('SELECT scopes FROM dq_oidc_consent WHERE user_id=? AND client_id=?').get(userId, client.client_id);
    const had = r ? JSON.parse(r.scopes) : [];
    return scopes.every((s) => had.includes(s));
  };
  function grantConsent(userId, clientId, scopes) {
    const r = db.prepare('SELECT scopes FROM dq_oidc_consent WHERE user_id=? AND client_id=?').get(userId, clientId);
    const all = [...new Set([...(r ? JSON.parse(r.scopes) : []), ...scopes])];
    db.prepare(`INSERT INTO dq_oidc_consent (user_id, client_id, scopes, granted_at) VALUES (?,?,?,?) ON CONFLICT(user_id, client_id) DO UPDATE SET scopes=excluded.scopes, granted_at=excluded.granted_at`).run(userId, clientId, JSON.stringify(all), sec());
  }
  // 登录、同意都齐了 → 发授权码，返回回跳地址。
  function issueCode(userId, req, authTime = sec()) {
    const code = rand(32);
    db.prepare('INSERT INTO dq_oidc_code (code_hash, client_id, user_id, redirect_uri, scopes, nonce, challenge, auth_time, expires_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(sha(code), req.clientId, userId, req.redirectUri, JSON.stringify(req.scopes), req.nonce, req.challenge, authTime, sec() + CODE_TTL_SEC);
    db.prepare('DELETE FROM dq_oidc_code WHERE expires_at < ?').run(sec() - 3600);
    const u = new URL(req.redirectUri);
    u.searchParams.set('code', code);
    if (req.state) u.searchParams.set('state', req.state);
    u.searchParams.set('iss', issuer);
    return u.href;
  }

  // ---- 令牌 ----
  function activeUser(userId) {
    const u = users.get(userId);
    return u && !u.disabled ? u : null;
  }
  const subOf = (userId) => String(userId);
  function claimsFor(user, scopes) {
    const c = { sub: subOf(user.id) };
    if (scopes.includes('profile')) Object.assign(c, { preferred_username: user.username, name: user.displayName || user.username, ...(user.avatarUrl && /^https?:/.test(user.avatarUrl) ? { picture: user.avatarUrl } : {}) });
    if (scopes.includes('family:read')) c.family = true;
    return c;
  }
  function mint(grant, user, { nonce = null } = {}) {
    const t = sec();
    const scopes = JSON.parse(grant.scopes);
    const key = signingKey();
    const access = signJwt({ iss: issuer, sub: subOf(user.id), aud: grant.client_id, client_id: grant.client_id, scope: scopes.join(' '), gid: grant.grant_id, iat: t, exp: t + ACCESS_TTL_SEC, jti: rand(12) }, { ...key, typ: 'at+jwt' });
    const idToken = signJwt({ iss: issuer, aud: grant.client_id, iat: t, exp: t + ID_TTL_SEC, auth_time: grant.auth_time, ...(nonce ? { nonce } : {}), ...claimsFor(user, scopes) }, key);
    const out = { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC, scope: scopes.join(' '), id_token: idToken };
    if (scopes.includes('offline_access')) {
      const refresh = rand(32);
      db.prepare('INSERT INTO dq_oidc_refresh (token_hash, grant_id, expires_at) VALUES (?,?,?)').run(sha(refresh), grant.grant_id, t + REFRESH_TTL_SEC);
      out.refresh_token = refresh;
    }
    return out;
  }
  function revokeGrant(grantId) {
    db.prepare('UPDATE dq_oidc_grant SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL').run(sec(), grantId);
  }

  // 事务里「记下状态但要报错」的情况返回 { error }，提交后再抛（直接抛会把作废记录一起回滚）。
  const txThen = (fn) => { const r = writeTx(db, fn); if (r && r.error) throw r.error; return r; };
  // 令牌端点（form：URLSearchParams）。
  function token(form, authorization) {
    const client = authClient(form, authorization);
    const type = form.get('grant_type');
    if (type === 'authorization_code') {
      return txThen(() => {
        const code = form.get('code') || '';
        const row = db.prepare('SELECT * FROM dq_oidc_code WHERE code_hash=?').get(sha(code));
        if (!row || row.client_id !== client.client_id || row.expires_at < sec()) throw oauthError(400, 'invalid_grant', '授权码无效或过期');
        if (row.used) {
          // 授权码被重放：作废用它发出的整串（RFC 6749 §4.1.2）。
          db.prepare('UPDATE dq_oidc_grant SET revoked_at=? WHERE grant_id=?').run(sec(), `code:${row.code_hash}`);
          return { error: oauthError(400, 'invalid_grant', '授权码已经用过') };
        }
        db.prepare('UPDATE dq_oidc_code SET used=1 WHERE code_hash=?').run(row.code_hash);
        if (form.get('redirect_uri') !== row.redirect_uri) return { error: oauthError(400, 'invalid_grant', '回调地址和授权时不一致') };
        const verifier = form.get('code_verifier') || '';
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== row.challenge) return { error: oauthError(400, 'invalid_grant', 'PKCE 校验没通过') };
        const user = activeUser(row.user_id);
        if (!user) return { error: oauthError(400, 'invalid_grant', '这个账号现在不能登录') };
        const grant = { grant_id: `code:${row.code_hash}`, client_id: client.client_id, user_id: row.user_id, scopes: row.scopes, auth_time: row.auth_time };
        db.prepare('INSERT INTO dq_oidc_grant (grant_id, client_id, user_id, scopes, auth_time, created_at) VALUES (?,?,?,?,?,?)').run(grant.grant_id, grant.client_id, grant.user_id, grant.scopes, grant.auth_time, sec());
        return mint(grant, user, { nonce: row.nonce });
      });
    }
    if (type === 'refresh_token') {
      return txThen(() => {
        const row = db.prepare('SELECT r.*, g.client_id, g.user_id, g.scopes, g.auth_time, g.revoked_at FROM dq_oidc_refresh r JOIN dq_oidc_grant g ON g.grant_id=r.grant_id WHERE r.token_hash=?').get(sha(form.get('refresh_token') || ''));
        if (!row || row.client_id !== client.client_id || row.revoked_at || row.expires_at < sec()) throw oauthError(400, 'invalid_grant', '刷新令牌无效、过期或已撤销');
        if (row.used_at) { revokeGrant(row.grant_id); return { error: oauthError(400, 'invalid_grant', '刷新令牌已经用过（为安全起见整串作废）') }; }
        db.prepare('UPDATE dq_oidc_refresh SET used_at=? WHERE token_hash=?').run(sec(), row.token_hash);
        const user = activeUser(row.user_id);
        if (!user) return { error: oauthError(400, 'invalid_grant', '这个账号现在不能登录') };
        return mint({ grant_id: row.grant_id, client_id: row.client_id, user_id: row.user_id, scopes: row.scopes, auth_time: row.auth_time }, user);
      });
    }
    throw oauthError(400, 'unsupported_grant_type', '只支持 authorization_code、refresh_token');
  }

  // 验访问令牌（TYDD 自己的接口用；同步）。→ { userId, sub, clientId, scopes, grantId } 或抛 JwtError／AppError。
  function verifyAccessToken(raw) {
    if (!looksLikeJwt(raw)) throw new JwtError('format');
    const { header, payload } = verifyJwt(raw, jwks());
    if (header.typ !== 'at+jwt') throw new JwtError('typ');
    checkClaims(payload, { issuer, nowSec: sec(), leeway: 0 });
    const g = db.prepare('SELECT revoked_at FROM dq_oidc_grant WHERE grant_id=?').get(String(payload.gid ?? ''));
    if (!g || g.revoked_at) throw new JwtError('revoked');
    const userId = Number(payload.sub);
    if (!activeUser(userId)) throw new JwtError('user');
    return { userId, sub: payload.sub, clientId: payload.client_id, scopes: parseScopes(payload.scope), grantId: payload.gid };
  }
  function userinfo(raw) {
    let at;
    try { at = verifyAccessToken(raw); } catch { throw new AppError(401, 'invalid_token', '访问令牌无效'); }
    return claimsFor(activeUser(at.userId), at.scopes);
  }
  // 撤销（RFC 7009）：刷新令牌 → 整串作废；访问令牌 → 它所属的整串作废。不认识的令牌也回成功。
  function revoke(form, authorization) {
    const client = authClient(form, authorization);
    const t = form.get('token') || '';
    const r = db.prepare('SELECT r.grant_id, g.client_id FROM dq_oidc_refresh r JOIN dq_oidc_grant g ON g.grant_id=r.grant_id WHERE r.token_hash=?').get(sha(t));
    if (r && r.client_id === client.client_id) { revokeGrant(r.grant_id); return; }
    try { const at = verifyAccessToken(t); if (at.clientId === client.client_id) revokeGrant(at.grantId); } catch { /* 不认识 */ }
  }
  // 这个人在家庭中心登出全部：所有应用的授权作废（各 App 的刷新令牌失效；它们自己的会话按各自规则，见 README）。
  const revokeAllForUser = (userId) => db.prepare('UPDATE dq_oidc_grant SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(sec(), userId).changes;
  const grantsOf = (userId) => db.prepare(`SELECT g.client_id, c.name, MIN(g.created_at) AS since FROM dq_oidc_grant g LEFT JOIN dq_oidc_client c ON c.client_id=g.client_id WHERE g.user_id=? AND g.revoked_at IS NULL GROUP BY g.client_id`).all(userId);

  // 登出回跳地址只认登记过的。
  function logoutTarget(q) {
    const uri = String(q.post_logout_redirect_uri ?? '');
    if (!uri) return null;
    let clientId = q.client_id;
    if (!clientId && looksLikeJwt(q.id_token_hint)) { try { clientId = verifyJwt(q.id_token_hint, jwks()).payload.aud; } catch { clientId = null; } }
    const c = clientRow(clientId);
    return c && (c.post_logout_uris.includes(uri) || c.redirect_uris.some((r) => new URL(r).origin === uri.replace(/\/+$/, '') || new URL(r).origin + '/' === uri)) ? uri : null;
  }

  return {
    issuer, discovery, jwks, upsertClient, registerClient, listClients, removeClient, clientRow, publicClient,
    checkAuthorize, consented, grantConsent, issueCode, token, verifyAccessToken, userinfo, revoke, revokeAllForUser, grantsOf, logoutTarget,
  };
}

// 资源方（宿主自己的接口）把 OIDC 访问令牌的范围映射成宿主令牌规则里的范围。NWEB：notes→posts。
export function mapScopes(scopes, map = { 'notes:read': ['posts:read'], 'notes:write': ['posts:read', 'posts:write'] }) {
  return [...new Set(scopes.flatMap((s) => map[s] ?? []))];
}
