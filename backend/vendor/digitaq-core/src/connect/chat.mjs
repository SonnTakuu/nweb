// 跨 App 接口：聊天面（connect v1 /chat，T-372）。聊天数据只在主人（TYDD/Home）存一份，别的 App（SDGs）凭宇点令牌读写这同一份。
// 只开两条会话：「我和妻子」（单聊）、「我和 Sora」（助手会话）；别的 cid 一律 403。无令牌 401，范围不够 403。
//   GET  /spouse                                   chat:read   → { conversation }（妻子没设 404 spouse_unset）
//   GET  /assistant                                chat:read   → { conversation }
//   GET  /conversations/:cid/messages?before=&limit=  chat:read → { items, hasMoreBefore }
//   POST /conversations/:cid/messages              chat:write  { text|fileId, clientId, urgent? } → { message } 或（中间人开着）{ mediation }；clientId 幂等
//   PUT  /conversations/:cid/read                  chat:write  { seq } → { conversationId, readSeq }
//   GET  /events?cid=                              chat:read   SSE：只转这两条会话的事件；unread 换成这两条会话的未读合计
//   POST /presence                                 chat:write  { connectionId, conversationId, visible, active? }
//   中间人模式（和 TYDD /api/chat 同名镜像，直接用宿主的服务）：
//   GET|PUT /conversations/:cid/mediation          chat:read | chat:write
//   GET     /conversations/:cid/mediation/batch    chat:read
//   POST    /conversations/:cid/mediation/confirm  chat:write { draft? }
//   POST    /conversations/:cid/mediation/revise   chat:write { note }
//   POST    /conversations/:cid/mediation/answer   chat:write { text }
//   POST    /conversations/:cid/mediation/cancel   chat:write
//
// 宿主给的 chat（viewer = 令牌对应的本地用户号，返回值已是对外形状）：
//   conversations(userId) → { spouse: conv|null, assistant: conv }      conv.id 是对外的会话 id
//   messages(userId, cid, { before, limit }) / send(userId, cid, body) → { message|mediation, created } / read(userId, cid, seq)
//   events(userId, { lastEventId }) → ReadableStream（宿主 hub 的 SSE 字节流） / presence(userId, body) → boolean
//   消息形状由宿主给；系统消息（kind=system）带 system:{code,actorId}（actorId 是 sub 字符串），如 mediation_on／mediation_off。
//   eventData(type, data) → 事件数据换成和上面 REST 一样的对外形状（message.new 里的 message、conversation.update 里的 conversation）
//   unread(userId) → { count } / mediation: { pref, setPref, batch, confirm, revise, answer, cancel }
import { AppError } from '../errors.mjs';

const forbidden = () => new AppError(403, 'chat_forbidden', '只开放「我和妻子」和「我和 Sora」两条会话');
const BAD = () => new AppError(400, 'bad_request', '请求格式不对');

// 带会话号、发给这个用户的事件才要过滤；没有会话号的只放行下面这些。
const GLOBAL_EVENTS = new Set(['ready', 'ping', 'resync', 'replaced', 'unauthorized']);

export function chatConnectRoutes({ Hono, authenticate, chat }) {
  const app = new Hono();
  const body = async (c) => {
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw BAD();
    return b;
  };
  const num = (v) => {
    if (v === undefined || v === '') return null;
    if (!/^\d{1,15}$/.test(v)) throw new AppError(400, 'bad_cursor', '游标不对');
    return Number(v);
  };
  // 令牌 → 本地用户；cid 必须是这个人的两条会话之一。
  function gate(c, scope) {
    const v = authenticate(c, scope);
    const cv = chat.conversations(v.userId);
    const cid = c.req.param('cid');
    if (cid !== undefined && ![cv.spouse?.id, cv.assistant?.id].includes(cid)) throw forbidden();
    return { userId: v.userId, cid, cv };
  }

  app.get('/spouse', (c) => {
    const v = authenticate(c, 'chat:read');
    const { spouse } = chat.conversations(v.userId);
    if (!spouse) throw new AppError(404, 'spouse_unset', '还没有设置妻子（在家人关系里把伴侣连上账户）');
    return c.json({ conversation: spouse });
  });
  app.get('/assistant', (c) => c.json({ conversation: chat.conversations(authenticate(c, 'chat:read').userId).assistant }));

  app.get('/conversations/:cid/messages', (c) => {
    const { userId, cid } = gate(c, 'chat:read');
    const limit = num(c.req.query('limit'));
    return c.json(chat.messages(userId, cid, { before: num(c.req.query('before')), ...(limit ? { limit } : {}) }));
  });
  app.post('/conversations/:cid/messages', async (c) => {
    const { userId, cid } = gate(c, 'chat:write');
    const res = await chat.send(userId, cid, await body(c));
    return c.json(res.mediation ? { mediation: res.mediation } : { message: res.message }, res.created ? 201 : 200);
  });
  app.put('/conversations/:cid/read', async (c) => {
    const { userId, cid } = gate(c, 'chat:write');
    return c.json(chat.read(userId, cid, (await body(c)).seq));
  });

  app.get('/events', (c) => {
    const v = authenticate(c, 'chat:read');
    const cv = chat.conversations(v.userId);
    const ids = [cv.spouse?.id, cv.assistant?.id].filter(Boolean);
    const only = c.req.query('cid');
    if (only && !ids.includes(only)) throw forbidden();
    const allowed = new Set(only ? [only] : ids);
    const lastEventId = c.req.header('last-event-id') || c.req.query('lastEventId') || null;
    return new Response(filterEvents(chat.events(v.userId, { lastEventId }), { allowed, unread: () => chat.unread(v.userId), shape: chat.eventData }), {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', connection: 'keep-alive' },
    });
  });
  app.post('/presence', async (c) => {
    const v = authenticate(c, 'chat:write');
    const b = await body(c);
    if (typeof b.connectionId !== 'string' || typeof b.visible !== 'boolean') throw BAD();
    const cv = chat.conversations(v.userId);
    if (b.conversationId && ![cv.spouse?.id, cv.assistant?.id].includes(b.conversationId)) throw forbidden();
    if (!chat.presence(v.userId, b)) throw new AppError(404, 'connection_not_found', '实时连接已经断开，请重连');
    return c.json({ ok: true });
  });

  // 中间人模式镜像
  app.get('/conversations/:cid/mediation', (c) => { const g = gate(c, 'chat:read'); return c.json(chat.mediation.pref(g.userId, g.cid)); });
  app.put('/conversations/:cid/mediation', async (c) => {
    const g = gate(c, 'chat:write');
    const b = await body(c);
    if (typeof b.enabled !== 'boolean') throw new AppError(400, 'bad_request', '请说明是否开启');
    return c.json(chat.mediation.setPref(g.userId, g.cid, b.enabled));
  });
  app.get('/conversations/:cid/mediation/batch', (c) => { const g = gate(c, 'chat:read'); return c.json({ batch: chat.mediation.batch(g.userId, g.cid) }); });
  app.post('/conversations/:cid/mediation/confirm', async (c) => {
    const g = gate(c, 'chat:write');
    const b = await c.req.json().catch(() => null);
    return c.json(chat.mediation.confirm(g.userId, g.cid, { draft: b && typeof b.draft === 'string' ? b.draft : null }));
  });
  app.post('/conversations/:cid/mediation/revise', async (c) => {
    const g = gate(c, 'chat:write');
    const b = await body(c);
    if (typeof b.note !== 'string') throw new AppError(400, 'bad_request', '请说哪里不对');
    return c.json(chat.mediation.revise(g.userId, g.cid, { note: b.note }));
  });
  app.post('/conversations/:cid/mediation/answer', async (c) => {
    const g = gate(c, 'chat:write');
    const b = await body(c);
    if (typeof b.text !== 'string') throw new AppError(400, 'bad_request', '请说回答');
    return c.json(chat.mediation.answer(g.userId, g.cid, { text: b.text }));
  });
  app.post('/conversations/:cid/mediation/cancel', (c) => { const g = gate(c, 'chat:write'); return c.json(chat.mediation.cancel(g.userId, g.cid)); });
  return app;
}

// SSE 过滤：一帧 = 以空行结尾的几行（id:/event:/data:）。只放行：全局那几种、带会话号且在 allowed 里的；unread 换成两条会话的合计。
export function filterEvents(source, { allowed, unread, shape = null }) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '';
  const convOf = (data) => data?.conversationId ?? data?.conversation?.id ?? data?.message?.conversationId ?? null;
  const handle = (raw) => {
    if (raw.startsWith('retry:') || raw.startsWith(':')) return raw; // 重连间隔、心跳注释
    const type = /^event: (.+)$/m.exec(raw)?.[1];
    if (!type) return null;
    if (GLOBAL_EVENTS.has(type)) return raw;
    if (type === 'unread') return `${/^id: .+\n/m.exec(raw)?.[0] ?? ''}event: unread\ndata: ${JSON.stringify(unread())}`;
    let data = null;
    try { data = JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] ?? 'null'); } catch { return null; }
    if (!allowed.has(convOf(data))) return null;
    return shape ? `${/^id: .+\n/m.exec(raw)?.[0] ?? ''}event: ${type}\ndata: ${JSON.stringify(shape(type, data))}` : raw;
  };
  return source.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const out = handle(buf.slice(0, i));
        buf = buf.slice(i + 2);
        if (out !== null) ctl.enqueue(enc.encode(`${out}\n\n`));
      }
    },
  }));
}
