// SSO（第四批，02 规格 F51；0.26.2 的 idp_service.go、auth_service.go SignIn 的 ssoCredentials、plugin/idp/oauth2）。
//
// 0.26.2 的行为（已核实）：
//   - idp 表一行一个提供方，只有 OAUTH2 一种；配置 = clientId / clientSecret / authUrl / tokenUrl / userInfoUrl / scopes / fieldMapping
//     {identifier, displayName, email, avatarUrl}，外加 identifier_filter（正则）。列表接口公开，非管理员拿到的 clientSecret 是空的。
//   - 授权码流程的 state、PKCE 都在前端做；后端 SignIn 收 {idpId, code, redirectUri, codeVerifier}，用 client_id/secret 放在请求体里
//     （AuthStyleInParams）换令牌，再拿 access_token 调 userInfoUrl，取 fieldMapping.identifier 指向的声明（必须是字符串）当 identifier，
//     过 identifier_filter，然后**按用户名 == identifier 找本地用户**；找不到且允许注册就自动建号（随机密码，USER）。不看 id_token。
//     （userinfo 的原始声明还会被写进 info 日志。）
// NWeb 的做法（安全规则；与 0.26.2 不同处写在 04「第四批」）：
//   - 标准授权码流程全在后端：state（32 字节随机，和一个 10 分钟的 HttpOnly Cookie 绑定，回调时两者必须一致，一次性）、
//     PKCE S256（默认开；极少数老 IdP 可在配置里关）、OIDC 时带 nonce（scopes 含 openid）。回调地址固定为
//     NWEB_PUBLIC_ORIGIN + /api/auth/sso/callback（所有提供方共用，在 IdP 那边登记这一个地址）。
//   - 用户信息照 0.26.2 取自 userinfo 端点；可选校验 id_token（配置了 issuer + jwksUrl 并打开 verifyIdToken 时：JWKS 验签、iss / aud /
//     exp / nonce），校验通过时还要求 id_token.sub 与 userinfo.sub 一致（userinfo 有 sub 时）。
//   - **不开放自助注册，也绝不自动接管**：只有 nweb_idp_binding 里绑定过的（提供方, identifier）才能登进对应的本地用户，
//     而且该用户必须存在且启用。identifier 建议用 IdP 的稳定主体标识 sub（新建提供方时默认就是 sub；指向别的字段时接口给出警告）：
//     邮箱、用户名这类 IdP 侧可自改的字段被改成别人的值时，会登进别人的账号——绑定表把「谁是谁」固定下来，但绑定的若是可变字段仍有这个风险。
//     绑定两种方式都做了：a. 管理员在用户管理里预先填好某个提供方的 identifier；b. 用户用密码登录后在账号设置里点「绑定」，走一遍授权（回调时核对仍是同一个会话）。
//   - 出站请求（发现、令牌、用户信息、JWKS）一律经 outbound.mjs 的地址守卫。IdP 可能在家里内网（Authentik / Keycloak）：
//     实例设置 nweb.ssoAllowPrivateNetwork（单独一项，默认关；和 webhook 的那项分开，因为 IdP 是管理员配的、webhook 是每个用户自己配的）。
//   - 授权码、令牌、userinfo 的声明一律不进日志、不进响应；回调落地页只在 URL 片段里放结果代码（#sso=ok / #sso=error&code=…）。
//   - client secret 加密存（aad = idp:<id>:clientSecret），只写不回显；读到 0.26.2 的明文旧值照常用，下次保存时转成密文。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.mjs';
import { OutboundError } from './outbound.mjs';
import { seal, open as openSecret, resealIfPlain, SecretUnavailable } from './secret-box.mjs';
import { verifyJws, checkIdTokenClaims, JwtError } from './jwt.mjs';

export const CALLBACK_PATH = '/api/auth/sso/callback';
export const STATE_COOKIE = 'nweb_sso';
export const FLOW_TTL_MS = 10 * 60 * 1000;
export const MAX_FLOWS = 1000;
export const SSO_TIMEOUT_MS = 10_000;
export const IDP_TYPES = Object.freeze(['oauth2']); // 当前支持的身份提供方类型（routes/sso.mjs 的 IDP_SCHEMA 的 type 选项由它生成）
export const JWKS_TTL_MS = 10 * 60 * 1000;
const MAX_JSON = 256 * 1024;

export class SsoError extends Error {
  constructor(code, mode = 'login') { super(code); this.code = code; this.mode = mode; }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256b64u = (s) => b64u(createHash('sha256').update(s).digest());
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SCOPE_RE = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/;
const FIELD_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export const IDP_FIELDS = Object.freeze([
  'title', 'enabled', 'identifierFilter', 'clientId', 'clientSecret', 'authUrl', 'tokenUrl', 'userInfoUrl', 'scopes',
  'fieldMapping.identifier', 'fieldMapping.displayName', 'fieldMapping.email', 'fieldMapping.avatarUrl', 'issuer', 'jwksUrl', 'verifyIdToken', 'pkce',
]);

export function createSsoService({ store, config, outbound, now = () => Date.now(), log = () => {} }) {
  const key = config.secretKey;
  const redirectUri = `${config.publicOrigin}${CALLBACK_PATH}`;
  const flows = new Map(); // sha256(state) → flow
  const jwksCache = new Map(); // url → { at, jwks }
  const allowPrivate = () => store.nwebInstance.get().ssoAllowPrivateNetwork;
  const aad = (id) => `idp:${id}:clientSecret`;
  const bad = (m, extra) => new AppError(400, 'bad_idp', m, undefined, extra);

  // ---- 配置 ----

  const complete = (cfg) => Boolean(cfg.clientId && cfg.clientSecret && cfg.authUrl && cfg.tokenUrl && cfg.userInfoUrl && cfg.fieldMapping?.identifier);
  const enabledOf = (idp) => idp.type === 'OAUTH2' && !idp.config.nweb?.disabled && complete(idp.config);
  const usable = () => store.idps.list().filter(enabledOf);

  function adminView(idp) {
    const c = idp.config;
    const fm = c.fieldMapping ?? {};
    const n = c.nweb ?? {};
    const warnings = [];
    if (fm.identifier && fm.identifier !== 'sub') warnings.push('identifier_not_sub');
    if (!complete(c)) warnings.push('incomplete');
    if (c.clientSecret && !c.clientSecret.startsWith('nweb:')) warnings.push('secret_not_encrypted');
    return {
      id: idp.id, title: idp.name, type: 'oauth2', enabled: !n.disabled, usable: enabledOf(idp), identifierFilter: idp.identifierFilter,
      clientId: c.clientId, hasClientSecret: Boolean(c.clientSecret), authUrl: c.authUrl, tokenUrl: c.tokenUrl, userInfoUrl: c.userInfoUrl,
      scopes: [...c.scopes], fieldMapping: { identifier: fm.identifier ?? '', displayName: fm.displayName ?? '', email: fm.email ?? '', avatarUrl: fm.avatarUrl ?? '' },
      issuer: n.issuer ?? '', jwksUrl: n.jwksUrl ?? '', verifyIdToken: Boolean(n.verifyIdToken), pkce: !n.disablePkce,
      redirectUri, bindings: store.idps.countFor(idp.id), warnings,
    };
  }

  // 端点地址：只看写法（协议、凭据、主机名规则；按「允许内网」放宽，以免 docker 里的单段主机名填不进去）。真正的地址守卫在发请求时按当时的设置做。
  function checkEndpoint(name, v, { required }) {
    if (v === undefined || v === '') { if (required) throw bad(`请填写 ${name}`); return ''; }
    if (typeof v !== 'string' || v.length > 2048) throw bad(`${name} 地址不对`);
    try { outbound.parse(v.trim(), { allowPrivate: true }); } catch (err) {
      if (err instanceof OutboundError) throw bad(`${name} 地址不对：${err.reason === 'protocol' ? (outbound.allowHttp ? '只收 http / https' : '只收 https') : err.reason}`, { field: name, reason: err.reason });
      throw err;
    }
    return v.trim();
  }

  // 管理员提交的配置 → { name, identifierFilter, cfg(id) }。prev：修改时的原值（只改给出的项）。
  function normalize(body, prev = null) {
    if (!isPlain(body)) throw bad('请提交身份提供方的配置');
    const allowed = ['title', 'type', 'enabled', 'identifierFilter', 'clientId', 'clientSecret', 'authUrl', 'tokenUrl', 'userInfoUrl', 'scopes', 'fieldMapping', 'issuer', 'jwksUrl', 'verifyIdToken', 'pkce'];
    const unknown = Object.keys(body).find((k) => !allowed.includes(k));
    if (unknown) throw bad(`不认识的字段「${String(unknown).slice(0, 40)}」`);
    // type（0.6.3）：与表单元数据（IDP_SCHEMA）和返回的 IdpAdmin.type 一致；可以不带，带了只能是当前支持的 oauth2（库里照 0.26.2 写 OAUTH2）。
    if (Object.hasOwn(body, 'type') && !IDP_TYPES.includes(body.type)) throw bad(`type 只能是 ${IDP_TYPES.join('、')}`);
    const pc = prev?.config ?? { scopes: [], fieldMapping: {}, nweb: {} };
    const pick = (k, d) => (Object.hasOwn(body, k) ? body[k] : d);
    const title = typeof pick('title', prev?.name) === 'string' ? pick('title', prev?.name).trim() : '';
    if (!title || [...title].length > 64 || /[\u0000-\u001f\u007f]/.test(title)) throw bad('名称不能是空的，最多 64 个字');
    const filter = pick('identifierFilter', prev?.identifierFilter ?? '');
    if (typeof filter !== 'string' || filter.length > 256) throw bad('identifierFilter 最长 256 个字符');
    if (filter) { try { new RegExp(filter); } catch { throw bad('identifierFilter 不是合法的正则表达式'); } }
    const clientId = pick('clientId', pc.clientId);
    if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 256) throw bad('请填写 clientId（最长 256）');
    let secretStored = pc.clientSecret ?? '';
    let newSecret = null;
    if (Object.hasOwn(body, 'clientSecret')) {
      if (typeof body.clientSecret !== 'string' || !body.clientSecret || body.clientSecret.length > 1024) throw bad('clientSecret 不能是空的（最长 1024）；不改就不要带这个字段');
      newSecret = body.clientSecret;
    } else if (!prev) throw bad('请填写 clientSecret');
    const scopes = pick('scopes', pc.scopes);
    if (!Array.isArray(scopes) || scopes.length > 20 || scopes.some((s) => typeof s !== 'string' || !SCOPE_RE.test(s))) throw bad('scopes 要是字符串数组（最多 20 个，不含空格）');
    const fmIn = Object.hasOwn(body, 'fieldMapping') ? body.fieldMapping : null;
    if (fmIn !== null && !isPlain(fmIn)) throw bad('fieldMapping 要是对象');
    const fm = { ...{ identifier: 'sub', displayName: '', email: '', avatarUrl: '' }, ...(prev ? pc.fieldMapping : {}), ...(fmIn ?? {}) };
    for (const k of Object.keys(fmIn ?? {})) if (!['identifier', 'displayName', 'email', 'avatarUrl'].includes(k)) throw bad(`fieldMapping 里不认识「${String(k).slice(0, 40)}」`);
    for (const [k, v] of Object.entries(fm)) {
      if (typeof v !== 'string' || (v && !FIELD_RE.test(v))) throw bad(`fieldMapping.${k} 要是声明名（字母、数字、_ . : -，最长 64）`);
    }
    if (!fm.identifier) throw bad('fieldMapping.identifier 不能为空（建议 sub）');
    const n = pc.nweb ?? {};
    const issuer = pick('issuer', n.issuer ?? '');
    if (typeof issuer !== 'string' || issuer.length > 2048) throw bad('issuer 不对');
    const endpoints = {
      authUrl: checkEndpoint('authUrl', pick('authUrl', pc.authUrl), { required: true }),
      tokenUrl: checkEndpoint('tokenUrl', pick('tokenUrl', pc.tokenUrl), { required: true }),
      userInfoUrl: checkEndpoint('userInfoUrl', pick('userInfoUrl', pc.userInfoUrl), { required: true }),
    };
    const jwksUrl = checkEndpoint('jwksUrl', pick('jwksUrl', n.jwksUrl ?? ''), { required: false });
    if (issuer) checkEndpoint('issuer', issuer, { required: false });
    const verifyIdToken = pick('verifyIdToken', Boolean(n.verifyIdToken));
    const pkce = pick('pkce', !n.disablePkce);
    const enabled = pick('enabled', !n.disabled);
    for (const [k, v] of [['verifyIdToken', verifyIdToken], ['pkce', pkce], ['enabled', enabled]]) if (typeof v !== 'boolean') throw bad(`${k} 只能是 true 或 false`);
    if (verifyIdToken && (!issuer || !jwksUrl || !scopes.includes('openid'))) throw bad('要校验 id_token，需要填 issuer、jwksUrl，并且 scopes 里有 openid');
    const cfg = (id) => ({
      clientId: clientId.trim(), clientSecret: newSecret !== null ? seal(key, newSecret, aad(id)) : resealIfPlain(key, secretStored, aad(id)),
      ...endpoints, scopes: [...scopes], fieldMapping: fm,
      nweb: { disabled: !enabled, issuer: issuer.trim(), jwksUrl, verifyIdToken, disablePkce: !pkce, updatedAt: Math.floor(now() / 1000) },
    });
    return { name: title, identifierFilter: filter, cfg };
  }

  // ---- 出站 ----

  async function getJson(url, { headers = {}, method = 'GET', body = null } = {}) {
    let res;
    try {
      res = await outbound.request(url, { method, headers: { accept: 'application/json', ...headers }, body, allowPrivate: allowPrivate(), timeoutMs: SSO_TIMEOUT_MS, maxBytes: MAX_JSON });
    } catch (err) {
      if (err instanceof OutboundError) return { ok: false, reason: err.reason, status: err.status ?? null };
      throw err;
    }
    let json = null;
    try { json = JSON.parse(res.body.toString('utf8')); } catch {}
    return { ok: res.status >= 200 && res.status < 300 && isPlain(json), status: res.status, json, reason: res.status >= 300 && res.status < 400 ? 'redirect' : null };
  }

  // OIDC 发现（配置时的便利）：issuer + /.well-known/openid-configuration → 端点。文档里的 issuer 必须和填的一致（OIDC Discovery §4.3）。
  async function discover(issuer) {
    if (typeof issuer !== 'string' || !issuer.trim()) throw bad('请填写 issuer');
    const iss = issuer.trim().replace(/\/+$/, '');
    checkEndpoint('issuer', iss, { required: true });
    const r = await getJson(`${iss}/.well-known/openid-configuration`);
    if (!r.ok) throw new AppError(502, 'idp_discovery_failed', '取不到这个 issuer 的 OIDC 发现文档', undefined, { reason: r.reason ?? `status_${r.status}` });
    const d = r.json;
    if (typeof d.issuer !== 'string' || d.issuer.replace(/\/+$/, '') !== iss) throw new AppError(502, 'idp_discovery_failed', '发现文档里的 issuer 和填的不一致', undefined, { reason: 'issuer_mismatch' });
    const str = (v) => (typeof v === 'string' && v.length <= 2048 ? v : '');
    return {
      issuer: d.issuer, authUrl: str(d.authorization_endpoint), tokenUrl: str(d.token_endpoint), userInfoUrl: str(d.userinfo_endpoint), jwksUrl: str(d.jwks_uri),
      scopesSupported: Array.isArray(d.scopes_supported) ? d.scopes_supported.filter((s) => typeof s === 'string').slice(0, 50) : [],
      codeChallengeMethods: Array.isArray(d.code_challenge_methods_supported) ? d.code_challenge_methods_supported.filter((s) => typeof s === 'string').slice(0, 10) : [],
    };
  }

  // 测试连通：发现文档（有 issuer 时）和各端点能不能连上（任何 HTTP 响应都算「可达」；不走登录、不带密钥）。
  async function test(idp) {
    const c = idp.config;
    const checks = [];
    const probe = async (endpoint, url) => {
      if (!url) return;
      try {
        const res = await outbound.request(url, { method: 'GET', headers: { accept: 'application/json' }, allowPrivate: allowPrivate(), timeoutMs: SSO_TIMEOUT_MS, maxBytes: MAX_JSON });
        checks.push({ endpoint, ok: true, status: res.status, reason: null });
      } catch (err) {
        if (!(err instanceof OutboundError)) throw err;
        checks.push({ endpoint, ok: false, status: err.status ?? null, reason: err.reason });
      }
    };
    if (c.nweb?.issuer) {
      try { await discover(c.nweb.issuer); checks.push({ endpoint: 'discovery', ok: true, status: 200, reason: null }); } catch (err) {
        if (!(err instanceof AppError)) throw err;
        checks.push({ endpoint: 'discovery', ok: false, status: null, reason: err.extra?.reason ?? err.code });
      }
    }
    await probe('authUrl', c.authUrl);
    await probe('tokenUrl', c.tokenUrl);
    await probe('userInfoUrl', c.userInfoUrl);
    await probe('jwksUrl', c.nweb?.jwksUrl);
    return { ok: checks.every((x) => x.ok), checks };
  }

  async function jwksOf(url) {
    const hit = jwksCache.get(url);
    if (hit && now() - hit.at < JWKS_TTL_MS) return hit.jwks;
    const r = await getJson(url);
    if (!r.ok || !Array.isArray(r.json.keys)) throw new SsoError('sso_id_token_invalid');
    jwksCache.set(url, { at: now(), jwks: r.json });
    if (jwksCache.size > 50) jwksCache.delete(jwksCache.keys().next().value);
    return r.json;
  }

  // ---- 登录流程 ----

  function prune() {
    const t = now();
    for (const [k, f] of flows) if (t - f.createdAt > FLOW_TTL_MS) flows.delete(k);
    while (flows.size >= MAX_FLOWS) flows.delete(flows.keys().next().value);
  }

  // 发起：→ { url（302 去的授权地址）, state（放进 Cookie）}。mode：login | bind（bind 时带 userId / sessionHash）。
  function start(idp, { mode = 'login', userId = null, sessionHash = null } = {}) {
    if (!idp || !enabledOf(idp)) throw new AppError(404, 'idp_not_found', '没有这个登录方式，或者它没有启用');
    prune();
    const c = idp.config;
    const state = b64u(randomBytes(32));
    const verifier = b64u(randomBytes(32));
    const oidc = c.scopes.includes('openid');
    const nonce = oidc ? b64u(randomBytes(16)) : undefined;
    flows.set(sha256b64u(state), { idpId: idp.id, verifier, nonce, mode, userId, sessionHash, createdAt: now() });
    const u = new URL(c.authUrl);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', c.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (c.scopes.length) u.searchParams.set('scope', c.scopes.join(' '));
    u.searchParams.set('state', state);
    if (!c.nweb?.disablePkce) { u.searchParams.set('code_challenge', sha256b64u(verifier)); u.searchParams.set('code_challenge_method', 'S256'); }
    if (nonce) u.searchParams.set('nonce', nonce);
    return { url: u.href, state };
  }

  // 回调：校验 state（和 Cookie 一致、一次性、没过期）→ 换令牌 → 用户信息 →（可选）id_token → identifier。
  // → { mode, flow, idp, subject, profile: {displayName, email} }；失败抛 SsoError(code)。
  async function callback({ state, code, error, cookieState }) {
    if (typeof state !== 'string' || !state || state.length > 200 || typeof cookieState !== 'string' || cookieState.length !== state.length
        || !timingSafeEqual(Buffer.from(state), Buffer.from(cookieState))) {
      // state 对不上时不知道是哪种流程，按登录处理（落地页是登录页）。
      if (typeof state === 'string' && state.length <= 200) flows.delete(sha256b64u(state));
      throw new SsoError('sso_state_invalid');
    }
    const k = sha256b64u(state);
    const flow = flows.get(k);
    flows.delete(k); // 一次性
    if (!flow || now() - flow.createdAt > FLOW_TTL_MS) throw new SsoError('sso_state_invalid');
    const mode = flow.mode;
    const fail = (c) => new SsoError(c, mode);
    if (error !== undefined) throw fail(error === 'access_denied' ? 'sso_cancelled' : 'sso_idp_error');
    if (typeof code !== 'string' || !code || code.length > 4096) throw fail('sso_idp_error');
    const idp = store.idps.get(flow.idpId);
    if (!idp || !enabledOf(idp)) throw fail('idp_not_found');
    const c = idp.config;
    let secret;
    try { secret = openSecret(key, c.clientSecret, aad(idp.id)); } catch (err) {
      if (err instanceof SecretUnavailable) throw fail('sso_config_error');
      throw err;
    }
    // 换令牌（client_id / client_secret 放在请求体里，同 0.26.2 的 AuthStyleInParams）。
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: c.clientId, client_secret: secret });
    if (!c.nweb?.disablePkce) form.set('code_verifier', flow.verifier);
    const tok = await getJson(c.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    const accessToken = tok.json?.access_token;
    if (!tok.ok || typeof accessToken !== 'string' || !accessToken) {
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'sso', idp: idp.id, step: 'token', code: 'sso_exchange_failed', reason: tok.reason ?? `status_${tok.status}` }));
      throw fail('sso_exchange_failed');
    }
    let idClaims = null;
    if (c.nweb?.verifyIdToken) {
      try {
        const payload = verifyJws(String(tok.json.id_token ?? ''), await jwksOf(c.nweb.jwksUrl));
        idClaims = checkIdTokenClaims(payload, { issuer: c.nweb.issuer, clientId: c.clientId, nonce: flow.nonce, nowSec: Math.floor(now() / 1000) });
      } catch (err) {
        if (err instanceof JwtError || err instanceof SsoError) {
          log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'sso', idp: idp.id, step: 'id_token', code: 'sso_id_token_invalid', reason: err.reason ?? 'jwks' }));
          throw fail('sso_id_token_invalid');
        }
        throw err;
      }
    }
    const ui = await getJson(c.userInfoUrl, { headers: { authorization: `Bearer ${accessToken}` } });
    if (!ui.ok) {
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'sso', idp: idp.id, step: 'userinfo', code: 'sso_userinfo_failed', reason: ui.reason ?? `status_${ui.status}` }));
      throw fail('sso_userinfo_failed');
    }
    const claims = ui.json;
    if (idClaims && typeof claims.sub === 'string' && claims.sub !== idClaims.sub) throw fail('sso_id_token_invalid');
    const raw = claims[c.fieldMapping.identifier];
    const subject = typeof raw === 'string' ? raw : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '';
    if (!subject || subject.length > 256) throw fail('sso_identifier_missing');
    if (idp.identifierFilter) {
      let ok = false;
      try { ok = new RegExp(idp.identifierFilter).test(subject); } catch {}
      if (!ok) throw fail('sso_identifier_rejected');
    }
    const str = (k) => (k && typeof claims[k] === 'string' ? claims[k].slice(0, 256) : '');
    return { mode, flow, idp, subject, profile: { displayName: str(c.fieldMapping.displayName), email: str(c.fieldMapping.email) } };
  }

  return { redirectUri, adminView, normalize, discover, test, start, callback, usable, enabledOf, complete, flowsSize: () => flows.size };
}
