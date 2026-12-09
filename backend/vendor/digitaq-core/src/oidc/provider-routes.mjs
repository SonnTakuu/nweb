// 提供方的路由（挂在宿主根上，不在 /api 下）：
//   GET  /.well-known/openid-configuration   发现文档
//   GET  /oauth/jwks                         公钥
//   GET  /oauth/authorize                    授权（没登录 → 登录页；第三方首次 → 确认页；否则直接带授权码回跳）
//   POST /oauth/login                        登录页提交（宿主校验密码、建立宿主自己的会话）
//   POST /oauth/consent                      确认页提交
//   POST /oauth/token                        换令牌／刷新
//   GET|POST /oauth/userinfo                 用户信息
//   POST /oauth/revoke                       撤销
//   GET  /oauth/logout                       登出（结束宿主会话、可选撤销这个人的全部授权，回跳登记过的地址）
// 宿主给：session.current(c) → {userId}|null；session.login(c, username, password) → userId（失败抛 AppError）；session.logout(c)。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { loginPage, consentPage, errorPage } from './pages.mjs';

const PENDING_TTL_MS = 10 * 60 * 1000;
const eq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function providerRoutes({ Hono, provider, session, users, brand = 'TYDD', now = () => Date.now() }) {
  const app = new Hono();
  const pending = new Map(); // rid → { req, csrf, at, userId? }
  const prune = () => { const t = now(); for (const [k, v] of pending) if (t - v.at > PENDING_TTL_MS) pending.delete(k); while (pending.size > 2000) pending.delete(pending.keys().next().value); };
  const noStore = (c) => { c.header('cache-control', 'no-store'); c.header('pragma', 'no-cache'); };
  const html = (c, body, status = 200) => { noStore(c); c.header('x-frame-options', 'DENY'); c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' *; frame-ancestors 'none'"); return c.html(body, status); };
  const oauthJson = (c, err) => { noStore(c); return c.json({ error: err.code, error_description: err.message }, err.status === 401 ? 401 : 400); };
  const formOf = async (c) => new URLSearchParams(await c.req.text().catch(() => ''));

  app.get('/.well-known/openid-configuration', (c) => c.json(provider.discovery()));
  app.get('/oauth/jwks', (c) => { c.header('cache-control', 'public, max-age=600'); return c.json(provider.jwks()); });

  // 登录、同意齐了就发码；否则出相应页面。
  function proceed(c, rid) {
    const p = pending.get(rid);
    if (!p) return html(c, errorPage({ brand, message: '这次登录已过期，请回到原来的应用重新点登录。' }), 400);
    const s = session.current(c);
    const client = provider.clientRow(p.req.clientId);
    if (!client) return html(c, errorPage({ brand, message: '这个应用已经不能用 TYDD 登录了。' }), 400);
    if (!s || p.req.prompt.includes('login') && !p.loggedInHere) {
      if (p.req.prompt.includes('none')) { pending.delete(rid); return c.redirect(errorUrl(p.req, 'login_required')); }
      return html(c, loginPage({ brand, clientName: client.name, rid, csrf: p.csrf }));
    }
    if (p.req.prompt.includes('consent') || !provider.consented(s.userId, client, p.req.scopes)) {
      if (p.req.prompt.includes('none')) { pending.delete(rid); return c.redirect(errorUrl(p.req, 'consent_required')); }
      const u = users.get(s.userId);
      p.userId = s.userId;
      return html(c, consentPage({ brand, clientName: client.name, scopes: p.req.scopes, rid, csrf: p.csrf, who: u?.displayName || u?.username || '' }));
    }
    pending.delete(rid);
    return c.redirect(provider.issueCode(s.userId, p.req, p.authTime ?? undefined));
  }
  const errorUrl = (req, e) => { const u = new URL(req.redirectUri); u.searchParams.set('error', e); if (req.state) u.searchParams.set('state', req.state); return u.href; };

  app.get('/oauth/authorize', (c) => {
    prune();
    let r;
    try { r = provider.checkAuthorize(c.req.query()); } catch (e) {
      if (e instanceof AppError) return html(c, errorPage({ brand, message: `这个登录请求不对：${e.message}` }), 400);
      throw e;
    }
    if (r.errorUrl) return c.redirect(r.errorUrl);
    const rid = randomBytes(18).toString('base64url');
    pending.set(rid, { req: r.req, csrf: randomBytes(18).toString('base64url'), at: now() });
    return proceed(c, rid);
  });

  app.post('/oauth/login', async (c) => {
    const f = await formOf(c);
    const rid = f.get('rid') || '';
    const p = pending.get(rid);
    if (!p || !eq(f.get('csrf') || '', p.csrf)) return html(c, errorPage({ brand, message: '这次登录已过期，请回到原来的应用重新点登录。' }), 400);
    const client = provider.clientRow(p.req.clientId);
    try {
      await session.login(c, String(f.get('username') || '').slice(0, 256), String(f.get('password') || '').slice(0, 1024));
    } catch (e) {
      if (!(e instanceof AppError) && !(Number.isInteger(e?.status) && typeof e?.code === 'string')) throw e;
      return html(c, loginPage({ brand, clientName: client?.name ?? '', rid, csrf: p.csrf, error: e.message || '登录没成功', username: f.get('username') || '' }), e.status === 429 ? 429 : 401);
    }
    p.loggedInHere = true;
    p.authTime = Math.floor(now() / 1000);
    return c.redirect(`/oauth/resume?rid=${encodeURIComponent(rid)}`, 303);
  });
  app.get('/oauth/resume', (c) => proceed(c, c.req.query('rid') || ''));

  app.post('/oauth/consent', async (c) => {
    const f = await formOf(c);
    const rid = f.get('rid') || '';
    const p = pending.get(rid);
    const s = session.current(c);
    if (!p || !eq(f.get('csrf') || '', p.csrf) || !s || s.userId !== p.userId) return html(c, errorPage({ brand, message: '这次授权已过期，请回到原来的应用重新点登录。' }), 400);
    pending.delete(rid);
    if (f.get('decision') !== 'allow') return c.redirect(errorUrl(p.req, 'access_denied'), 303);
    provider.grantConsent(s.userId, p.req.clientId, p.req.scopes);
    return c.redirect(provider.issueCode(s.userId, p.req, p.authTime ?? undefined), 303);
  });

  app.post('/oauth/token', async (c) => {
    noStore(c);
    try { return c.json(provider.token(await formOf(c), c.req.header('authorization'))); }
    catch (e) { if (e instanceof AppError) return oauthJson(c, e); throw e; }
  });
  const userinfo = async (c) => {
    noStore(c);
    let raw = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '')?.[1];
    if (!raw && c.req.method === 'POST') raw = (await formOf(c)).get('access_token');
    try { return c.json(provider.userinfo(raw || '')); }
    catch (e) { if (e instanceof AppError) { c.header('www-authenticate', 'Bearer error="invalid_token"'); return c.json({ error: 'invalid_token' }, 401); } throw e; }
  };
  app.get('/oauth/userinfo', userinfo);
  app.post('/oauth/userinfo', userinfo);
  app.post('/oauth/revoke', async (c) => {
    try { provider.revoke(await formOf(c), c.req.header('authorization')); return c.body(null, 200); }
    catch (e) { if (e instanceof AppError) return oauthJson(c, e); throw e; }
  });
  // 登出：结束 TYDD 的会话；everywhere=1 时这个人在所有应用的授权一并作废。回跳只去登记过的地址。
  app.get('/oauth/logout', (c) => {
    const q = c.req.query();
    const s = session.current(c);
    if (s && q.everywhere === '1') provider.revokeAllForUser(s.userId);
    if (s) session.logout(c);
    const to = provider.logoutTarget(q);
    if (to) { const u = new URL(to); if (q.state) u.searchParams.set('state', q.state); return c.redirect(u.href); }
    return html(c, errorPage({ brand, message: '已退出登录。' }));
  });
  return app;
}
