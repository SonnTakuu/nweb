// 跨 App 接口（第一批，v1）。三个 App 装在一起时互相读，数据只在主人 App 里存一份；对方显示成只读层或列表，点了跳过去。
// 授权一律用 TYDD（家庭中心）发的 OIDC 访问令牌（Authorization: Bearer），按范围（scope）放行：
//
// TYDD 出（主人：TYDD）
//   GET  /api/connect/v1/family                        family:read   → { members: [{ sub, username, displayName, avatarUrl, me }] }
//   GET  /api/connect/v1/calendar?from=&to=            family:read   → { events: [{ id, title, start, end, allDay, visibility, owner: {sub, displayName}, url }] }
//        家族日历＋家人设为「家人可见」(family) 的安排；「只显示有安排」(busy) 的只给时间、标题换成「有安排」；私密的只有本人看得到。
//   POST /api/connect/v1/calendar  {title,start,end,allDay,visibility}   calendar 写（会话或 notes:write）→ { event }
//   笔记／动态：沿用 TYDD 的 memos 接口 /api/posts（notes:read／notes:write；与 notes 线的 createRemoteNotes 是同一条路）。
//        「Sora 日报发成 TYDD 动态」＝ POST /api/posts，visibility=workspace（家人可见），正文带 #日报 标签。
// Digitaq Dev 出（主人：Dev）
//   GET  /api/connect/v1/my-due                        tickets:read  → { items: [{ id, title, due, state, url }] }
//        「分给我的、有截止日的工单」：Dev 里在等我处理的卡（截止日＝卡上的截止日，没有时取发卡当天）。
//
// 许愿池面（T-373，路由本体在 ../wishpool/routes.mjs，face:'connect'，挂 /api/connect/v1/wishpool，范围 family:read）
//   POST /pools、GET /pools?role=mine、GET /pools/:id、POST /pools/:id/deposits|withdrawals|redeem、GET /cards、POST /cards/:id/use、GET /shares?state=pending、POST /shares/ack
//   数据只在 TYDD（Home）一份；Sora（SDGs）用 createWishpoolClient 远程读写。接口约定：kit-staging/handover/T-373-许愿池/接口约定.md
//
// 时间一律 ISO 8601（带时区）；全天事件 start/end 是 YYYY-MM-DD，end 不含。
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.mjs';

export { chatConnectRoutes, filterEvents } from './chat.mjs';

export const CONNECT_V1 = '/api/connect/v1';

// ---- TYDD 侧：家族日历存储（家族共享日历归 TYDD；现在 NWEB 还没有日历，先用这张表，以后换成 dav 时接口不变） ----
export const FAMILY_CAL_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS dq_family_event (id TEXT PRIMARY KEY, owner_user_id INTEGER NOT NULL, title TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, all_day INTEGER NOT NULL DEFAULT 0, visibility TEXT NOT NULL CHECK (visibility IN ('family','busy','private')), created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS dq_family_event_range ON dq_family_event (starts_at, ends_at)`,
];
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const toKey = (s) => (s.length === 10 ? `${s}T00:00:00Z` : new Date(s).toISOString());

export function createFamilyCalendar({ db, now = () => Date.now() }) {
  for (const s of FAMILY_CAL_TABLE_SQL) db.exec(s);
  function add(ownerId, b) {
    const title = typeof b?.title === 'string' ? b.title.trim() : '';
    if (!title || [...title].length > 200) throw new AppError(400, 'bad_event', '标题不能是空的，最多 200 个字');
    if (!ISO_RE.test(String(b.start ?? '')) || !ISO_RE.test(String(b.end ?? ''))) throw new AppError(400, 'bad_event', '开始、结束要是 ISO 时间');
    const vis = b.visibility ?? 'family';
    if (!['family', 'busy', 'private'].includes(vis)) throw new AppError(400, 'bad_event', 'visibility 只能是 family、busy、private');
    if (toKey(b.end) <= toKey(b.start)) throw new AppError(400, 'bad_event', '结束要晚于开始');
    const id = randomUUID();
    db.prepare('INSERT INTO dq_family_event (id, owner_user_id, title, starts_at, ends_at, all_day, visibility, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, ownerId, title, toKey(b.start), toKey(b.end), b.allDay ? 1 : 0, vis, Math.floor(now() / 1000));
    return id;
  }
  // viewer 看到的：自己的全部；别人的 family 全文、busy 只给时间；private 不给。
  function list(viewerId, { from, to }, ownerView = () => null) {
    if (!ISO_RE.test(String(from ?? '')) || !ISO_RE.test(String(to ?? ''))) throw new AppError(400, 'bad_range', 'from、to 要是 ISO 时间');
    const rows = db.prepare(`SELECT * FROM dq_family_event WHERE starts_at < ? AND ends_at > ? AND (owner_user_id = ? OR visibility <> 'private') ORDER BY starts_at LIMIT 2000`).all(toKey(to), toKey(from), viewerId);
    return rows.map((r) => {
      const mine = r.owner_user_id === viewerId;
      const busy = !mine && r.visibility === 'busy';
      const day = (k) => k.slice(0, 10);
      return { id: r.id, title: busy ? '有安排' : r.title, start: r.all_day ? day(r.starts_at) : r.starts_at, end: r.all_day ? day(r.ends_at) : r.ends_at, allDay: Boolean(r.all_day), visibility: r.visibility, busyOnly: busy, owner: ownerView(r.owner_user_id) };
    });
  }
  const remove = (ownerId, id) => db.prepare('DELETE FROM dq_family_event WHERE id=? AND owner_user_id=?').run(id, ownerId).changes > 0;
  return { add, list, remove };
}

// TYDD 侧路由。authenticate(c, scope) → { userId }（宿主：先 OIDC 令牌，再自己的 Cookie 会话；见 bearerOrSession）。
// family.members(viewerId) → [{ id, username, displayName, avatarUrl }]（NWEB：本实例启用的用户＝家人）。
export function connectRoutes({ Hono, authenticate, family, calendar, publicOrigin, subOf = (id) => String(id) }) {
  const app = new Hono();
  const ownerView = (members) => (id) => { const m = members.find((x) => x.id === id); return m ? { sub: subOf(id), displayName: m.displayName || m.username } : { sub: subOf(id), displayName: '' }; };
  app.get('/family', (c) => {
    const v = authenticate(c, 'family:read');
    return c.json({ members: family.members(v.userId).map((m) => ({ sub: subOf(m.id), username: m.username, displayName: m.displayName || m.username, avatarUrl: m.avatarUrl && /^https?:|^\//.test(m.avatarUrl) ? new URL(m.avatarUrl, publicOrigin).href : null, me: m.id === v.userId })) });
  });
  app.get('/calendar', (c) => {
    const v = authenticate(c, 'family:read');
    const members = family.members(v.userId);
    const events = calendar.list(v.userId, { from: c.req.query('from'), to: c.req.query('to') }, ownerView(members)).map((e) => ({ ...e, url: `${publicOrigin}/calendar/#e=${e.id}` }));
    return c.json({ events });
  });
  app.post('/calendar', async (c) => {
    const v = authenticate(c, 'notes:write');
    const id = calendar.add(v.userId, await c.req.json().catch(() => null));
    return c.json({ id }, 201);
  });
  return app;
}

// 宿主的 authenticate：Bearer 是 OIDC 访问令牌 → 验签＋范围；否则用宿主的 Cookie 会话（sessionUserId(c)）。
export function bearerOrSession({ provider, sessionUserId }) {
  return (c, scope) => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '');
    if (m) {
      let at;
      try { at = provider.verifyAccessToken(m[1]); } catch { throw new AppError(401, 'bad_token', '访问令牌无效、已过期或已撤销'); }
      if (scope && !at.scopes.includes(scope)) throw new AppError(403, 'token_scope', '这个令牌的权限范围不包括这个操作');
      return { userId: at.userId, via: 'oidc', clientId: at.clientId };
    }
    const uid = sessionUserId(c);
    if (!uid) throw new AppError(401, 'unauthenticated', '请先登录');
    return { userId: uid, via: 'session' };
  };
}

// ---- 读对方：Sora 用（tokenFor(userId) → TYDD 访问令牌；同一张令牌 Dev 也认） ----
export function createConnectClient({ tyddUrl = null, devUrl = null, tokenFor, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  const trim = (u) => (u ? String(u).replace(/\/+$/, '') : null);
  const bases = { tydd: trim(tyddUrl), dev: trim(devUrl) };
  async function get(which, userId, path) {
    const base = bases[which];
    if (!base) throw new AppError(404, 'connect_off', which === 'dev' ? '没有配置 Digitaq Dev 地址' : '没有配置 TYDD 地址');
    const token = await tokenFor(userId);
    if (!token) throw new AppError(409, 'connect_not_linked', '这个账号还没连 TYDD（用 TYDD 登录一次就好）');
    let res;
    try { res = await fetchImpl(base + CONNECT_V1 + path, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch { throw new AppError(503, 'connect_down', which === 'dev' ? '现在连不上 Digitaq Dev' : '现在连不上 TYDD'); }
    const data = await res.json().catch(() => null);
    if (res.status === 401) { tokenFor.forget?.(userId); throw new AppError(409, 'connect_auth', '授权失效了，请重新用 TYDD 登录'); }
    if (!res.ok) throw new AppError(502, 'connect_failed', `对方没处理成功（${res.status}）`, undefined, { remote: data?.error?.code ?? null });
    return data;
  }
  return {
    enabled: (which) => Boolean(bases[which]),
    family: async (userId) => (await get('tydd', userId, '/family')).members ?? [],
    calendar: async (userId, { from, to }) => (await get('tydd', userId, `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).events ?? [],
    myDue: async (userId) => (await get('dev', userId, '/my-due')).items ?? [],
  };
}
