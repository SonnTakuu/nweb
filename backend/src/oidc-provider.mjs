// TYDD 当「家庭中心」：OpenID 提供方（digitaq-core oidc）＋跨 App 接口（digitaq-core connect）。
// 开关：NWEB_OIDC_PROVIDER=on（默认关；关着时这些路径都不存在，和以前一样）。
// 客户端登记：NWEB_OIDC_CLIENTS，分号分隔，每个「client_id|名字|回调地址(逗号分隔)|密钥」；密钥留空＝公开客户端（原生 App，只靠 PKCE）。
//   全家桶部署按这个自动登记（同一家的 App，firstParty：不弹确认页）。也可以运行中用 provider.upsertClient 登记。
// 访问令牌当 Bearer 用在 TYDD 自己的接口上：notes:read／notes:write 等同个人访问令牌的 posts:read／posts:write（路径规则沿用 pat.mjs）。
import { Hono } from 'hono';
import { createOidcProvider, mapScopes } from '#digitaq-core/oidc/provider.mjs';
import { providerRoutes } from '#digitaq-core/oidc/provider-routes.mjs';
import { looksLikeJwt } from '#digitaq-core/oidc/jwt.mjs';
import { wishpoolRoutes, WISHPOOL_CONNECT_V1 } from '#digitaq-core/wishpool/index.mjs';
import { createFamilyCalendar, connectRoutes, bearerOrSession, chatConnectRoutes } from '#digitaq-core/connect/index.mjs';
import { createConnectChat } from './connect-chat.mjs';
import { AppError } from './errors.mjs';
import { seal, open } from './secret-box.mjs';
import { verifyPassword, burnTime } from './password.mjs';
import { createLimiter, clientAddr } from './ratelimit.mjs';
import { requirementOf, satisfies } from './pat.mjs';
import { isAdminRole } from './store/codec.mjs';

export { parseOidcClients } from './oidc-clients.mjs';

export function mountOidcProvider(app, { db, config, store, sessions, wishpool = null, chatModule = null, log = () => {}, now = () => Date.now() }) {
  if (config.oidcProvider?.enabled !== true) return null;
  const users = { get: (id) => { const u = store.users.getById(id); return u && { ...u, disabled: u.disabled || !store.users.isFamily(id) }; } };
  const key = config.secretKey;
  const provider = createOidcProvider({ db, issuer: config.publicOrigin, users, secrets: { seal: (t, aad) => seal(key, t, aad), open: (t, aad) => open(key, t, aad) }, now });
  for (const c of config.oidcProvider.clients ?? []) provider.upsertClient(c);

  // 登录页的密码校验：和 /api/auth/signin 同一套（限速、停用、禁止密码登录只挡普通用户）。
  const byUser = createLimiter({ max: 5, windowMs: 15 * 60 * 1000, now });
  const byAddr = createLimiter({ max: 30, windowMs: 15 * 60 * 1000, now });
  const session = {
    current: (c) => { const s = sessions.current(c); return s ? { userId: s.userId } : null; },
    async login(c, username, password) {
      const name = username.trim();
      if (!name || !password) throw new AppError(400, 'bad_request', '请输入用户名和密码');
      const addr = clientAddr(c, config.trustProxy);
      const wait = Math.max(byUser.blocked(name.toLowerCase()), byAddr.blocked(addr));
      if (wait) throw new AppError(429, 'rate_limited', '尝试次数太多了，请稍后再试');
      const auth = store.users.getAuth(name);
      const ok = auth ? await verifyPassword(password, auth.passwordHash) : await burnTime(password);
      if (!ok) { byUser.hit(name.toLowerCase()); byAddr.hit(addr); throw new AppError(401, 'bad_credentials', '用户名或密码不对'); }
      byUser.reset(name.toLowerCase());
      if (auth.disabled) throw new AppError(403, 'login_forbidden', '这个账号现在不能登录，请联系管理员');
      if (!isAdminRole(auth.role) && store.instance.general().disallowPasswordAuth === true) throw new AppError(403, 'password_auth_disabled', '管理员关闭了密码登录');
      sessions.start(c, auth.id, auth.role);
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'oidc_login', userId: auth.id }));
      return auth.id;
    },
    logout: (c) => sessions.end(c),
  };
  const brand = config.oidcProvider.brand || 'TYDD';
  app.route('/', providerRoutes({ Hono, provider, session, users, brand, now }));

  // 跨 App：家人名单（本实例启用的家人）、家族日历。
  const calendar = createFamilyCalendar({ db, now });
  const family = { members: () => store.users.list().filter((u) => !u.disabled && store.users.isFamily(u.id)) };
  const authenticate = bearerOrSession({ provider, sessionUserId: (c) => sessions.current(c)?.userId ?? null });
  // 许愿池 connect 面（T-373）：SDGs 用宇点令牌读写；范围沿用 family:read；要挂在 /api/connect/v1 前面。
  if (wishpool) app.route(WISHPOOL_CONNECT_V1, wishpoolRoutes({ wishpool, auth: (c) => String(authenticate(c, 'family:read').userId), face: 'connect' }));
  app.route('/api/connect/v1', connectRoutes({ Hono, authenticate, family, calendar, publicOrigin: config.publicOrigin }));
  // 聊天（T-372，范围 chat:read／chat:write）：SDGs 凭宇点令牌读写 Home 的同一份聊天；只开「我和妻子」「我和 Sora」两条。
  if (chatModule) app.route('/api/connect/v1/chat', chatConnectRoutes({ Hono, authenticate, chat: createConnectChat({ db, chat: chatModule.chat, hub: chatModule.hub }) }));

  // 把 OIDC 访问令牌接进 NWEB 的 Bearer 鉴权（routes/auth.mjs 从 sessions.pat 取）：是 JWT 写法就按 OIDC 验，否则交给个人访问令牌。
  const pat = sessions.pat;
  sessions.pat = {
    ...pat,
    authenticate(c) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '');
      if (!m || !looksLikeJwt(m[1])) return pat.authenticate(c);
      let at;
      try { at = provider.verifyAccessToken(m[1]); } catch { return { error: new AppError(401, 'bad_token', '访问令牌无效、已过期或已撤销') }; }
      const scopes = mapScopes(at.scopes);
      const need = requirementOf(c.req.method, c.req.path);
      if (need.kind === 'deny' || need.kind === 'admin') return { error: new AppError(403, 'token_not_allowed', '这个接口不接受访问令牌，请在浏览器里登录后操作') };
      if (!satisfies(scopes, need)) return { error: new AppError(403, 'token_scope', '这个令牌的权限范围不包括这个操作') };
      return { viewer: { userId: at.userId, isAdmin: false, via: 'token', tokenId: `oidc:${at.clientId}`, scopes } };
    },
  };
  return provider;
}
