// 助手通道的接口层（/api/agent/*）。Hermes 侧的 NWEB 平台插件（nweb-platform，以及给 Sora App 开的第二份 soraapp）
// 用这一套连进 App：长轮询收用户的话、逐条确认、取附件、发文字／图片／语音／文件、改消息（流式与按钮层）、正在输入、
// 已读、通知卡（定时推送），外加 tg-parity 新增的 PUT /commands（报 / 命令清单）。
// 来源：NWEB 后端 src/routes/agent.mjs（app-107，05-聊天.md §18）原样搬来，宿主相关的东西改成参数传入；
// 业务（chat.agentFor(bot)）与投递（chatModule.channelFor(bot)）仍在宿主的 server/chat（三家同源）。
//
// agentRoutes(deps) -> Hono 子应用，宿主挂在 /api/agent：app.route('/api/agent', agentRoutes({...}))
//   必给：Hono、bodyLimit（宿主自己的 hono 与 hono/body-limit，core 不带依赖）、chat、chatStore、chatModule、
//         tokens()（主助手的令牌数组，每次现取：实例设置运行中可改）、
//         files: { parseRange, safeContentType, isInlineType }（宿主 routes/files.mjs、store/filetype.mjs 里的）、
//         limits: { createLimiter, clientAddr }（宿主 ratelimit.mjs）、trustProxy。
//   可给：commands（createCommandCatalog 的返回；不给则没有 /commands）、extraBot（第二个 bot 的鉴权，NWEB 的 PM：
//         { on(): bool, bot(): id, match(header): bool }）、now、pollMaxSec（默认 50）。
//   鉴权：Authorization: Bearer <令牌>；主助手与 extraBot 都没开时整组 404。令牌恒定时间比对，不进日志。
//
// userCommandsRoute(deps) -> 给登录用户读清单：GET <挂载点> → { commands:[{name,args,desc}], reportedAt }
//   deps：Hono、commands、bot()（读哪个 bot 的，默认主助手）。宿主自己在前面挂登录检查。

import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { apiError, AppError } from '../errors.mjs';

const JSON_LIMIT = 64 * 1024;
export const AGENT_LIMITS = Object.freeze({ general: 600, poll: 240, files: 1200 });

const digest = (s) => createHash('sha256').update(String(s)).digest();
export function tokenMatches(header, token) {
  if (typeof header !== 'string' || typeof token !== 'string' || !token) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  return timingSafeEqual(digest(m[1].trim()), digest(token));
}
// 恒定时间：每个令牌都比一遍；返回第几个对上（-1 = 都不对），只用于顶替标记里的 sameToken。
export function matchingTokenIndex(header, tokens) {
  let hit = -1;
  tokens.forEach((t, i) => { if (tokenMatches(header, t) && hit === -1) hit = i; });
  return hit;
}

function need(deps, names) {
  for (const n of names) if (deps[n] === undefined || deps[n] === null) throw new Error(`agentRoutes: missing ${n}`);
}

export function agentRoutes(deps) {
  need(deps, ['Hono', 'bodyLimit', 'chat', 'chatStore', 'chatModule', 'tokens', 'files', 'limits']);
  const { Hono, bodyLimit, chat, chatStore, chatModule, files, limits } = deps;
  const { parseRange, safeContentType, isInlineType } = files;
  const { createLimiter, clientAddr } = limits;
  const commands = deps.commands ?? null;
  const extra = deps.extraBot ?? null;
  const pollMax = deps.pollMaxSec ?? 50;
  const clock = deps.now ?? Date.now;
  const tokensNow = () => deps.tokens() ?? [];
  const channelNow = () => chatModule.agentChannel;
  const r = new Hono();
  const limiter = {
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
  const small = bodyLimit({ maxSize: JSON_LIMIT, onError: (c) => apiError(c, 413, 'too_large', '请求太大了') });
  const primaryOn = () => Boolean(channelNow()) && tokensNow().length > 0;
  const extraOn = () => Boolean(extra?.on());
  const api = (c) => c.get('agentApi');
  const chan = (c) => c.get('agentChan');

  r.use('*', async (c, next) => {
    const pOn = primaryOn();
    const xOn = extraOn();
    if (!pOn && !xOn) return apiError(c, 404, 'not_found', '没有这个接口');
    const key = clientAddr(c, deps.trustProxy);
    const lim = limiter[bucketOf(c)];
    const wait = lim.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '请求太频繁了', { 'retry-after': String(Math.ceil(wait / 1000)) });
    lim.hit(key);
    const header = c.req.header('authorization');
    const idx = pOn ? matchingTokenIndex(header, tokensNow()) : -1;
    const xOk = xOn ? Boolean(extra.match(header)) : false;
    let bot;
    if (idx >= 0) bot = null;
    else if (xOk) bot = extra.bot();
    else return apiError(c, 401, 'bad_token', '令牌不对');
    const a = chat.agentFor(bot);
    const ch = chatModule.channelFor(bot);
    if (!a || !ch) return apiError(c, 404, 'not_found', '没有这个接口');
    c.set('agentApi', a);
    c.set('agentChan', ch);
    c.set('agentBot', bot);
    c.set('agentTokenIndex', bot === null ? idx : 1000);
    c.set('agentAddr', key);
    await next();
  });

  r.get('/me', (c) => c.json({ ...api(c).me(), online: chan(c).online(), pendingUpdates: chan(c).pending(),
    features: { commands: Boolean(commands) } }));

  // 长轮询：cursor（确认它及之前的）或 after（只取不确认，配合 /updates/ack），timeout 0–pollMax 秒（默认 25）。
  r.get('/updates', async (c) => {
    const cq = c.req.query('cursor');
    const aq = c.req.query('after');
    const tq = c.req.query('timeout');
    if (cq !== undefined && cq !== '' && !/^\d{1,15}$/.test(cq)) return apiError(c, 400, 'bad_cursor', 'cursor 不对');
    if (aq !== undefined && aq !== '' && !/^\d{1,15}$/.test(aq)) return apiError(c, 400, 'bad_cursor', 'after 不对');
    if (cq && aq) return apiError(c, 400, 'bad_request', 'cursor 和 after 只能给一个');
    if (tq !== undefined && tq !== '' && !/^\d{1,3}$/.test(tq)) return apiError(c, 400, 'bad_request', 'timeout 不对');
    const timeout = Math.min(tq ? Number(tq) : 25, pollMax);
    const res = await chan(c).poll(cq ? Number(cq) : null, timeout, c.req.raw.signal,
      { after: aq ? Number(aq) : null, tokenIndex: c.get('agentTokenIndex'), addr: c.get('agentAddr') });
    if (res.error) return apiError(c, 400, 'bad_cursor', 'cursor 比已经发出的最大 update_id 还大');
    return c.json(res);
  });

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
  r.patch('/conversations/:id', small, async (c) => c.json(api(c).updateConversation(c.req.param('id'), await json(c))));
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
  r.get('/users/:id/conversations', (c) => {
    const lq = c.req.query('limit');
    const limit = lq ? Number(lq) : 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(c, 400, 'bad_request', 'limit 要是 1 到 100 的整数');
    const cursor = c.req.query('cursor') || null;
    if (cursor && !/^\d{1,15}\.\d{1,15}$/.test(cursor)) return apiError(c, 400, 'bad_cursor', 'cursor 不对');
    return c.json(api(c).userConversations(userIdOf(c), { cursor, limit }));
  });

  r.post('/messages', small, async (c) => {
    const res = api(c).send(await json(c));
    return c.json({ message: res.message }, res.created ? 201 : 200);
  });
  r.patch('/messages/:id', small, async (c) => {
    const b = await json(c);
    // 按钮层（T-079：插件的批准／确认／问话／换模型画成按钮，原地替换）：buttons 原样交宿主的 edit 第三个参数。
    // 宿主的聊天服务还没有按钮（Sora／Developer 现在的 server/chat）时第三个参数被忽略，只改文字。
    return c.json(api(c).edit(c.req.param('id'), b.text, Object.hasOwn(b, 'buttons') ? b.buttons : undefined));
  });
  r.delete('/messages/:id', (c) => c.json(api(c).remove(c.req.param('id'))));
  r.post('/typing', async (c) => c.json(api(c).typing(await json(c))));
  r.post('/read', async (c) => c.json(api(c).read(await json(c))));
  // 处理过程（T-070）：{conversationId, step:{id, kind, state}} 或 {conversationId, end}。不是消息，不推送。
  // 宿主聊天服务还没有 activity 时回 {ok:false, unsupported:true}（插件只记一行，不重试）。
  r.post('/activity', small, async (c) => {
    const a = api(c);
    if (typeof a.activity !== 'function') return c.json({ ok: false, unsupported: true });
    return c.json(a.activity(await json(c)));
  });
  r.post('/notify', small, async (c) => {
    const b = await json(c);
    const to = b.userIds === 'all' || b.to === 'all' ? 'all' : (b.userIds ?? b.to);
    return c.json(api(c).notify(to, b.card, { clientId: b.clientId ?? null, effect: b.effect }), 201);
  });

  // tg-parity：插件连上时报 / 命令清单（整份替换）。每个 bot 一份。
  r.put('/commands', small, async (c) => {
    if (!commands) return apiError(c, 404, 'not_found', '没有这个接口');
    return c.json(commands.put(c.get('agentBot'), await json(c)));
  });

  r.post('/files', bodyLimit({ maxSize: 100 * 1024 * 1024, onError: (c) => apiError(c, 413, 'too_large', '文件太大了') }), async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    if (!form || Array.isArray(form.file)) return apiError(c, 400, 'bad_request', '请用 multipart/form-data 上传一个文件');
    return c.json(await api(c).upload(form.conversationId, form.file, typeof form.kind === 'string' ? form.kind : 'file'), 201);
  });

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

export function userCommandsRoute({ Hono, commands, bot = () => null }) {
  const r = new Hono();
  r.get('/', (c) => {
    c.header('cache-control', 'no-store');
    const b = bot();
    return c.json({ commands: commands.list(b), reportedAt: commands.reportedAt(b) });
  });
  return r;
}
