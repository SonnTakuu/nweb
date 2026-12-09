// 刷图（套图）接口（03-媒体来源.md「刷图（套图）」）。全部要求登录且已绑定 Emby：
//   未登录 401 unauthenticated；未绑定 403 emby_not_bound；没配媒体 503 media_not_configured；照片库没设或看不到 404 photos_unavailable。
//   没有匿名版（/api/public 下不存在）。
//   GET    /api/sets              书架：{ modes:[{ mode, available, reason?, stocking, sets:[SetSummary] }] }，不返回任何全库计数
//                                 stocking（0.5.0）：后台正在为这一行补货（前端过几秒再拉一次）；
//                                 带 ETag（弱校验，按响应内容算）：请求带 If-None-Match 且内容没变 → 304（没有正文）
//   POST   /api/sets {mode}       手动再要一套（受备货上限约束）→ 201 SetSummary
//   GET    /api/sets/:id          一套的全部成员（≤ 40，一次给全）
//   PUT    /api/sets/:id {pos?, state?}   阅读位置（只增不减）/ state:"reading" | "done"（done = 标记为已读完）
//   DELETE /api/sets/:id          放弃一套（不改照片的已读状态）
//   GET    /api/sets/:id/trash    刷完删掉没收藏的：能不能删、会删几张（n）、不删的几类（keep）、回收站保留天数 → { available, total, n, keep:{foreign,fav,posted}, retentionDays|null }
//   POST   /api/sets/:id/trash {n?}  只在使用者点确认后调用。服务端重算可删的（不是自己的、收藏的、发过动态的不删）→ 进来源回收站，并把这套标为已读完；n 与服务端算的不符 → 409 trash_plan_changed
// 业务在 media/photo-sets.mjs；这里只做参数校验。

import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { handle } from '../media/http.mjs';
import { AppError } from '../errors.mjs';
import { createHash } from 'node:crypto';

// If-None-Match：逗号分隔的多个 ETag 或 *；弱比较（W/ 前缀不计）。
export function inm(header, etag) {
  if (!header) return false;
  const bare = (t) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => t.trim() === '*' || bare(t) === bare(etag));
}

const bad = (message) => new AppError(400, 'bad_request', message);

function setId(c) {
  const raw = c.req.param('id');
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw new AppError(404, 'set_not_found', '没有这套图，或者它已经被清理了');
  return Number(raw);
}

export function setRoutes(deps) {
  const { photoSets } = deps;
  const r = new Hono();
  r.use('*', mediaAuth(deps).login);

  r.get('/', handle(async (c) => {
    const body = JSON.stringify(await photoSets.shelf(c.get('userId')));
    const etag = `W/"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
    const headers = { etag, 'cache-control': 'private, no-cache' };
    if (inm(c.req.header('if-none-match'), etag)) return new Response(null, { status: 304, headers });
    return new Response(body, { status: 200, headers: { ...headers, 'content-type': 'application/json; charset=UTF-8' } });
  }));

  r.post('/', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.mode !== 'string' || Object.keys(body).some((k) => k !== 'mode')) throw bad('请说明要哪种模式的套图');
    return c.json(await photoSets.create(c.get('userId'), body.mode), 201);
  }));

  r.get('/:id', handle(async (c) => c.json(await photoSets.detail(c.get('userId'), setId(c)))));

  r.put('/:id', handle(async (c) => {
    const id = setId(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('请求内容不对');
    if (Object.keys(body).some((k) => k !== 'pos' && k !== 'state')) throw bad('只能改 pos 和 state');
    const { pos, state } = body;
    if (pos !== undefined && (!Number.isInteger(pos) || pos < 0 || pos > 10_000)) throw bad('pos 要是不小于 0 的整数');
    if (state !== undefined && state !== 'reading' && state !== 'done') throw bad('state 只能是 reading 或 done');
    if (pos === undefined && state === undefined) throw bad('请给出 pos 或 state');
    return c.json(await photoSets.update(c.get('userId'), id, { pos, state }));
  }));

  r.get('/:id/trash', handle(async (c) => c.json(await photoSets.trashInfo(c.get('userId'), setId(c)))));

  r.post('/:id/trash', handle(async (c) => {
    const id = setId(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'n')) throw bad('请求内容不对');
    if (body.n !== undefined && (!Number.isInteger(body.n) || body.n < 0 || body.n > 10_000)) throw bad('n 要是不小于 0 的整数');
    return c.json(await photoSets.trashSet(c.get('userId'), id, { n: body.n }));
  }));

  r.delete('/:id', handle(async (c) => c.json(await photoSets.abandon(c.get('userId'), setId(c)))));

  return r;
}
