// 聊天模块的业务规则（05-聊天.md）。路由（routes/chat.mjs）只做参数解析和响应；SQL 全在 store/chat.mjs。
//
// 可注入的依赖（createApp 里装配，单测替换）：
//   hub          实时通道（chat/hub.mjs）
//   assistant    家庭助手桥（chat/bridges.mjs：off / echo / http）
//   stt / tts    语音转文字 / 文字转语音桥（off / http）。转写（0.6.2）：语音入库后自动排进进程内队列（chat/transcriber.mjs，并发 1），05 §23
//   sttQueue     转写队列的参数（单测调小退避）：{ backoffMs, maxRetries }
//   notifyReplyHandler  通知会话里用户回复后的转交（默认：助手可用就转给助手并带上卡片上下文，否则只存不转）
//   now          毫秒时钟
// 日志：不记消息内容、卡片内容、文件名；只记事件名、会话 / 消息的 uid、状态。
// 消息效果（0.6.5，05 §24）：effect 校验后原样存、原样给；隐形墨水的消息在摘要（推送正文、lastMessage、引用摘要）里不给原文。

import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError } from '../errors.mjs';
import { newUid } from '../store/codec.mjs';
import { decideType, sanitizeFilename } from '../store/filetype.mjs';
import { THUMB_TYPES } from '../imaging.mjs';
import { createLimiter } from '../ratelimit.mjs';
import { appUrl } from '../app-url.mjs';
import { APP_PATH_RE } from '../push.mjs';
import { pushText } from '../push-dict.mjs';
import { UNREAD_CAP } from '../store/chat.mjs';
import { BridgeError, decodeVoice } from './bridges.mjs';
import { sniffVoice, sniffGeneratedVoice, checkVoiceMeta, MAX_VOICE_SEC, MAX_VOICE_BYTES, VOICE_MIMES, VOICE_EXT, MIN_VOICE_MS } from './voice.mjs';
import { audioDurationMs } from './audio-duration.mjs';
import { DEFAULT_CHAT_CONFIG, assistantName, assistantNames } from './config.mjs';
import { plainText } from '../render-html.mjs';
import { createTranscriber } from './transcriber.mjs';
import { checkEffect, effectOf, hiddenPreview, EFFECT_ERROR_TEXT } from './effects.mjs';
import { createLiveLocation } from './live-location.mjs';
import { createMediation } from './mediation.mjs';
import { checkButtons, buttonsView, BUTTON_ID_RE } from './buttons.mjs';
import { splitTreat, treatView, TREAT_MARK, TREAT_THANKS, TREAT_THANKS_LATE, TREAT_RULE } from './treat.mjs'; // T-360 要猫条
import { SESSION_ICONS, ICON_COLORS, checkIcon } from './session-meta.mjs';

export const MAX_TEXT_CHARS = 4000;
export const MAX_TITLE_CHARS = 64;
export const MAX_GROUP_MEMBERS = 50;
export const EDIT_WINDOW_MS = 15 * 60_000;
export const MAX_EDITS = 5;
export const RECALL_WINDOW_MS = 2 * 60_000;
export const PAGE_DEFAULT = 30;
export const PAGE_MAX = 100;
export const UNBOUND_FILE_MAX_AGE_MS = 24 * 3600_000;
export const TYPING_THROTTLE_MS = 2000;
export const TYPING_TTL_MS = 6000;
export const LATE_REPLY_GRACE_MS = 10 * 60_000;
export const VOICE_URL_TTL_SEC = 15 * 60;
export const SEND_LIMIT = { max: 60, windowMs: 60_000 };
export const UPLOAD_LIMIT = { max: 30, windowMs: 60_000 };
export const TRANSCRIBE_LIMIT = { max: 10, windowMs: 60_000 };
export const ASSISTANT_LIMIT = { max: 20, windowMs: 60_000 };
export const NOTIFY_LIMIT = { max: 60, windowMs: 60_000 };
export const AGENT_SEND_LIMIT = { max: 300, windowMs: 60_000 };
export const AGENT_EDIT_INTERVAL_MS = 1000;
export const AUTO_TITLE_CHARS = 24;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif', 'image/avif']);
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SOURCE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const bad = (code, message) => new AppError(400, code, message);
const notFound = () => new AppError(404, 'not_found', '这个会话不存在，或者你不在里面');
const msgNotFound = () => new AppError(404, 'not_found', '这条消息不存在，或者你看不到它');
const forbidden = (message = '你没有权限做这件事') => new AppError(403, 'forbidden', message);
const limited = (ms) => new AppError(429, 'rate_limited', '操作太频繁了，请稍后再试', { 'retry-after': String(Math.ceil(ms / 1000)) });
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());
const cps = (s) => [...s].length;
// ---- 搜索片段（0.6.7）----
export const SEARCH_MAX_PASSES = 5;
export const SEARCH_SNIPPET_LEN = 120;
const SEARCH_SNIPPET_LEAD = 20;

// 大小写不敏感地找出 q 在 text 里的所有不重叠出现位置，返回 [起, 止)（text 的 UTF-16 下标）。逐个码点小写化并记下下标，
// 免得个别字符小写后长度变了（如 İ）让位置错开。
export function findAll(text, q) {
  let lower = '';
  const map = []; // lower 的每个码元 → text 里它来自的码点起点
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const lc = ch.toLowerCase();
    for (let k = 0; k < lc.length; k++) map.push(i);
    lower += lc;
    i += ch.length;
  }
  map.push(text.length);
  const needle = q.toLowerCase();
  const out = [];
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) {
    out.push([map[at], map[at + needle.length - 1] + (String.fromCodePoint(text.codePointAt(map[at + needle.length - 1])).length)]);
  }
  return out;
}

export function makeSnippet(text, found) {
  const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
  let start = Math.max(0, found[0][0] - SEARCH_SNIPPET_LEAD);
  let end = Math.min(text.length, start + SEARCH_SNIPPET_LEN);
  if (start > 0 && isLow(text.charCodeAt(start))) start += 1; // 不切开代理对
  if (end < text.length && isLow(text.charCodeAt(end))) end -= 1;
  const pre = start > 0 ? '…' : '';
  const ranges = found.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - start + pre.length, b - start + pre.length]);
  return { snippet: `${pre}${text.slice(start, end)}${end < text.length ? '…' : ''}`, ranges };
}

const clip = (s, n) => { const a = [...String(s ?? '')]; return a.length > n ? `${a.slice(0, n - 1).join('')}…` : a.join(''); };
const cleanLine = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
const parseJson = (t) => { if (!t) return null; try { return JSON.parse(t); } catch { return null; } };

export function createChat({
  config, store, chatStore, settings, push, imaging = null, hub, assistant, stt: sttBridge, tts, now = Date.now, log = () => {},
  notifyReplyHandler = null, channel = null, agentStore = null, sttQueue = {}, liveStore = null, liveOpts = {}, mediationStore = null, mediationOpts = {}, extraBots = new Map(), activity = null,
}) {
  const cs = chatStore;
  // 隔离账号（示例账号）对聊天不存在：按 id 找人时当没有这个用户。
  const liveUser = (id) => (store.users.isIsolated(id) ? null : store.users.getById(id));
  // 找对方：隔离账号和家人互相当不存在（两个隔离账号之间可以）。
  const peerUser = (viewerId, id) => (store.users.isIsolated(viewerId) === store.users.isIsolated(id) ? store.users.getById(id) : null);
  // 0.6.6：聊天配置是实例设置（运行中可改）：每次从活配置上现读；桥（assistant / stt / tts / channel）由 setBridges 在设置变更时换掉。
  const chatConfig = new Proxy({}, { get: (_, k) => (config.chat ?? DEFAULT_CHAT_CONFIG)[k] });
  let stt = sttBridge;
  let collab = null;
  const collabActive = (userId, conv) => Boolean(collab?.active?.(userId, conv));
  const collabInbox = (userId, conv) => collabActive(userId, conv) && collab.intake === 'inbox';
  const label = (lang = 'zh') => assistantName(chatConfig.assistant.names, lang); // 助手的显示名（服务端文案里提到助手一律用它）
  const limiters = Object.fromEntries(Object.entries({ send: SEND_LIMIT, upload: UPLOAD_LIMIT, transcribe: TRANSCRIBE_LIMIT, assistant: ASSISTANT_LIMIT, notify: NOTIFY_LIMIT, agentSend: AGENT_SEND_LIMIT })
    .map(([k, v]) => [k, createLimiter({ ...v, now })]));
  const typingSeen = new Map();
  const pending = new Map(); // requestId → { userId, convId, convUid, msgId, via, state: 'waiting'|'failed'|'replied', timer, at }
  const metaRequests = new Map(); // conversation uid → explicit request; expires after 30 seconds
  const sttOn = () => Boolean(stt?.available);
  const sttMaxSec = () => chatConfig.stt?.maxSeconds ?? MAX_VOICE_SEC;
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...extra }));

  function hit(name, key) {
    const l = limiters[name];
    const wait = l.blocked(key);
    if (wait) throw limited(wait);
    l.hit(key);
  }

  // ---- 视图 ----

  const userView = (r) => (r ? {
    id: r.user_id ?? r.id, username: r.username ?? null, displayName: r.nickname || r.username || null, avatarUrl: r.avatar_url || '', disabled: r.row_status === 'ARCHIVED',
  } : null);
  const fileUrl = (f) => `/api/chat/files/${f.uid}`;
  const fileView = (f) => (f ? {
    id: f.uid, kind: f.kind, mime: f.mime, filename: f.filename, size: f.size, url: fileUrl(f), width: f.width ?? null, height: f.height ?? null,
    thumbnailUrl: f.kind === 'image' && THUMB_TYPES.includes(f.mime) ? `${fileUrl(f)}?thumbnail=true` : null,
  } : null);

  const assistantAvailable = () => Boolean(assistant?.available);

  // 一批消息的视图（同一个会话、同一个查看者）。ctx = { me（成员行，含 user_id）, conv }。
  function messageViews(rows, ctx) {
    const meId = ctx.me.user_id;
    const replies = cs.msgsByIds(rows.map((r) => r.reply_to_id));
    const files = cs.filesByIds(rows.map((r) => r.file_id));
    const voiceIds = rows.filter((r) => r.kind === 'voice').map((r) => r.id);
    const heard = cs.heardFor(voiceIds, meId);
    const senders = store.users.getMany([...rows, ...replies.values()].map((r) => r.sender_id).filter((x) => x !== null));
    // 「已读」：单聊看对方的已读位置；助手会话看 bot 的已读位置（Agent 通道，适配器经 /api/agent/read 前移）；群聊只有已送达。
    const peerRead = ctx.conv.type === 'dm' ? (ctx.peerReadSeq ?? cs.peerReadSeq(ctx.conv.id, meId)) : ctx.conv.type === 'assistant' ? (ctx.conv.agent_read_seq ?? 0) : null;
    const t = now();
    const senderOf = (r) => {
      if (r.sender_type !== 'user') return { type: r.sender_type, id: null, displayName: null, avatarUrl: '' };
      const u = senders.get(r.sender_id);
      return { type: 'user', id: r.sender_id, displayName: u?.displayName ?? null, avatarUrl: u?.avatarUrl ?? '', disabled: u?.disabled ?? false };
    };
    return rows.map((r) => {
      const mine = r.sender_type === 'user' && r.sender_id === meId;
      const recalled = r.recalled_ms !== null;
      const f = files.get(r.file_id) ?? null;
      const extra = parseJson(r.card);
      const rep = r.reply_to_id !== null ? replies.get(r.reply_to_id) : null;
      let replyTo = null;
      if (r.reply_to_id !== null) {
        const ok = rep && rep.seq > Math.max(ctx.me.joined_seq, ctx.me.clear_seq);
        replyTo = ok ? {
          id: rep.uid, seq: rep.seq, kind: rep.kind, sender: senderOf(rep), recalled: rep.recalled_ms !== null,
          snippet: rep.recalled_ms !== null ? null : summarySnippet(rep), preview: hiddenPreview(rep), available: true,
        } : { id: rep?.uid ?? null, available: false };
      }
      return {
        id: r.uid,
        seq: r.seq,
        conversationId: ctx.conv.uid,
        kind: r.kind,
        sender: senderOf(r),
        mine,
        clientId: mine ? r.client_id : undefined,
        text: recalled ? null : r.kind === 'text' ? r.body : r.kind === 'voice' ? null : r.body,
        createdAt: iso(r.created_ms),
        editedAt: iso(r.edited_ms),
        editCount: r.edit_count,
        recalled,
        replyTo,
        effect: effectOf(r),
        ...(workRefOf(r) ? { workRef: workRefOf(r) } : {}), // 项目功能的引用（docs/18b）：只有带了的消息才有这一项
        ...(collab && collabActive(meId, ctx.conv) && collabRefOf(r) ? { collabRef: collabRefOf(r) } : {}),
        ...(buttonsOf(r, ctx.conv) ? { buttons: buttonsOf(r, ctx.conv) } : {}), // T-079：只有助手会话里助手的文字消息才可能有
        ...(treatOf(r, ctx.conv) ? { treat: treatOf(r, ctx.conv) } : {}), // T-360 要猫条
        ...(r.sender_type === 'assistant' && ctx.conv?.type === 'assistant' && parseJson(r.meta)?.treatThanks === true ? { treatThanks: true } : {}), // 喂后的开心回复（界面上字小一号的动作、不算「结果已交」）
        ...(mediationOf(r) ? { mediation: mediationOf(r) } : {}), // T-372：中间人转达的消息（原话、替谁转达、是否兜底）
        file: recalled || r.kind === 'voice' ? null : fileView(f),
        voice: r.kind === 'voice' && !recalled ? {
          durationMs: r.voice_ms, waveform: parseJson(r.waveform), mime: f?.mime ?? null, url: f ? fileUrl(f) : null, size: f?.size ?? null,
          heard: mine || heard.mine.has(r.id), playedByPeer: mine && ctx.conv.type === 'dm' ? heard.byOthers.has(r.id) : undefined,
        } : null,
        transcript: transcriptView(r),
        card: r.kind === 'card' && !recalled && extra ? { source: extra.source, title: extra.title, body: extra.body ?? '', action: extra.action ?? null } : null,
        system: r.kind === 'system' && extra ? systemView(extra) : null,
        status: mine ? (peerRead !== null && r.seq <= peerRead ? 'read' : 'delivered') : null,
        can: {
          edit: mine && !recalled && r.kind === 'text' && t - r.created_ms <= EDIT_WINDOW_MS && r.edit_count < MAX_EDITS,
          recall: mine && !recalled && t - r.created_ms <= RECALL_WINDOW_MS,
          transcribe: canRetranscribe(r),
        },
      };
    });
  }

  // 语音的转写状态（05 §23.3）：入库时一定写了 stt_state（sttFields）。
  function sttState(r) {
    if (r.kind !== 'voice') return null;
    return r.stt_state ?? 'none';
  }
  // 消息对象的 transcript：{ state, text, lang, reason }；功能关着、不是语音、撤回了 → null。
  function transcriptView(r) {
    if (r.kind !== 'voice' || r.recalled_ms !== null || !sttOn()) return null;
    const state = sttState(r);
    return {
      state,
      text: state === 'done' ? (r.transcript ?? '') : null,
      lang: state === 'done' ? (r.stt_lang ?? null) : null,
      reason: state === 'failed' || state === 'skipped' ? (r.stt_error ?? null) : null,
    };
  }
  const canRetranscribe = (r) => r.kind === 'voice' && r.recalled_ms === null && sttOn() && ['none', 'failed', 'skipped'].includes(sttState(r));

  function snippetOf(r) {
    if (r.recalled_ms !== null) return null;
    if (r.kind === 'text') return plainText(r.body, { max: 120 }); // 消息正文是 Markdown：摘要去掉记号再截断（render-html.mjs plainText，动态共用）
    if (r.kind === 'card') { const c = parseJson(r.card); return c ? clip(c.title, 120) : null; }
    if (r.kind === 'voice') return r.transcript ? clip(r.transcript, 120) : null;
    return null;
  }

  // 系统消息的形状 {code, actorId, userIds, title}；实时定位共享结束（0.6.5，§25）另带 reason，不含坐标。
  function systemView(x) {
    const v = { code: x.code ?? null, actorId: x.actorId ?? null, userIds: x.userIds ?? [], title: x.title ?? null };
    if (x.code === 'live_location_ended') v.reason = x.reason ?? null;
    return v;
  }

  // 摘要用的 snippet（列表的 lastMessage、引用摘要）：隐形墨水的消息不给原文（null），另给 preview 标记，前端显示本地化的占位。
  const summarySnippet = (r) => (hiddenPreview(r) ? null : snippetOf(r));

  const summaryOf = (r, senders) => (r ? {
    id: r.uid, seq: r.seq, kind: r.kind, senderType: r.sender_type, senderId: r.sender_id,
    senderName: r.sender_id !== null ? senders.get(r.sender_id)?.displayName ?? null : null,
    snippet: summarySnippet(r), recalled: r.recalled_ms !== null, createdAt: iso(r.created_ms),
    // preview（0.6.5，05 §24.4）：{kind:'effect', name:'invisible'} = 隐形墨水消息，snippet 为 null；其它情况 null。
    preview: hiddenPreview(r),
    // 系统消息（0.6.0）：和对话里的系统消息同形 {code, actorId, userIds, title}，列表摘要能拼出「某某退出了群聊」；以前只给 code 字符串。
    system: r.kind === 'system' ? (() => { const x = parseJson(r.card); return x ? systemView(x) : null; })() : undefined,
  } : null);

  // 会话视图。row = listPeople / listAssistants / convForUser 的一行。full = 带全部成员（详情）；否则头像摘要最多 5 个。
  function convViews(rows, meId, { full = false } = {}) {
    const ids = rows.map((r) => r.id);
    const mems = full ? new Map(rows.map((r) => [r.id, cs.members(r.id)])) : cs.membersFor(ids, 5);
    const lasts = cs.lastVisibleFor(meId, ids);
    const senders = store.users.getMany([...lasts.values()].map((m) => m.sender_id).filter((x) => x !== null));
    const notifyMuted = settings.getAll(meId)['chat.notify_mute'] === true;
    const lives = live ? live.countsFor(ids, meId) : new Map();
    return rows.map((r) => {
      const all = mems.get(r.id) ?? [];
      const others = all.filter((m) => m.user_id !== meId);
      const peer = r.type === 'dm' ? (others[0] ?? null) : null;
      const count = full ? all.length : (all[0]?.total ?? all.length);
      const unreadN = Number(r.unread_n ?? 0);
      const muted = r.type === 'notify' ? notifyMuted : Boolean(r.muted);
      return {
        id: r.uid,
        type: r.type,
        title: r.type === 'group' || r.type === 'assistant' ? r.title ?? null : null,
        icon: r.type === 'assistant' && r.icon ? { name: r.icon, color: r.icon_color } : null,
        titleSource: r.type === 'assistant' ? r.title_source : null,
        iconSource: r.type === 'assistant' ? r.icon_source : null,
        peer: peer ? userView(peer) : null,
        peerUserId: peer ? peer.user_id : null,
        virtual: false,
        hasMessages: lasts.has(r.id),
        members: (full ? all : others.slice(0, 5)).map(userView),
        memberCount: count,
        lastMessage: summaryOf(lasts.get(r.id) ?? null, senders),
        unread: unreadN > 0 || r.marked_unread === 1,
        unreadCount: Math.min(unreadN, UNREAD_CAP),
        more: unreadN > UNREAD_CAP,
        markedUnread: r.marked_unread === 1,
        muted,
        lastSeq: r.last_seq,
        readSeq: r.last_read_seq,
        peerReadSeq: r.type === 'dm' ? (peer?.last_read_seq ?? 0) : r.type === 'assistant' ? (r.agent_read_seq ?? 0) : null,
        role: r.my_role,
        activityAt: iso(r.activity_ms),
        createdAt: iso(r.created_ms),
        // 实时定位共享（0.6.5，§25）：进行中的人数、我在不在共享（列表与页头的指示）。只有单聊 / 群聊会不是 0。
        liveLocation: { count: lives.get(r.id)?.count ?? 0, mine: lives.get(r.id)?.mine ?? false },
        available: r.type === 'assistant' ? convUsable(r, meId) : r.type === 'dm' ? Boolean(peer && peer.row_status !== 'ARCHIVED') : true,
        can: {
          send: r.type === 'assistant' ? convUsable(r, meId) : r.type === 'dm' ? Boolean(peer && peer.row_status !== 'ARCHIVED') : true,
          rename: r.type === 'group' || r.type === 'assistant',
          delete: true,
          addMembers: r.type === 'group',
          removeMembers: r.type === 'group' && r.my_role === 'owner',
          leave: r.type === 'group',
        },
        // 多 bot（docs/18b）：第二个 bot 的会话才有这几项（主助手的会话形状不变）：bot、agentKind（'project' = 项目会话）、work（看板计数）
        ...(r.type === 'assistant' && r.agent_bot ? { ...botTag(r), work: collabActive(meId, r) ? null : (workView ? workView(r.uid) : null), ...(collabActive(meId, r) ? { collab: collab.view(r.uid) } : {}) } : {}),
      };
    });
  }

  // 还没有会话记录的单聊（「人」这一块的虚拟行；GET /api/chat/dm/:userId 也返回这个形状）。id = null，用 peerUserId 引用。
  const virtualDmView = (peer) => ({
    id: null, type: 'dm', title: null, icon: null, titleSource: null, iconSource: null, peer: userView(peer), peerUserId: peer.id, virtual: true, hasMessages: false,
    members: [userView(peer)], memberCount: 2, lastMessage: null, unread: false, unreadCount: 0, more: false, markedUnread: false, muted: false,
    lastSeq: 0, readSeq: 0, peerReadSeq: 0, role: 'member', activityAt: null, createdAt: null, liveLocation: { count: 0, mine: false },
    available: peer.row_status !== 'ARCHIVED',
    can: { send: peer.row_status !== 'ARCHIVED', rename: false, delete: false, addMembers: false, removeMembers: false, leave: false },
  });

  const convViewFor = (uid, userId, opts) => {
    const row = cs.convForUser(uid, userId);
    return row ? convViews([row], userId, opts)[0] : null;
  };

  // ---- 访问控制 ----

  // 本人是活跃成员的会话：→ { conv, me }；否则 404（不区分「没有」和「不在里面」）。
  // 助手会话另外要有使用权限（实例设置 chat.assistant.allow），没有 → 403 assistant_forbidden。
  function access(userId, uid) {
    if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(uid)) throw notFound();
    const conv = cs.getConv(uid);
    const me = conv ? cs.member(conv.id, userId) : null;
    if (!conv || !me) throw notFound();
    if (conv.type === 'assistant') {
      const bot = botOfConv(conv);
      if (bot !== null) { if (!botAllowed(bot, userId)) throw notFound(); } // 第二个 bot 的会话：没权限的人当它不存在（docs/18 §3.6）
      else if (!assistantAllowed(userId)) throw assistantForbidden();
    }
    return { conv, me };
  }

  // 别名：notify = 本人的通知会话（没有就建）。（第一轮的别名 assistant 0.6.3 删掉了：用具体的会话 id。）
  function resolveUid(userId, uid) {
    if (uid === 'notify') return cs.ensureSingleton(userId, 'notify').uid;
    return uid;
  }

  // ---- 家庭助手的使用权限（实例设置 chat.assistant.allow：'admins' | 'all'（默认）| [user id…]）----
  const ALLOW_KEY = 'chat.assistant.allow';
  const assistantForbidden = () => new AppError(403, 'assistant_forbidden', `你没有使用${label()}的权限`);
  const maxAssistants = () => chatConfig.assistant.maxConversations ?? 50;
  function assistantAllow() {
    const v = store.instanceSettings.get(ALLOW_KEY)?.value;
    return v === 'admins' || v === 'all' || (Array.isArray(v) && v.every((x) => Number.isInteger(x))) ? v : 'all';
  }
  function assistantAllowed(userId) {
    if (store.users.isIsolated(userId)) return false; // 隔离账号（示例账号）没有助手
    const allow = assistantAllow();
    if (allow === 'all') return true;
    if (allow === 'admins') return liveUser(userId)?.role === 'admin';
    return allow.includes(userId);
  }
  function setAssistantAllow(value, actorId = null) {
    const ok = value === 'admins' || value === 'all' || (Array.isArray(value) && value.length <= 1000 && value.every((x) => Number.isInteger(x) && x > 0));
    if (!ok) throw bad('bad_setting', 'allow 只能是 admins、all 或用户 id 列表');
    store.instanceSettings.set(ALLOW_KEY, Array.isArray(value) ? [...new Set(value)] : value, actorId);
    return { allow: assistantAllow() };
  }
  // 这个人现在能不能给助手发消息：有权限且桥可用（channel：总是可用——适配器不在线时消息排队，上线后送达）。
  const assistantUsable = (userId) => assistantAllowed(userId) && assistantAvailable();

  // ---- 多 bot（docs/18b）：主助手之外的 bot（现在只有 PM：项目会话）----
  // extraBots：Map<bot 标识, { id, kind: 'project', names: {en,zh,ja}, channel, maxConversations, allowed(userId) }>（chat/index.mjs 装配）。
  // 会话的 agent_bot = NULL 是主助手的（老会话全是）；非 NULL 是那个 bot 的。bot 从配置里去掉了，它的会话对谁都当不存在。
  const extraBot = (id) => (id ? extraBots.get(id) ?? null : null);
  const botOfConv = (conv) => conv?.agent_bot ?? null; // null = 主助手
  const botAllowed = (bot, userId) => store.users.isIsolated(userId) ? false : (bot === null ? assistantAllowed(userId) : Boolean(extraBot(bot)?.allowed(userId)));
  const botAvailable = (bot) => (bot === null ? assistantAvailable() : Boolean(extraBot(bot)?.channel));
  const convUsable = (conv, userId) => botAllowed(botOfConv(conv), userId) && botAvailable(botOfConv(conv));
  const chanOf = (conv) => { const b = conv?.type === 'notify' ? null : botOfConv(conv); return b === null ? channel : extraBot(b)?.channel ?? null; };
  const botSpec = (userId) => ({ primary: assistantAllowed(userId), extra: [...extraBots.keys()].filter((b) => extraBot(b).allowed(userId)) });
  const botNames = (bot) => (bot === null ? assistantNames(chatConfig.assistant.names) : { ...extraBot(bot)?.names });
  const botLabel = (bot, lang = 'zh') => (bot === null ? label(lang) : (extraBot(bot)?.names?.[lang] || extraBot(bot)?.names?.en || bot));
  const projectBot = () => [...extraBots.values()].find((b) => b.kind === 'project')?.id ?? null;
  const botTag = (conv) => (conv?.agent_bot ? { bot: conv.agent_bot, agentKind: extraBot(conv.agent_bot)?.kind ?? 'assistant' } : {});
  let workView = null; // 项目会话行上的看板计数（work/service.mjs 装配后经 setWorkView 注入）：(convUid) → { waiting, notDone, running, stale } | null
  // 项目功能的消息引用（docs/18 §3.1：「回答」这一条 ❓ 卡、「交给 PM 建成任务」、「在对话里问这张卡」）。只存在消息的 meta 里，审计一行不含内容。
  const WORK_REF_KINDS = ['answer', 'make_task', 'ask_card'];
  function checkWorkRef(raw, conv) {
    if (raw === undefined || raw === null) return null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => k !== 'kind' && k !== 'cardId')) throw bad('bad_work_ref', 'workRef 只能有 kind 和 cardId');
    if (conv.type !== 'assistant') throw bad('bad_work_ref', '只有助手会话和项目会话的消息能带 workRef');
    if (!WORK_REF_KINDS.includes(raw.kind)) throw bad('bad_work_ref', 'workRef.kind 只能是 answer、make_task 或 ask_card');
    if (raw.kind !== 'make_task' && botOfConv(conv) === null) throw bad('bad_work_ref', '回答问题卡、问某张卡只能在项目会话里');
    const cardId = raw.cardId ?? null;
    if (cardId !== null && (typeof cardId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cardId))) throw bad('bad_work_ref', 'workRef.cardId 不对');
    if (raw.kind !== 'make_task' && cardId === null) throw bad('bad_work_ref', '这种 workRef 要带 cardId');
    return { kind: raw.kind, cardId };
  }
  const workRefOf = (row) => parseJson(row.meta)?.workRef ?? null;
  const collabRefOf = (row) => parseJson(row.meta)?.collabRef ?? null;
  // 中间人模式（T-372）：转达消息的 meta.mediation = { senderUserId, senderName, original, fallback }。对方据此「点开看原话」。
  const mediationOf = (row) => parseJson(row.meta)?.mediation ?? null;
  const buttonsOf = (row, conv) => (row.sender_type === 'assistant' && row.kind === 'text' && row.recalled_ms === null && conv?.type === 'assistant'
    ? buttonsView(parseJson(row.meta)?.buttons, now()) : null);
  // T-360 要猫条：只有助手会话里助手的文字消息才可能有。「结果已交」＝这条之后助手又说过正经话（不算喂后的开心回复、不算另一条要猫条）
  const treatOf = (row, conv) => {
    if (!(row.sender_type === 'assistant' && row.kind === 'text' && row.recalled_ms === null && conv?.type === 'assistant')) return null;
    const v = treatView(parseJson(row.meta)?.treat);
    return v ? { ...v, done: cs.assistantSaidAfter(conv.id, row.seq) } : null;
  };
  // 助手这句话末尾带了〔要猫条〕：去掉标记；这一轮（两次本人发言之间）还没要过才算要猫条消息，否则只去标记、不当要猫条
  const treatSplit = (conv, text) => {
    if (conv?.type !== 'assistant' || typeof text !== 'string') return { text, treat: false };
    const r = splitTreat(text);
    return { text: r.text, treat: r.mark && r.text !== '' && !cs.treatSince(conv.id) };
  };

  const activeMemberIds = (convId) => cs.members(convId).map((m) => m.user_id);

  // ---- 事件 ----

  function publishConv(convUid, userIds, { exceptConn } = {}) {
    for (const u of userIds) {
      const v = convViewFor(convUid, u);
      if (v) hub.publish([u], 'conversation.update', { conversation: v }, { exceptConn });
    }
  }
  const publishUnread = (userIds) => { for (const u of userIds) hub.publish([u], 'unread', unreadCount(u)); };

  function publishMessage(type, conv, row, userIds) {
    for (const u of userIds) {
      const me = cs.member(conv.id, u);
      if (!me || !cs.visibleTo(row, me)) continue;
      hub.publish([u], type, { conversationId: conv.uid, message: messageViews([row], { me, conv })[0] });
    }
  }

  // ---- 推送 ----

  function pushKind(type) {
    return type === 'notify' ? 'chat.notify' : type === 'assistant' ? 'chat.assistant' : 'chat.member';
  }

  function pushText_(lang, row) {
    if (hiddenPreview(row)) return pushText(lang, 'invisible'); // 隐形墨水（0.6.5）：推送正文不带原文
    if (row.kind === 'text') return row.body; // 推送正文的 Markdown 记号由 push.mjs buildPayload 统一去掉（动态与聊天共用）
    if (row.kind === 'card') return parseJson(row.card)?.title ?? '';
    if (row.kind === 'voice') return row.transcript || pushText(lang, 'voice');
    if (row.kind === 'image') return pushText(lang, 'image');
    return pushText(lang, 'file');
  }

  // 消息落库后：给会话里除发送者外、没静音、没开着这个会话的活跃成员各推一条（后台，不阻塞响应）。
  // opts（0.6.5）：senderId = 按谁发的算（系统消息替某人推，如「开始共享实时位置」）；textFor(lang) = 正文（不给 = 按消息内容）。
  // opts.excludeUserId（T-372）：额外的「不推给谁」（助手名义替某人转达时，不推给原发送者）。
  function schedulePush(conv, row, { senderId = row.sender_id, textFor = null, excludeUserId = null } = {}) {
    if (!push?.enabled) return;
    const kind = row.sender_type === 'assistant' ? 'chat.assistant' : pushKind(conv.type);
    const recipients = cs.members(conv.id).filter((m) => m.user_id !== (excludeUserId ?? senderId) && m.row_status === 'NORMAL');
    const senderUser = senderId !== null ? liveUser(senderId) : null;
    const url = appUrl(config.slugs, 'chat', `list/~c/${conv.uid}`);
    push.background(async () => {
      for (const m of recipients) {
        if (conv.type === 'notify' ? settings.getAll(m.user_id)['chat.notify_mute'] === true : m.muted) continue;
        if (hub.isViewing(m.user_id, conv.uid)) continue;
        const lang = settings.getAll(m.user_id).lang;
        const senderName = row.sender_type === 'assistant'
          ? (conv.agent_bot ? botLabel(conv.agent_bot, lang) : (chatConfig.assistant.names?.[lang] || pushText(lang, 'chat.assistant', 'name')))
          : senderUser?.displayName ?? null;
        await push.notify(m.user_id, kind, {
          ...(senderId !== null ? { senderId } : {}),
          senderName,
          text: textFor ? textFor(lang) : pushText_(lang, row),
          ...(conv.type === 'group' && conv.title ? { chatName: conv.title } : {}),
          url, tag: `chat:${conv.uid}`, ts: row.created_ms,
        }, { user: { disabled: false } });
      }
    });
  }

  // ---- 发消息（内部公用）----

  // 语音入库时定转写状态（0.6.2，05 §23.2）：发送方自带文字（助手 TTS 的原文）= done；功能关着 = none；
  // 超过 NWEB_STT_MAX_SECONDS = skipped（too_long）；否则 pending，入库后排进转写队列。
  function sttFields(fields) {
    if (fields.kind !== 'voice') return {};
    if (typeof fields.transcript === 'string' && fields.transcript.trim()) return { sttState: 'done' };
    if (!sttOn()) return { sttState: 'none' };
    if (Math.round((fields.voiceMs ?? 0) / 1000) > sttMaxSec()) return { sttState: 'skipped', sttError: 'too_long' };
    return { sttState: 'pending' };
  }

  function deliver(conv, fields, afterCommit = fn => fn(), opts = {}) {
    const insert = () => {
      const result = cs.insertMessage(conv.id, { ...fields, ...sttFields(fields) });
      if (result.created && fields.senderType === 'user' && collabActive(fields.senderId, conv)) collab.created?.({ userId: fields.senderId, conv, msg: result.msg, ref: collabRefOf(result.msg) });
      return result;
    };
    const { msg, created } = fields.senderType === 'user' && collabActive(fields.senderId, conv) && collab.tx ? collab.tx(insert) : insert();
    if (!created) return { msg, created };
    const fresh = cs.getConvById(conv.id);
    const ids = activeMemberIds(conv.id);
    afterCommit(() => {
      publishMessage('message.new', fresh, msg, ids);
      publishUnread(ids.filter((u) => u !== (opts.excludeUserId ?? fields.senderId)));
      if (fields.kind !== 'system') schedulePush(fresh, msg, { excludeUserId: opts.excludeUserId });
      if (msg.kind === 'voice' && msg.stt_state === 'pending') transcriber.enqueue(msg.id);
    });
    return { msg, created };
  }

  const systemMessage = (conv, code, extra = {}) => deliver(conv, { senderType: 'system', kind: 'system', card: JSON.stringify({ code, ...extra }) });

  // ---- 中间人模式（T-372，聊天共用规格 §3 的会话级开关版）----
  // 「Sora 总结」复用现有助手桥（assistant.send，同 dispatchAssistant 的接入），不新接外部服务；桥不可用 / 出错 → 走 60 秒原话兜底。
  // channel（Home 正式的接法）：入队 mediation_summarize 更新给适配器，整理稿由适配器经 POST /api/chat/mediation/:id/summary 送回；
  // 其它桥（http / echo / 单测注入）：直接 assistant.send。
  const summarizeViaAssistant = (conv, senderUserId, texts, mediationUid, { previous = null, notes = [] } = {}) => {
    const instruction = '请概括下面这个人说的几句话，只概括他说的意思，不要添加任何他没说过的内容；用平实的口吻，一两句话。';
    if (channel) {
      channel.enqueue('mediation_summarize', { mediationId: mediationUid, conversation: agentConvInfo(conv), from: agentUser(senderUserId), count: texts.length, texts, ...(notes.length ? { previous, notes } : {}), instruction, replyPath: `/api/chat/mediation/${mediationUid}/summary` });
      return Promise.resolve({ pending: true });
    }
    return new Promise((resolve, reject) => {
      const u = liveUser(senderUserId);
      let done = false;
      const emit = (ev) => { if (ev?.type === 'final') { done = true; resolve({ text: typeof ev.text === 'string' ? ev.text : '' }); } };
      const req = {
        requestId: newUid(),
        agent: chatConfig.assistant.agent,
        user: { id: senderUserId, username: u?.username ?? null, displayName: u?.displayName ?? null, lang: settings.getAll(senderUserId).lang },
        conversationId: conv.uid,
        message: { id: newUid(), kind: 'text', text: `${instruction}\n\n${texts.join('\n')}${notes.length ? `\n\n上一稿：${previous ?? '（无）'}\n他补充说：${notes.join('；')}` : ''}`, createdAt: iso(now()), effect: null, voice: null, file: null },
        context: { via: 'mediator', card: null, replyTo: null },
        callbackUrl: `${config.publicOrigin}/api/chat/assistant/reply`,
      };
      logLine('chat_mediation_summarize', { conversationId: conv.uid });
      Promise.resolve().then(() => assistant.send(req, emit)).then(() => { if (!done) reject(new Error('assistant_no_final')); }).catch(reject);
    });
  };
  const mediation = mediationStore ? createMediation({
    cs, ms: mediationStore, hub, store, access, resolveUid, deliver, systemMessage, activeMemberIds,
    summarize: summarizeViaAssistant, now, log, ...mediationOpts,
  }) : null;

  // ---- 会话 ----

  const parseMsCursor = (cursor) => {
    const m = /^(\d{1,15})\.(\d{1,15})$/.exec(cursor);
    if (!m) throw bad('bad_cursor', '翻页参数不对');
    return { ms: Number(m[1]), id: Number(m[2]) };
  };

  // 会话列表。section（第二轮，05 §17.2）：agents = 通知会话（固定在第一页最前）+ 本人的助手会话；people = 单聊（含虚拟行）+ 群聊。
  // section 必填（0.6.4 删了第一轮不带 section 的 filter=… 列表）。
  // unread（0.6.0，只对 section 有效）：只返回有未读（含「标为未读」）的行；虚拟单聊行永远不算未读（「人」一块的 B 段整段不给）。
  function list(userId, { section = null, cursor = null, limit = PAGE_DEFAULT, unread = false } = {}) {
    cs.ensureSingleton(userId, 'notify'); // 每人自动拥有一个通知会话（第一次访问时建）
    const spec = botSpec(userId);
    const allowed = spec.primary || spec.extra.length > 0;
    if (section === 'agents') {
      const cur = cursor ? parseMsCursor(cursor) : null;
      const items = [];
      if (!cur) {
        const n = convViewFor(cs.ensureSingleton(userId, 'notify').uid, userId);
        if (!unread || n.unread) items.push(n);
      }
      if (!allowed) return { items, nextCursor: null };
      const { rows, next } = cs.listAssistants(userId, { cursor: cur, limit, unread, bots: spec });
      return { items: [...items, ...convViews(rows, userId)], nextCursor: next };
    }
    if (section === 'people') {
      let cur = null;
      if (cursor) {
        const a = /^a\.(\d{1,15})\.(\d{1,15})$/.exec(cursor);
        const b = /^b\.([A-Za-z0-9_-]{0,400})\.(\d{1,15})$/.exec(cursor);
        if (a) cur = { bucket: 'a', ms: Number(a[1]), id: Number(a[2]) };
        else if (b) cur = { bucket: 'b', name: Buffer.from(b[1], 'base64url').toString('utf8'), id: Number(b[2]) };
        else throw bad('bad_cursor', '翻页参数不对');
      }
      const { items, next } = cs.listPeople(userId, { cursor: cur, limit, unread });
      const realRows = items.filter((x) => x.row).map((x) => x.row);
      const views = new Map(convViews(realRows, userId).map((v) => [v.id, v]));
      return { items: items.map((x) => (x.row ? views.get(x.row.uid) : virtualDmView(x.peer))), nextCursor: next };
    }
    throw bad('bad_request', 'section 只能是 agents 或 people');
  }

  // 新建一个助手会话（「Agent」那一块的添加按钮）。标题可以先不给：用户第一条文字消息后自动生成（autoTitle）。
  // bot（多 bot，docs/18b）：null = 主助手；其他 = 那个 bot 的会话（项目会话）。不认识 / 没权限的 bot 回和「不支持的类型」一样的 400，不暴露有这个功能。
  function createAssistantConv(userId, { title, bot = null, suppressCollab = false } = {}) {
    if (bot !== null) { if (!extraBot(bot) || !botAllowed(bot, userId)) throw bad('bad_request', 'type 只能是 dm、group 或 assistant'); }
    else if (!assistantAllowed(userId)) throw assistantForbidden();
    const max = bot === null ? maxAssistants() : extraBot(bot).maxConversations;
    const conv = cs.createAssistant(userId, checkTitle(title), max, botLabel(bot), 'user', bot);
    if (!suppressCollab && collabActive(userId, conv)) collab.conversation?.({ action: 'create', userId, conv });
    publishConv(conv.uid, [userId]);
    const ch = chanOf(conv);
    if (ch) ch.enqueue('conversation_created', { conversation: agentConvInfo(conv), from: agentUser(userId) });
    return { conversation: convViewFor(conv.uid, userId, { full: true }), created: true };
  }

  // 自动标题：第一条消息的文字（语音用转写）去掉换行和多余空白，最长 AUTO_TITLE_CHARS 个字，超出截断并加「…」。只在标题为空时设。
  function autoTitle(conv, text) {
    if (conv.title || !text) return;
    const t = cleanLine(String(text).replace(/\s+/g, ' '));
    if (!t) return;
    const title = cps(t) > AUTO_TITLE_CHARS ? `${[...t].slice(0, AUTO_TITLE_CHARS).join('')}…` : t;
    cs.setTitle(conv.id, title);
    publishConv(conv.uid, activeMemberIds(conv.id));
  }

  // 打开和某人的单聊：有就返回，没有返回一个还没落库的空会话视图（virtual: true）。
  function dmWith(userId, peerId) {
    const peer = checkPeer(userId, peerId, { allowDisabledWithConv: true });
    const conv = cs.findDm(userId, peerId);
    if (conv && cs.member(conv.id, userId)) return convViewFor(conv.uid, userId, { full: true });
    if (peer.row_status === 'ARCHIVED') throw new AppError(404, 'user_not_found', '没有这个用户');
    return virtualDmView(peer);
  }

  function checkPeer(userId, peerId) {
    if (!Number.isInteger(peerId) || peerId <= 0 || peerId === userId) throw new AppError(404, 'user_not_found', '没有这个用户');
    const u = peerUser(userId, peerId);
    if (!u) throw new AppError(404, 'user_not_found', '没有这个用户');
    return { id: u.id, username: u.username, nickname: u.displayName, avatar_url: u.avatarUrl, row_status: u.disabled ? 'ARCHIVED' : 'NORMAL' };
  }

  // 以对方用户 id 为目标发消息（虚拟单聊的第一条）：先建会话（唯一键保证并发只建一个），再按普通发送走。
  async function sendToPeer(userId, peerId, body) {
    const peer = checkPeer(userId, peerId);
    if (typeof body?.clientId === 'string') {
      const dup = cs.findByClientId(userId, body.clientId);
      if (dup) return send(userId, cs.getConvById(dup.conv_id).uid, body);
    }
    const existing = cs.findDm(userId, peerId);
    if (!existing && peer.row_status === 'ARCHIVED') throw new AppError(403, 'peer_disabled', '对方的账号已经停用，不能再发消息');
    const { conv, created } = cs.findOrCreateDm(userId, peerId);
    if (created) publishConv(conv.uid, [userId, peerId]); // 虚拟行 → 真实会话：前端按 peerUserId 替换
    return send(userId, conv.uid, body);
  }

  // 资料页：对方的公开信息、我和他的单聊 id（没有是 null）、共同所在的群。
  function profile(userId, otherId) {
    const u = Number.isInteger(otherId) ? peerUser(userId, otherId) : null;
    if (!u) throw new AppError(404, 'user_not_found', '没有这个用户');
    const dm = otherId === userId ? null : cs.findDm(userId, otherId);
    return {
      user: { id: u.id, username: u.username, displayName: u.displayName, avatarUrl: u.avatarUrl, role: u.role, isAdmin: u.role === 'admin', disabled: u.disabled },
      dm: { conversationId: dm && cs.member(dm.id, userId) ? dm.uid : null },
      commonGroups: otherId === userId ? [] : cs.commonGroups(userId, otherId).map((g) => ({ id: g.uid, title: g.title ?? null, memberCount: g.n })),
    };
  }

  // 当前用户在聊天里的能力（按人计算，不放在免登录的 /api/config）。
  function me(userId) {
    return {
      assistant: {
        allowed: assistantAllowed(userId), available: assistantUsable(userId), mode: chatConfig.assistant.bridge,
        online: channel ? channel.online() : assistantAvailable(), name: assistantNames(chatConfig.assistant.names),
        maxConversations: maxAssistants(), conversations: cs.assistantCount(userId, null),
      },
      ...projectsMe(userId),
    };
  }
  // 项目会话（docs/18b）：只有有权限的人的 /me 里才有 projects 这一项（其他人看不出有这个功能）。
  function projectsMe(userId) {
    const b = projectBot();
    if (!b || !botAllowed(b, userId)) return {};
    const bot = extraBot(b);
    return { projects: {
      allowed: true, available: Boolean(bot.channel), online: bot.channel ? bot.channel.online() : false, bot: b, name: botNames(b),
      maxConversations: bot.maxConversations, conversations: cs.assistantCount(userId, b),
    } };
  }

  // 管理员加 / 停用 / 启用 / 改了某个用户：通知其他启用用户刷新「人」这一块（SSE people.update）。
  function userChanged(targetId, action) {
    const u = liveUser(targetId);
    if (!u) return;
    const ids = cs.activeUserIds().filter((x) => x !== targetId);
    hub.publish(ids, 'people.update', { action, user: { id: u.id, username: u.username, displayName: u.displayName, avatarUrl: u.avatarUrl, disabled: u.disabled } });
    if (u.disabled) { live?.endForUser(targetId, 'disabled'); hub.closeUser(targetId); }
  }

  // 0.6.7：管理员改了实例设置：通知所有启用用户的所有连接重新拉 /api/config（SSE config.changed，只带变更的组名，不带任何值）。
  // 可续传（重连补发；补发不了时前端本来就会整体重拉）。组名由路由层从路径取、已校验在登记的组里。
  function configChanged(groups) {
    const list = [...new Set(groups)];
    if (list.length === 0) return;
    hub.publish(cs.activeUserIds(), 'config.changed', { groups: list });
  }

  function get(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    return convViewFor(conv.uid, userId, { full: true });
  }

  function checkUserIds(raw, { max = MAX_GROUP_MEMBERS, viewerId = null } = {}) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > max || !raw.every((x) => Number.isInteger(x) && x > 0)) throw bad('bad_members', '成员列表不对');
    const ids = [...new Set(raw)];
    const active = cs.activeUsersAmong(ids, viewerId);
    if (active.length !== ids.length) throw bad('bad_members', '有的成员不存在或已经停用');
    return ids;
  }

  // 第一轮的「新建单聊」（兼容保留；第二轮单聊常驻，前端用 GET /api/chat/dm/:userId 打开、首条消息时才建）。
  function createDm(userId, peerId) {
    if (!Number.isInteger(peerId) || peerId <= 0) throw bad('bad_members', '请选择聊天对象');
    if (peerId === userId) throw bad('bad_members', '不能和自己单聊');
    checkUserIds([peerId], { viewerId: userId });
    const { conv, created } = cs.findOrCreateDm(userId, peerId);
    const v = convViewFor(conv.uid, userId, { full: true });
    publishConv(conv.uid, [userId]);
    return { conversation: v, created };
  }

  function checkTitle(title, { required = false } = {}) {
    if (title === undefined || title === null || title === '') {
      if (required) throw bad('bad_title', '请填写群名');
      return null;
    }
    if (typeof title !== 'string') throw bad('bad_title', '群名不对');
    const t = cleanLine(title).replace(/\s+/g, ' ');
    if (!t && required) throw bad('bad_title', '请填写群名');
    if (cps(t) > MAX_TITLE_CHARS) throw bad('bad_title', `群名最多 ${MAX_TITLE_CHARS} 个字`);
    return t || null;
  }

  function createGroup(userId, { userIds, title }) {
    const ids = checkUserIds(userIds, { max: MAX_GROUP_MEMBERS - 1, viewerId: userId }).filter((u) => u !== userId);
    if (ids.length === 0) throw bad('bad_members', '群聊至少要选一个人');
    const t = checkTitle(title);
    const conv = cs.createGroup(userId, ids, t);
    systemMessage(conv, 'group_created', { actorId: userId, userIds: ids });
    publishConv(conv.uid, [userId, ...ids]);
    return { conversation: convViewFor(conv.uid, userId, { full: true }), created: true };
  }

  function rename(userId, uid, title) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type !== 'group' && conv.type !== 'assistant') throw bad('not_group', `只有群聊和${label()}会话能改名`);
    const t = checkTitle(title);
    cs.setTitle(conv.id, t, t === null ? 'auto' : 'user');
    if (collabActive(userId, conv)) collab.conversation?.({ action: 'rename', userId, conv: cs.getConvById(conv.id) });
    if (conv.type === 'group') systemMessage(conv, 'group_renamed', { actorId: userId, title: t });
    publishConv(conv.uid, activeMemberIds(conv.id));
    return convViewFor(conv.uid, userId, { full: true });
  }

  function finishMetaRequest(uid, status) {
    const entry = metaRequests.get(uid);
    if (!entry) return;
    clearTimeout(entry.timer);
    metaRequests.delete(uid);
    if (status) hub.publish([entry.userId], 'conversation.suggest', { conversationId: uid, requestId: entry.requestId, status });
  }

  function suggestConversation(userId, uid, body) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type !== 'assistant') throw bad('not_assistant', '只有助手会话能生成标题和图标');
    const fields = body.fields;
    if (Object.keys(body).length !== 1 || !Array.isArray(fields) || fields.length < 1 || fields.length > 2 ||
        new Set(fields).size !== fields.length || fields.some((x) => x !== 'title' && x !== 'icon')) throw bad('bad_request', '请选择 title 或 icon');
    let entry = metaRequests.get(uid);
    if (entry && now() >= entry.expiresAt) { finishMetaRequest(uid, 'timeout'); entry = null; }
    if (entry) return { requestId: entry.requestId };
    const ch = chanOf(conv);
    if (!ch || !ch.online()) throw new AppError(409, 'assistant_offline', '助手离线，暂时不能生成');
    const requestId = newUid();
    const timer = setTimeout(() => finishMetaRequest(uid, 'timeout'), 30_000);
    timer.unref?.();
    metaRequests.set(uid, { requestId, userId, fields: [...fields], expiresAt: now() + 30_000, timer });
    // 最多最近10条、纯文本合计2000码点；从尾部保留最新内容，不包括已隐藏/撤回的消息。
    const recentText = [...cs.recentText(conv.id, userId).map((text) => plainText(text, { max: MAX_TEXT_CHARS })).join('\n')].slice(-2000).join('');
    try {
      ch.enqueue('conversation_meta_request', { conversation: agentConvInfo(conv), from: agentUser(userId), requestId, fields: [...fields], context: { title: conv.title ?? null, recentText } });
    } catch (err) { finishMetaRequest(uid); throw err; }
    return { requestId };
  }

  // 元数据先全部校验，再一起写入；群聊改名仍沿用原有规则。
  function updateConversation(userId, uid, body) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (Object.hasOwn(body, 'icon') && conv.type !== 'assistant') throw bad('not_assistant', '只有助手会话能设置图标');
    if (conv.type !== 'assistant') return rename(userId, uid, body.title);
    const meta = {};
    if (Object.hasOwn(body, 'title')) meta.title = checkTitle(body.title);
    if (Object.hasOwn(body, 'icon')) meta.icon = checkIcon(body.icon, conv.uid, { nullable: true });
    cs.setSessionMeta(conv.id, meta, { source: 'user' });
    if (Object.hasOwn(meta, 'title') && collabActive(userId, conv)) collab.conversation?.({ action: 'rename', userId, conv: cs.getConvById(conv.id) });
    publishConv(conv.uid, activeMemberIds(conv.id));
    return convViewFor(conv.uid, userId, { full: true });
  }

  // 加人：任何成员都可以（同 iMessage）。新成员只看得到加入之后的消息。
  function addMembers(userId, uid, userIds) {
    const { conv } = access(userId, uid);
    if (conv.type !== 'group') throw bad('not_group', '只有群聊能加人');
    const ids = checkUserIds(userIds, { viewerId: userId });
    if (cs.activeCount(conv.id) + ids.length > MAX_GROUP_MEMBERS) throw bad('too_many_members', `一个群最多 ${MAX_GROUP_MEMBERS} 人`);
    const added = cs.addMembers(conv.id, ids);
    if (added.length) {
      systemMessage(conv, 'members_added', { actorId: userId, userIds: added });
      publishConv(conv.uid, activeMemberIds(conv.id));
    }
    return { conversation: convViewFor(conv.uid, userId, { full: true }), added };
  }

  // 移人：只有群主；移自己 = 退出（任何成员）。
  function removeMember(userId, uid, targetId) {
    const { conv, me } = access(userId, uid);
    if (conv.type !== 'group') throw bad('not_group', '只有群聊能移人');
    if (!Number.isInteger(targetId)) throw bad('bad_members', '成员不对');
    if (targetId !== userId && me.role !== 'owner') throw forbidden('只有群主能移出成员');
    if (!cs.member(conv.id, targetId)) throw new AppError(404, 'member_not_found', '这个人不在群里');
    live?.endForMember(conv.id, targetId, targetId === userId ? 'left' : 'removed'); // 实时定位共享：在离开之前结束（§25）
    cs.removeMember(conv.id, targetId);
    systemMessage(conv, targetId === userId ? 'member_left' : 'member_removed', { actorId: userId, userIds: [targetId] });
    hub.publish([targetId], 'conversation.remove', { conversationId: conv.uid });
    publishUnread([targetId]);
    publishConv(conv.uid, activeMemberIds(conv.id));
    return { ok: true };
  }

  function setMute(userId, uid, muted) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type === 'notify') settings.update(userId, { 'chat.notify_mute': Boolean(muted) });
    else cs.setMuted(conv.id, userId, muted);
    publishConv(conv.uid, [userId]);
    return convViewFor(conv.uid, userId);
  }

  function read(userId, uid, seq) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (!Number.isInteger(seq) || seq < 0) throw bad('bad_request', '已读位置不对');
    const pos = cs.markRead(conv.id, userId, seq);
    hub.publish(activeMemberIds(conv.id), 'read', { conversationId: conv.uid, userId, seq: pos });
    publishUnread([userId]);
    return { conversationId: conv.uid, readSeq: pos };
  }

  function markUnread(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    cs.markUnread(conv.id, userId);
    publishConv(conv.uid, [userId]);
    publishUnread([userId]);
    return convViewFor(conv.uid, userId);
  }

  // 对自己删除：从列表消失、已有消息对自己不再可见；有新消息时重新出现。通知会话和助手会话也可以（同样会再出现）。
  // 助手会话只有一个人：「删除」就是真删（消息、文件、全文索引一起清掉），并通知 Agent 通道（conversation_deleted）。
  function hide(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type === 'assistant') {
      finishMetaRequest(conv.uid);
      if (collabActive(userId, conv)) collab.conversation?.({ action: 'delete', userId, conv });
      cs.purgeConv(conv.id);
      for (const e of pending.values()) if (e.convId === conv.id && e.state === 'waiting') { e.state = 'failed'; clearTimeout(e.timer); }
      const ch = chanOf(conv);
      if (ch) ch.enqueue('conversation_deleted', { conversation: { id: conv.uid, kind: 'assistant', title: conv.title ?? null, ...botTag(conv) }, from: agentUser(userId) });
      hub.publish([userId], 'conversation.remove', { conversationId: conv.uid });
      publishUnread([userId]);
      return { ok: true, purged: true };
    }
    live?.endForMember(conv.id, userId, 'hidden'); // 实时定位共享：先结束（系统消息要在 hideConv 之前发，否则会让会话重新出现）
    cs.hideConv(conv.id, userId);
    hub.publish([userId], 'conversation.remove', { conversationId: conv.uid });
    publishUnread([userId]);
    return { ok: true };
  }

  function batch(userId, { ids, action }) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((x) => typeof x === 'string')) throw bad('bad_request', '请选择会话');
    const fns = {
      read: (u) => { const { conv } = access(userId, u); return read(userId, u, cs.getConvById(conv.id).last_seq); },
      unread: (u) => markUnread(userId, u),
      mute: (u) => setMute(userId, u, true),
      unmute: (u) => setMute(userId, u, false),
      delete: (u) => hide(userId, u),
    };
    if (!fns[action]) throw bad('bad_request', '不支持的操作');
    let updated = 0;
    const skipped = [];
    for (const u of [...new Set(ids)]) {
      try { fns[action](u); updated++; } catch (err) {
        if (err instanceof AppError && err.status === 404) skipped.push(u); else throw err;
      }
    }
    return { updated, skipped };
  }

  // ---- 消息 ----

  function messages(userId, uid, { before = null, after = null, limit = PAGE_DEFAULT } = {}) {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    if (before !== null && after !== null) throw bad('bad_cursor', 'before 和 after 只能给一个');
    const { rows, hasMoreBefore, hasMoreAfter } = cs.listMessages(conv.id, me, { before, after, limit });
    const peerReadSeq = conv.type === 'dm' ? cs.peerReadSeq(conv.id, userId) : null;
    return {
      items: messageViews(rows, { me, conv, peerReadSeq }),
      hasMoreBefore, hasMoreAfter,
      conversation: { id: conv.uid, lastSeq: conv.last_seq, readSeq: me.last_read_seq, peerReadSeq },
    };
  }

  function findMsg(conv, me, mid) {
    if (typeof mid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(mid)) throw msgNotFound();
    const row = cs.getMsg(conv.id, mid);
    if (!row || !cs.visibleTo(row, me)) throw msgNotFound();
    return row;
  }

  // 消息效果（0.6.5，05 §24）：不认识 / 形状不对 400 bad_effect；这种消息不能带 400 effect_not_allowed。
  function effectOrThrow(raw, msgKind) {
    const r = checkEffect(raw, msgKind);
    if (r.error) throw bad(r.error, EFFECT_ERROR_TEXT[r.error]);
    return r.effect;
  }

  function checkText(text, { required }) {
    if (text === undefined || text === null) {
      if (required) throw bad('empty_message', '请输入内容');
      return null;
    }
    if (typeof text !== 'string') throw bad('bad_request', '内容不对');
    const t = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (!t.trim()) {
      if (required) throw bad('empty_message', '请输入内容');
      return null;
    }
    if (cps(t) > MAX_TEXT_CHARS) throw bad('message_too_long', `一条消息最多 ${MAX_TEXT_CHARS} 个字`);
    return t.replace(/^\n+|\s+$/g, '');
  }

  // 语音文件的时长（毫秒）：读文件头解析（chat/audio-duration.mjs，纯 JS，不解码）；读不到、解析不了 → null。
  function voiceFileMs(f) {
    const file = cs.openFile(f);
    if (!file || file.size > MAX_VOICE_BYTES) return null;
    try { return audioDurationMs(readFileSync(file.path)); } catch { return null; }
  }

  async function send(userId, uid, body) {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('bad_request', '请求格式不对');
    const { clientId, kind = 'text', text, fileId, replyTo, voice, effect, workRef, collabRef } = body;
    if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) throw bad('bad_client_id', 'clientId 要是 8–64 位的字母、数字、- 或 _');
    if (!['text', 'image', 'file', 'voice'].includes(kind)) throw bad('bad_request', '不支持的消息类型');
    // 同一个 clientId 重试：直接回原来那条（不再校验、不计限速、不再推送、不再转给助手）。
    const dup = cs.findByClientId(userId, clientId);
    if (dup) {
      if (dup.conv_id !== conv.id) throw new AppError(409, 'client_id_reused', '这个 clientId 已经用在别的会话里了');
      return { message: messageViews([dup], { me, conv })[0], created: false };
    }
    if (conv.type === 'dm') {
      const peer = cs.members(conv.id).find((m) => m.user_id !== userId);
      if (!peer || peer.row_status === 'ARCHIVED') throw new AppError(403, 'peer_disabled', '对方的账号已经停用，不能再发消息');
    }
    if (conv.type === 'assistant' && !botAvailable(botOfConv(conv))) throw new AppError(503, 'assistant_unavailable', `${botLabel(botOfConv(conv))}暂时不可用`);
    const fields = { senderType: 'user', senderId: userId, kind, clientId, effect: effectOrThrow(effect, kind) };
    const wref = checkWorkRef(workRef, conv);
    if (collab && collabRef != null && !collabActive(userId, conv)) throw bad('bad_collab_ref', '只有 PM 会话能带协作引用');
    const cref = collabActive(userId, conv) && collabRef != null ? collab.validateRef(collabRef) : null;
    if (wref || cref) fields.meta = JSON.stringify({ ...(wref ? { workRef: wref } : {}), ...(cref ? { collabRef: cref } : {}) });
    if (conv.type === 'assistant') hit('assistant', userId);
    if (kind === 'text') {
      fields.body = checkText(text, { required: true });
    } else {
      if (text !== undefined && text !== null && text !== '') throw bad('bad_request', '图片、文件、语音消息不带文字');
      if (typeof fileId !== 'string') throw bad('bad_file', '请先上传文件');
      const f = cs.getFile(fileId);
      if (!f || f.conv_id !== conv.id || f.uploader_id !== userId || f.kind !== kind) throw bad('bad_file', '这个文件不能用（不是这个会话里你刚传的）');
      if (f.msg_id !== null) throw bad('bad_file', '这个文件已经发过了');
      fields.fileId = f.id;
      if (kind === 'voice') {
        // 时长（0.5.0）：服务端能从文件头解析出来就以服务端为准；客户端给了的仍做合理性校验（不合理照旧 400）。
        // 解析不了（例如 MediaRecorder 录的 WebM 没有 Duration）才必须由客户端给。
        const parsed = voiceFileMs(f);
        const given = voice?.durationMs;
        // 客户端给了时长（或服务端解析不了）：照旧整套校验（范围 + 与文件大小对得上）；没给且解析得出：只校验波形。
        const meta = given !== undefined || parsed === null
          ? checkVoiceMeta(voice ?? {}, f.size)
          : checkVoiceMeta({ durationMs: MIN_VOICE_MS, waveform: voice?.waveform }, 1000 /* 只为通过大小检查：时长以服务端解析为准 */);
        if (meta.error) throw bad(meta.error, meta.error === 'bad_waveform' ? '波形数据不对' : '语音时长不对');
        const ms = parsed ?? meta.durationMs;
        if (ms < MIN_VOICE_MS || ms > MAX_VOICE_SEC * 1000 + 999) throw bad('bad_voice_duration', '语音时长不对');
        fields.voiceMs = ms;
        fields.waveform = meta.waveform ? JSON.stringify(meta.waveform) : null;
      }
    }
    if (replyTo !== undefined && replyTo !== null) {
      const rep = findMsg(conv, me, replyTo);
      fields.replyToId = rep.id;
    }
    hit('send', userId);
    // 中间人模式（T-372）：开着、单聊、文字、非急事 → 进「待转达批」，不直接投递。
    if (kind === 'text' && body.urgent !== true && mediation) {
      const med = mediation.collect(userId, conv, fields.body, clientId);
      if (med) return { mediation: med.mediation, created: med.created };
    }
    const { msg, created } = deliver(conv, fields);
    const freshMe = cs.member(conv.id, userId);
    const view = messageViews([msg], { me: freshMe, conv: cs.getConvById(conv.id) })[0];
    if (created) {
      if (conv.type === 'assistant') {
        if (kind === 'text') autoTitle(conv, fields.body);
        if (wref) logLine('work_ref', { conversationId: conv.uid, messageId: msg.uid, kind: wref.kind, cardId: wref.cardId, bot: botOfConv(conv) }); // 审计：不含内容
        if (collabInbox(userId, conv)) { /* inbox is the sole intake */ }
        else if (chanOf(conv)) enqueueMessage(conv, msg, userId, { via: 'assistant' });
        else if (botOfConv(conv) === null) dispatchAssistant(userId, conv, msg, { via: 'assistant' });
      } else if (conv.type === 'notify') {
        handleNotifyReply(userId, conv, msg);
      }
    }
    return { message: view, created };
  }

  function edit(userId, uid, mid, text) {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    const row = findMsg(conv, me, mid);
    if (row.sender_type !== 'user' || row.sender_id !== userId) throw forbidden('只能改自己发的消息');
    if (row.kind !== 'text' || row.recalled_ms !== null) throw bad('not_editable', '这条消息不能改');
    if (now() - row.created_ms > EDIT_WINDOW_MS) throw bad('edit_window_passed', `发出 ${EDIT_WINDOW_MS / 60_000} 分钟后就不能改了`);
    if (row.edit_count >= MAX_EDITS) throw bad('edit_limit', `一条消息最多改 ${MAX_EDITS} 次`);
    const body = checkText(text, { required: true });
    const update = () => {
      const msg = cs.editMessage(row.id, body);
      if (collabActive(userId, conv)) collab.edited?.({ userId, conv, msg });
      return msg;
    };
    const updated = collabActive(userId, conv) && collab.tx ? collab.tx(update) : update();
    publishMessage('message.update', conv, updated, activeMemberIds(conv.id));
    if (!collabInbox(userId, conv) && chanOf(conv) && toAgent(conv, row)) chanOf(conv).enqueue('message_edited', { conversation: agentConvInfo(conv), from: agentUser(userId), message: agentMessageInfo(updated, conv) });
    return { message: messageViews([updated], { me, conv })[0] };
  }

  // for = me（默认）：对自己删除，任何消息、任何时候；for = all：撤回，只能是自己发的、发出 2 分钟内。
  function remove(userId, uid, mid, scope = 'me') {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    const row = findMsg(conv, me, mid);
    if (scope === 'me') {
      cs.hideMessage(userId, row.id);
      hub.publish([userId], 'message.hide', { conversationId: conv.uid, messageId: row.uid });
      publishUnread([userId]);
      return { ok: true };
    }
    if (scope !== 'all') throw bad('bad_request', 'for 只能是 me 或 all');
    if (row.sender_type !== 'user' || row.sender_id !== userId) throw forbidden('只能撤回自己发的消息');
    if (row.recalled_ms !== null) return { ok: true };
    if (now() - row.created_ms > RECALL_WINDOW_MS) throw bad('recall_window_passed', `发出 ${RECALL_WINDOW_MS / 60_000} 分钟后就不能撤回了，可以「对自己删除」`);
    const recall = () => {
      const msg = cs.recallMessage(row.id);
      if (collabActive(userId, conv)) collab.recalled?.({ userId, conv, msg });
      return msg;
    };
    const updated = collabActive(userId, conv) && collab.tx ? collab.tx(recall) : recall();
    if (!collabInbox(userId, conv) && chanOf(conv) && toAgent(conv, row)) chanOf(conv).enqueue('message_deleted', { conversation: agentConvInfo(conv), from: agentUser(userId), message: { id: row.uid, seq: row.seq } });
    const ids = activeMemberIds(conv.id);
    publishMessage('message.update', conv, updated, ids);
    publishUnread(ids.filter((u) => u !== userId));
    return { ok: true };
  }

  function heard(userId, uid, mid) {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    const row = findMsg(conv, me, mid);
    if (row.kind !== 'voice' || row.recalled_ms !== null) throw bad('not_voice', '这不是语音消息');
    const added = cs.markHeard(row.id, userId);
    if (added) hub.publish(activeMemberIds(conv.id), 'voice.heard', { conversationId: conv.uid, messageId: row.uid, userId });
    if (added && chanOf(conv) && row.sender_type === 'assistant') chanOf(conv).enqueue('voice_heard', { conversation: agentConvInfo(conv), from: agentUser(userId), message: { id: row.uid, seq: row.seq } });
    return { ok: true, heard: true };
  }

  // 手动转文字（0.6.2，05 §23.4）：none / failed / skipped → 重新排队（尝试次数清零；skipped 的手动转不受时长上限约束）。
  // done / pending：什么都不做，回当前状态（幂等）。→ { transcript, queued }；路由据 queued 回 202 / 200。
  function retranscribe(userId, conv, me, row) {
    if (row.kind !== 'voice' || row.recalled_ms !== null) throw bad('not_voice', '这不是语音消息');
    if (!sttOn()) throw new AppError(503, 'stt_unavailable', '语音转文字没有开启');
    if (!canRetranscribe(row)) return { transcript: transcriptView(row), queued: false };
    hit('transcribe', userId);
    const r = cs.sttRequeue(row.id);
    if (!r) return { transcript: transcriptView(cs.getMsgById(row.id)), queued: false };
    publishMessage('message.update', conv, r, activeMemberIds(conv.id));
    transcriber.enqueue(r.id);
    logLine('chat_stt_requeue', { messageId: r.uid });
    void me;
    return { transcript: transcriptView(r), queued: true };
  }

  // POST /api/chat/messages/:mid/transcribe：只给消息 id；会话的活跃成员、消息对本人看得到才行，否则 404。
  function transcribeById(userId, mid) {
    const row = typeof mid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(mid) ? cs.getMsgByUid(mid) : null;
    const conv = row ? cs.getConvById(row.conv_id) : null;
    if (!conv) throw msgNotFound();
    let a;
    try { a = access(userId, conv.uid); } catch (err) { if (err instanceof AppError && err.status === 404) throw msgNotFound(); throw err; }
    return retranscribe(userId, a.conv, a.me, findMsg(a.conv, a.me, mid));
  }

  // ---- 文件 ----

  async function upload(userId, uid, file, kind) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (!['image', 'file', 'voice'].includes(kind)) throw bad('bad_request', 'kind 只能是 image、file 或 voice');
    if (!file || typeof file.arrayBuffer !== 'function') throw bad('bad_request', '请选择文件');
    if (conv.type === 'assistant' && !botAvailable(botOfConv(conv))) throw new AppError(503, 'assistant_unavailable', `${botLabel(botOfConv(conv))}暂时不可用`);
    hit('upload', userId);
    const maxBytes = kind === 'voice' ? MAX_VOICE_BYTES : maxUploadBytes();
    if (file.size > maxBytes) throw new AppError(413, 'file_too_large', `文件不能超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB`);
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length === 0) throw bad('bad_file_type', '文件是空的');
    let mime;
    let ext;
    let meta = null;
    let gps = null; // 照片 EXIF 里的拍摄位置（0.5.0）：只放进这个响应，给上传者本人
    if (kind === 'voice') {
      mime = sniffVoice(bytes);
      if (!mime) throw bad('bad_file_type', `语音只收 ${VOICE_MIMES.join('、')}`);
      ext = VOICE_EXT[mime];
    } else {
      mime = decideType({ claimed: file.type, filename: file.name, bytes });
      if (!mime) throw bad('bad_file_type', '不支持这种文件（只收图片、视频、音频、PDF、Office 文档、压缩包和纯文本）');
      if (kind === 'image' && !IMAGE_TYPES.has(mime)) throw bad('bad_file_type', '这不是支持的图片格式');
      if (kind === 'image' && imaging) {
        const r = await imaging.prepareUpload(bytes, mime);
        bytes = r.bytes;
        meta = r.meta;
        gps = r.gps ?? null;
      } else if (kind === 'file' && imaging && IMAGE_TYPES.has(mime)) {
        gps = (await imaging.prepareUpload(bytes, mime)).gps ?? null; // 当文件发的照片：只读拍摄位置，不读宽高（文件卡片不用）
      }
      ext = (sanitizeFilename(file.name, mime).match(/\.([A-Za-z0-9]{1,10})$/)?.[1] ?? 'bin').toLowerCase();
    }
    const filename = sanitizeFilename(file.name || `voice.${ext}`, mime);
    const row = cs.createFile({ convId: conv.id, uploaderId: userId, kind, mime, filename, bytes, ext, width: meta?.width ?? null, height: meta?.height ?? null });
    cs.sweepUnbound(UNBOUND_FILE_MAX_AGE_MS);
    return { file: gps ? { ...fileView(row), gps } : fileView(row) };
  }

  const maxUploadBytes = () => store.instance.storage().uploadSizeLimitMb * 1024 * 1024;

  // 取文件：只有所属会话的活跃成员；文件所在的消息要看得到（对自己删除的、入群前的看不到）；还没发出去的只有上传者自己。
  function fileFor(userId, fid) {
    if (typeof fid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(fid)) return null;
    const f = cs.getFile(fid);
    if (!f) return null;
    const me = cs.member(f.conv_id, userId);
    if (!me) return null;
    if (f.msg_id === null) return f.uploader_id === userId ? f : null;
    const msg = cs.getMsgById(f.msg_id);
    return msg && cs.visibleTo(msg, me) ? f : null;
  }

  // ---- 正在输入 ----
  function typing(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const key = `${userId}:${conv.id}`;
    const t = now();
    if (t - (typingSeen.get(key) ?? 0) < TYPING_THROTTLE_MS) return { ok: true, sent: false };
    typingSeen.set(key, t);
    if (typingSeen.size > 10_000) for (const [k, v] of typingSeen) if (t - v > TYPING_THROTTLE_MS) typingSeen.delete(k);
    const u = liveUser(userId);
    hub.publish(activeMemberIds(conv.id).filter((x) => x !== userId), 'typing', {
      conversationId: conv.uid, sender: { type: 'user', id: userId, displayName: u?.displayName ?? null }, ttlMs: TYPING_TTL_MS,
    }, { durable: false });
    return { ok: true, sent: true };
  }

  // ---- 搜索 ----
  // 搜索命中（0.6.7）：→ false = 按纯文本不算命中（丢掉）；null = 算命中但不给片段（隐形墨水、卡片、语音没有转写等）；
  // { snippet, ranges: [[起, 止), …] } = 纯文本片段（最多 SEARCH_SNIPPET_LEN 个 UTF-16 码元，被截的一端加「…」）和高亮位置（snippet 的 UTF-16 下标，
  // 即 JS 的 snippet.slice(起, 止) 就是命中的字；已含「…」前缀的偏移；大小写不敏感，不重叠）。
  function searchHit(r, q) {
    if (r.kind === 'text') {
      const plain = plainText(r.body, { max: 1_000_000 });
      const found = findAll(plain, q);
      if (found.length === 0) return false;
      return hiddenPreview(r) ? null : makeSnippet(plain, found);
    }
    // 卡片 / 语音：库里的 LIKE / FTS 已经按卡片文字、转写命中，这里只给语音转写的片段；卡片不给片段。
    if (r.kind === 'voice' && r.transcript) {
      const found = findAll(r.transcript, q);
      return found.length && !hiddenPreview(r) ? makeSnippet(r.transcript, found) : null;
    }
    return null;
  }

  function search(userId, { q, cursor = null }) {
    const text = typeof q === 'string' ? q.trim() : '';
    if (!text || cps(text) > 100) throw bad('bad_request', '请输入 1–100 个字的搜索词');
    let beforeId = null;
    if (cursor) {
      if (!/^m\d{1,15}$/.test(cursor)) throw bad('bad_cursor', '翻页参数不对');
      beforeId = Number(cursor.slice(1));
    }
    const convRows = cursor ? [] : cs.searchConvs(userId, text, 20, { assistant: assistantAllowed(userId), bots: botSpec(userId) }).map((r) => cs.convForUser(r.uid, userId)).filter(Boolean);
    // 0.6.7：消息正文是 Markdown，命中与片段都基于去掉记号后的纯文本（render-html.mjs plainText，同摘要）。
    // 库里（FTS5 / LIKE）仍按原文做粗筛，这里再按纯文本复核：只出现在记号里的词（链接地址、`**`、代码围栏语言名等）不算命中。
    // 复核会丢掉一些行，所以一页不够就接着往后取（最多 SEARCH_MAX_PASSES 轮）；取够 / 取尽才停，没取够就停在已扫到的位置，nextCursor 照常给。
    const PAGE = 20;
    const rows = [];
    const hits = new Map();
    let engine = 'like';
    let scanCursor = beforeId;
    let nextBeforeId = null;
    for (let pass = 0; pass < SEARCH_MAX_PASSES; pass++) {
      const got = cs.searchMessages(userId, text, { beforeId: scanCursor, limit: PAGE });
      engine = got.engine;
      let stoppedAt = null;
      for (const r of got.rows) {
        const hit = searchHit(r, text);
        if (hit === false) continue;
        rows.push(r); hits.set(r.uid, hit);
        if (rows.length >= PAGE) { stoppedAt = r.id; break; }
      }
      if (stoppedAt !== null) { nextBeforeId = stoppedAt === got.rows.at(-1).id ? got.nextBeforeId : stoppedAt; break; }
      nextBeforeId = got.nextBeforeId;
      if (!got.nextBeforeId) break;
      scanCursor = got.nextBeforeId;
    }
    const byConv = new Map();
    for (const r of rows) { if (!byConv.has(r.conv_id)) byConv.set(r.conv_id, []); byConv.get(r.conv_id).push(r); }
    const views = new Map();
    for (const [convId, list] of byConv) {
      const conv = cs.getConvById(convId);
      const me = cs.member(convId, userId);
      for (const v of messageViews(list, { me, conv })) views.set(v.id, v);
    }
    return {
      conversations: convViews(convRows, userId),
      messages: { items: rows.map((r) => ({ ...views.get(r.uid), hit: hits.get(r.uid) })), nextCursor: nextBeforeId ? `m${nextBeforeId}` : null },
      engine,
    };
  }

  const contacts = (userId) => ({ items: cs.contacts(userId).map(userView) });
  // 未读汇总：总数（第一轮的形状）+ 两块各自的（第二轮）。没有助手权限的人，agents 只数通知会话。
  function unreadCount(userId) {
    const sec = (x) => ({ ...x, unread: x.count > 0 });
    // 多 bot（docs/18b）：助手会话只数这个人有权限的 bot 的（spec）；没有任何助手权限 = 只数通知会话（同以前）。
    const spec = botSpec(userId);
    const total = cs.unreadConvCount(userId, null, spec);
    return { ...total, agents: sec(cs.unreadConvCount(userId, ['notify', 'assistant'], spec)), people: sec(cs.unreadConvCount(userId, ['dm', 'group'])) };
  }

  // ---- 通知会话 ----

  function checkCard(card) {
    if (!card || typeof card !== 'object' || Array.isArray(card)) throw bad('bad_card', '卡片格式不对');
    const extra = Object.keys(card).filter((k) => !['source', 'title', 'body', 'action'].includes(k));
    if (extra.length) throw bad('bad_card', '卡片里有不认识的字段');
    const source = typeof card.source === 'string' ? card.source.trim() : 'system';
    if (!SOURCE_RE.test(source)) throw bad('bad_card', 'source 只能是小写字母、数字、. _ -，1–32 位');
    const title = typeof card.title === 'string' ? cleanLine(card.title) : '';
    if (!title || cps(title) > 200) throw bad('bad_card', '标题要有，最多 200 个字');
    let body = '';
    if (card.body !== undefined && card.body !== null) {
      if (typeof card.body !== 'string') throw bad('bad_card', '正文不对');
      body = card.body.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
      if (cps(body) > MAX_TEXT_CHARS) throw bad('bad_card', `正文最多 ${MAX_TEXT_CHARS} 个字`);
    }
    let action = null;
    if (card.action !== undefined && card.action !== null) {
      const a = card.action;
      if (!a || typeof a !== 'object' || typeof a.url !== 'string') throw bad('bad_card', '按钮要有 url');
      const u = a.url.trim();
      let ok = APP_PATH_RE.test(u);
      if (!ok && u.length <= 2000) { try { ok = new URL(u).protocol === 'https:'; } catch {} }
      if (!ok) throw bad('bad_card', '按钮的 url 只能是站内路径（/ 开头）或 https:// 地址');
      const label = a.label === undefined || a.label === null ? null : cleanLine(a.label);
      if (label !== null && (!label || cps(label) > 40)) throw bad('bad_card', '按钮文字最多 40 个字');
      action = { url: u, label };
    }
    return { source, title, body, action };
  }

  // 系统往一批用户（或 'all' = 全部启用用户）的通知会话里发卡片。clientId（可选）用于入站接口的重试去重：同一用户同一个 clientId 只发一次。
  // → { delivered, skipped, items: [{ userId, conversationId, messageId, created }] }
  // effect：通知卡片不能带效果（0.6.5）——入站接口把请求里的 effect 原样传进来，给了（不是 undefined）就 400 effect_not_allowed。
  function notifySystem(target, card, { clientId = null, effect } = {}) {
    if (effect !== undefined) throw bad('effect_not_allowed', '通知不能带效果');
    const c = checkCard(card);
    if (clientId !== null && (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId))) throw bad('bad_client_id', 'clientId 要是 8–64 位的字母、数字、- 或 _');
    let ids;
    if (target === 'all') ids = cs.activeUserIds();
    else {
      if (!Array.isArray(target) || target.length === 0 || target.length > 1000 || !target.every((x) => Number.isInteger(x) && x > 0)) throw bad('bad_members', '收件人列表不对');
      ids = cs.activeUsersAmong([...new Set(target)]);
    }
    const items = [];
    for (const u of ids) {
      const conv = cs.ensureSingleton(u, 'notify');
      const { msg, created } = deliver(conv, { senderType: 'system', kind: 'card', card: JSON.stringify(c), clientId: clientId ? `n:${clientId}` : null });
      items.push({ userId: u, conversationId: conv.uid, messageId: msg.uid, created });
    }
    const skipped = target === 'all' ? 0 : new Set(target).size - ids.length;
    logLine('chat_notify', { delivered: items.filter((i) => i.created).length, skipped });
    return { delivered: items.filter((i) => i.created).length, skipped, items };
  }

  // 用户在通知会话里回复：消息已经存下（普通消息）；再交给「通知回复处理器」。
  function handleNotifyReply(userId, conv, msg) {
    const cardRow = msg.reply_to_id !== null ? cs.getMsgById(msg.reply_to_id) : cs.lastCardBefore(conv.id, msg.seq);
    const card = cardRow && cardRow.kind === 'card' && cardRow.recalled_ms === null ? { id: cardRow.uid, ...parseJson(cardRow.card) } : null;
    // 转给助手受使用权限约束：没有权限的人的回复只存不转。
    const forwardToAssistant = () => {
      if (!assistantAvailable() || !assistantAllowed(userId)) return false;
      if (channel) enqueueMessage(conv, msg, userId, { via: 'notify', card });
      else dispatchAssistant(userId, conv, msg, { via: 'notify', card });
      return true;
    };
    const handler = notifyReplyHandler ?? (({ forwardToAssistant: fwd }) => fwd());
    Promise.resolve().then(() => handler({ userId, conversationId: conv.uid, messageId: msg.uid, card, forwardToAssistant }))
      .catch(() => logLine('chat_notify_reply_error', { messageId: msg.uid }));
  }

  // ---- 家庭助手 ----

  const voiceUrl = (f, ttlSec = VOICE_URL_TTL_SEC) => {
    const exp = Math.floor(now() / 1000) + ttlSec;
    return `${config.publicOrigin}/api/chat/assistant/voice/${f.uid}?exp=${exp}&sig=${signVoice(f.uid, exp)}`;
  };
  const signVoice = (uid, exp) => createHmac('sha256', config.secretKey).update(`chat-voice:${uid}:${exp}`).digest('base64url');
  function voiceFileBySignature(uid, exp, sig) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(uid)) || !/^\d{1,12}$/.test(String(exp)) || typeof sig !== 'string') return null;
    if (Number(exp) < Math.floor(now() / 1000)) return null;
    const want = Buffer.from(signVoice(uid, Number(exp)));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const f = cs.getFile(uid);
    return f && f.kind === 'voice' ? f : null;
  }

  function dispatchAssistant(userId, conv, msg, context) {
    const requestId = newUid();
    const entry = { requestId, userId, convId: conv.id, convUid: conv.uid, msgId: msg.id, via: context.via, state: 'waiting', at: now(), timer: null, userKind: msg.kind };
    pending.set(requestId, entry);
    for (const [k, v] of pending) if (v.state !== 'waiting' && now() - v.at > LATE_REPLY_GRACE_MS) pending.delete(k);
    const typingOn = () => hub.publish([userId], 'typing', { conversationId: conv.uid, sender: { type: 'assistant' }, ttlMs: TYPING_TTL_MS }, { durable: false });
    typingOn();
    entry.timer = setTimeout(() => fail(entry, 'assistant_timeout'), chatConfig.assistant.timeoutMs);
    entry.timer.unref?.();
    const u = liveUser(userId);
    const f = msg.file_id !== null ? cs.filesByIds([msg.file_id]).get(msg.file_id) : null;
    const rep = msg.reply_to_id !== null ? cs.getMsgById(msg.reply_to_id) : null;
    const req = {
      requestId,
      agent: chatConfig.assistant.agent,
      user: { id: userId, username: u?.username ?? null, displayName: u?.displayName ?? null, lang: settings.getAll(userId).lang },
      conversationId: conv.uid,
      message: {
        id: msg.uid, kind: msg.kind, text: msg.kind === 'text' ? msg.body : null, createdAt: iso(msg.created_ms), effect: effectOf(msg),
        voice: msg.kind === 'voice' && f ? { url: voiceUrl(f), mime: f.mime, durationMs: msg.voice_ms } : null,
        file: msg.kind !== 'voice' && f ? { kind: f.kind, mime: f.mime, filename: f.filename, size: f.size } : null,
      },
      context: { via: context.via, card: context.card ?? null, replyTo: rep && rep.recalled_ms === null ? { id: rep.uid, kind: rep.kind, text: snippetOf(rep) } : null },
      callbackUrl: `${config.publicOrigin}/api/chat/assistant/reply`,
    };
    let sawFinal = false;
    let sawPending = false;
    const emit = (ev) => {
      if (entry.state === 'replied') return;
      if (ev?.type === 'delta' && typeof ev.text === 'string') {
        hub.publish([userId], 'assistant.delta', { conversationId: conv.uid, requestId, text: clip(ev.text, MAX_TEXT_CHARS) }, { durable: false });
      } else if (ev?.type === 'final') {
        sawFinal = true;
        finalize(entry, ev).catch(() => fail(entry, 'assistant_bad_reply'));
      } else if (ev?.type === 'pending') {
        sawPending = true;
      }
    };
    Promise.resolve()
      .then(() => assistant.send(req, emit))
      .then(() => { if (!sawFinal && !sawPending) fail(entry, 'assistant_bad_reply'); })
      .catch((err) => fail(entry, err instanceof BridgeError ? err.code : 'assistant_error'));
    logLine('chat_assistant_request', { requestId, conversationId: conv.uid, via: context.via });
    return requestId;
  }

  function fail(entry, reason) {
    if (entry.state !== 'waiting') return;
    entry.state = 'failed';
    entry.at = now();
    clearTimeout(entry.timer);
    logLine('chat_assistant_failed', { requestId: entry.requestId, reason });
    const conv = cs.getConvById(entry.convId);
    if (conv) systemMessage(conv, 'assistant_no_response', { reason });
  }

  // 最终回复落库：文字 → text 消息；带语音 → voice 消息（文字放进转写）；用户发的是语音、助手只回了文字且 TTS 可用 → 合成语音。
  async function finalize(entry, { text = '', voice = null }) {
    if (entry.state === 'replied') throw conflictReplied();
    clearTimeout(entry.timer);
    const prevState = entry.state;
    entry.state = 'replied';
    entry.at = now();
    const conv = cs.getConvById(entry.convId);
    if (!conv || !cs.member(conv.id, entry.userId)) return null;
    let body = typeof text === 'string' ? clip(text.replace(/\r\n?/g, '\n').trim(), MAX_TEXT_CHARS) : '';
    const tr = treatSplit(conv, body);   // T-360：句尾的 〔要猫条〕 标记去掉（语音回复时转写文字里也不留标记）
    body = tr.text;
    let v = voice;
    if (!v && entry.userKind === 'voice' && tts?.available && body) {
      try { v = await tts.synthesize({ text: body, lang: settings.getAll(entry.userId).lang }); } catch { v = null; }
    }
    let fileRow = null;
    if (v?.bytes?.length && v.bytes.length <= MAX_VOICE_BYTES) {
      const mime = sniffGeneratedVoice(v.bytes);
      if (mime) {
        fileRow = cs.createFile({ convId: conv.id, uploaderId: null, kind: 'voice', mime, filename: `reply.${VOICE_EXT[mime]}`, bytes: v.bytes, ext: VOICE_EXT[mime] });
      }
    }
    if (!fileRow && !body) {
      entry.state = prevState;
      throw new AppError(400, 'bad_reply', '回复里没有文字也没有可用的语音');
    }
    const durationMs = fileRow ? Math.min(Math.max(Number(v.durationMs) || 1000, 1), MAX_VOICE_SEC * 1000) : null;
    const wf = fileRow && Array.isArray(v.waveform) && v.waveform.length <= 128 && v.waveform.every((x) => Number.isInteger(x) && x >= 0 && x <= 255) ? JSON.stringify(v.waveform) : null;
    const { msg } = deliver(conv, fileRow
      ? { senderType: 'assistant', kind: 'voice', fileId: fileRow.id, voiceMs: durationMs, waveform: wf, transcript: body || null, replyToId: entry.via === 'notify' ? entry.msgId : null }
      : { senderType: 'assistant', kind: 'text', body, replyToId: entry.via === 'notify' ? entry.msgId : null, ...(tr.treat && !fileRow ? { meta: JSON.stringify({ treat: { fed: false } }) } : {}) });
    logLine('chat_assistant_reply', { requestId: entry.requestId, late: prevState === 'failed' });
    return msg;
  }
  const conflictReplied = () => new AppError(409, 'already_replied', '这个请求已经回复过了');

  // 回调入站：POST /api/chat/assistant/reply（令牌已在路由里验过）。
  // body = { requestId, text?, voice?: {mime, data(base64), durationMs, waveform?}, final?: true | false（false = 流式增量，只转发不落库） }
  async function assistantReply(body) {
    if (!body || typeof body !== 'object' || typeof body.requestId !== 'string') throw bad('bad_request', '缺少 requestId');
    const entry = pending.get(body.requestId);
    if (!entry || (entry.state === 'failed' && now() - entry.at > LATE_REPLY_GRACE_MS)) throw new AppError(404, 'unknown_request', '没有这个请求，或者已经过期');
    if (entry.state === 'replied') throw conflictReplied();
    if (body.text !== undefined && typeof body.text !== 'string') throw bad('bad_request', 'text 要是字符串');
    if (body.final === false) {
      if (typeof body.text === 'string') hub.publish([entry.userId], 'assistant.delta', { conversationId: entry.convUid, requestId: entry.requestId, text: clip(body.text, MAX_TEXT_CHARS) }, { durable: false });
      return { ok: true, final: false };
    }
    const msg = await finalize(entry, { text: body.text ?? '', voice: decodeVoice(body.voice) });
    return { ok: true, final: true, messageId: msg?.uid ?? null };
  }

  // ---- Agent 通道（05 §18）：给适配器看的形状、入队、bot 侧的动作 ----

  const agentConvInfo = (conv) => ({
    id: conv.uid, kind: conv.type === 'notify' ? 'notify' : 'assistant', title: conv.title ?? null,
    icon: conv.type === 'assistant' && conv.icon ? { name: conv.icon, color: conv.icon_color } : null,
    titleSource: conv.type === 'assistant' ? conv.title_source : null,
    iconSource: conv.type === 'assistant' ? conv.icon_source : null,
    ...botTag(conv), // 第二个 bot 的会话才有：bot、agentKind（'project'）
  });
  function agentUser(userId) {
    const u = liveUser(userId);
    return u ? { id: u.id, username: u.username, displayName: u.displayName, lang: settings.getAll(u.id).lang, isAdmin: u.role === 'admin' } : null;
  }
  // 发给适配器的消息形状：不含文件内容，只有 attachment.id（用 GET /api/agent/files/:id 另取）。
  function agentMessageInfo(row, conv) {
    const f = row.file_id !== null ? cs.filesByIds([row.file_id]).get(row.file_id) : null;
    const rep = row.reply_to_id !== null ? cs.getMsgById(row.reply_to_id) : null;
    const repCard = rep && rep.kind === 'card' && rep.recalled_ms === null ? parseJson(rep.card) : null;
    return {
      id: row.uid, seq: row.seq, ts: iso(row.created_ms),
      type: row.kind === 'card' ? 'text' : row.kind,
      text: row.kind === 'text' ? row.body : row.kind === 'voice' ? (row.transcript ?? null) : (row.body ?? null),
      // replyTo.senderType / senderId（0.5.0）：被回复的那条是谁发的（user = 用户，senderId 是用户 id；assistant / system 时 senderId 为 null）。
      replyTo: rep ? { id: rep.uid, senderType: rep.sender_type, senderId: rep.sender_type === 'user' ? rep.sender_id : null, text: rep.recalled_ms === null ? snippetOf(rep) : null, ...(repCard ? { card: { source: repCard.source, title: repCard.title, body: repCard.body ?? '', action: repCard.action ?? null } } : {}) } : null,
      attachment: f ? { id: f.uid, mime: f.mime, size: f.size, name: f.filename, width: f.width ?? null, height: f.height ?? null, durationSec: row.kind === 'voice' && row.voice_ms ? row.voice_ms / 1000 : null } : null,
      // 0.6.5：消息效果 {kind, name} | null（可选字段；适配器可以忽略。撤回的为 null）。
      effect: effectOf(row),
      ...(workRefOf(row) ? { workRef: workRefOf(row) } : {}), // docs/18b：用户在项目会话里「回答 ❓ 卡 / 建任务 / 问某张卡」时带的引用（没有就没有这一项）
      ...(collab && collabRefOf(row) ? { collabRef: collabRefOf(row) } : {}),
      ...(buttonsOf(row, conv) ? { buttons: buttonsOf(row, conv) } : {}), // T-079
      // 0.6.2：语音的转写状态（同用户端的 transcript；功能关着为 null）。pending = NWEB 正在转，完成后另发一条 message_transcribed 更新。
      ...(row.kind === 'voice' ? { transcript: transcriptView(row) } : {}),
    };
  }
  // 这条消息有没有交给过适配器：助手会话里的全部；通知会话里转过的（meta.toAgent）。
  const toAgent = (conv, row) => conv.type === 'assistant' || (conv.type === 'notify' && parseJson(row.meta)?.toAgent === true);

  function enqueueMessage(conv, msg, userId, { via, card = null }) {
    if (conv.type === 'notify') cs.setMeta(msg.id, { toAgent: true });
    const fresh = cs.getMsgById(msg.id);
    const ch = chanOf(conv);
    ch.enqueue('message', {
      conversation: { ...agentConvInfo(cs.getConvById(conv.id)), ...(conv.type === 'assistant' ? { treat: { mark: TREAT_MARK, rule: TREAT_RULE } } : {}) }, // T-360：适配器把 treat.rule 放进每轮提示；助手按人设要猫条时句尾写 treat.mark
      from: agentUser(userId), message: agentMessageInfo(fresh, conv),
      context: { via, card: card ? { id: card.id, source: card.source, title: card.title, body: card.body ?? '', action: card.action ?? null } : null },
    });
    hub.publish([userId], 'assistant.status', { conversationId: conv.uid, stage: 'queued', online: ch.online() }, { durable: false });
  }

  const agentNotFound = () => new AppError(404, 'not_found', '没有这个会话，或者它不归这个 bot');
  // bot 能操作的会话：助手会话（主人有使用权限），以及通知会话（主人有使用权限；只能回话，不能看历史）。
  // bot（多 bot，docs/18b）：null = 主助手；每个 bot 只碰得到自己的会话，通知会话只归主助手。
  function agentConv(uid, bot = null) {
    const conv = typeof uid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(uid) ? cs.getConv(uid) : null;
    if (!conv || (conv.type !== 'assistant' && conv.type !== 'notify')) throw agentNotFound();
    if ((conv.type === 'notify' ? null : botOfConv(conv)) !== bot) throw agentNotFound();
    const owner = cs.members(conv.id)[0];
    if (!owner || owner.row_status !== 'NORMAL' || !botAllowed(bot, owner.user_id)) throw agentNotFound();
    return { conv, ownerId: owner.user_id };
  }

  function agentUpdateConversation(uid, body, bot = null) {
    const { conv, ownerId } = agentConv(uid, bot);
    if (conv.type !== 'assistant') throw bad('not_assistant', '只有助手会话能设置标题和图标');
    const keys = Object.keys(body);
    if (!keys.some((k) => k === 'title' || k === 'icon') || keys.some((k) => !['title', 'icon', 'requestId'].includes(k))) throw bad('bad_request', '请给 title 或 icon');
    const explicit = Object.hasOwn(body, 'requestId');
    if (explicit) {
      const entry = metaRequests.get(uid);
      if (entry && now() >= entry.expiresAt) finishMetaRequest(uid, 'timeout');
      if (!entry || now() >= entry.expiresAt || entry.requestId !== body.requestId) throw new AppError(404, 'unknown_request', '没有这个请求，或者已经过期');
      if (entry.fields.some((k) => !Object.hasOwn(body, k)) || keys.some((k) => k !== 'requestId' && !entry.fields.includes(k))) throw bad('bad_request', '请只返回请求的全部字段');
    }
    const meta = {};
    if (Object.hasOwn(body, 'title')) {
      meta.title = checkTitle(body.title);
      if (meta.title === null) throw bad('bad_title', '请填写标题');
    }
    if (Object.hasOwn(body, 'icon')) meta.icon = checkIcon(body.icon, uid);
    const applied = cs.setSessionMeta(conv.id, meta, { source: 'agent', once: !explicit });
    if (applied) publishConv(uid, [ownerId]);
    if (explicit) finishMetaRequest(uid, 'done');
    return { applied };
  }

  function agentMe(bot = null) {
    return {
      bot: bot === null ? { id: chatConfig.assistant.agent, name: assistantNames(chatConfig.assistant.names) } : { id: bot, name: botNames(bot), kind: extraBot(bot)?.kind ?? 'assistant' },
      protocol: 1,
      icons: SESSION_ICONS, iconColors: ICON_COLORS,
      limits: {
        textMaxChars: MAX_TEXT_CHARS, captionMaxChars: MAX_TEXT_CHARS, uploadMaxBytes: maxUploadBytes(), voiceMaxBytes: MAX_VOICE_BYTES, voiceMaxSec: MAX_VOICE_SEC,
        pollMaxSec: 50, pollBatch: 100, sendPerMinute: AGENT_SEND_LIMIT.max, editMinIntervalMs: AGENT_EDIT_INTERVAL_MS, maxConversationsPerUser: bot === null ? maxAssistants() : extraBot(bot)?.maxConversations ?? maxAssistants(),
      },
      formats: { text: 'markdown', markdown: 'CommonMark + GFM（表格、删除线、任务列表、自动链接）；不渲染原始 HTML；链接只认 http(s) 与站内路径', voiceMimes: [...VOICE_MIMES, 'audio/wav', 'audio/mpeg'] },
    };
  }

  function agentConversation(uid, bot = null) {
    const { conv, ownerId } = agentConv(uid, bot);
    return { conversation: { ...agentConvInfo(conv), lastSeq: conv.last_seq, agentReadSeq: conv.agent_read_seq ?? 0, createdAt: iso(conv.created_ms) }, user: agentUser(ownerId) };
  }

  function agentUserInfo(id, bot = null) {
    const u = Number.isInteger(id) ? agentUser(id) : null;
    if (!u || liveUser(id)?.disabled) throw new AppError(404, 'user_not_found', '没有这个用户');
    return { user: { ...u, assistantAllowed: botAllowed(bot, id) } }; // 多 bot：= 能不能用「这个」bot
  }

  // 会话历史（0.5.0）：bot 那边会话重置后补上下文。助手会话 = 主人看得到的全部消息；通知会话 = 转给 bot 的回复（带对应卡片）+ bot 自己发的。
  // 每条：agentMessageInfo 的形状 + sender {type: user|assistant|system, id}、recalled、context（通知会话里转来的回复才有 card）。
  function agentHistory(uid, { before = null, limit = 50 } = {}, bot = null) {
    const { conv, ownerId } = agentConv(uid, bot);
    const page = cs.agentHistory(conv.id, ownerId, { before, limit, notifyOnly: conv.type === 'notify' });
    const messages = page.rows.map((row) => {
      const out = { ...agentMessageInfo(row, conv), sender: { type: row.sender_type, id: row.sender_type === 'user' ? row.sender_id : null }, recalled: row.recalled_ms !== null };
      if (row.recalled_ms !== null) { out.text = null; out.attachment = null; }
      if (conv.type === 'notify' && row.sender_type === 'user') {
        const cardRow = row.reply_to_id !== null ? cs.getMsgById(row.reply_to_id) : cs.lastCardBefore(conv.id, row.seq);
        const card = cardRow && cardRow.kind === 'card' && cardRow.recalled_ms === null ? { id: cardRow.uid, ...parseJson(cardRow.card) } : null;
        out.context = { via: 'notify', card: card ? { id: card.id, source: card.source, title: card.title, body: card.body ?? '', action: card.action ?? null } : null };
      }
      return out;
    });
    return { conversation: agentConvInfo(conv), messages, nextBefore: page.nextBefore };
  }

  // 某个用户的助手会话（0.5.0）：最近活动倒序、分页。用户不存在 / 停用 → 404 user_not_found；没有助手使用权限 → 空列表（bot 也操作不了它们）。
  function agentUserConversations(userId, { cursor = null, limit = 30 } = {}, bot = null) {
    const u = Number.isInteger(userId) ? liveUser(userId) : null;
    if (!u || u.disabled) throw new AppError(404, 'user_not_found', '没有这个用户');
    if (!botAllowed(bot, userId)) return { items: [], nextCursor: null };
    const [ms, id] = cursor ? cursor.split('.').map(Number) : [null, null];
    const page = cs.listAssistants(userId, { cursor: cursor ? { ms, id } : null, limit, bots: bot === null ? { primary: true, extra: [] } : { primary: false, extra: [bot] } });
    return {
      items: page.rows.map((r) => ({ ...agentConvInfo(r), lastSeq: r.last_seq, agentReadSeq: r.agent_read_seq ?? 0, createdAt: iso(r.created_ms), lastActivityAt: iso(r.activity_ms) })),
      nextCursor: page.next,
    };
  }

  // 适配器发消息。type = text | image | file | voice；clientId 幂等（同一会话里**永久**唯一，没有时间窗）。
  function agentSend(body, bot = null) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('bad_request', '请求格式不对');
    const { conversationId, type = 'text', text, caption, fileId, replyToMessageId, clientId, durationSec, waveform, transcript, effect } = body;
    if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) throw bad('bad_client_id', 'clientId 要是 8–64 位的字母、数字、- 或 _');
    const { conv, ownerId } = agentConv(conversationId, bot);
    const cid = `a:${clientId}`;
    const dup = cs.findSystemClientId(conv.id, cid);
    if (dup) return { message: agentMessageInfo(dup, conv), created: false };
    if (!['text', 'image', 'file', 'voice'].includes(type)) throw bad('bad_request', 'type 只能是 text、image、file 或 voice');
    const fields = { senderType: 'assistant', kind: type, clientId: cid, effect: effectOrThrow(effect, type) };
    const meta = {};
    if (collabActive(ownerId, conv) && body.collabRef != null) meta.collabRef = collab.validateRef(body.collabRef);
    if (body.buttons !== undefined && body.buttons !== null) {
      if (conv.type !== 'assistant' || type !== 'text') throw bad('buttons_not_allowed', '只有助手会话里的文字消息能带按钮');
      meta.buttons = agentButtons(body.buttons);
    }
    if (Object.keys(meta).length) fields.meta = JSON.stringify(meta);
    hit('agentSend', bot === null ? 'bot' : `bot:${bot}`);
    if (type === 'text') {
      if (typeof text !== 'string' || !text.trim()) throw bad('empty_message', '请给 text');
      if (cps(text) > MAX_TEXT_CHARS) throw bad('message_too_long', `一条消息最多 ${MAX_TEXT_CHARS} 个字，请分段发送`);
      const tr = treatSplit(conv, text.replace(/\r\n?/g, '\n'));   // T-360：句尾 〔要猫条〕 去标记，这条画成要猫条消息
      if (!tr.text.trim()) throw bad('empty_message', '请给 text');
      fields.body = tr.text;
      if (tr.treat) { meta.treat = { fed: false }; fields.meta = JSON.stringify(meta); }
    } else if (['image', 'file', 'voice'].includes(type)) {
      const f = typeof fileId === 'string' ? cs.getFile(fileId) : null;
      if (!f || f.conv_id !== conv.id || f.uploader_id !== null || f.kind !== type || f.msg_id !== null) throw bad('bad_file', '这个文件不能用（要先用 /api/agent/files 传到这个会话，且还没发过）');
      fields.fileId = f.id;
      if (caption !== undefined && caption !== null && caption !== '') {
        if (typeof caption !== 'string' || cps(caption) > MAX_TEXT_CHARS) throw bad('message_too_long', `说明最多 ${MAX_TEXT_CHARS} 个字`);
        if (type !== 'voice') fields.body = caption;
      }
      if (type === 'voice') {
        // durationSec 可省略（0.5.0）：服务端按容器解析（WAV / MP3 / Ogg / MP4 / WebM 的头部信息）；解析得出就以它为准，
        // 解析不了才要求适配器给。给了的仍校验格式与范围。
        const parsed = voiceFileMs(f);
        let ms = null;
        if (durationSec !== undefined && durationSec !== null) {
          ms = Math.round(Number(durationSec) * 1000);
          if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_VOICE_SEC * 1000 + 999) throw bad('bad_voice_duration', '语音时长不对（durationSec）');
        }
        if (parsed !== null) ms = parsed;
        if (ms === null) throw bad('bad_voice_duration', '解析不出这段语音的时长，请给 durationSec');
        if (ms <= 0 || ms > MAX_VOICE_SEC * 1000 + 999) throw bad('bad_voice_duration', '语音太长了');
        if (waveform !== undefined && waveform !== null && (!Array.isArray(waveform) || waveform.length === 0 || waveform.length > 128 || !waveform.every((x) => Number.isInteger(x) && x >= 0 && x <= 255))) {
          throw bad('bad_waveform', '波形数据不对');
        }
        fields.voiceMs = ms;
        fields.waveform = waveform ? JSON.stringify(waveform) : null;
        if (transcript !== undefined && transcript !== null) {
          if (typeof transcript !== 'string' || cps(transcript) > MAX_TEXT_CHARS) throw bad('message_too_long', '转写太长');
          fields.transcript = transcript;
        }
      }
    } else throw bad('bad_request', 'type 只能是 text、image、file 或 voice');
    if (replyToMessageId !== undefined && replyToMessageId !== null) {
      const rep = typeof replyToMessageId === 'string' ? cs.getMsg(conv.id, replyToMessageId) : null;
      if (!rep) throw msgNotFound();
      fields.replyToId = rep.id;
    }
    const { msg, created } = deliver(conv, fields, collabActive(ownerId, conv) ? collab.afterCommit : undefined);
    if (created && conv.type === 'assistant') activity?.answered(conv, msg.uid);
    if (created && !collabInbox(ownerId, conv)) {
      hub.publish(activeMemberIds(conv.id), 'assistant.status', { conversationId: conv.uid, stage: 'done' }, { durable: false });
    }
    logLine('agent_message', { conversationId: conv.uid, messageId: msg.uid, type, created }); // 审计：不含内容
    return { message: agentMessageInfo(msg, conv), created };
  }

  async function agentUpload(conversationId, file, kind, bot = null) {
    const { conv } = agentConv(conversationId, bot);
    if (!['image', 'file', 'voice'].includes(kind)) throw bad('bad_request', 'kind 只能是 image、file 或 voice');
    if (!file || typeof file.arrayBuffer !== 'function') throw bad('bad_request', '请选择文件');
    hit('agentSend', bot === null ? 'bot' : `bot:${bot}`);
    const maxBytes = kind === 'voice' ? MAX_VOICE_BYTES : maxUploadBytes();
    if (file.size > maxBytes) throw new AppError(413, 'file_too_large', `文件不能超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB`);
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length === 0) throw bad('bad_file_type', '文件是空的');
    let mime;
    let ext;
    let metaI = null;
    if (kind === 'voice') {
      mime = sniffGeneratedVoice(bytes);
      if (!mime) throw bad('bad_file_type', '语音只收 audio/mp4、webm、ogg、wav、mpeg');
      ext = VOICE_EXT[mime];
    } else {
      mime = decideType({ claimed: file.type, filename: file.name, bytes });
      if (!mime || (kind === 'image' && !IMAGE_TYPES.has(mime))) throw bad('bad_file_type', '不支持这种文件');
      if (kind === 'image' && imaging) { const r = await imaging.prepareUpload(bytes, mime); bytes = r.bytes; metaI = r.meta; }
      ext = (sanitizeFilename(file.name, mime).match(/\.([A-Za-z0-9]{1,10})$/)?.[1] ?? 'bin').toLowerCase();
    }
    const row = cs.createFile({ convId: conv.id, uploaderId: null, kind, mime, filename: sanitizeFilename(file.name || `file.${ext}`, mime), bytes, ext, width: metaI?.width ?? null, height: metaI?.height ?? null });
    cs.sweepUnbound(UNBOUND_FILE_MAX_AGE_MS);
    return { file: { id: row.uid, kind: row.kind, mime: row.mime, size: row.size, name: row.filename, width: row.width ?? null, height: row.height ?? null } };
  }

  // 适配器流式更新自己的消息：不受用户侧 15 分钟 / 5 次的限制；同一条每秒最多 1 次。
  const agentEdits = new Map();
  function agentMsg(mid, bot = null) {
    const row = typeof mid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(mid) ? cs.getMsgByUid(mid) : null;
    if (!row || row.sender_type !== 'assistant') throw msgNotFound();
    const { conv } = agentConv(cs.getConvById(row.conv_id)?.uid, bot);
    return { row, conv };
  }
  const agentButtons = (raw) => {
    const r = checkButtons(raw, now());
    if (r.error) throw bad('bad_buttons', r.error);
    return r.buttons;
  };
  // text / buttons 可以只给一个。text：流式文字更新（每秒最多 1 次，不清按钮、不动其他 meta）；
  // buttons：对象 = 整体替换，null = 清除（只改按钮，不受文字更新的限速、不算编辑次数）。第 2 个参数也可以直接是 { text?, buttons? }。
  function agentEdit(mid, textOrBody, bot = null, buttonsArg = undefined) {
    const obj = textOrBody !== null && typeof textOrBody === 'object' && !Array.isArray(textOrBody);
    const text = obj ? textOrBody.text : textOrBody;
    const buttons = obj && Object.hasOwn(textOrBody, 'buttons') ? textOrBody.buttons : buttonsArg;
    const { row, conv } = agentMsg(mid, bot);
    if (row.recalled_ms !== null || (row.kind !== 'text' && row.kind !== 'image' && row.kind !== 'file')) throw bad('not_editable', '这条消息不能改');
    const hasText = text !== undefined && !(buttons !== undefined && text === null);
    if (!hasText && buttons === undefined) throw bad('empty_message', '请给 text 或 buttons');
    let nextButtons;
    if (buttons !== undefined) {
      if (buttons === null) nextButtons = null;
      else {
        if (conv.type !== 'assistant' || row.kind !== 'text') throw bad('buttons_not_allowed', '只有助手会话里的文字消息能带按钮');
        nextButtons = agentButtons(buttons);
      }
    }
    let body = null;
    let nextTreat = null;
    if (hasText) {
      if (typeof text !== 'string' || !text.trim()) throw bad('empty_message', '请给 text');
      if (cps(text) > MAX_TEXT_CHARS) throw bad('message_too_long', `一条消息最多 ${MAX_TEXT_CHARS} 个字，请分段发送`);
      if (buttons === undefined) {
        const t = now();
        const last = agentEdits.get(row.id) ?? 0;
        if (t - last < AGENT_EDIT_INTERVAL_MS) throw limited(AGENT_EDIT_INTERVAL_MS - (t - last));
        agentEdits.set(row.id, t);
        if (agentEdits.size > 10_000) for (const [k, v] of agentEdits) if (t - v > AGENT_EDIT_INTERVAL_MS) agentEdits.delete(k);
      }
      body = text.replace(/\r\n?/g, '\n');
      // T-360：流式／改写里句尾带了 〔要猫条〕：去标记；这一轮没要过、这条也还不是要猫条消息时，把它记成要猫条消息
      if (conv.type === 'assistant' && row.kind === 'text') {
        const sp = splitTreat(body);
        if (sp.mark && sp.text) {
          body = sp.text;
          if (!parseJson(row.meta)?.treat && !cs.treatSince(conv.id)) nextTreat = { fed: false };
        }
      }
    }
    let updated = row;
    const apply = () => {
      if (body !== null) updated = cs.editMessage(row.id, body);
      if (nextTreat) updated = cs.setTreat(row.id, nextTreat);
      if (nextButtons !== undefined) updated = cs.setButtons(row.id, nextButtons);
    };
    cs.tx(apply);
    publishMessage('message.update', conv, updated, activeMemberIds(conv.id));
    return { message: agentMessageInfo(updated, conv) };
  }

  // 成员点按钮（T-079）：只记录选择并通知适配器，业务由适配器做。重复点、过期、面板（revision）对不上 → 409 button_expired。
  function buttonClick(userId, uid, mid, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('bad_request', '请求格式不对');
    const { panelId, buttonId } = body;
    if (typeof panelId !== 'string' || !BUTTON_ID_RE.test(panelId) || typeof buttonId !== 'string' || !BUTTON_ID_RE.test(buttonId)) throw bad('bad_button', '请给 panelId 和 buttonId');
    const { conv, me } = access(userId, resolveUid(userId, uid));
    const row = findMsg(conv, me, mid);
    if (conv.type !== 'assistant') throw bad('not_assistant', '只有助手会话里的按钮能点');
    if (row.sender_type !== 'assistant' || row.kind !== 'text' || row.recalled_ms !== null) throw bad('not_assistant', '这条消息没有按钮');
    const ch = chanOf(conv);
    if (!ch) throw new AppError(503, 'assistant_unavailable', '助手现在不可用');
    const r = cs.claimButton(row.id, panelId, buttonId, now(), () => {
      ch.enqueue('button_click', { conversation: agentConvInfo(cs.getConvById(conv.id)), from: agentUser(userId), message: { id: row.uid }, button: { panelId, id: buttonId } });
    });
    if (r.error === 'bad_button') throw bad('bad_button', '没有这个按钮');
    if (r.error) throw new AppError(409, 'button_expired', '这组按钮已经用过或已失效');
    publishMessage('message.update', conv, r.msg, activeMemberIds(conv.id));
    logLine('chat_button_click', { conversationId: conv.uid, messageId: row.uid, userId }); // 审计：不含按钮内容
    return { message: messageViews([r.msg], { me, conv })[0] };
  }
  // 喂猫条（T-360）：只在 App 里记一下、回一句开心的话；不交给助手、不影响它做事和交结果，不涉及钱或积分。每条只能喂一次。
  function feedTreat(userId, uid, mid) {
    const { conv, me } = access(userId, resolveUid(userId, uid));
    const row = findMsg(conv, me, mid);
    if (conv.type !== 'assistant') throw bad('not_assistant', '只有助手会话里有要猫条');
    if (row.sender_type !== 'assistant' || row.kind !== 'text' || row.recalled_ms !== null || !parseJson(row.meta)?.treat) throw new AppError(404, 'not_found', '找不到这条要猫条的消息');
    let thanks = null;
    const r = cs.claimTreat(row.id, () => {
      const later = cs.assistantSaidAfter(conv.id, row.seq);   // 结果已经交了才喂：不再说「结果一回来」
      thanks = deliver(conv, { senderType: 'assistant', kind: 'text', body: later ? TREAT_THANKS_LATE : TREAT_THANKS, meta: JSON.stringify({ treatThanks: true }) }).msg;
    });
    if (r.error === 'gone') throw new AppError(404, 'not_found', '找不到这条要猫条的消息');
    const msg = r.msg ?? cs.getMsgById(row.id);
    if (!r.error) publishMessage('message.update', conv, msg, activeMemberIds(conv.id));
    logLine('chat_treat_fed', { conversationId: conv.uid, messageId: row.uid, userId, again: r.error === 'fed' }); // 审计：不含内容
    return { message: messageViews([msg], { me, conv })[0], messages: thanks ? messageViews([thanks], { me, conv }) : [] };
  }
  function agentDelete(mid, bot = null) {
    const { row, conv } = agentMsg(mid, bot);
    if (row.recalled_ms === null) {
      const updated = cs.recallMessage(row.id);
      const ids = activeMemberIds(conv.id);
      publishMessage('message.update', conv, updated, ids);
      publishUnread(ids);
    }
    return { ok: true };
  }

  function agentTyping({ conversationId, state }, bot = null) {
    const { conv } = agentConv(conversationId, bot);
    if (!['typing', 'recording', 'idle'].includes(state)) throw bad('bad_request', 'state 只能是 typing、recording 或 idle');
    hub.publish(activeMemberIds(conv.id), 'typing', { conversationId: conv.uid, sender: { type: 'assistant' }, state, ttlMs: state === 'idle' ? 0 : TYPING_TTL_MS }, { durable: false });
    return { ok: true };
  }

  // 处理过程（T-070）：只给助手会话报。
  function agentActivity(body, bot = null) {
    const { conv } = agentConv(body?.conversationId, bot);
    if (conv.type !== 'assistant' || !activity) throw bad('not_assistant', '只有助手会话有处理过程');
    return activity.report(conv, body);
  }
  function activityFor(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    return conv.type === 'assistant' && activity ? activity.list(conv) : { runs: [], serverTime: new Date(now()).toISOString() };
  }

  function agentRead({ conversationId, seq }, bot = null) {
    const { conv, ownerId } = agentConv(conversationId, bot);
    if (!Number.isInteger(seq) || seq < 0) throw bad('bad_request', 'seq 不对');
    agentStore.setAgentRead(conv.id, seq);
    const pos = agentStore.agentReadSeq(conv.id);
    hub.publish([ownerId], 'read', { conversationId: conv.uid, userId: null, agent: true, seq: pos });
    return { conversationId: conv.uid, agentReadSeq: pos };
  }

  function agentCreateConversation({ userId, title }, bot = null) {
    if (!Number.isInteger(userId) || !liveUser(userId) || liveUser(userId).disabled) throw new AppError(404, 'user_not_found', '没有这个用户');
    if (!botAllowed(bot, userId)) throw bot === null ? assistantForbidden() : new AppError(403, 'assistant_forbidden', `这个用户没有使用${botLabel(bot)}的权限`);
    const conv = cs.createAssistant(userId, checkTitle(title), bot === null ? maxAssistants() : extraBot(bot).maxConversations, botLabel(bot), 'agent', bot);
    publishConv(conv.uid, [userId]);
    return { conversation: agentConvInfo(conv), user: agentUser(userId) };
  }

  // 适配器取文件：只能是 bot 的会话里、交给过它的消息的文件（或它自己传的）。
  function agentFile(fid, bot = null) {
    const f = typeof fid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(fid) ? cs.getFile(fid) : null;
    if (!f) return null;
    const conv = cs.getConvById(f.conv_id);
    try { agentConv(conv?.uid, bot); } catch { return null; }
    if (f.uploader_id === null) return f;
    const msg = f.msg_id !== null ? cs.getMsgById(f.msg_id) : null;
    return msg && toAgent(conv, msg) ? f : null;
  }

  // 一个 bot 的 bot 侧动作（绑定 bot）。通知（notify）只给主助手。
  const agentApis = new Map();
  function agentFor(bot = null) {
    if (bot !== null && !extraBot(bot)) return null;
    const key = bot ?? '';
    if (!agentApis.has(key)) {
      agentApis.set(key, {
        bot,
        me: () => agentMe(bot), updateConversation: (uid, body) => agentUpdateConversation(uid, body, bot), conversation: (uid) => agentConversation(uid, bot),
        user: (id) => agentUserInfo(id, bot), send: (body) => agentSend(body, bot), upload: (cid, file, kind) => agentUpload(cid, file, kind, bot),
        edit: (mid, text, buttons) => agentEdit(mid, text, bot, buttons), remove: (mid) => agentDelete(mid, bot), typing: (body) => agentTyping(body, bot), read: (body) => agentRead(body, bot), activity: (body) => agentActivity(body, bot),
        createConversation: (body) => agentCreateConversation(body, bot), file: (fid) => agentFile(fid, bot), history: (uid, opts) => agentHistory(uid, opts, bot),
        userConversations: (userId, opts) => agentUserConversations(userId, opts, bot),
        notify: (to, card, opts) => { if (bot !== null) throw new AppError(404, 'not_found', '没有这个接口'); return notifySystem(to, card, opts); },
      });
    }
    return agentApis.get(key);
  }

  // ---- 转写队列（0.6.2，05 §23）----
  function readVoice(row) {
    const f = row.file_id !== null ? cs.filesByIds([row.file_id]).get(row.file_id) : null;
    const file = f ? cs.openFile(f) : null;
    if (!file || file.size > MAX_VOICE_BYTES) return null;
    try { return { bytes: readFileSync(file.path), mime: f.mime }; } catch { return null; }
  }
  // 状态变了（完成 / 失败）：给会话成员推 message.update；交给过适配器的用户语音，再给适配器一条 message_transcribed。
  function onSttResult(row) {
    const conv = cs.getConvById(row.conv_id);
    if (!conv) return;
    if (row.sender_type === 'user' && ['done', 'failed', 'skipped'].includes(row.stt_state) && collabActive(row.sender_id, conv)) collab.transcribed?.({ conv, msg: row });
    publishMessage('message.update', conv, row, activeMemberIds(conv.id));
    const ch = chanOf(conv);
    if (ch && row.sender_type === 'user' && !collabInbox(row.sender_id, conv) && toAgent(conv, row) && (row.stt_state === 'done' || row.stt_state === 'failed')) {
      try { agentConv(conv.uid, conv.type === 'notify' ? null : botOfConv(conv)); } catch { return; } // 主人没了使用权限 / 停用：不发
      ch.enqueue('message_transcribed', { conversation: agentConvInfo(conv), from: agentUser(row.sender_id), message: agentMessageInfo(row, conv) });
    }
  }
  // 转写队列不重建：它拿到的是转发到「当前桥」的壳（设置变更后 setBridges 换桥，排队中的语音用新桥转）。
  const sttShim = { get name() { return stt?.name; }, get available() { return Boolean(stt?.available); }, transcribe: (a) => stt.transcribe(a) };
  const transcriber = createTranscriber({ cs, stt: sttShim, readVoice, onResult: onSttResult, now, log, ...sttQueue });
  transcriber.resume(); // 重启续跑：库里 pending 的重新排上

  // ---- 实时定位共享（0.6.5，05 §25）----
  // 「开始共享」的推送：按这个会话普通消息的规则（同一套静音、正在看、推送开关、预览开关），正文是服务端字典的三语文案，不含坐标。
  const pushLiveStarted = (conv, msg, actorId) => schedulePush(conv, msg, { senderId: actorId, textFor: (lang) => pushText(lang, 'liveLocationStarted') });
  const live = liveStore ? createLiveLocation({
    cs, ls: liveStore, hub, store, access, resolveUid, systemMessage, pushStarted: pushLiveStarted, activeMemberIds, now, log,
    timeoutMs: chatConfig.liveLocation?.timeoutMs ?? 300_000, ...liveOpts,
  }) : null;

  // ---- 公开配置（/api/config 的 chat）----
  const publicConfig = () => ({
    enabled: true,
    // 0.6.6：assistant = { enabled（桥没关）, available（现在能用）, name（{en,zh,ja}，没自定义用通用叫法）, avatarUrl, intro（{en,zh,ja}，可空串）, mode }
    assistant: {
      icons: SESSION_ICONS, iconColors: ICON_COLORS,
      enabled: chatConfig.assistant.bridge !== 'off', available: assistantAvailable(), name: assistantNames(chatConfig.assistant.names),
      avatarUrl: config.assistantProfile?.avatarUrl ?? '', intro: config.assistantProfile?.intro ?? { en: '', zh: '', ja: '' }, mode: chatConfig.assistant.bridge,
    },
    transcription: sttOn(), // 0.6.2：语音自动转文字（05 §23）
    maxVoiceSec: MAX_VOICE_SEC,
    maxVoiceBytes: MAX_VOICE_BYTES,
    maxUploadBytes: maxUploadBytes(),
    voiceMimes: [...VOICE_MIMES],
    notifyInbound: Boolean(chatConfig.notifyToken),
    liveLocation: Boolean(live?.enabled()), // 0.6.5：实时定位共享（实例设置 nweb.chatLiveLocation）；地图瓦片见 /api/config 的 chat.liveLocationMap
  });

  return {
    list, get, createDm, createGroup, rename, updateConversation, suggestConversation, addMembers, removeMember, setMute, read, markUnread, hide, batch,
    messages, send, edit, buttonClick, feedTreat, remove, heard, transcribeById, upload, fileFor, typing, search, contacts, unreadCount,
    notifySystem, assistantReply, voiceFileBySignature, publicConfig, resolveUid, access, activityFor,
    createAssistantConv, dmWith, sendToPeer, profile, me, userChanged, configChanged, assistantAllow, setAssistantAllow, assistantAllowed,
    agent: agentFor(null),
    // 多 bot（docs/18b）：某个 bot 的 bot 侧动作（null = 主助手；不认识的 bot → null）。路由按令牌认出 bot 后用它。
    agentFor, projectBot, botAllowed, botOfConv,
    setWorkView: (fn) => { workView = typeof fn === 'function' ? fn : null; },
    setCollab: (hooks) => { collab = hooks ?? null; },
    transcriber,
    // 0.6.6：设置变更后换桥（助手 / 转写 / 合成 / Agent 通道）。字段不给 = 不换。
    setBridges: (b) => {
      if (Object.hasOwn(b, 'channel') && b.channel !== channel) {
        for (const uid of metaRequests.keys()) finishMetaRequest(uid, 'timeout');
        channel = b.channel;
      }
      if (b.assistant) assistant = b.assistant;
      if (b.stt) stt = b.stt;
      if (b.tts) tts = b.tts;
    },
    live,
    mediation, // T-372：中间人模式（pref / setPref / batchFor / confirm / cancel / sweep）
    pendingRequests: () => [...pending.values()].map(({ requestId, state, via }) => ({ requestId, state, via })),
    limiters,
  };
}
