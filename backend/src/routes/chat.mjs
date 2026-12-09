// 聊天接口（05-聊天.md §4；业务规则在 chat/service.mjs，SQL 在 store/chat.mjs，这里只做参数解析和响应）。
// 全部要登录（访客不能用），除了两个服务间入站接口（令牌鉴权）和给助手取语音的签名地址：
//   POST /api/chat/notify              Authorization: Bearer <NWEB_NOTIFY_TOKEN>；没设令牌 = 404（接口关闭）
//   POST /api/chat/assistant/reply     Authorization: Bearer <NWEB_ASSISTANT_TOKEN>；不是 http 桥 = 404
//   GET  /api/chat/assistant/voice/:id ?exp=&sig=（HMAC 签名、15 分钟有效，只给助手桥取用户的语音）
// 会话 id 的位置也可以写 notify / assistant：本人的通知会话 / 助手会话（没有就建）。

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { timingSafeEqual, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { apiError, AppError } from '../errors.mjs';
import { requireLogin, requireAdmin } from './auth.mjs';
import { parseRange, safeContentType, thumbnailResponse, wantsThumbnail } from './files.mjs';
import { isInlineType } from '../store/filetype.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { NOTIFY_LIMIT, PAGE_DEFAULT, PAGE_MAX } from '../chat/service.mjs';
import { MAX_VOICE_BYTES } from '../chat/voice.mjs';
import { ALL_INSTANCE_GROUPS } from '../instance-schema.mjs';

const JSON_LIMIT = 64 * 1024;
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline';" };

const json = async (c) => {
  const b = await c.req.json().catch(() => undefined);
  if (b === undefined || b === null || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求格式不对');
  return b;
};
const intParam = (v, name) => {
  if (v === undefined || v === null || v === '') return null;
  if (!/^\d{1,15}$/.test(v)) throw new AppError(400, 'bad_cursor', `${name} 不对`);
  return Number(v);
};
const tooLarge = (c) => apiError(c, 413, 'too_large', '文件太大了');

// 令牌比较：先各自 SHA-256 再定长比较（不泄露长度，不因长度不同抛错）。
export function tokenMatches(header, expected) {
  if (!expected || typeof header !== 'string') return false;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function streamFile(c, f, file, { thumbHeaders = {} } = {}) {
  const type = safeContentType(f.mime);
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600', ...SECURITY_HEADERS, ...thumbHeaders };
  if (!isInlineType(type)) headers['content-disposition'] = `attachment; filename="${f.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`;
  const range = parseRange(c.req.header('range'), file.size);
  if (range === 'invalid') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${file.size}` } });
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  const length = file.size === 0 ? 0 : end - start + 1;
  headers['content-length'] = String(length);
  if (range) headers['content-range'] = `bytes ${start}-${end}/${file.size}`;
  return new Response(length === 0 ? null : Readable.toWeb(file.read(start, end)), { status: range ? 206 : 200, headers });
}

export function chatRoutes(deps) {
  const { chat, chatStore, hub, imaging, config } = deps;
  const r = new Hono();
  const notifyLimiter = createLimiter({ ...NOTIFY_LIMIT, now: deps.now ?? Date.now });

  // ---- 服务间入站（不走会话登录）----

  r.post('/notify', bodyLimit({ maxSize: JSON_LIMIT, onError: tooLarge }), async (c) => {
    const tok = config.chat?.notifyToken;
    if (!tok) return apiError(c, 404, 'not_found', '没有这个接口');
    const key = clientAddr(c, config.trustProxy);
    const wait = notifyLimiter.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '通知发得太频繁了', { 'retry-after': String(Math.ceil(wait / 1000)) });
    notifyLimiter.hit(key);
    if (!tokenMatches(c.req.header('authorization'), tok)) return apiError(c, 401, 'bad_token', '令牌不对');
    const b = await json(c);
    const to = b.to === 'all' ? 'all' : b.to;
    return c.json(chat.notifySystem(to, b.card, { clientId: b.clientId ?? null, effect: b.effect }), 201); // effect：通知不能带（给了 400）
  });

  r.post('/assistant/reply', bodyLimit({ maxSize: Math.ceil(MAX_VOICE_BYTES * 1.4) + JSON_LIMIT, onError: tooLarge }), async (c) => {
    const tok = config.chat?.assistant?.bridge === 'http' ? config.chat.assistant.token : null;
    if (!tok) return apiError(c, 404, 'not_found', '没有这个接口');
    if (!tokenMatches(c.req.header('authorization'), tok)) return apiError(c, 401, 'bad_token', '令牌不对');
    return c.json(await chat.assistantReply(await json(c)));
  });

  r.get('/assistant/voice/:id', (c) => {
    const f = chat.voiceFileBySignature(c.req.param('id'), c.req.query('exp'), c.req.query('sig'));
    const file = f ? chatStore.openFile(f) : null;
    if (!file) return apiError(c, 404, 'not_found', '找不到这个文件，或者链接已经过期');
    return streamFile(c, f, file);
  });

  // 中间人模式（T-372）：Sora 适配器把整理稿送回。同 /notify、/assistant/reply，走服务间令牌（NWEB_AGENT_TOKEN 里任意一个），不走会话登录；
  // 不碰 /api/agent/*。{ text, count? } 回整理稿，或 { question, count? } 回一个问题（批进 asking）：count = mediation_summarize 更新里的 count，批变了 → 409 stale_summary。
  r.post('/mediation/:id/summary', bodyLimit({ maxSize: JSON_LIMIT, onError: tooLarge }), async (c) => {
    const toks = config.chat?.agentTokens ?? [];
    if (config.chat?.assistant?.bridge !== 'channel' || toks.length === 0) return apiError(c, 404, 'not_found', '没有这个接口');
    let ok = false;
    for (const t of toks) ok = tokenMatches(c.req.header('authorization'), t) || ok;
    if (!ok) return apiError(c, 401, 'bad_token', '令牌不对');
    const b = await json(c);
    const count = Number.isInteger(b.count) ? b.count : null;
    return c.json(typeof b.question === 'string' ? chat.mediation.submitQuestion(c.req.param('id'), b.question, count) : chat.mediation.submitSummary(c.req.param('id'), b.text, count));
  });

  // ---- 以下都要登录 ----
  r.use('*', requireLogin(deps));
  const uid = (c) => c.get('userId');

  // 实时事件（SSE）
  r.get('/events', (c) => {
    const viewer = c.get('viewer');
    const lastEventId = c.req.header('last-event-id') || c.req.query('lastEventId') || null;
    const { stream } = hub.connect(viewer.userId, { sessionHash: viewer.sessionHash ?? null, lastEventId });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      },
    });
  });

  r.post('/presence', async (c) => {
    const b = await json(c);
    if (typeof b.connectionId !== 'string' || (b.conversationId !== null && b.conversationId !== undefined && typeof b.conversationId !== 'string') || typeof b.visible !== 'boolean' || (b.active !== undefined && typeof b.active !== 'boolean')) {
      return apiError(c, 400, 'bad_request', '请求格式不对');
    }
    const convUid = b.conversationId ? chat.resolveUid(uid(c), b.conversationId) : null;
    if (!hub.setPresence(uid(c), b.connectionId, { conversationId: convUid, visible: b.visible, active: b.active })) return apiError(c, 404, 'connection_not_found', '实时连接已经断开，请重连');
    return c.json({ ok: true });
  });

  r.get('/contacts', (c) => c.json(chat.contacts(uid(c))));
  r.get('/me', (c) => c.json(chat.me(uid(c))));
  const userIdParam = (c) => (/^[1-9]\d{0,9}$/.test(c.req.param('userId')) ? Number(c.req.param('userId')) : NaN);
  // 单聊常驻（第二轮）：按对方用户 id 打开 / 发第一条 / 传文件（还没有会话时，发消息或传文件会先建会话）。
  r.get('/dm/:userId', (c) => c.json({ conversation: chat.dmWith(uid(c), userIdParam(c)) }));
  r.post('/dm/:userId/messages', bodyLimit({ maxSize: JSON_LIMIT, onError: tooLarge }), async (c) => {
    const res = await chat.sendToPeer(uid(c), userIdParam(c), await json(c));
    return c.json({ message: res.message }, res.created ? 201 : 200);
  });
  r.post('/dm/:userId/files', bodyLimit({ maxSize: 100 * 1024 * 1024, onError: tooLarge }), async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    if (!form || Array.isArray(form.file)) return apiError(c, 400, 'bad_request', '请用 multipart/form-data 上传一个文件');
    const conv = chat.createDm(uid(c), userIdParam(c)).conversation;
    return c.json(await chat.upload(uid(c), conv.id, form.file, typeof form.kind === 'string' ? form.kind : 'file'), 201);
  });
  r.get('/users/:userId/profile', (c) => c.json(chat.profile(uid(c), userIdParam(c))));
  r.get('/unread', (c) => c.json(chat.unreadCount(uid(c))));
  r.get('/search', (c) => c.json(chat.search(uid(c), { q: c.req.query('q'), cursor: c.req.query('cursor') || null })));

  // 会话
  r.get('/conversations', (c) => {
    const limit = intParam(c.req.query('limit'), 'limit') ?? PAGE_DEFAULT;
    const unreadQ = c.req.query('unread');
    if (unreadQ !== undefined && !['0', '1'].includes(unreadQ)) return apiError(c, 400, 'bad_request', 'unread 只能是 0 或 1');
    return c.json(chat.list(uid(c), { section: c.req.query('section') || null, cursor: c.req.query('cursor') || null,
      limit: Math.min(Math.max(limit, 1), PAGE_MAX), unread: unreadQ === '1' }));
  });
  r.post('/conversations', async (c) => {
    const b = await json(c);
    const res = b.type === 'dm' ? chat.createDm(uid(c), b.userId)
      : b.type === 'group' ? chat.createGroup(uid(c), { userIds: b.userIds, title: b.title })
        : b.type === 'assistant' ? chat.createAssistantConv(uid(c), { title: b.title })
          // 项目会话（docs/18b）= 和 PM 的一条线；没开 / 没权限时和不认识的 type 一样回 400（不暴露有这个功能）
          : b.type === 'project' && chat.projectBot() ? chat.createAssistantConv(uid(c), { title: b.title, bot: chat.projectBot() })
          : (() => { throw new AppError(400, 'bad_request', 'type 只能是 dm、group 或 assistant'); })();
    return c.json({ conversation: res.conversation }, res.created ? 201 : 200);
  });
  r.post('/conversations/batch', async (c) => c.json(chat.batch(uid(c), await json(c))));
  r.get('/conversations/:cid', (c) => c.json({ conversation: chat.get(uid(c), c.req.param('cid')) }));
  r.patch('/conversations/:cid', async (c) => {
    const b = await json(c);
    if (Object.keys(b).length === 0 || Object.keys(b).some((k) => k !== 'title' && k !== 'icon')) return apiError(c, 400, 'bad_request', '只能改 title 或 icon');
    return c.json({ conversation: chat.updateConversation(uid(c), c.req.param('cid'), b) });
  });
  r.post('/conversations/:cid/suggest', bodyLimit({ maxSize: JSON_LIMIT, onError: tooLarge }), async (c) => c.json(chat.suggestConversation(uid(c), c.req.param('cid'), await json(c)), 202));
  r.delete('/conversations/:cid', (c) => c.json(chat.hide(uid(c), c.req.param('cid'))));
  r.post('/conversations/:cid/members', async (c) => c.json(chat.addMembers(uid(c), c.req.param('cid'), (await json(c)).userIds)));
  r.delete('/conversations/:cid/members/:userId', (c) => {
    const target = Number(c.req.param('userId'));
    return c.json(chat.removeMember(uid(c), c.req.param('cid'), Number.isInteger(target) ? target : NaN));
  });
  r.post('/conversations/:cid/leave', (c) => c.json(chat.removeMember(uid(c), c.req.param('cid'), uid(c))));
  r.put('/conversations/:cid/mute', async (c) => {
    const b = await json(c);
    if (typeof b.muted !== 'boolean') return apiError(c, 400, 'bad_request', '请说明是否静音');
    return c.json({ conversation: chat.setMute(uid(c), c.req.param('cid'), b.muted) });
  });
  r.put('/conversations/:cid/read', async (c) => {
    const b = await json(c);
    return c.json(chat.read(uid(c), c.req.param('cid'), b.seq));
  });
  r.put('/conversations/:cid/unread', (c) => c.json({ conversation: chat.markUnread(uid(c), c.req.param('cid')) }));
  r.post('/conversations/:cid/typing', (c) => c.json(chat.typing(uid(c), c.req.param('cid'))));
  // 助手的处理过程（T-070）：最近 20 轮；实时的走 SSE assistant.activity。
  r.get('/conversations/:cid/activity', (c) => { c.header('cache-control', 'no-store'); return c.json(chat.activityFor(uid(c), c.req.param('cid'))); });
  // 实时定位共享（0.6.5，05 §25）。实例设置 nweb.chatLiveLocation 关着时 404；只有单聊 / 群聊；非成员 404（同会话的规则）。
  //   GET    …/live-location     → { items: Share[] }（进行中的全部，含各人最新位置）
  //   POST   …/live-location     {location?} → 201 新开 / 200 已经在共享 { share, created }
  //   PUT    …/live-location/me  位置 {latitude, longitude, accuracy, heading?, speed?} 或 {}（心跳）→ { share }；每 3 秒最多一次（429）
  //   DELETE …/live-location/me  → { ok, ended }
  r.get('/conversations/:cid/live-location', (c) => c.json(chat.live.list(uid(c), c.req.param('cid'))));
  r.post('/conversations/:cid/live-location', bodyLimit({ maxSize: 4096, onError: tooLarge }), async (c) => {
    const res = chat.live.start(uid(c), c.req.param('cid'), await json(c));
    return c.json(res, res.created ? 201 : 200);
  });
  r.put('/conversations/:cid/live-location/me', bodyLimit({ maxSize: 4096, onError: tooLarge }), async (c) => c.json(chat.live.report(uid(c), c.req.param('cid'), await json(c))));
  r.delete('/conversations/:cid/live-location/me', (c) => c.json(chat.live.stop(uid(c), c.req.param('cid'))));

  // 中间人模式（T-372）：会话级开关（两人共用）+ 发送者自己的待转达批。
  r.get('/conversations/:cid/mediation', (c) => c.json(chat.mediation.pref(uid(c), c.req.param('cid'))));
  r.put('/conversations/:cid/mediation', async (c) => {
    const b = await json(c);
    if (typeof b.enabled !== 'boolean') return apiError(c, 400, 'bad_request', '请说明是否开启');
    return c.json(chat.mediation.setPref(uid(c), c.req.param('cid'), b.enabled));
  });
  r.get('/conversations/:cid/mediation/batch', (c) => c.json({ batch: chat.mediation.batchFor(uid(c), c.req.param('cid')) }));
  r.post('/conversations/:cid/mediation/confirm', async (c) => {
    const b = await c.req.json().catch(() => null);
    const draft = b && typeof b === 'object' && !Array.isArray(b) && typeof b.draft === 'string' ? b.draft : null;
    return c.json(chat.mediation.confirm(uid(c), c.req.param('cid'), { draft }));
  });
  r.post('/conversations/:cid/mediation/revise', async (c) => c.json(chat.mediation.revise(uid(c), c.req.param('cid'), { note: (await json(c)).note })));
  r.post('/conversations/:cid/mediation/answer', async (c) => c.json(chat.mediation.answer(uid(c), c.req.param('cid'), { text: (await json(c)).text })));
  r.post('/conversations/:cid/mediation/cancel', (c) => c.json(chat.mediation.cancel(uid(c), c.req.param('cid'))));

  // 消息
  r.get('/conversations/:cid/messages', (c) => {
    const limit = intParam(c.req.query('limit'), 'limit') ?? PAGE_DEFAULT;
    return c.json(chat.messages(uid(c), c.req.param('cid'), {
      before: intParam(c.req.query('before'), 'before'), after: intParam(c.req.query('after'), 'after'), limit: Math.min(Math.max(limit, 1), PAGE_MAX),
    }));
  });
  r.post('/conversations/:cid/messages', bodyLimit({ maxSize: JSON_LIMIT, onError: tooLarge }), async (c) => {
    const res = await chat.send(uid(c), c.req.param('cid'), await json(c));
    return c.json(res.mediation ? { mediation: res.mediation } : { message: res.message }, res.created ? 201 : 200);
  });
  r.patch('/conversations/:cid/messages/:mid', async (c) => {
    const b = await json(c);
    return c.json(chat.edit(uid(c), c.req.param('cid'), c.req.param('mid'), b.text));
  });
  r.delete('/conversations/:cid/messages/:mid', (c) => c.json(chat.remove(uid(c), c.req.param('cid'), c.req.param('mid'), c.req.query('for') || 'me')));
  // 助手消息按钮（T-079）：{ panelId, buttonId } → { message }；重复 / 过期 / 面板对不上 409 button_expired。
  r.post('/conversations/:cid/messages/:mid/treat', async (c) => c.json(chat.feedTreat(uid(c), c.req.param('cid'), c.req.param('mid')))); // T-360 喂猫条
  r.post('/conversations/:cid/messages/:mid/buttons', bodyLimit({ maxSize: 4096, onError: tooLarge }), async (c) => c.json(chat.buttonClick(uid(c), c.req.param('cid'), c.req.param('mid'), await json(c))));
  r.put('/conversations/:cid/messages/:mid/heard', (c) => c.json(chat.heard(uid(c), c.req.param('cid'), c.req.param('mid'))));
  // 转文字（0.6.2，05 §23.4）：语音自动转写；这两个接口用于 none / failed / skipped 时手动重新排队。排上了 202，其余 200（回当前状态）。
  r.post('/messages/:mid/transcribe', (c) => { const res = chat.transcribeById(uid(c), c.req.param('mid')); return c.json(res, res.queued ? 202 : 200); });

  // 文件：先传（拿到 file.id），再发消息时带 fileId。
  r.post('/conversations/:cid/files', bodyLimit({ maxSize: 100 * 1024 * 1024, onError: tooLarge }), async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    if (!form) return apiError(c, 400, 'bad_request', '请用 multipart/form-data 上传');
    const file = form.file;
    if (Array.isArray(file)) return apiError(c, 400, 'bad_request', '一次只传一个文件');
    return c.json(await chat.upload(uid(c), c.req.param('cid'), file, typeof form.kind === 'string' ? form.kind : 'file'), 201);
  });

  r.get('/files/:fid', async (c) => {
    const f = chat.fileFor(uid(c), c.req.param('fid'));
    const notFound = () => apiError(c, 404, 'not_found', '找不到这个文件，或者你看不到它');
    if (!f) return notFound();
    const thumbHeaders = {};
    if (f.kind === 'image' && wantsThumbnail(c.req.query())) {
      const file0 = chatStore.openFile(f);
      // 缩略图缓存键用 c<id>，和动态附件的数字 id 分开。
      const t = imaging ? await imaging.thumbnail(
        { id: `c${f.id}`, type: f.mime },
        file0 ? { path: file0.path, mtimeMs: file0.mtimeMs } : null,
        { accept: c.req.header('accept') ?? '' },
      ) : { unavailable: 'sharp_unavailable' };
      const response = thumbnailResponse(t, 'private, max-age=3600');
      if (response) return response;
      thumbHeaders['x-nweb-thumbnail'] = 'original';
      thumbHeaders['x-nweb-thumbnail-reason'] = t.fallback;
    }
    const file = chatStore.openFile(f);
    if (!file) return notFound();
    return streamFile(c, f, file, { thumbHeaders });
  });

  return r;
}

// 管理员：家庭助手的使用权限（实例设置 chat.assistant.allow）。挂在 /api/admin/chat（server.mjs 里在 /api/admin 前面）。
//   GET /api/admin/chat/assistant → { allow: 'admins'|'all'|[userId…] }；PUT 同形状。
export function adminChatRoutes(deps) {
  const { chat } = deps;
  const r = new Hono();
  r.use('*', requireLogin(deps));
  r.use('*', requireAdmin());
  r.get('/assistant', (c) => c.json({ allow: chat.assistantAllow() }));
  r.put('/assistant', async (c) => {
    const b = await json(c);
    if (!Object.hasOwn(b, 'allow') || Object.keys(b).length !== 1) return apiError(c, 400, 'bad_request', '只能改 allow');
    return c.json(chat.setAssistantAllow(b.allow, c.get('userId')));
  });
  return r;
}

// 管理员加 / 改（停用、启用、改名）用户成功后，通知其他人刷新「人」这一块（SSE people.update）。不改 routes/admin.mjs：
// 挂在 /api/admin/users 外面，看响应状态。
export function adminUserWatch({ chat }) {
  return async (c, next) => {
    await next();
    const m = c.req.method;
    if (!(m === 'POST' || m === 'PATCH') || c.res.status >= 300) return;
    if (m === 'POST' && c.req.path === '/api/admin/users') {
      const body = await c.res.clone().json().catch(() => null);
      if (body?.user?.id) chat.userChanged(body.user.id, 'added');
    } else if (m === 'PATCH') {
      const id = Number(/^\/api\/admin\/users\/(\d+)$/.exec(c.req.path)?.[1]);
      const body = await c.res.clone().json().catch(() => null);
      if (id && body?.user) chat.userChanged(id, body.user.disabled ? 'disabled' : 'updated');
    }
  };
}

// 管理员改了实例设置的 nweb 组（0.6.5）：关掉 chatLiveLocation 时，进行中的实时定位共享立即结束、位置清除（chat.live.sweep()）。
// 同 adminUserWatch：不改 routes/admin.mjs，挂在外面看响应状态。
export function adminInstanceWatch({ chat }) {
  return async (c, next) => {
    await next();
    if (c.req.method === 'PUT' && c.res.status < 300) chat.live?.sweep();
  };
}

// 0.6.7：管理员改了实例设置（PUT /api/admin/instance/<组>、DELETE /api/admin/instance/<组>/<键> 恢复、POST /api/admin/instance/push/generate-vapid）
// 成功后，经 SSE 广播 config.changed { groups: [组名] }，客户端据此重新拉 /api/config。只带组名，不带键、不带值（密钥类更不会出现）。
// 同 adminInstanceWatch：不改 routes/admin.mjs，挂在外面看响应状态与路径。
const INSTANCE_PATH = /^\/api\/admin\/instance\/([a-z]+)(?:\/[^/]+)?$/;
export function adminInstanceBroadcast({ chat }) {
  return async (c, next) => {
    await next();
    const m = c.req.method;
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS' || c.res.status >= 300) return; // 只看会改东西的请求（写、恢复、生成密钥对）
    const group = INSTANCE_PATH.exec(c.req.path)?.[1];
    if (group && ALL_INSTANCE_GROUPS.includes(group)) chat.configChanged([group]);
  };
}
