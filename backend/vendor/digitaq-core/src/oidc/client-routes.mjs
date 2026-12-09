// 登录方的路由（挂在 /api/auth/sso 下；前端是 NWEB 那套登录页，按钮已有：/api/auth/sso/<id>/start，回来落在 /#sso=ok|error&code=…）。
//   GET    /<id>/start      去 TYDD 登录（已在 TYDD 登录 → 不出页面直接回来）
//   POST   /<id>/bind       已登录的人把本地账号连到 TYDD → { url }（前端整页跳过去，回来落在 /settings/#sso=bound）
//   GET    /callback        TYDD 回跳
//   GET    /tydd/status     我连没连（{ linked, sub, hasToken }）
//   GET    /bindings        设置页「单点登录」一节用：{ items: [{ idpId, title, subjectHint, createdAt, lastLoginAt }] }
//   DELETE /bindings/<id>   断开（撤销刷新令牌）
// 宿主给：resolveUser({ claims, mode, userId }) → 本地 userId（首次 TYDD 登录时建立或绑定；拒绝时抛 OidcLoginError）；
//         startSession(c, userId)；currentUserId(c)。
import { OidcLoginError, STATE_COOKIE } from './client.mjs';

const cookieOf = (c, name) => {
  const h = c.req.header('cookie') || '';
  for (const part of h.split(/;\s*/)) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1)); }
  return null;
};

export function clientRoutes({ Hono, client, links, idpId = 'tydd', resolveUser, startSession, currentUserId, cookieSecure = true, log = () => {} }) {
  const app = new Hono();
  const setState = (c, v, maxAge = 600) => c.header('set-cookie', `${STATE_COOKIE}=${v}; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`, { append: true });
  const land = (mode, code) => (mode === 'link' ? (code ? `/settings/#sso=error&code=${code}` : '/settings/#sso=bound') : (code ? `/#sso=error&code=${code}` : '/#sso=ok'));

  app.get(`/${idpId}/start`, async (c) => {
    try {
      const { url, state } = await client.start({ mode: 'login' });
      setState(c, state);
      return c.redirect(url);
    } catch (e) { if (e instanceof OidcLoginError) return c.redirect(land('login', e.code)); throw e; }
  });
  app.post(`/${idpId}/bind`, async (c) => {
    const uid = currentUserId(c);
    if (!uid) return c.json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401);
    try {
      const { url, state } = await client.start({ mode: 'link', userId: uid });
      setState(c, state);
      return c.json({ url });
    } catch (e) { if (e instanceof OidcLoginError) return c.json({ error: { code: e.code, message: '现在连不上 TYDD' } }, 503); throw e; }
  });
  app.get('/callback', async (c) => {
    const q = c.req.query();
    setState(c, '', 0);
    let r;
    try { r = await client.callback({ state: q.state, cookieState: cookieOf(c, STATE_COOKIE), code: q.code, error: q.error, iss: q.iss }); }
    catch (e) { if (e instanceof OidcLoginError) { log({ event: 'tydd_login', code: e.code }); return c.redirect(land(e.mode, e.code)); } throw e; }
    try {
      if (r.mode === 'link') {
        if (currentUserId(c) !== r.userId) throw new OidcLoginError('sso_session_changed', 'link');
        links.link(r.userId, r.claims.sub, r.tokens);
        return c.redirect(land('link'));
      }
      const userId = await resolveUser({ claims: r.claims, mode: 'login' });
      links.link(userId, r.claims.sub, r.tokens);
      startSession(c, userId);
      log({ event: 'tydd_login', code: 'ok', userId });
      return c.redirect(land('login'));
    } catch (e) {
      if (e instanceof OidcLoginError) return c.redirect(land(r.mode, e.code));
      if (e?.code === 'sso_already_linked') return c.redirect(land(r.mode, 'sso_already_linked'));
      throw e;
    }
  });
  app.get('/bindings', (c) => {
    const uid = currentUserId(c);
    if (!uid) return c.json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401);
    const st = links.status(uid);
    const iso = (s) => (s ? new Date(s * 1000).toISOString() : null);
    return c.json({ items: st.linked ? [{ idpId, title: 'TYDD', subjectHint: `${String(st.sub).slice(0, 4)}…`, createdAt: iso(st.linkedAt), lastLoginAt: null }] : [] });
  });
  app.get(`/${idpId}/status`, (c) => {
    const uid = currentUserId(c);
    if (!uid) return c.json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401);
    return c.json({ issuer: client.issuer, ...links.status(uid) });
  });
  app.delete(`/bindings/${idpId}`, async (c) => {
    const uid = currentUserId(c);
    if (!uid) return c.json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401);
    await links.unlink(uid);
    return c.json({ ok: true });
  });
  return app;
}
