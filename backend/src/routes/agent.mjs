// Agent 通道的接口（/api/agent/*，05-聊天.md §18）。给外部适配器（机器人）用，和用户会话体系完全分开：
//   鉴权 Authorization: Bearer <NWEB_AGENT_TOKEN 里的任意一个>；只有 NWEB_ASSISTANT_BRIDGE=channel 且配置了令牌时开放，否则整组 404。
//   会话 Cookie 不算；令牌不进日志（访问日志只有路径）。
//   限速（0.5.0 分桶）：通用桶每来源每分钟 600 次；长轮询（GET /updates）与取文件（GET /files/:id）不计入通用桶，
//   各自单独的宽松限额（长轮询每来源每分钟 240 次、取文件每来源每分钟 1200 次）；另有发消息、编辑的细限速（见 service）。
// 业务在 chat/service.mjs 的 chat.agent.*（多 bot 时是 chat.agentFor(bot)），投递在 chat/agent.mjs，SQL 在 store/。
// 多 bot（docs/18b）：令牌决定是哪个 bot——NWEB_AGENT_TOKEN = 主助手（sora）；PM 的令牌（NWEB_PM_AGENT_TOKEN 或管理员签发的 pm 令牌）= PM。
//   每个 bot 只看得到、只操作得了自己的会话（chat.agentFor(bot)）和自己的更新队列（chatModule.channelFor(bot)）。
//   两边都没配 = 整组 404（同以前）；只配了 PM 也开放，但只认 PM 的令牌。

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Readable } from 'node:stream';
import { apiError, AppError } from '../errors.mjs';
import { tokenMatches } from './chat.mjs';
import { parseRange, safeContentType } from './files.mjs';
import { isInlineType } from '../store/filetype.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { POLL_MAX_SEC } from '../chat/agent.mjs';

const JSON_LIMIT = 64 * 1024;

// 恒定时间：每个令牌都比一遍（不因为第一个就对上而提前返回）。
export function anyTokenMatches(header, tokens) {
  let ok = false;
  for (const t of tokens) ok = tokenMatches(header, t) || ok;
  return ok;
}

// 第几个令牌对上了（-1 = 都不对）。同样每个都比一遍。只用于「顶替者是不是同一个令牌」（superseded 的结束标记），不对外给序号。
export function matchingTokenIndex(header, tokens) {
  let hit = -1;
  tokens.forEach((t, i) => { if (tokenMatches(header, t) && hit === -1) hit = i; });
  return hit;
}

// 限速分桶（0.5.0）：通用、长轮询、取文件各自独立。
export const AGENT_LIMITS = Object.freeze({ general: 600, poll: 240, files: 1200 });

export function agentRoutes(deps) {
  const { chat, chatStore, chatModule, config } = deps;
  const workAccess = deps.workAccess ?? null;
  // 0.6.6：助手桥和令牌是实例设置（运行中可改）：通道对象和令牌每次现取
  const channelNow = () => chatModule.agentChannel;
  const r = new Hono();
  const tokensNow = () => config.chat?.agentTokens ?? [];
  const clock = deps.now ?? Date.now;
  const limiters = {
    general: createLimiter({ max: AGENT_LIMITS.general, windowMs: 60_000, now: clock }),
    poll: createLimiter({ max: AGENT_LIMITS.poll, windowMs: 60_000, now: clock }),
    files: createLimiter({ max: AGENT_LIMITS.files, windowMs: 60_000, now: clock }),
  };
  const bucketOf = (c) => (c.req.method === 'GET' && c.req.path.endsWith('/updates') ? 'poll'
    : c.req.method === 'GET' && /\/files\/[^/]+$/.test(c.req.path) ? 'files' : 'general');
  const json = async (c) => {
    const b = await c.req.json().catch(() => undefined);
    if (b === undefined || b === null || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求格式不对');
    return b;
  };

  const primaryOn = () => Boolean(channelNow()) && tokensNow().length > 0;
  const pmBot = () => (workAccess?.enabled() && chatModule.extraBots?.has(workAccess.pmBot()) ? workAccess.pmBot() : null);
  const pmOn = () => pmBot() !== null && workAccess.anyTokens('pm');
  const api = (c) => c.get('agentApi');
  const chan = (c) => c.get('agentChan');

  r.use('*', async (c, next) => {
    const pOn = primaryOn();
    const mOn = pmOn();
    if (!pOn && !mOn) return apiError(c, 404, 'not_found', '没有这个接口');
    const key = clientAddr(c, config.trustProxy);
    const limiter = limiters[bucketOf(c)];
    const wait = limiter.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '请求太频繁了', { 'retry-after': String(Math.ceil(wait / 1000)) });
    limiter.hit(key);
    const header = c.req.header('authorization');
    const idx = pOn ? matchingTokenIndex(header, tokensNow()) : -1;
    const pm = mOn ? workAccess.matchToken('pm', header) : { ok: false };
    let bot;
    if (idx >= 0) bot = null;
    else if (pm.ok) bot = pmBot();
    else return apiError(c, 401, 'bad_token', '令牌不对');
    const a = chat.agentFor(bot);
    const ch = chatModule.channelFor(bot);
    if (!a || !ch) return apiError(c, 404, 'not_found', '没有这个接口');
    c.set('agentApi', a);
    c.set('agentChan', ch);
    c.set('agentTokenIndex', bot === null ? idx : 1000); // 顶替标记里的 sameToken 只在同一个 bot 的连接之间有意义
    c.set('agentAddr', key);
    await next();
  });

  r.get('/me', (c) => c.json({ ...api(c).me(), online: chan(c).online(), pendingUpdates: chan(c).pending() }));

  // 长轮询：cursor = 上次收到的最后一个 update_id（确认它及之前的），timeout = 最长挂起秒数（0–50，默认 25）。
  // after（0.5.0，和 cursor 二选一）：只取 after 之后的、**不确认任何更新**——配合 POST /updates/ack 显式确认，
  // 适配器可以先确认一部分、压住另一部分（压住的会在不带 after / cursor 的轮询里重发）。
  r.get('/updates', async (c) => {
    const cq = c.req.query('cursor');
    const aq = c.req.query('after');
    const tq = c.req.query('timeout');
    if (cq !== undefined && cq !== '' && !/^\d{1,15}$/.test(cq)) return apiError(c, 400, 'bad_cursor', 'cursor 不对');
    if (aq !== undefined && aq !== '' && !/^\d{1,15}$/.test(aq)) return apiError(c, 400, 'bad_cursor', 'after 不对');
    if (cq && aq) return apiError(c, 400, 'bad_request', 'cursor 和 after 只能给一个');
    if (tq !== undefined && tq !== '' && !/^\d{1,3}$/.test(tq)) return apiError(c, 400, 'bad_request', 'timeout 不对');
    const timeout = Math.min(tq ? Number(tq) : 25, POLL_MAX_SEC);
    const res = await chan(c).poll(cq ? Number(cq) : null, timeout, c.req.raw.signal,
      { after: aq ? Number(aq) : null, tokenIndex: c.get('agentTokenIndex'), addr: c.get('agentAddr') });
    if (res.error) return apiError(c, 400, 'bad_cursor', 'cursor 比已经发出的最大 update_id 还大');
    return c.json(res);
  });

  // 显式确认（0.5.0）：{upTo} = 确认 upTo 及之前的全部（同 cursor 的语义）；{ids:[…]} = 只确认这几条（最多 100 个）。两者可以同时给。
  // → { acked（这次实际删掉的条数）, ackedUpTo（之前的全部已确认到哪）, pending（还没确认的条数） }
  r.post('/updates/ack', async (c) => {
    const b = await json(c);
    const keys = Object.keys(b);
    if (keys.length === 0 || keys.some((k) => k !== 'upTo' && k !== 'ids')) return apiError(c, 400, 'bad_request', '请给 upTo 或 ids');
    const upTo = b.upTo ?? null;
    const ids = b.ids ?? [];
    if (upTo !== null && (!Number.isSafeInteger(upTo) || upTo < 0)) return apiError(c, 400, 'bad_request', 'upTo 要是不小于 0 的整数');
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every((x) => Number.isSafeInteger(x) && x > 0)) return apiError(c, 400, 'bad_request', 'ids 要是最多 100 个正整数');
    const res = chan(c).ack({ upTo, ids });
    if (res.error) return apiError(c, 400, 'bad_cursor', 'upTo 或 ids 比已经发出的最大 update_id 还大');
    return c.json(res);
  });

  r.get('/conversations/:id', (c) => c.json(api(c).conversation(c.req.param('id'))));
  r.patch('/conversations/:id', bodyLimit({ maxSize: JSON_LIMIT, onError: (c) => apiError(c, 413, 'too_large', '请求太大了') }), async (c) => c.json(api(c).updateConversation(c.req.param('id'), await json(c))));
  // 会话历史（0.5.0）：助手会话的消息（主人看得到的那些）；通知会话只给转给 bot 的回复（带对应卡片）和 bot 自己发的。
  // ?before=<seq>&limit=1–100（默认 50）→ { messages（时间正序）, nextBefore（再往前翻用；null = 到头了） }
  r.get('/conversations/:id/messages', (c) => {
    const bq = c.req.query('before');
    const lq = c.req.query('limit');
    if (bq !== undefined && bq !== '' && !/^\d{1,12}$/.test(bq)) return apiError(c, 400, 'bad_cursor', 'before 不对');
    const limit = lq ? Number(lq) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(c, 400, 'bad_request', 'limit 要是 1 到 100 的整数');
    return c.json(api(c).history(c.req.param('id'), { before: bq ? Number(bq) : null, limit }));
  });
  r.post('/conversations', async (c) => c.json(api(c).createConversation(await json(c)), 201));
  const userIdOf = (c) => (/^[1-9]\d{0,9}$/.test(c.req.param('id')) ? Number(c.req.param('id')) : NaN);
  r.get('/users/:id', (c) => c.json(api(c).user(userIdOf(c))));
  // 某个用户的助手会话（0.5.0）：最近活动倒序，?cursor=&limit=1–100（默认 30）→ { items: [{id, kind, title, lastSeq, agentReadSeq, createdAt, lastActivityAt}], nextCursor }
  r.get('/users/:id/conversations', (c) => {
    const lq = c.req.query('limit');
    const limit = lq ? Number(lq) : 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(c, 400, 'bad_request', 'limit 要是 1 到 100 的整数');
    const cursor = c.req.query('cursor') || null;
    if (cursor && !/^\d{1,15}\.\d{1,15}$/.test(cursor)) return apiError(c, 400, 'bad_cursor', 'cursor 不对');
    return c.json(api(c).userConversations(userIdOf(c), { cursor, limit }));
  });

  r.post('/messages', bodyLimit({ maxSize: JSON_LIMIT, onError: (c) => apiError(c, 413, 'too_large', '请求太大了') }), async (c) => {
    const res = api(c).send(await json(c));
    return c.json({ message: res.message }, res.created ? 201 : 200);
  });
  r.patch('/messages/:id', async (c) => {
    const b = await json(c);
    return c.json(api(c).edit(c.req.param('id'), b.text));
  });
  r.delete('/messages/:id', (c) => c.json(api(c).remove(c.req.param('id'))));
  r.post('/typing', async (c) => c.json(api(c).typing(await json(c))));
  r.post('/read', async (c) => c.json(api(c).read(await json(c))));
  // 处理过程（T-070）：{conversationId, step:{id, kind, state}} 或 {conversationId, end}。不是消息，不推送。
  r.post('/activity', async (c) => c.json(api(c).activity(await json(c))));
  r.post('/notify', bodyLimit({ maxSize: JSON_LIMIT, onError: (c) => apiError(c, 413, 'too_large', '请求太大了') }), async (c) => {
    const b = await json(c);
    const to = b.userIds === 'all' || b.to === 'all' ? 'all' : (b.userIds ?? b.to);
    return c.json(api(c).notify(to, b.card, { clientId: b.clientId ?? null, effect: b.effect }), 201); // effect：通知不能带（给了 400）
  });

  // 上传：multipart，file + kind（image | file | voice）+ conversationId → { file: { id, … } }，之后 POST /messages 带 fileId 发出。
  r.post('/files', bodyLimit({ maxSize: 100 * 1024 * 1024, onError: (c) => apiError(c, 413, 'too_large', '文件太大了') }), async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    if (!form || Array.isArray(form.file)) return apiError(c, 400, 'bad_request', '请用 multipart/form-data 上传一个文件');
    return c.json(await api(c).upload(form.conversationId, form.file, typeof form.kind === 'string' ? form.kind : 'file'), 201);
  });

  // 取文件（Range）：只能是这个 bot 的会话里、交给过它的消息的文件。
  r.get('/files/:id', (c) => {
    const f = api(c).file(c.req.param('id'));
    const file = f ? chatStore.openFile(f) : null;
    if (!file) return apiError(c, 404, 'not_found', '找不到这个文件，或者它不归这个 bot');
    const type = safeContentType(f.mime);
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
    if (!isInlineType(type)) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(f.filename)}`;
    const range = parseRange(c.req.header('range'), file.size);
    if (range === 'invalid') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${file.size}` } });
    const { start, end } = range ?? { start: 0, end: file.size - 1 };
    const length = file.size === 0 ? 0 : end - start + 1;
    headers['content-length'] = String(length);
    if (range) headers['content-range'] = `bytes ${start}-${end}/${file.size}`;
    return new Response(length ? Readable.toWeb(file.read(start, end)) : null, { status: range ? 206 : 200, headers });
  });

  return r;
}
