// 登录组接口：
//   POST /api/auth/signin    {username, password} → { user }
//   POST /api/auth/signout   → { ok: true }（没登录也返回 ok）
//   GET  /api/auth/me        → { user }
//   POST /api/auth/password  {oldPassword, newPassword} → { ok: true }
//   GET/PATCH /api/auth/profile、GET /api/auth/sessions、DELETE /api/auth/sessions/:id、POST /api/auth/sessions/revoke-others（第三批，见文件末尾）
// user = { id, username, displayName, role: 'admin'|'user', isAdmin, lang, avatarUrl }
//
// 也导出鉴权中间件：
//   identify   认出「谁在请求」：先 Cookie 会话，再 Bearer 个人访问令牌（第四批，src/pat.mjs；有有效 Cookie 时以 Cookie 为准），
//              都没有就是匿名（viewer = null）。新的鉴权方式按同样的形状加进 AUTHENTICATORS。
//   requireSession  只认浏览器会话（令牌请求 403 token_not_allowed）：给 pat.mjs 的路径规则之外再加一道保险。
//   requireLogin / requireAdmin  角色和停用状态每次都从 user 表读（见 session.mjs），变更立即生效。
//
// 登录失败限速（内存计数，重启清零）：
//   - 同一用户名（不区分大小写）15 分钟内失败 5 次 → 之后到窗口结束前，这个用户名的登录（哪怕密码对）都回 429；
//   - 同一来源地址 15 分钟内失败 30 次 → 同上；
//   - 登录成功清掉这个用户名的计数（来源地址的不清）。
//   - 改密码时旧密码输错：按用户 ID 计，15 分钟 5 次。
// 用户名不存在和密码错回同一个错误码 bad_credentials，并且都会做一次 bcrypt 比对（响应时间一样）。
// 密码对、但账号已停用 → 403 login_forbidden（只有知道密码的人才能看到这个区别）。

import { isAvatarDataUri, MAX_AVATAR_BYTES } from '../avatar.mjs';
import { Hono } from 'hono';
import { apiError, AppError } from '../errors.mjs';
import { verifyPassword, burnTime, hashPassword, checkNewPassword, MIN_PASSWORD_LENGTH } from '../password.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { isValidUsername } from '../store/codec.mjs';

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_PER_USER = 5;
export const LOGIN_MAX_PER_ADDR = 30;

export const PASSWORD_MESSAGES = {
  bad_password: '请设置密码',
  password_too_short: `密码至少要 ${MIN_PASSWORD_LENGTH} 位`,
  password_too_long: '密码太长了（最多 72 字节）',
};
export const passwordError = (code) => new AppError(400, code, PASSWORD_MESSAGES[code]);

// ---- 鉴权 ----

// 每个鉴权方式：(c, deps) → { viewer } | { error } | null（不是这种方式，交给下一个）。
const cookieAuth = (c, { sessions }) => {
  if (!sessions.hasCookie(c)) return null;
  const s = sessions.current(c);
  return s ? { viewer: { userId: s.userId, isAdmin: s.isAdmin, via: 'session', sessionHash: s.idHash } } : null;
};
// 个人访问令牌（第四批，src/pat.mjs）：Authorization: Bearer nweb_pat_…（迁移来的 memos_pat_… 也认）。
// 校验哈希、过期、撤销、用户未停用、这个接口要的范围；令牌请求不建立 Cookie 会话。服务对象挂在 sessions.pat 上（server.mjs 装配），
// 这样所有 requireLogin({ sessions }) 的调用点不用改签名。没装配时（只有极简的测试会这样）带 Bearer 一律 401。
const bearerAuth = (c, { sessions }) => {
  const h = c.req.header('authorization');
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  if (!sessions?.pat) return { error: new AppError(401, 'bad_token', '访问令牌无效、已过期或已撤销') };
  return sessions.pat.authenticate(c);
};
const AUTHENTICATORS = [cookieAuth, bearerAuth];

// 隔离账号（示例账号）只能走这张白名单里的接口；其余一律 403（拿不准的接口都不给）。
// 白名单里的接口，数据层面也已按「只看隔离账号的东西」收紧（store/acl.mjs 的 sameSide）。
// 排除项：/api/settings/family-sharing（家人名单）、/api/posts/…/participants 以外的都走数据层过滤。
const ISOLATED_ALLOW = [
  /^\/api\/(config|health|setup)(\/|$)/,
  /^\/api\/auth(\/|$)/,
  /^\/api\/posts(\/|$)/,
  /^\/api\/attachments(\/|$)/,
  /^\/api\/inbox(\/|$)/,
  /^\/api\/journal(\/|$)/,
  /^\/api\/chat(\/|$)/,
  /^\/api\/photos(\/|$)/,
  /^\/api\/immich(\/|$)/,
  /^\/api\/videos(\/|$)/,
  /^\/api\/emby(\/|$)/,
  /^\/api\/media(\/|$)/,
  /^\/api\/embed(\/|$)/,
  /^\/api\/sets(\/|$)/,
  /^\/api\/geo(\/|$)/,
  /^\/api\/push(\/|$)/,
  /^\/api\/settings(\/|$)/,
];
const ISOLATED_DENY = [
  /^\/api\/chat\/(live|agent|work)(\/|$)/,
  /^\/api\/settings\/family-sharing(\/|$)/,
  /^\/api\/photos\/(backup|phone-sync|albums\/shared|partners)(\/|$)/,
  /^\/api\/auth\/(sso|idps)(\/|$)/,
];
export const isolatedMayCall = (path) => ISOLATED_ALLOW.some((re) => re.test(path)) && !ISOLATED_DENY.some((re) => re.test(path));

export function resolveViewer(c, deps) {
  for (const auth of AUTHENTICATORS) {
    const r = auth(c, deps);
    if (!r) continue;
    if (r.error) throw r.error;
    const viewer = r.viewer;
    const iso = deps.sessions?.isolatedIds?.();
    if (iso) {
      viewer.isoIds = iso;
      if (iso.has(viewer.userId) && !isolatedMayCall(c.req.path)) throw new AppError(403, 'isolated_account', '这个账号不能使用这个功能');
    }
    return viewer;
  }
  return null;
}

// 全局关口（server.mjs 挂在 /api/* 前面）：不走 identify / requireLogin 的路由（比如 /api/public/*）也拦得住隔离账号。
// 只看 Cookie 会话（访问令牌走 resolveViewer；隔离账号不能建令牌）。
export function isolationGuard({ sessions }) {
  return async (c, next) => {
    if (sessions.hasCookie(c)) {
      const s = sessions.current(c);
      const iso = s && sessions.isolatedIds();
      if (iso?.has(s.userId) && !isolatedMayCall(c.req.path)) throw new AppError(403, 'isolated_account', '这个账号不能使用这个功能');
    }
    await next();
  };
}

// 匿名也放行（viewer 为 null）。
export function identify(deps) {
  return async (c, next) => {
    const viewer = resolveViewer(c, deps);
    c.set('viewer', viewer);
    c.set('userId', viewer?.userId ?? null);
    await next();
  };
}

export function requireLogin(deps) {
  return async (c, next) => {
    const viewer = resolveViewer(c, deps);
    if (!viewer) return apiError(c, 401, 'unauthenticated', '请先登录');
    c.set('viewer', viewer);
    c.set('userId', viewer.userId);
    await next();
  };
}

// 必须放在 requireLogin 后面：只认 Cookie 会话（改密码、令牌管理、webhook、SSO 绑定这些敏感操作）。
export function requireSession() {
  return async (c, next) => {
    if (c.get('viewer')?.via !== 'session') return apiError(c, 403, 'token_not_allowed', '这个接口不接受访问令牌，请在浏览器里登录后操作');
    await next();
  };
}

// 必须放在 requireLogin 后面。
export function requireAdmin() {
  return async (c, next) => {
    if (!c.get('viewer')?.isAdmin) return apiError(c, 403, 'forbidden', '只有管理员能做这件事');
    await next();
  };
}

// 给 /me、登录、引导页返回的当前用户。
export function presentMe(user, settings) {
  return {
    id: user.id, username: user.username, displayName: user.displayName, role: user.role,
    isAdmin: user.role === 'admin', lang: settings.getAll(user.id).lang, avatarUrl: user.avatarUrl,
  };
}

export function authRoutes({ store, sessions, settings, config, now, sso }) {
  const r = new Hono();
  const byUser = createLimiter({ max: LOGIN_MAX_PER_USER, windowMs: LOGIN_WINDOW_MS, now });
  const byAddr = createLimiter({ max: LOGIN_MAX_PER_ADDR, windowMs: LOGIN_WINDOW_MS, now });
  const pwChange = createLimiter({ max: LOGIN_MAX_PER_USER, windowMs: LOGIN_WINDOW_MS, now });
  const tooMany = (ms) => new AppError(429, 'rate_limited', '尝试次数太多了，请稍后再试', { 'retry-after': String(Math.ceil(ms / 1000)) });

  async function signin(c) {
    const body = await c.req.json().catch(() => null);
    const username = body?.username;
    const password = body?.password;
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password
        || username.length > 256 || password.length > 1024) {
      return apiError(c, 400, 'bad_request', '请输入用户名和密码');
    }
    const name = username.trim();
    const userKey = name.toLowerCase();
    const addrKey = clientAddr(c, config.trustProxy);
    const wait = Math.max(byUser.blocked(userKey), byAddr.blocked(addrKey));
    if (wait) throw tooMany(wait);

    const auth = store.users.getAuth(name);
    const ok = auth ? await verifyPassword(password, auth.passwordHash) : await burnTime(password);
    if (!ok) {
      byUser.hit(userKey);
      byAddr.hit(addrKey);
      return apiError(c, 401, 'bad_credentials', '用户名或密码不对');
    }
    byUser.reset(userKey);
    if (auth.disabled) return apiError(c, 403, 'login_forbidden', '这个账号现在不能登录，请联系管理员');
    // 禁止密码登录（第四批起生效；照 0.26.2 只挡普通用户，管理员照常能用密码登录）：实例设置打开、并且至少有一个可用的身份提供方时才生效。
    // 和 0.26.2 一样在密码校验之后判断（只有知道密码的人才看得到这个区别）。
    if (auth.role !== 'admin' && sso && store.instance.general().disallowPasswordAuth === true && sso.usable().length > 0) {
      return apiError(c, 403, 'password_auth_disabled', '管理员关闭了密码登录，请用页面上的单点登录方式登录');
    }
    sessions.start(c, auth.id, auth.role);
    c.set('userId', auth.id);
    return c.json({ user: presentMe(store.users.getById(auth.id), settings) });
  }
  r.post('/signin', signin);

  const signout = (c) => {
    sessions.end(c);
    return c.json({ ok: true });
  };
  r.post('/signout', signout);

  r.get('/me', requireLogin({ sessions }), (c) => {
    const user = store.users.getById(c.get('userId'));
    return c.json({ user: presentMe(user, settings) });
  });

  // 本人改密码：必须验旧密码（修 §4.1-2）。成功后这个用户在其他设备上的会话全部失效，当前这台保留。
  r.post('/password', requireLogin({ sessions }), requireSession(), async (c) => {
    const body = await c.req.json().catch(() => null);
    const { oldPassword, newPassword } = body ?? {};
    if (typeof oldPassword !== 'string' || !oldPassword || oldPassword.length > 1024) return apiError(c, 400, 'bad_request', '请输入当前密码');
    const problem = checkNewPassword(newPassword);
    if (problem) throw passwordError(problem);
    const viewer = c.get('viewer');
    const key = String(viewer.userId);
    const wait = pwChange.blocked(key);
    if (wait) throw tooMany(wait);
    if (!(await verifyPassword(oldPassword, store.users.getPasswordHash(viewer.userId)))) {
      pwChange.hit(key);
      return apiError(c, 400, 'wrong_password', '当前密码不对');
    }
    pwChange.reset(key);
    store.users.setPasswordHash(viewer.userId, await hashPassword(newPassword));
    sessions.endAllForUser(viewer.userId, { except: viewer.sessionHash });
    return c.json({ ok: true });
  });

  // ---- 本人资料（第三批；0.26.2 UpdateUser 的 username / display_name / email / avatar_url / description）----
  //   GET   /api/auth/profile → { profile: { id, username, displayName, email, avatarUrl, description }, can: { changeUsername, changeDisplayName } }
  //   PATCH /api/auth/profile {username?, displayName?, email?, avatarUrl?, description?} → 同 GET
  //   实例设置 GENERAL.disallowChangeUsername / disallowChangeNickname 打开时，普通用户改这两项 → 403 username_change_disabled /
  //   nickname_change_disabled（0.26.2 管理员也受限；NWeb 让管理员不受限，02 §2a）。改密码仍走 POST /api/auth/password。
  const profileCan = (viewer) => {
    const g = store.instance.general();
    return { changeUsername: viewer.isAdmin || !g.disallowChangeUsername, changeDisplayName: viewer.isAdmin || !g.disallowChangeNickname };
  };
  r.get('/profile', requireLogin({ sessions }), (c) => c.json({ profile: store.users.getProfile(c.get('userId')), can: profileCan(c.get('viewer')) }));
  r.patch('/profile', requireLogin({ sessions }), requireSession(), async (c) => {
    const viewer = c.get('viewer');
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) return apiError(c, 400, 'bad_request', '请提交要修改的资料');
    const unknown = Object.keys(body).find((k) => !PROFILE_KEYS.includes(k));
    if (unknown) return apiError(c, 400, 'bad_request', `不能修改「${String(unknown).slice(0, 40)}」`);
    const changes = checkProfile(body); // 抛 400
    const can = profileCan(viewer);
    if (changes.username !== undefined && !can.changeUsername) return apiError(c, 403, 'username_change_disabled', '管理员关闭了修改用户名');
    if (changes.displayName !== undefined && !can.changeDisplayName) return apiError(c, 403, 'nickname_change_disabled', '管理员关闭了修改显示名');
    store.users.updateProfile(viewer.userId, changes);
    return c.json({ profile: store.users.getProfile(viewer.userId), can });
  });

  // ---- 已登录设备（第三批；0.26.2 没有会话管理接口，NWeb 用自己的 nweb_session）----
  //   GET    /api/auth/sessions                → { items: [{ id, current, createdAt, lastSeenAt, expiresAt, device: {browser, os, type}, userAgent, addrPrefix }] }
  //   DELETE /api/auth/sessions/:id            → { ok, current }（退出这台；是当前这台时同时清掉 Cookie）；不是自己的 / 不存在 → 404
  //   POST   /api/auth/sessions/revoke-others  → { removed }（退出除当前这台以外的全部）
  r.get('/sessions', requireLogin({ sessions }), requireSession(), (c) => {
    const v = c.get('viewer');
    return c.json({ items: sessions.listForUser(v.userId, v.sessionHash) });
  });
  r.delete('/sessions/:id', requireLogin({ sessions }), requireSession(), (c) => {
    const v = c.get('viewer');
    const id = c.req.param('id');
    const res = /^[A-Za-z0-9_-]{22}$/.test(id) ? sessions.endById(v.userId, id, v.sessionHash) : { removed: false };
    if (!res.removed) return apiError(c, 404, 'not_found', '没有这台设备的登录');
    if (res.wasCurrent) sessions.end(c);
    return c.json({ ok: true, current: res.wasCurrent });
  });
  r.post('/sessions/revoke-others', requireLogin({ sessions }), requireSession(), (c) => {
    const v = c.get('viewer');
    return c.json({ removed: sessions.endAllForUser(v.userId, { except: v.sessionHash }) });
  });

  return r;
}

// ---- 资料字段的校验（第三批）----
export const PROFILE_KEYS = Object.freeze(['username', 'displayName', 'email', 'avatarUrl', 'description']);
export { MAX_AVATAR_BYTES };
export const MAX_DESCRIPTION = 1000;
export function checkProfile(body) {
  const bad = (code, m) => new AppError(400, code, m);
  const out = {};
  if (Object.hasOwn(body, 'username')) {
    if (!isValidUsername(body.username)) throw bad('bad_username', '用户名只能用字母、数字和连字符（不能以连字符开头或结尾），最多 32 位');
    out.username = body.username;
  }
  if (Object.hasOwn(body, 'displayName')) {
    const t = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    if (!t || [...t].length > 64 || /[\u0000-\u001f\u007f]/.test(t)) throw bad('bad_display_name', '显示名不能是空的，最多 64 个字');
    out.displayName = t;
  }
  if (Object.hasOwn(body, 'email')) {
    const e = typeof body.email === 'string' ? body.email.trim() : null;
    if (e === null || e.length > 254 || (e !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) throw bad('bad_email', '邮箱格式不对');
    out.email = e;
  }
  if (Object.hasOwn(body, 'description')) {
    if (typeof body.description !== 'string' || [...body.description].length > MAX_DESCRIPTION || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.description)) {
      throw bad('bad_description', `简介最多 ${MAX_DESCRIPTION} 个字`);
    }
    out.description = body.description.replace(/\r\n?/g, '\n').trim();
  }
  if (Object.hasOwn(body, 'avatarUrl')) {
    // 0.26.2：data URI，只收 png / jpeg / jpg / gif / webp（防 XSS）。NWeb 另外核对文件头、限制大小；'' = 去掉头像。
    const v = body.avatarUrl;
    if (v !== '' && !isAvatarDataUri(v)) {
      throw bad('bad_avatar', `头像要是 PNG / JPEG / GIF / WebP 的 data URI，最大 ${MAX_AVATAR_BYTES / 1024} KiB`);
    }
    out.avatarUrl = v;
  }
  return out;
}
