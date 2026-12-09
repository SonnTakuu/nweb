// 个人访问令牌（PAT，第四批）：给脚本、快捷指令等程序用的长期令牌，请求头 `Authorization: Bearer <令牌>`。
//
// 令牌：`nweb_pat_` + 40 位 [0-9A-Za-z]（拒绝采样，约 238 位随机）；只在创建时返回一次，库里只存 SHA-256（store/pats.mjs）。
// 迁移来的 0.26.2 令牌（`memos_pat_` + 32 位，库里同样是 SHA-256）照常能用，按哈希兼容校验；它们没有范围记录，按 LEGACY_SCOPES 处理
// （只有动态的读写——0.26.2 的令牌本来就能调 memo 的全部接口；不给照片 / 视频 / 聊天，更不给管理员权限）。用户可以撤销后重建一个。
//
// 权限范围（scopes）：
//   read / write                     全部模块的只读 / 读写（write 包含 read）
//   posts:read|write、photos:…、videos:…、chat:…   单个模块（posts 含附件、收件箱、定位、用户主页；photos 含刷图套图）
//   admin                            管理员接口。默认不提供：只有 NWEB_PAT_ADMIN_SCOPE=on、并且创建者是管理员时才能选；
//                                    使用时还要求令牌主人此刻仍是启用的管理员。即使有 admin，也不能用来重置别人的密码、
//                                    管 SSO 提供方与绑定（那些只认浏览器会话）。
// 判断规则（requirementOf）：按路径前缀定模块，GET / HEAD 是读、其余是写；没列出的路径一律不接受令牌（默认拒绝）。
// 令牌永远不能做（只认浏览器会话，403 token_not_allowed）：登录 / 改密码 / 资料 / 已登录设备 / SSO 绑定（/api/auth/* 里除了 GET /me）、
// 管理令牌本身（/api/tokens）、webhook（/api/webhooks：能把以后的动态发到任意地址）、推送订阅（/api/push）、Emby 绑定（/api/emby）。
// 令牌请求不建立 Cookie 会话；viewer.isAdmin 只在有 admin 范围时为 true（没有 admin 范围的管理员令牌按普通用户处理）。
// 限速：每个令牌每分钟 PAT_PER_MIN 次；每个来源地址每分钟 PAT_FAIL_PER_MIN 次认证失败（之后 429，不再查库）。
// 最近使用时间：最多每 PAT_TOUCH_INTERVAL_MS 写一次库（同时记来源地址前缀）。

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.mjs';
import { createLimiter, clientAddr, addrPrefixOf } from './ratelimit.mjs';
import { isAdminRole } from './store/codec.mjs';

export const PAT_PREFIX = 'nweb_pat_';
export const LEGACY_PAT_PREFIX = 'memos_pat_';
export const PAT_BODY_LENGTH = 40;
export const MAX_TOKENS_PER_USER = 20;
export const MAX_TOKEN_NAME = 64;
export const PAT_EXPIRY_DAYS = Object.freeze([7, 30, 90, 180, 365]); // 或 null = 永不过期
export const PAT_MODULES = Object.freeze(['posts', 'photos', 'videos', 'chat']);
export const PAT_SCOPES = Object.freeze(['read', 'write', ...PAT_MODULES.flatMap((m) => [`${m}:read`, `${m}:write`]), 'admin']);
export const LEGACY_SCOPES = Object.freeze(['posts:write']);
export const PAT_PER_MIN = 600;
export const PAT_FAIL_PER_MIN = 20;
export const PAT_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function generatePat() {
  let body = '';
  while (body.length < PAT_BODY_LENGTH) {
    for (const b of randomBytes(64)) {
      if (b < 62 * 4) body += ALPHABET[b % 62];
      if (body.length === PAT_BODY_LENGTH) break;
    }
  }
  return PAT_PREFIX + body;
}
export const hashPat = (token) => createHash('sha256').update(token).digest('hex');
// 只认这两种写法；其他 Bearer（聊天桥、Agent 通道各自的令牌）不归这里管。
export const looksLikePat = (t) => typeof t === 'string' && (/^nweb_pat_[0-9A-Za-z]{40}$/.test(t) || /^memos_pat_[0-9A-Za-z-]{20,64}$/.test(t));

// 创建时的范围：去重、排序；不认识的、admin（不允许时）→ 400 bad_scope。至少一个。
export function normalizeScopes(input, { allowAdmin = false } = {}) {
  if (!Array.isArray(input) || input.length === 0 || input.length > PAT_SCOPES.length) throw new AppError(400, 'bad_scope', '请至少选一个权限范围');
  const out = new Set();
  for (const s of input) {
    if (typeof s !== 'string' || !PAT_SCOPES.includes(s)) throw new AppError(400, 'bad_scope', `不认识的权限范围（可选：${PAT_SCOPES.filter((x) => x !== 'admin').join('、')}）`);
    if (s === 'admin' && !allowAdmin) throw new AppError(400, 'bad_scope', '不能创建带管理员权限的令牌');
    out.add(s);
  }
  return PAT_SCOPES.filter((s) => out.has(s));
}

// 这个请求对令牌的要求：{ kind: 'scope', module, access } | { kind: 'admin' } | { kind: 'any' }（只要是有效令牌）| { kind: 'deny' }。
const MODULE_OF = [
  [/^\/api\/(posts|attachments|inbox|geo|users)(\/|$)/, 'posts'],
  [/^\/api\/(photos|sets)(\/|$)/, 'photos'],
  [/^\/api\/videos(\/|$)/, 'videos'],
  [/^\/api\/chat(\/|$)/, 'chat'],
];
const ADMIN_SESSION_ONLY = [/^\/api\/admin\/users\/[^/]+\/password\/?$/, /^\/api\/admin\/idps(\/|$)/];
export function requirementOf(method, path) {
  const access = method === 'GET' || method === 'HEAD' || (method === 'POST' && /^\/api\/photos\/search\/?$/.test(path)) ? 'read' : 'write';
  if (path === '/api/auth/me' && access === 'read') return { kind: 'any' };
  if (path === '/api/family/today-skin' && access === 'read') return { kind: 'any' }; // T-368：SDGs 经 TYDD 令牌读今日装扮
  if (/^\/api\/collab(?:\/|$)/.test(path)) return access === 'read' && !/^\/api\/collab\/pm(?:\/|$)/.test(path) ? { kind: 'scope', module: 'chat', access } : { kind: 'deny' };
  if (/^\/api\/admin(\/|$)/.test(path)) return ADMIN_SESSION_ONLY.some((re) => re.test(path)) ? { kind: 'deny' } : { kind: 'admin' };
  for (const [re, module] of MODULE_OF) if (re.test(path)) return { kind: 'scope', module, access };
  if (/^\/api\/media(\/|$)/.test(path)) return access === 'read' ? { kind: 'scope', module: ['photos', 'videos'], access } : { kind: 'deny' };
  if (/^\/api\/settings(\/|$)/.test(path)) return { kind: 'scope', module: null, access };
  return { kind: 'deny' };
}

// 范围够不够。module 为 null（个人设置）只认 read / write；数组 = 其中任一模块即可。
export function satisfies(scopes, need) {
  if (need.kind === 'any') return true;
  if (need.kind === 'admin') return scopes.includes('admin');
  if (need.kind !== 'scope') return false;
  if (scopes.includes('write') || (need.access === 'read' && scopes.includes('read'))) return true;
  const mods = need.module === null ? [] : Array.isArray(need.module) ? need.module : [need.module];
  return mods.some((m) => scopes.includes(`${m}:write`) || (need.access === 'read' && scopes.includes(`${m}:read`)));
}

const iso = (s) => (s ? new Date(s * 1000).toISOString() : null);

export function createPatService({ store, config, now = () => Date.now() }) {
  const allowAdminScope = () => config.patAdminScope === true; // 0.6.6：实例设置运行中可改，每次现读
  const perToken = createLimiter({ max: PAT_PER_MIN, windowMs: 60_000, now });
  const failures = createLimiter({ max: PAT_FAIL_PER_MIN, windowMs: 60_000, now });
  const lastTouch = new Map(); // tokenId → 上次写库的毫秒时间
  const sec = () => Math.floor(now() / 1000);

  const view = (t) => ({
    id: t.tokenId, name: t.description, scopes: t.nwebScopes.length ? t.nwebScopes : [...LEGACY_SCOPES], legacy: t.nwebScopes.length === 0,
    createdAt: iso(t.createdAt), expiresAt: iso(t.expiresAt), expired: Boolean(t.expiresAt && t.expiresAt <= sec()),
    lastUsedAt: iso(t.lastUsedAt), lastUsedAddr: t.nwebLastUsedAddr || null,
  });

  const list = (userId) => store.pats.list(userId).map(view).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));

  // body = { name, expiresInDays: 7|30|90|180|365|null, scopes: [...] } → { token: view, secret }
  function create(userId, body, { isAdmin }) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError(400, 'bad_request', '请提交令牌的名称、有效期和权限范围');
    const unknown = Object.keys(body).find((k) => !['name', 'expiresInDays', 'scopes'].includes(k));
    if (unknown) throw new AppError(400, 'bad_request', `不认识的字段「${String(unknown).slice(0, 40)}」`);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || [...name].length > MAX_TOKEN_NAME || /[\u0000-\u001f\u007f]/.test(name)) throw new AppError(400, 'bad_token_name', `名称不能是空的，最多 ${MAX_TOKEN_NAME} 个字`);
    const days = body.expiresInDays ?? null;
    if (days !== null && !PAT_EXPIRY_DAYS.includes(days)) throw new AppError(400, 'bad_expiry', `有效期只能是 ${PAT_EXPIRY_DAYS.join('、')} 天或永不过期（null）`);
    const scopes = normalizeScopes(body.scopes, { allowAdmin: allowAdminScope() && isAdmin });
    const secret = generatePat();
    const t = sec();
    const token = { tokenId: randomUUID(), tokenHash: hashPat(secret), description: name, expiresAt: days ? t + days * 86400 : 0, createdAt: t, lastUsedAt: 0, nwebScopes: scopes, nwebLastUsedAddr: '' };
    store.pats.add(userId, token, { max: MAX_TOKENS_PER_USER, limitError: () => new AppError(409, 'token_limit', `每人最多 ${MAX_TOKENS_PER_USER} 个令牌，请先撤销不用的`) });
    return { token: view(token), secret };
  }

  function revoke(userId, id) {
    if (typeof id !== 'string' || id.length > 64 || !store.pats.remove(userId, id)) throw new AppError(404, 'not_found', '没有这个令牌');
    lastTouch.delete(id);
  }

  // 鉴权中间件用（routes/auth.mjs 的 bearerAuth）：→ { viewer } | { error } | null（不是令牌写法，交给下一种）。
  function authenticate(c) {
    const h = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
    if (!m) return null;
    const raw = m[1];
    const addr = clientAddr(c, config.trustProxy);
    const fail = () => {
      failures.hit(addr);
      return { error: new AppError(401, 'bad_token', '访问令牌无效、已过期或已撤销') };
    };
    const wait = failures.blocked(addr);
    if (wait) return { error: new AppError(429, 'rate_limited', '尝试次数太多了，请稍后再试', { 'retry-after': String(Math.ceil(wait / 1000)) }) };
    if (!looksLikePat(raw)) return fail();
    const hash = hashPat(raw);
    const hit = store.pats.findByHash(hash);
    // 哈希是等长十六进制，这里再做一次常量时间比较（查询已经按值匹配，比较只是防御）。
    if (!hit || !timingSafeEqual(Buffer.from(hit.token.tokenHash), Buffer.from(hash))) return fail();
    const t = hit.token;
    if (t.expiresAt && t.expiresAt <= sec()) return fail();
    if (hit.userRole === null || hit.userStatus !== 'NORMAL') return fail();
    const scopes = t.nwebScopes.length ? t.nwebScopes : [...LEGACY_SCOPES];
    if (/^\/api\/collab(?:\/|$)/.test(c.req.path) && (!config.collab?.enabled || hit.userId !== config.collab.ownerId)) {
      return { error: new AppError(404, 'not_found', '没有这个接口') };
    }
    const need = requirementOf(c.req.method, c.req.path);
    if (need.kind === 'deny') return { error: new AppError(403, 'token_not_allowed', '这个接口不接受访问令牌，请在浏览器里登录后操作') };
    const isAdmin = isAdminRole(hit.userRole);
    if (need.kind === 'admin' && !(scopes.includes('admin') && isAdmin && allowAdminScope())) return { error: new AppError(403, 'token_scope', '这个令牌没有管理员权限') };
    if (!satisfies(scopes, need)) return { error: new AppError(403, 'token_scope', '这个令牌的权限范围不包括这个操作') };
    const limitWait = perToken.blocked(t.tokenId);
    if (limitWait) return { error: new AppError(429, 'rate_limited', '这个令牌的请求太频繁了，请稍后再试', { 'retry-after': String(Math.ceil(limitWait / 1000)) }) };
    perToken.hit(t.tokenId);
    // 最近使用：节流写库。
    const ms = now();
    if (!lastTouch.has(t.tokenId) || ms - lastTouch.get(t.tokenId) >= PAT_TOUCH_INTERVAL_MS) {
      lastTouch.set(t.tokenId, ms);
      try { store.pats.touch(hit.userId, t.tokenId, sec(), addrPrefixOf(addr)); } catch {}
      if (lastTouch.size > 10_000) lastTouch.delete(lastTouch.keys().next().value);
    }
    return { viewer: { userId: hit.userId, isAdmin: isAdmin && scopes.includes('admin') && allowAdminScope(), via: 'token', tokenId: t.tokenId, scopes } };
  }

  return { list, create, revoke, authenticate, get allowAdminScope() { return allowAdminScope(); } };
}
