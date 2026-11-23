// 聊天里的「项目」：看板窗口的接口（docs/18b）。业务在 work/service.mjs。项目功能没开（NWEB_PM_AGENT 没设）时三组接口全部 404。
//
// 用户（要登录；只有项目功能的使用者，其他人 404，不暴露有这个功能）——挂在 /api/work：
//   GET   /api/work                               总览：连接器状态、「全部」的计数、我的项目会话及各自的计数
//   GET   /api/work/projects/:id/board            一个项目（会话 uid，或 all = 整板）的四块快照 + 连接器状态
//   GET   /api/work/projects/:id/cards/:cardId    卡的只读详情（正文、评论、关键事件）；只给这个项目快照里有的卡
//   PATCH /api/work/projects/:id                  {keywords: [...] | null}：标题里带这些词的卡也算这个项目（NWEB 这边的设置，不碰看板）
//   第 1 期没有任何写看板的接口（docs/18 §4）。
// 连接器（Mac 上的只读连接器；Authorization: Bearer <连接器令牌>，和 bot 令牌分开，只能碰这一组）——挂在 /api/work/connector：
//   GET   /projects     项目名单（会话 uid、标题、关键词）+ etag
//   PUT   /snapshot     全量：{ schema:1, generatedAt, connector:{version}, hermes, boardReadAt, projects:{key: 快照}, cards:{id: 详情} }
//   POST  /delta        增量：同形状，只带变了的；值为 null = 删掉。还没收到过全量 → 409 need_full
//   POST  /heartbeat    没变化时的心跳：{ generatedAt, hermes: ok|slow|error, boardReadAt }
//   每个响应都带 projectsEtag：和连接器手上的不同就重新取 /projects。
// 管理员（要登录、要 Cookie 会话、要管理员）——挂在 /api/admin/work：
//   GET    /pm-allow        { allow: 'admins' | [userId…] }；PUT 同形状
//   GET    /tokens          签发过的令牌（不含令牌本身）+ 环境变量里各有几个
//   POST   /tokens          { kind: 'pm'|'connector', label } → 201 { id, kind, label, token }（令牌只在这一次出现，库里只存摘要）
//   DELETE /tokens/:id      作废

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiError, AppError } from '../errors.mjs';
import { requireLogin, requireAdmin, requireSession } from './auth.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';

const json = async (c) => {
  const b = await c.req.json().catch(() => undefined);
  if (b === undefined || b === null || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求格式不对');
  return b;
};
const tooLarge = (c) => apiError(c, 413, 'too_large', '请求太大了');
export const CONNECTOR_LIMIT = Object.freeze({ max: 120, windowMs: 60_000 });
export const SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
export const DELTA_MAX_BYTES = 4 * 1024 * 1024;

export function workRoutes(deps) {
  const { work, workAccess, config } = deps;
  const r = new Hono();
  const limiter = createLimiter({ ...CONNECTOR_LIMIT, now: deps.now ?? Date.now });

  // ---- 连接器（令牌鉴权，不走会话登录）----
  const connector = new Hono();
  connector.use('*', async (c, next) => {
    if (!workAccess.enabled() || !workAccess.anyTokens('connector')) return apiError(c, 404, 'not_found', '没有这个接口');
    const key = clientAddr(c, config.trustProxy);
    const wait = limiter.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '请求太频繁了', { 'retry-after': String(Math.ceil(wait / 1000)) });
    limiter.hit(key);
    if (!workAccess.matchToken('connector', c.req.header('authorization')).ok) return apiError(c, 401, 'bad_token', '令牌不对');
    await next();
  });
  connector.get('/projects', (c) => c.json(work.connectorProjects()));
  connector.put('/snapshot', bodyLimit({ maxSize: SNAPSHOT_MAX_BYTES, onError: tooLarge }), async (c) => c.json(work.ingest(await json(c), { full: true })));
  connector.post('/delta', bodyLimit({ maxSize: DELTA_MAX_BYTES, onError: tooLarge }), async (c) => c.json(work.ingest(await json(c), { full: false })));
  connector.post('/heartbeat', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => c.json(work.heartbeat(await json(c))));
  r.route('/connector', connector);

  // ---- 用户 ----
  const user = new Hono();
  user.use('*', async (c, next) => {
    if (!workAccess.enabled()) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  user.use('*', requireLogin(deps));
  user.use('*', async (c, next) => {
    if (!workAccess.allowed(c.get('userId'))) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  user.get('/', (c) => c.json(work.overview(c.get('userId'))));
  user.get('/projects/:id/board', (c) => c.json(work.board(c.get('userId'), c.req.param('id'))));
  user.get('/projects/:id/cards/:cardId', (c) => c.json(work.card(c.get('userId'), c.req.param('id'), c.req.param('cardId'))));
  user.patch('/projects/:id', async (c) => {
    const b = await json(c);
    if (!Object.hasOwn(b, 'keywords') || Object.keys(b).length !== 1) return apiError(c, 400, 'bad_request', '只能改 keywords');
    return c.json(work.setKeywords(c.get('userId'), c.req.param('id'), b.keywords));
  });
  r.route('/', user);
  return r;
}

export function adminWorkRoutes(deps) {
  const { workAccess } = deps;
  const r = new Hono();
  r.use('*', async (c, next) => {
    if (!workAccess.enabled()) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  r.use('*', requireLogin(deps));
  r.use('*', requireAdmin());
  r.get('/pm-allow', (c) => c.json({ allow: workAccess.allow() }));
  r.put('/pm-allow', async (c) => {
    const b = await json(c);
    if (!Object.hasOwn(b, 'allow') || Object.keys(b).length !== 1) return apiError(c, 400, 'bad_request', '只能改 allow');
    return c.json(workAccess.setAllow(b.allow, c.get('userId')));
  });
  r.get('/tokens', (c) => c.json({ items: workAccess.listTokens(), env: workAccess.envTokenCount() }));
  r.post('/tokens', requireSession(), async (c) => {
    const b = await json(c);
    const res = workAccess.mint(b.kind, b.label, c.get('userId'));
    c.header('cache-control', 'no-store');
    return c.json(res, 201);
  });
  r.delete('/tokens/:id', requireSession(), (c) => {
    const id = /^[1-9]\d{0,9}$/.test(c.req.param('id')) ? Number(c.req.param('id')) : NaN;
    return c.json(workAccess.revoke(id, c.get('userId')));
  });
  return r;
}
