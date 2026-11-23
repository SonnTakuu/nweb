// SSO 接口（第四批，规则见 src/sso.mjs）。挂在 /api/auth 下（和 routes/auth.mjs 同一个前缀）。
//
// 公开：
//   GET /api/auth/idps                      → { items: [{ id, title }] }（登录页用：只列启用且配置完整的；没有任何密钥、地址）
//   GET /api/auth/sso/:id/start             → 302 到身份提供方的授权页（同时种一个 10 分钟的 HttpOnly Cookie nweb_sso = state）
//   GET /api/auth/sso/callback?code&state   → 302 到落地页：登录成功 /login/#sso=ok（同时种 NWeb 自己的会话 Cookie）；
//                                             失败 /login/#sso=error&code=<错误码>；绑定流程落到 /settings/#sso=bound 或 /settings/#sso=error&code=…
//     错误码：sso_state_invalid（state 缺 / 不符 / 过期 / 用过）、sso_cancelled（用户在 IdP 那边取消）、sso_idp_error（IdP 报错或没给 code）、
//            idp_not_found（提供方不存在或停用）、sso_config_error（client secret 解不开）、sso_exchange_failed（换令牌失败）、
//            sso_userinfo_failed、sso_id_token_invalid、sso_identifier_missing、sso_identifier_rejected（identifierFilter 不通过）、
//            sso_not_bound（没有绑定任何本地用户——NWeb 不自动建号）、sso_user_disabled、rate_limited、
//            绑定时另有 sso_session_changed（发起绑定的会话已经不在了）、sso_subject_taken、sso_already_bound。
// 本人（只认浏览器会话）：
//   GET    /api/auth/sso/bindings           → { items: [{ idpId, title, subjectHint, createdAt, lastLoginAt }] }
//   POST   /api/auth/sso/:id/bind           → { url }（前端整页跳过去；回来落在 /settings/#sso=…）
//   DELETE /api/auth/sso/bindings/:idpId    → { ok: true }（禁止密码登录生效时，普通用户不能解绑自己最后一个绑定：409 sso_last_binding）
// 日志：只记提供方 id、步骤、错误码（不记授权码、令牌、用户信息）。

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { apiError, AppError } from '../errors.mjs';
import { requireLogin, requireSession } from './auth.mjs';
import { STATE_COOKIE, FLOW_TTL_MS, SsoError, IDP_TYPES } from '../sso.mjs';
import { appUrl } from '../app-url.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';

export const SSO_PER_MIN = 30;

const parseId = (s) => (/^[1-9]\d{0,9}$/.test(s) ? Number(s) : null);
export const subjectHint = (s) => (s.length <= 4 ? '…' : `${s.slice(0, 4)}…`);

// 「禁止密码登录」此刻对普通用户生效吗：实例设置打开 + 至少有一个可用的提供方（没有可用的提供方时自动失效，免得把所有人锁在外面）。
export const passwordAuthBlocked = (store, sso) => store.instance.general().disallowPasswordAuth === true && sso.usable().length > 0;

export function ssoRoutes({ store, sessions, sso, config, now }) {
  const r = new Hono();
  const limiter = createLimiter({ max: SSO_PER_MIN, windowMs: 60_000, now });
  const cookieOpts = { httpOnly: true, sameSite: 'Lax', secure: config.cookieSecure, path: '/api/auth/sso' };
  const landing = (mode, frag) => `${appUrl(config.slugs, mode === 'bind' ? 'settings' : 'login')}#${frag}`;
  const limited = (c) => {
    const key = clientAddr(c, config.trustProxy);
    if (limiter.blocked(key)) return true;
    limiter.hit(key);
    return false;
  };

  r.get('/idps', (c) => c.json({ items: sso.usable().map((i) => ({ id: i.id, title: i.name })) }));

  r.get('/sso/callback', async (c) => {
    const q = c.req.query();
    const cookieState = getCookie(c, STATE_COOKIE) ?? '';
    deleteCookie(c, STATE_COOKIE, cookieOpts);
    if (limited(c)) return c.redirect(landing('login', 'sso=error&code=rate_limited'), 302);
    let res;
    try {
      res = await sso.callback({ state: q.state, code: q.code, error: q.error, cookieState });
    } catch (err) {
      if (err instanceof SsoError) return c.redirect(landing(err.mode, `sso=error&code=${err.code}`), 302);
      throw err;
    }
    const { mode, flow, idp, subject } = res;
    if (mode === 'bind') {
      // 发起绑定的那个会话必须还在、还是同一个人（防止「别人的浏览器里完成了我的绑定」）。
      const s = sessions.current(c);
      if (!s || s.userId !== flow.userId || s.idHash !== flow.sessionHash) return c.redirect(landing('bind', 'sso=error&code=sso_session_changed'), 302);
      try { store.idps.bind(idp.id, subject, s.userId, s.userId); } catch (err) {
        if (err instanceof AppError) return c.redirect(landing('bind', `sso=error&code=${err.code}`), 302);
        throw err;
      }
      return c.redirect(landing('bind', 'sso=bound'), 302);
    }
    const b = store.idps.findBySubject(idp.id, subject);
    if (!b) return c.redirect(landing('login', 'sso=error&code=sso_not_bound'), 302);
    const user = store.users.getById(b.userId);
    if (!user) return c.redirect(landing('login', 'sso=error&code=sso_not_bound'), 302);
    if (user.disabled) return c.redirect(landing('login', 'sso=error&code=sso_user_disabled'), 302);
    store.idps.touchLogin(idp.id, subject);
    sessions.start(c, user.id, user.role);
    c.set('userId', user.id);
    return c.redirect(landing('login', 'sso=ok'), 302);
  });

  r.get('/sso/bindings', requireLogin({ sessions }), requireSession(), (c) => {
    const titles = new Map(store.idps.list().map((i) => [i.id, i.name]));
    return c.json({ items: store.idps.bindingsOfUser(c.get('userId')).map((b) => ({
      idpId: b.idpId, title: titles.get(b.idpId) ?? null, subjectHint: subjectHint(b.subject),
      createdAt: new Date(b.createdAt * 1000).toISOString(), lastLoginAt: b.lastLoginAt ? new Date(b.lastLoginAt * 1000).toISOString() : null,
    })) });
  });

  r.delete('/sso/bindings/:idpId', requireLogin({ sessions }), requireSession(), (c) => {
    const id = parseId(c.req.param('idpId'));
    const v = c.get('viewer');
    const mine = store.idps.bindingsOfUser(v.userId);
    if (id === null || !mine.some((b) => b.idpId === id)) return apiError(c, 404, 'not_found', '没有这个绑定');
    if (!v.isAdmin && passwordAuthBlocked(store, sso)) {
      const usableIds = new Set(sso.usable().map((i) => i.id));
      if (mine.filter((b) => usableIds.has(b.idpId) && b.idpId !== id).length === 0) {
        return apiError(c, 409, 'sso_last_binding', '管理员禁止了密码登录，解绑最后一个登录方式后你将无法登录');
      }
    }
    store.idps.unbind(id, v.userId);
    return c.json({ ok: true });
  });

  r.post('/sso/:id/bind', requireLogin({ sessions }), requireSession(), (c) => {
    const id = parseId(c.req.param('id'));
    const v = c.get('viewer');
    const idp = id === null ? null : store.idps.get(id);
    const { url, state } = sso.start(idp, { mode: 'bind', userId: v.userId, sessionHash: v.sessionHash });
    setCookie(c, STATE_COOKIE, state, { ...cookieOpts, maxAge: Math.floor(FLOW_TTL_MS / 1000) });
    return c.json({ url });
  });

  r.get('/sso/:id/start', (c) => {
    if (limited(c)) return apiError(c, 429, 'rate_limited', '请求太频繁了，请稍后再试');
    const id = parseId(c.req.param('id'));
    const idp = id === null ? null : store.idps.get(id);
    const { url, state } = sso.start(idp, { mode: 'login' });
    setCookie(c, STATE_COOKIE, state, { ...cookieOpts, maxAge: Math.floor(FLOW_TTL_MS / 1000) });
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
    return c.redirect(url, 302);
  });

  return r;
}

// 管理员：身份提供方（idp 表）与绑定。只认浏览器会话（令牌即使有 admin 范围也不行，见 pat.mjs）。
//   GET    /api/admin/idps                  → { items: IdpAdmin[], redirectUri }
//   GET    /api/admin/idps/schema           → { fields: [{ key, type, required, secret, labelKey, helpKey }] }（表单与三语文案）
//   POST   /api/admin/idps/discover         {issuer} → { issuer, authUrl, tokenUrl, userInfoUrl, jwksUrl, scopesSupported, codeChallengeMethods }
//   POST   /api/admin/idps                  {title, type?（只能 'oauth2'，可省）, clientId, clientSecret, authUrl?, tokenUrl?, userInfoUrl?, scopes?, fieldMapping?, identifierFilter?,
//                                           issuer?, jwksUrl?, verifyIdToken?, pkce?, enabled?} → 201 { idp }
//                                           （给了 issuer 而缺端点时自动做一次 OIDC 发现补上；运行时以保存的端点为准）
//   GET    /api/admin/idps/:id              → { idp }
//   PATCH  /api/admin/idps/:id              同上的任意几项（clientSecret 不带 = 不改）→ { idp }
//   DELETE /api/admin/idps/:id              → { ok: true }（连同它的全部绑定）
//   POST   /api/admin/idps/:id/test         → { ok, checks: [{ endpoint, ok, status, reason }] }（只测发现与端点可达，不走登录）
//   GET    /api/admin/idps/:id/bindings     → { items: [{ userId, username, displayName, subject, createdAt, createdBy, lastLoginAt }] }
//   PUT    /api/admin/idps/:id/bindings/:userId  {subject} → { binding }（预先填好这个用户在该提供方上的 identifier；覆盖原有的）
//   DELETE /api/admin/idps/:id/bindings/:userId  → { ok: true }
// IdpAdmin = { id, title, type: 'oauth2', enabled, usable, identifierFilter, clientId, hasClientSecret, authUrl, tokenUrl, userInfoUrl, scopes,
//              fieldMapping: {identifier, displayName, email, avatarUrl}, issuer, jwksUrl, verifyIdToken, pkce, redirectUri, bindings, warnings }
//   warnings：identifier_not_sub（identifier 不是 sub：IdP 侧可改的字段有冒名风险）、incomplete、secret_not_encrypted（迁移来的明文，保存一次就加密）。
export function adminIdpRoutes({ store, sessions, sso }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.use('*', async (c, next) => (c.get('viewer')?.isAdmin ? next() : apiError(c, 403, 'forbidden', '只有管理员能做这件事')));
  r.use('*', requireSession());
  const nf = () => new AppError(404, 'idp_not_found', '没有这个身份提供方');
  const getIdp = (c) => {
    const id = parseId(c.req.param('id'));
    const idp = id === null ? null : store.idps.get(id);
    if (!idp) throw nf();
    return idp;
  };
  const body = async (c) => {
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_idp', '请提交身份提供方的配置');
    return b;
  };

  r.get('/', (c) => c.json({ items: store.idps.list().map(sso.adminView), redirectUri: sso.redirectUri }));
  r.get('/schema', (c) => c.json({ redirectUri: sso.redirectUri, fields: IDP_SCHEMA }));
  r.post('/discover', async (c) => c.json(await sso.discover((await body(c)).issuer)));
  r.post('/', async (c) => {
    let b = await body(c);
    if (typeof b.issuer === 'string' && b.issuer.trim() && (!b.authUrl || !b.tokenUrl || !b.userInfoUrl)) {
      const d = await sso.discover(b.issuer);
      b = { ...b, authUrl: b.authUrl || d.authUrl, tokenUrl: b.tokenUrl || d.tokenUrl, userInfoUrl: b.userInfoUrl || d.userInfoUrl, jwksUrl: b.jwksUrl || d.jwksUrl, issuer: d.issuer };
    }
    const n = sso.normalize(b);
    const id = store.idps.insert({ name: n.name, identifierFilter: n.identifierFilter, config: n.cfg });
    return c.json({ idp: sso.adminView(store.idps.get(id)) }, 201);
  });
  r.get('/:id', (c) => c.json({ idp: sso.adminView(getIdp(c)) }));
  r.patch('/:id', async (c) => {
    const idp = getIdp(c);
    const n = sso.normalize(await body(c), idp);
    store.idps.update(idp.id, { name: n.name, identifierFilter: n.identifierFilter, config: n.cfg(idp.id) });
    return c.json({ idp: sso.adminView(store.idps.get(idp.id)) });
  });
  r.delete('/:id', (c) => {
    store.idps.remove(getIdp(c).id);
    return c.json({ ok: true });
  });
  r.post('/:id/test', async (c) => c.json(await sso.test(getIdp(c))));
  r.get('/:id/bindings', (c) => {
    const idp = getIdp(c);
    const list = store.idps.bindingsFor(idp.id);
    const users = store.users.getMany(list.map((b) => b.userId));
    return c.json({ items: list.map((b) => ({
      userId: b.userId, username: users.get(b.userId)?.username ?? null, displayName: users.get(b.userId)?.displayName ?? null, subject: b.subject,
      createdAt: new Date(b.createdAt * 1000).toISOString(), createdBy: b.createdBy, lastLoginAt: b.lastLoginAt ? new Date(b.lastLoginAt * 1000).toISOString() : null,
    })) });
  });
  r.put('/:id/bindings/:userId', async (c) => {
    const idp = getIdp(c);
    const userId = parseId(c.req.param('userId'));
    if (userId === null || !store.users.getById(userId)) return apiError(c, 404, 'user_not_found', '没有这个用户');
    const b = await body(c);
    if (Object.keys(b).some((k) => k !== 'subject') || typeof b.subject !== 'string' || !b.subject.trim() || b.subject.length > 256 || /[\u0000-\u001f\u007f]/.test(b.subject)) {
      return apiError(c, 400, 'bad_subject', '请填写这个用户在身份提供方那边的 identifier（例如 sub），最长 256');
    }
    store.idps.bind(idp.id, b.subject.trim(), userId, c.get('userId'), { replace: true });
    const hit = store.idps.findBySubject(idp.id, b.subject.trim());
    return c.json({ binding: { idpId: idp.id, userId, subject: hit.subject, createdAt: new Date(hit.createdAt * 1000).toISOString(), createdBy: hit.createdBy } });
  });
  r.delete('/:id/bindings/:userId', (c) => {
    const idp = getIdp(c);
    const userId = parseId(c.req.param('userId'));
    if (userId === null || !store.idps.unbind(idp.id, userId)) return apiError(c, 404, 'not_found', '没有这个绑定');
    return c.json({ ok: true });
  });
  return r;
}

// 身份提供方表单的元数据（0.26.2 每个提供方 13 项 + NWeb 的 4 项）。字典键 settings.idp.<key>.label / .help。
// 这里的每个键创建 / 修改接口都收（fieldMapping.* 在请求体里写成嵌套对象 fieldMapping:{…}）；type 只能是 IDP_TYPES 里的值（现在只有 oauth2），可以不带。
export const IDP_SCHEMA = Object.freeze([
  ['title', 'string', true, false, 'memos'], ['identifierFilter', 'string', false, false, 'memos'], ['clientId', 'string', true, false, 'memos'],
  ['clientSecret', 'string', true, true, 'memos'], ['authUrl', 'url', true, false, 'memos'], ['tokenUrl', 'url', true, false, 'memos'],
  ['userInfoUrl', 'url', true, false, 'memos'], ['scopes', 'stringList', false, false, 'memos'], ['fieldMapping.identifier', 'string', true, false, 'memos'],
  ['fieldMapping.displayName', 'string', false, false, 'memos'], ['fieldMapping.email', 'string', false, false, 'memos'], ['fieldMapping.avatarUrl', 'string', false, false, 'memos'],
  ['type', 'enum', true, false, 'memos'],
  ['enabled', 'bool', false, false, 'nweb'], ['issuer', 'url', false, false, 'nweb'], ['jwksUrl', 'url', false, false, 'nweb'], ['verifyIdToken', 'bool', false, false, 'nweb'], ['pkce', 'bool', false, false, 'nweb'],
].map(([key, type, required, secret, origin]) => Object.freeze({ key, type, required, secret, origin, labelKey: `settings.idp.${key}.label`, helpKey: `settings.idp.${key}.help`,
  ...(key === 'type' ? { options: IDP_TYPES.map((value) => ({ value, labelKey: `settings.idp.type.option.${value}` })), default: IDP_TYPES[0] } : {}),
  ...(key === 'fieldMapping.identifier' ? { default: 'sub' } : {}), ...(key === 'pkce' || key === 'enabled' ? { default: true } : {}), ...(key === 'verifyIdToken' ? { default: false } : {}),
  ...(key === 'scopes' ? { default: ['openid', 'profile', 'email'] } : {}) })));
