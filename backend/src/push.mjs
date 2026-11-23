// Web Push（VAPID）发送与订阅管理（01-架构.md「推送」）。
//
// 只碰 nweb_push_sub 一张表；用户设置经 settings.mjs 读；用户是否停用、用户名经调用方注入的 lookupUser 查（server.mjs 里接 Memos GetUser）。
//
// 发送入口：notify(userId, kind, event)
//   kind  push-kinds.mjs 登记表里的键（设置键去掉 push. 前缀），也可以是数组：按顺序取第一个该用户开着的（例如 ['posts.mention', 'posts.new']，
//         被 @ 了就只推一条「提到了你」，关了 mention 才退回「新动态」）。
//   event { senderId?, senderName?, text?, chatName?, url, tag?, ts? }
//         url 必须是前端路径（/ 开头、不能以 // 开头，由 app-url.mjs 的 appUrl 生成，例如 /chat/list/~c/<会话id>），tag 用于同一会话的通知合并（例如 chat:<会话id>）。
//   推给设备的 payload 结构固定：{ kind, title, body, url, tag, ts }，title/body 按**接收者**的 lang 从 push-dict.mjs 取词。
// 流程：不推给发送者自己 → 该用户该项开着吗 → 取该用户所有订阅 → 该用户没停用吗 → 逐个发送。
// 失败处理：404/410 立即删订阅；其他错误 fail_count+1，连续 5 次删；成功清零并更新 last_ok_at。
// 并发上限 10，单条 10 秒超时。发推送不阻塞主请求：路由用 background() 丢到后台，出错只记一行不含秘密的日志。
// T-056：sora.candidate 仍走这条可见通知通路；backup.reminder.check 由
// uploadReminderSweep 按原生设备的本地窗口发 background/content-available
// 静默唤醒，不把账号照片或设备网络状态送进服务端。
//
// 秘密：VAPID 私钥只交给发送函数签名；endpoint 和设备密钥不出现在任何响应和日志里。

import { plainText } from './render-html.mjs';
import { redactText } from './work/redact.mjs';
import * as webPush from 'web-push';
import { writeTx } from './db.mjs';
import { PUSH_KINDS, PREVIEW_SETTING } from './push-kinds.mjs';
import { pushText, fill } from './push-dict.mjs';
import { appUrl } from './app-url.mjs';
import { findMentions } from './mentions.mjs';
import { uploadReminderSlot } from './upload-reminder.mjs';
import { createApns, classify } from './apns.mjs';

export const MAX_DEVICES_PER_USER = 20;
export const MAX_FAILS = 5;
export const SEND_TIMEOUT_MS = 10_000;
export const SEND_CONCURRENCY = 10;
export const TEST_LIMIT = 3;
export const TEST_WINDOW_MS = 60_000;
// reaction 推送的去抖：同一个人对同一条动态（或评论），REACTION_WINDOW_MS 内最多推一次（第一次立即推，之后的加 / 换表情不推）。
export const REACTION_WINDOW_MS = 10 * 60_000;
const REACTION_MEMO_MAX = 10_000;
export const COEDIT_WINDOW_MS = 10 * 60_000;
export const COEDIT_MEMO_MAX = 10_000;
export const UPLOAD_REMINDER_KIND = 'backup.reminder.check';
export const SORA_CANDIDATE_KIND = 'sora.candidate';
export const UPLOAD_REMINDER_INTERVAL_MS = 60_000;
export const UPLOAD_REMINDER_COLLAPSE_ID = 'nweb-upload-check';
const MAX_TITLE = 80;
const MAX_BODY = 140;
const MAX_NAME = 64;
const MAX_ENDPOINT = 2048;
const MAX_UA = 512;
const MAX_TIME_ZONE = 128;

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// APNs 的提醒设置是设备能力登记的一部分，而不是用户可随意写入的
// JSON。先在边界一次性校验，内部只使用规范化后的值。
export function parseUploadReminder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PushError('bad_subscription', 400, '上传提醒设置不完整');
  if (typeof value.enabled !== 'boolean' || !Number.isInteger(value.startMinute) || !Number.isInteger(value.endMinute)
    || value.startMinute < 0 || value.startMinute >= value.endMinute || value.endMinute > 1440
    || typeof value.timeZone !== 'string' || !/^[A-Za-z]/.test(value.timeZone) || value.timeZone.length > MAX_TIME_ZONE) {
    throw new PushError('bad_subscription', 400, '上传提醒设置不完整');
  }
  try { new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone }).format(); }
  catch { throw new PushError('bad_subscription', 400, '上传提醒时区无效'); }
  return { enabled: value.enabled, startMinute: value.startMinute, endMinute: value.endMinute, timeZone: value.timeZone };
}

const uploadReminderFromRow = (row) => row?.upload_enabled === null || row?.upload_enabled === undefined ? null : {
  enabled: row.upload_enabled === 1,
  startMinute: row.upload_start_minute,
  endMinute: row.upload_end_minute,
  timeZone: row.upload_time_zone,
};

// 给用户看的错误：code 稳定，message 是中文短句（和 errors.mjs 一致）。
export class PushError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---- 订阅校验（纯函数）----

// 主机名是否在允许表里。`*.x` 只匹配 x 的子域。
export function hostAllowed(hostname, allowHosts) {
  const h = String(hostname).toLowerCase();
  return allowHosts.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

// endpoint 必须是 https、默认端口、不带用户名密码、主机在允许表里。
export function checkEndpoint(endpoint, allowHosts) {
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT) return 'bad_subscription';
  let url;
  try { url = new URL(endpoint); } catch { return 'bad_subscription'; }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return 'push_host_not_allowed';
  if (!hostAllowed(url.hostname, allowHosts)) return 'push_host_not_allowed';
  return null;
}

const b64url = (s, len) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(s) && !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const buf = Buffer.from(s.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'), 'base64url');
  return buf.length === len ? buf : null;
};

// 浏览器 PushSubscription.toJSON() 的形状：{ endpoint, keys: { p256dh, auth } }。
export function parseSubscription(body, allowHosts) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PushError('bad_subscription', 400, '订阅信息不完整');
  const problem = checkEndpoint(body.endpoint, allowHosts);
  if (problem === 'push_host_not_allowed') throw new PushError(problem, 400, '不支持这个推送服务');
  if (problem) throw new PushError(problem, 400, '订阅信息不完整');
  const p256dh = b64url(body.keys?.p256dh, 65);
  const auth = b64url(body.keys?.auth, 16);
  if (!p256dh || p256dh[0] !== 0x04 || !auth) throw new PushError('bad_subscription', 400, '订阅信息不完整');
  return { endpoint: body.endpoint, p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') };
}

// 设备列表里显示的「这是哪台设备」：只要系统和浏览器，不返回原始 UA。认不出来返回 null（前端显示「未知设备」）。
export function uaSummary(ua) {
  const s = String(ua || '');
  const os = /iPad/.test(s) ? 'iPad' : /iPhone|iPod/.test(s) ? 'iPhone' : /Android/.test(s) ? 'Android'
    : /CrOS/.test(s) ? 'ChromeOS' : /Windows/.test(s) ? 'Windows' : /Macintosh|Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : null;
  const br = /Edg(A|iOS)?\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /SamsungBrowser\//.test(s) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(s) ? 'Firefox' : /Chrome\/|CriOS\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : null;
  if (!os && !br) return null;
  return [os, br].filter(Boolean).join(' · ');
}

// ---- 触发规则（纯函数；评论、回应的接口以后做，到时直接调这里）----

// @ 的识别规则在 mentions.mjs（收件箱也用同一条），这里转出去保持原有的导出。
export { findMentions };

// candidates：[{ id, username, disabled }]，即有订阅、可能要推的人（只有有订阅的人才收得到，所以不必列出全部用户）。
// 返回 [{ userId, kinds }]，kinds 交给 notify 按顺序取第一个开着的。
const live = (candidates, ...exclude) => candidates.filter((u) => u && !u.disabled && !exclude.includes(u.id));

// 发了新动态：private 谁也不推；否则 workspace 里其他人推 posts.new，被 @ 的人优先推 posts.mention。
export function planPostPushes({ authorId, visibility, text, candidates }) {
  if (visibility === 'private') return [];
  const mentioned = new Set(findMentions(text));
  return live(candidates, authorId).map((u) => ({
    userId: u.id,
    kinds: mentioned.has(String(u.username).toLowerCase()) ? ['posts.mention', 'posts.new'] : ['posts.new'],
  }));
}

// 发了评论：动态作者推 posts.comment（评论里 @ 了作者则优先 posts.mention）；
// 评论里 @ 的其他人推 posts.mention。不推评论者自己。private 动态只有作者看得到，只考虑作者。
export function planCommentPushes({ postAuthorId, postVisibility, commenterId, text, candidates }) {
  const mentioned = new Set(findMentions(text));
  const isMentioned = (u) => mentioned.has(String(u.username).toLowerCase());
  const out = [];
  for (const u of live(candidates, commenterId)) {
    if (u.id === postAuthorId) out.push({ userId: u.id, kinds: isMentioned(u) ? ['posts.mention', 'posts.comment'] : ['posts.comment'] });
    else if (postVisibility !== 'private' && isMentioned(u)) out.push({ userId: u.id, kinds: ['posts.mention'] });
  }
  return out;
}

// 对动态（或评论）做了回应：只推它的作者，不推自己。
export function planReactionPushes({ postAuthorId, reactorId, candidates }) {
  return live(candidates, reactorId).filter((u) => u.id === postAuthorId).map((u) => ({ userId: u.id, kinds: ['posts.reaction'] }));
}

// 动态在前端的地址（路径模式，/<动态服务的 slug>/latest/~p/<id>）。slugs = config.slugs。
export const postUrl = (id, slugs) => appUrl(slugs, 'posts', `latest/~p/${encodeURIComponent(id)}`);
// 推送 event.url 的规则：站内路径，/ 开头；不能以 // 或 /\ 开头（浏览器会当成别的站点）。
export const APP_PATH_RE = /^\/(?![\/\\])\S{0,500}$/;

// ---- 组装通知内容（纯函数）----

const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const cp = [...s]; return cp.length > n ? `${cp.slice(0, n - 1).join('')}…` : s; };
// 名字里的 { } 去掉，免得被当成占位再代入一次。
const cleanName = (s) => clip(clean(s).replace(/[{}]/g, ''), MAX_NAME);

// services 是 config.services（和 /api/config 同一套解析）：{ chat: { en, zh, ja } | null, ... }
// 测试通知的回执标识（POST /api/push/test 的 testId）：8–64 位 [A-Za-z0-9_-]（够放 crypto.randomUUID() 或 base64url 的随机串）。
export const TEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function buildPayload({ kind, lang, preview, services, event, now = Date.now }) {
  const meta = PUSH_KINDS[kind];
  const svcName = (svc) => services?.[svc]?.[lang] || pushText(lang, 'svc', svc);
  const sender = cleanName(event.senderName) || pushText(lang, 'someone');
  let title;
  let body;
  if (kind === 'test') {
    title = pushText(lang, 'test', 'title');
    body = pushText(lang, 'test', 'hidden');
  } else if (kind === SORA_CANDIDATE_KIND) {
    title = preview ? pushText(lang, meta.dict, 'title') : svcName(meta.svc);
    body = pushText(lang, meta.dict, 'hidden');
  } else if (preview) {
    const chat = cleanName(event.chatName);
    const tpl = kind === 'chat.member' && chat ? pushText(lang, meta.dict, 'titleGroup') : pushText(lang, meta.dict, 'title');
    title = fill(tpl, { sender, chat, 'svc.chat': svcName('chat'), 'svc.posts': svcName('posts') });
    // 正文可能是 Markdown（动态、聊天消息都是）：去掉记号再截断，通知里不出现「## 标题」「**粗**」。
    body = clean(plainText(event.text, { max: MAX_BODY * 2 })) || pushText(lang, 'attachment');
    // 协作文字经过 Markdown 解码后再过滤，实体或转义不能还原出秘密。
    if (kind === 'collab.card') body = redactText(body);
  } else {
    // 不显示预览：标题只是服务名，正文是通用句，最多带发送者的名字；不带内容、群名或其他任何信息。
    title = svcName(meta.svc);
    body = fill(pushText(lang, meta.dict, 'hidden'), { sender });
  }
  return {
    kind,
    title: clip(title, MAX_TITLE),
    body: clip(body, MAX_BODY),
    url: event.url,
    tag: event.tag || kind,
    ts: event.ts ?? now(),
  };
}

// ---- 发送 ----

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// 默认发送函数：web-push 的 sendNotification（会真的连推送服务）。单测注入假的。
export const defaultSend = (subscription, payload, options) => webPush.sendNotification(subscription, payload, options);

// 依赖：
//   db, config（用 config.push、config.services）, settings（createSettings 的实例）
//   settings.readNotifications(userId)（T-056 的 health/sora/upload 与时段；
//       候选通知不再复制一套 push.* 开关）
//   lookupUser(userId, ctx) → Promise<{ username, displayName, disabled } | null>（null = 查不到或查不了，不推）
//       ctx 是触发点原样传进来的调用方上下文（这一轮装配处放的是发送者的 Memos 令牌 { token }），推送模块不看它的内容。
//       这是推送模块对账户数据的唯一依赖；以后账户改成直连库时只换这个函数。
//   send(subscription, payloadText, options)  默认 web-push；options 里有 TTL、urgency、timeout、vapidDetails
//   now()  毫秒时间，测试用来拨钟
//   log(line)  一行 JSON，不含 endpoint、密钥、通知内容
export function createPush({
  db, config, settings, lookupUser = async () => null, send = defaultSend, now = Date.now, log = () => {},
  concurrency = SEND_CONCURRENCY, timeoutMs = SEND_TIMEOUT_MS, apns,
}) {
  // 0.6.6：VAPID 与允许的推送主机是实例设置（运行中可改），每次现读 config.push，不在这里缓存。
  const pcNow = () => config.push || { enabled: false, allowHosts: [] };
  const nativeEnabled = () => Boolean(config.apns?.enabled);
  const isEnabled = () => Boolean(pcNow().enabled || nativeEnabled());
  const native = apns ?? createApns({ config: () => config.apns, now, timeoutMs });
  const vapidNow = () => { const pc = pcNow(); return pc.enabled ? { subject: pc.subject, publicKey: pc.publicKey, privateKey: pc.privateKey } : null; };
  const limit = createLimiter(concurrency);
  const pending = new Set();
  const testHits = new Map(); // userId → [毫秒时间...]
  let uploadReminderEligible = async () => true;
  let uploadReminderTimer = null;
  const sec = () => Math.floor(now() / 1000);

  const disabledError = () => new PushError('push_disabled', 503, '推送功能没有开启');
  const requireEnabled = () => { if (!isEnabled()) throw disabledError(); };

  // ---- 订阅 ----

  function view(row) {
    return {
      id: row.id,
      device: uaSummary(row.ua),
      createdAt: new Date(row.created_at * 1000).toISOString(),
      lastOkAt: row.last_ok_at ? new Date(row.last_ok_at * 1000).toISOString() : null,
    };
  }

  // 同一个 endpoint 换了用户（同一台设备换人登录）→ 改归属。每人最多 MAX_DEVICES_PER_USER 台。
  function subscribe(userId, body, { ua = '' } = {}) {
    if (!pcNow().enabled) throw disabledError();
    const sub = parseSubscription(body, pcNow().allowHosts);
    const uaText = clean(ua).slice(0, MAX_UA);
    const lang = settings.getAll(userId).lang;
    const t = sec();
    const result = writeTx(db, () => {
      const existing = db.prepare('SELECT id, user_id FROM nweb_push_sub WHERE endpoint = ?').get(sub.endpoint);
      if (existing && existing.user_id === userId) {
        db.prepare('UPDATE nweb_push_sub SET p256dh = ?, auth = ?, ua = ?, lang = ?, fail_count = 0 WHERE id = ?')
          .run(sub.p256dh, sub.auth, uaText, lang, existing.id);
        return { id: existing.id, created: false };
      }
      const { n } = db.prepare('SELECT (SELECT count(*) FROM nweb_push_sub WHERE user_id = ?) + (SELECT count(*) FROM nweb_push_apns WHERE user_id = ?) AS n').get(userId, userId);
      if (n >= MAX_DEVICES_PER_USER) {
        throw new PushError('push_device_limit', 409, `最多只能在 ${MAX_DEVICES_PER_USER} 台设备上接收推送，请先在设备列表里删掉不用的`);
      }
      if (existing) {
        db.prepare(`UPDATE nweb_push_sub SET user_id = ?, p256dh = ?, auth = ?, ua = ?, lang = ?, created_at = ?, last_ok_at = NULL, fail_count = 0
                    WHERE id = ?`).run(userId, sub.p256dh, sub.auth, uaText, lang, t, existing.id);
        return { id: existing.id, created: true };
      }
      const r = db.prepare(`INSERT INTO nweb_push_sub (user_id, endpoint, p256dh, auth, ua, lang, created_at, fail_count)
                            VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(userId, sub.endpoint, sub.p256dh, sub.auth, uaText, lang, t);
      return { id: Number(r.lastInsertRowid), created: true };
    });
    const row = db.prepare('SELECT * FROM nweb_push_sub WHERE id = ?').get(result.id);
    return { device: view(row), created: result.created };
  }

  // 只删自己名下的；本来就没有也算成功（幂等）。
  function unsubscribe(userId, endpoint) {
    if (!pcNow().enabled) throw disabledError();
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT) throw new PushError('bad_subscription', 400, '订阅信息不完整');
    const r = writeTx(db, () => db.prepare('DELETE FROM nweb_push_sub WHERE endpoint = ? AND user_id = ?').run(endpoint, userId));
    return { removed: r.changes > 0 };
  }

  function listDevices(userId) {
    return [...db.prepare('SELECT id, ua, created_at, last_ok_at FROM nweb_push_sub WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(userId).map(view),
      ...db.prepare('SELECT * FROM nweb_push_apns WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(userId).map(nativeView)];
  }

  function removeDevice(userId, id) {
    const isNative = typeof id === 'string' && /^apns:[1-9]\d{0,15}$/.test(id);
    const r = writeTx(db, () => {
      const numericId = isNative ? Number(id.slice(5)) : id;
      if (isNative) db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ? AND user_id = ?').run(numericId, userId);
      return db.prepare(`DELETE FROM ${isNative ? 'nweb_push_apns' : 'nweb_push_sub'} WHERE id = ? AND user_id = ?`).run(numericId, userId);
    });
    if (r.changes === 0) throw new PushError('device_not_found', 404, '没有这台设备');
  }

  const nativeView = (row) => ({ id: `apns:${row.id}`, transport: 'apns', device: row.device || null, createdAt: new Date(row.created_at * 1000).toISOString(), lastOkAt: row.last_ok_at ? new Date(row.last_ok_at * 1000).toISOString() : null });
  const validToken = (v) => typeof v === 'string' && v.length >= 2 && v.length <= 512 && /^(?:[0-9a-fA-F]{2})+$/.test(v);
  function subscribeApns(userId, body) {
    if (!nativeEnabled()) throw new PushError('apns_disabled', 503, '原生推送没有开启');
    if (!body || !validToken(body.token) || !['sandbox', 'production'].includes(body.env) || !config.apns.topics.includes(body.topic) || (body.device !== undefined && (typeof body.device !== 'string' || body.device.length > 128))) throw new PushError('bad_subscription', 400, '订阅信息不完整');
    if (body.soraEnabled !== undefined && typeof body.soraEnabled !== 'boolean') throw new PushError('bad_subscription', 400, '订阅信息不完整');
    const uploadProvided = hasOwn(body, 'uploadReminder');
    const uploadReminder = uploadProvided && body.uploadReminder !== null ? parseUploadReminder(body.uploadReminder) : null;
    const token = body.token.toLowerCase();
    const id = writeTx(db, () => {
      // A token/topic can have one sandbox and one production row for the
      // same account.  A new account taking over that token must, however,
      // atomically evict every environment still owned by the old account.
      const owners = db.prepare('SELECT id, user_id FROM nweb_push_apns WHERE token = ? AND topic = ?').all(token, body.topic);
      const existing = db.prepare('SELECT * FROM nweb_push_apns WHERE token = ? AND topic = ? AND env = ?').get(token, body.topic, body.env);
      // Preserve the requested environment's row (and therefore its device
      // id) when changing account ownership; only stale rows from the other
      // environment are removed.
      const foreign = owners.filter((row) => row.user_id !== userId && row.id !== existing?.id);
      for (const row of foreign) {
        db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ?').run(row.id);
        db.prepare('DELETE FROM nweb_push_apns WHERE id = ?').run(row.id);
      }
      if (!existing || existing.user_id !== userId) {
        const { n } = db.prepare('SELECT (SELECT count(*) FROM nweb_push_sub WHERE user_id = ?) + (SELECT count(*) FROM nweb_push_apns WHERE user_id = ?) AS n').get(userId, userId);
        if (n >= MAX_DEVICES_PER_USER) throw new PushError('push_device_limit', 409, '设备数量已达上限');
      }
      const sameOwner = Boolean(existing && existing.user_id === userId);
      const nextSora = body.soraEnabled === undefined ? (sameOwner ? existing.sora_enabled : null) : (body.soraEnabled ? 1 : 0);
      const nextUpload = uploadProvided ? uploadReminder : (sameOwner ? uploadReminderFromRow(existing) : null);
      if (existing) {
        if (!sameOwner) db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ?').run(existing.id);
        db.prepare(`UPDATE nweb_push_apns SET user_id=?, env=?, device=?, lang=?,
          sora_enabled=?, upload_enabled=?, upload_start_minute=?, upload_end_minute=?, upload_time_zone=?,
          created_at=CASE WHEN user_id != ? THEN ? ELSE created_at END,
          last_ok_at=CASE WHEN user_id != ? THEN NULL ELSE last_ok_at END,
          fail_count=0, next_attempt_at=0, revision=revision+1 WHERE id=?`)
          .run(userId, body.env, clean(body.device || '').slice(0, 128), settings.getAll(userId).lang,
            nextSora, nextUpload?.enabled === undefined ? null : (nextUpload.enabled ? 1 : 0), nextUpload?.startMinute ?? null,
            nextUpload?.endMinute ?? null, nextUpload?.timeZone ?? null, userId, sec(), userId, existing.id);
        return { id: existing.id, created: existing.user_id !== userId };
      }
      const r = db.prepare(`INSERT INTO nweb_push_apns
        (user_id, token, env, topic, device, lang, sora_enabled, upload_enabled, upload_start_minute, upload_end_minute, upload_time_zone, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(userId, token, body.env, body.topic, clean(body.device || '').slice(0, 128), settings.getAll(userId).lang,
          nextSora, nextUpload?.enabled === undefined ? null : (nextUpload.enabled ? 1 : 0), nextUpload?.startMinute ?? null,
          nextUpload?.endMinute ?? null, nextUpload?.timeZone ?? null, sec());
      return { id: Number(r.lastInsertRowid), created: true };
    });
    return { device: nativeView(db.prepare('SELECT * FROM nweb_push_apns WHERE id=?').get(id.id)), created: id.created };
  }
  function unsubscribeApns(userId, body) {
    if (!body || !validToken(body.token) || (body.env !== undefined && !['sandbox', 'production'].includes(body.env)) || (body.topic !== undefined && (typeof body.topic !== 'string' || !body.topic || body.topic.length > 255))) throw new PushError('bad_subscription', 400, '订阅信息不完整');
    const r = writeTx(db, () => {
      const rows = db.prepare(`SELECT id FROM nweb_push_apns WHERE user_id=? AND token=? AND (? IS NULL OR env=?) AND (? IS NULL OR topic=?)`)
        .all(userId, body.token.toLowerCase(), body.env ?? null, body.env ?? null, body.topic ?? null, body.topic ?? null);
      for (const row of rows) db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ?').run(row.id);
      return db.prepare('DELETE FROM nweb_push_apns WHERE user_id=? AND token=? AND (? IS NULL OR env=?) AND (? IS NULL OR topic=?)')
        .run(userId, body.token.toLowerCase(), body.env ?? null, body.env ?? null, body.topic ?? null, body.topic ?? null);
    });
    return { removed: r.changes > 0 };
  }

  // ---- 发送 ----

  async function sendOne(sub, text, meta) {
    // 允许表可能在订阅之后被收紧：不在表里的不发，直接删掉。
    if (checkEndpoint(sub.endpoint, pcNow().allowHosts)) {
      writeTx(db, () => db.prepare('DELETE FROM nweb_push_sub WHERE id = ?').run(sub.id));
      return 'removed';
    }
    try {
      await withTimeout(
        Promise.resolve().then(() => send(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          text,
          { TTL: meta.ttl, urgency: meta.urgency, timeout: timeoutMs, vapidDetails: vapidNow() },
        )),
        timeoutMs,
      );
      writeTx(db, () => db.prepare('UPDATE nweb_push_sub SET fail_count = 0, last_ok_at = ? WHERE id = ?').run(sec(), sub.id));
      return 'ok';
    } catch (err) {
      const status = err?.statusCode;
      return writeTx(db, () => {
        if (status === 404 || status === 410) {
          db.prepare('DELETE FROM nweb_push_sub WHERE id = ?').run(sub.id);
          return 'removed';
        }
        db.prepare('UPDATE nweb_push_sub SET fail_count = fail_count + 1 WHERE id = ?').run(sub.id);
        const r = db.prepare('DELETE FROM nweb_push_sub WHERE id = ? AND fail_count >= ?').run(sub.id, MAX_FAILS);
        return r.changes > 0 ? 'removed' : 'failed';
      });
    }
  }

  let apnsConfigInvalid = false;
  const nativeQueues = new Map();
  function sendNative(sub, payload, meta) {
    const previous = nativeQueues.get(sub.id) || Promise.resolve();
    const pending = previous.then(() => sendNativeNow(sub, payload, meta));
    nativeQueues.set(sub.id, pending);
    return pending.finally(() => { if (nativeQueues.get(sub.id) === pending) nativeQueues.delete(sub.id); });
  }

  async function sendNativeNow(queued, payload, meta) {
    // Ownership, refreshed registration and cooldown may change while waiting for a send slot.
    const sub = db.prepare('SELECT * FROM nweb_push_apns WHERE id=? AND user_id=? AND revision=? AND next_attempt_at<=?').get(queued.id, queued.user_id, queued.revision, sec());
    if (!sub || !nativeEnabled() || !config.apns.topics.includes(sub.topic)) return 'skipped';
    let result;
    const opposite = sub.env === 'sandbox' ? 'production' : 'sandbox';
    const hasOppositeRegistration = Boolean(db.prepare('SELECT 1 FROM nweb_push_apns WHERE token=? AND topic=? AND env=? AND id<>?').get(sub.token, sub.topic, opposite, sub.id));
    const message = {
      ...payload,
      ...(meta.silent ? { silent: true, pushType: 'background', collapseId: meta.collapseId ?? UPLOAD_REMINDER_COLLAPSE_ID } : {}),
      ...(hasOppositeRegistration ? { noFallback: true } : {}),
      priority: meta.silent ? 5 : (meta.urgency === 'high' ? 10 : 5),
      expiration: meta.expiration ?? (meta.ttl === undefined ? 0 : sec() + meta.ttl),
    };
    try { result = await native.send({ token: sub.token, env: sub.env, topic: sub.topic }, message); }
    catch { result = { result: 'retry', status: null, reason: 'TransportError' }; }
    if (result.result === 'config' && result.status === 403) apnsConfigInvalid = true;
    // Credentials are restart-only; do not hide one environment's error after another succeeds.
    if (result.result !== 'ok' && result.result !== 'disabled') log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'apns_error', kind: payload.kind, userId: sub.user_id, status: Number.isInteger(result.status) ? result.status : null, reason: classify(result.status, result.reason).reason }));
    const key = [sub.id, sub.user_id, sub.token, sub.topic, sub.env, sub.revision];
    const where = 'id=? AND user_id=? AND token=? AND topic=? AND env=? AND revision=?';
    return writeTx(db, () => {
      if (result.result === 'remove') {
        const removed = db.prepare(`DELETE FROM nweb_push_apns WHERE ${where}`).run(...key).changes;
        if (removed) db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ?').run(sub.id);
        return removed ? 'removed' : 'failed';
      }
      if (result.result === 'ok') {
        const corrected = ['sandbox', 'production'].includes(result.env) ? result.env : sub.env;
        if (corrected !== sub.env && db.prepare('SELECT 1 FROM nweb_push_apns WHERE token=? AND topic=? AND env=? AND id<>?').get(sub.token, sub.topic, corrected, sub.id)) {
          const removed = db.prepare(`DELETE FROM nweb_push_apns WHERE ${where}`).run(...key).changes;
          if (removed) db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE device_id = ?').run(sub.id);
          return removed ? 'removed' : 'failed';
        }
        db.prepare(`UPDATE nweb_push_apns SET env=?, fail_count=0, next_attempt_at=0, last_ok_at=? WHERE ${where}`).run(corrected, sec(), ...key);
        return 'ok';
      }
      if (result.result === 'retry') {
        // Only explicit Apple throttling/server responses count. Never infer an invalid token from outages.
        const appleFailure = result.status === 429 || (result.status >= 500 && result.status < 600);
        const failures = sub.fail_count + (appleFailure ? 1 : 0);
        const delay = !appleFailure ? 60 : result.status >= 500 ? 900 : Math.min(900, 60 * 2 ** Math.min(4, failures - 1));
        db.prepare(`UPDATE nweb_push_apns SET fail_count=?, next_attempt_at=? WHERE ${where}`).run(failures, sec() + delay, ...key);
      }
      return 'failed';
    });
  }

  async function deliver(userId, payload, { nativeFilter = () => true, webAllowed = true, meta: metaOverride = null } = {}) {
    const meta = metaOverride ?? PUSH_KINDS[payload.kind];
    const nativeDevices = nativeEnabled() ? db.prepare('SELECT * FROM nweb_push_apns WHERE user_id=?').all(userId).filter(s => config.apns.topics.includes(s.topic)) : [];
    const nativeSubs = nativeDevices.filter((s) => s.next_attempt_at <= sec() && nativeFilter(s));
    const subs = webAllowed && pcNow().enabled && !(config.pushDeliveryPolicy === 'native_only' && nativeDevices.length) ? db.prepare('SELECT id, endpoint, p256dh, auth FROM nweb_push_sub WHERE user_id = ?').all(userId) : [];
    const text = JSON.stringify(payload);
    const results = await Promise.all([...subs.map((s) => limit(() => sendOne(s, text, meta))), ...nativeSubs.map((s) => limit(() => sendNative(s, payload, meta)))]);
    const count = (x) => results.filter((r) => r === x).length;
    const out = { sent: count('ok'), failed: count('failed'), removed: count('removed') };
    if (subs.length || nativeSubs.length) log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'push', kind: payload.kind, userId, ...out }));
    return out;
  }

  function checkEvent(event) {
    if (!event || typeof event.url !== 'string' || !APP_PATH_RE.test(event.url)) throw new Error('push: event.url 必须是 / 开头的站内前端路径（用 app-url.mjs 的 appUrl 生成）');
    if (event.tag !== undefined && (typeof event.tag !== 'string' || event.tag.length > 128)) throw new Error('push: event.tag 不合法');
  }

  // 返回 { status, kind?, sent?, failed?, removed? }；status：sent | disabled | self | off | no_devices | inactive。
  // opts.ctx：原样交给 lookupUser；opts.user：调用方已经查过的接收者（{ disabled }），不再查第二次。
  async function notify(userId, kindOrKinds, event, opts = {}) {
    const kinds = [kindOrKinds].flat();
    for (const k of kinds) if (!PUSH_KINDS[k] || k === 'test') throw new Error(`push: 没有登记的推送项目 ${k}`);
    if (kinds.length === 1 && kinds[0] === SORA_CANDIDATE_KIND) return notifySora(userId, event, opts);
    checkEvent(event);
    if (!isEnabled()) return { status: 'disabled' };
    if (event.senderId !== undefined && event.senderId === userId) return { status: 'self' };
    const s = settings.getAll(userId);
    const kind = kinds.find((k) => s[PUSH_KINDS[k].setting] !== false);
    if (!kind) return { status: 'off' };
    const { n } = nativeEnabled() ? db.prepare('SELECT (SELECT count(*) FROM nweb_push_sub WHERE user_id = ?) + (SELECT count(*) FROM nweb_push_apns WHERE user_id = ?) AS n').get(userId, userId) : db.prepare('SELECT count(*) AS n FROM nweb_push_sub WHERE user_id = ?').get(userId);
    if (n === 0) return { status: 'no_devices' };
    const user = opts.user !== undefined ? opts.user : await lookupUser(userId, opts.ctx ?? {});
    if (!user || user.disabled) return { status: 'inactive' };
    const payload = buildPayload({ kind, lang: s.lang, preview: s[PREVIEW_SETTING] !== false, services: config.services, event, now });
    return { status: 'sent', kind, ...(await deliver(userId, payload)) };
  }

  // Sora 的开关有两个来源：普通网页和没有设备级选择的旧登记读账号设置；
  // 支持 T-056 桥的原生设备则以该设备 soraEnabled 为准。这样 App 的本机
  // 开关不会被网页同账号的旧设置反向覆盖，同时网页仍能按账号统一关闭。
  async function notifySora(userId, event, opts = {}) {
    checkEvent(event);
    if (!isEnabled()) return { status: 'disabled' };
    if (event.senderId !== undefined && event.senderId === userId) return { status: 'self' };
    const s = settings.getAll(userId);
    const accountEnabled = settings.readNotifications(userId).sora !== false;
    const { n } = nativeEnabled()
      ? db.prepare('SELECT (SELECT count(*) FROM nweb_push_sub WHERE user_id = ?) + (SELECT count(*) FROM nweb_push_apns WHERE user_id = ?) AS n').get(userId, userId)
      : db.prepare('SELECT count(*) AS n FROM nweb_push_sub WHERE user_id = ?').get(userId);
    if (n === 0) return { status: 'no_devices' };
    const user = opts.user !== undefined ? opts.user : await lookupUser(userId, opts.ctx ?? {});
    if (!user || user.disabled) return { status: 'inactive' };
    const payload = buildPayload({ kind: SORA_CANDIDATE_KIND, lang: s.lang, preview: s[PREVIEW_SETTING] !== false, services: config.services, event, now });
    const result = await deliver(userId, payload, {
      webAllowed: accountEnabled,
      nativeFilter: (device) => device.sora_enabled === null || device.sora_enabled === undefined ? accountEnabled : device.sora_enabled === 1,
    });
    if (result.sent === 0 && result.failed === 0 && result.removed === 0 && !accountEnabled) return { status: 'off' };
    return { status: 'sent', kind: SORA_CANDIDATE_KIND, ...result };
  }

  function setUploadReminderEligibility(fn) {
    if (typeof fn !== 'function') throw new TypeError('upload reminder eligibility must be a function');
    uploadReminderEligible = fn;
  }

  async function uploadReminderSweep(at = now()) {
    if (!nativeEnabled()) return { sent: 0, skipped: 0, failed: 0, removed: 0 };
    const current = Number.isFinite(at) ? at : now();
    const rows = db.prepare(`SELECT * FROM nweb_push_apns
      WHERE upload_enabled = 1 AND next_attempt_at <= ? ORDER BY id`).all(Math.floor(current / 1000));
    // Marker rows are only needed for the current and immediately previous
    // days.  They are not a delivery queue: failed/unknown APNs requests are
    // intentionally not replayed in the same slot.
    db.prepare('DELETE FROM nweb_push_apns_upload_slot WHERE sent_at < ?').run(Math.floor(current / 1000) - 3 * 86400);
    const out = { sent: 0, skipped: 0, failed: 0, removed: 0 };
    for (const row of rows) {
      const reminder = uploadReminderFromRow(row);
      const account = settings.readNotifications(row.user_id, { explicitOnly: true });
      if (account.upload === false) { out.skipped++; continue; }
      // A web preference limits wakeups; an unedited web default leaves a custom App window intact.
      reminder.startMinute = Math.max(reminder.startMinute, account.startMinute ?? 0);
      reminder.endMinute = Math.min(reminder.endMinute, account.endMinute ?? 1440);
      const slot = uploadReminderSlot(current, reminder);
      if (!slot) { out.skipped++; continue; }
      const user = await lookupUser(row.user_id, {}).catch(() => null);
      if (!user || user.disabled) { out.skipped++; continue; }
      let eligible = false;
      try { eligible = await uploadReminderEligible(row.user_id, row); } catch { eligible = false; }
      if (!eligible) { out.skipped++; continue; }
      const claimed = writeTx(db, () => db.prepare(`INSERT OR IGNORE INTO nweb_push_apns_upload_slot
        (device_id, user_id, local_date, slot, sent_at) VALUES (?, ?, ?, ?, ?)`)
        .run(row.id, row.user_id, slot.date, slot.slot, Math.floor(current / 1000)).changes);
      if (!claimed) { out.skipped++; continue; }
      const result = await sendNative(row, { kind: UPLOAD_REMINDER_KIND }, {
        silent: true, collapseId: UPLOAD_REMINDER_COLLAPSE_ID, expiration: slot.expiration,
      });
      if (result === 'ok') out.sent++;
      else if (result === 'removed') out.removed++;
      else if (result === 'failed') out.failed++;
      else out.skipped++;
    }
    if (rows.length) log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'push', kind: UPLOAD_REMINDER_KIND, ...out }));
    return out;
  }

  function startUploadReminder({ intervalMs = UPLOAD_REMINDER_INTERVAL_MS } = {}) {
    if (uploadReminderTimer) return;
    const ms = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : UPLOAD_REMINDER_INTERVAL_MS;
    uploadReminderTimer = setInterval(() => background(() => uploadReminderSweep()), ms);
    uploadReminderTimer.unref?.();
    background(() => uploadReminderSweep());
  }

  function stopUploadReminder() {
    if (!uploadReminderTimer) return;
    clearInterval(uploadReminderTimer);
    uploadReminderTimer = null;
  }

  // 有订阅的其他用户（候选接收者），查出用户名和是否停用。
  async function candidates(exceptUserId, ctx) {
    // 隔离账号（示例账号）只和隔离账号互相收推送，家人收不到它的、它收不到家人的。
    const iso = new Set(db.prepare('SELECT user_id FROM nweb_isolated_user').all().map((r) => r.user_id));
    const ids = db.prepare('SELECT user_id FROM nweb_push_sub WHERE user_id != ? UNION SELECT user_id FROM nweb_push_apns WHERE user_id != ?').all(exceptUserId, exceptUserId).map((r) => r.user_id)
      .filter((id) => iso.has(id) === iso.has(exceptUserId));
    const users = await Promise.all(ids.map(async (id) => {
      const u = await lookupUser(id, ctx).catch(() => null);
      return u ? { id, username: u.username, disabled: Boolean(u.disabled) } : null;
    }));
    return users.filter(Boolean);
  }

  // 按计划逐个 notify（计划来自上面的 plan* 纯函数）。
  async function runPlan(plan, event, cands) {
    const byId = new Map(cands.map((u) => [u.id, u]));
    return Promise.all(plan.map((p) => notify(p.userId, p.kinds, event, { user: byId.get(p.userId) ?? null })));
  }

  // 触发点：经 NWeb 的 POST /api/posts 发出了一条动态。post 是 memos.createPost 的返回。
  async function postCreated({ authorId, ctx = {}, post }) {
    if (!isEnabled() || post.visibility === 'private') return [];
    const cands = await candidates(authorId, ctx);
    const plan = planPostPushes({ authorId, visibility: post.visibility, text: post.content, candidates: cands });
    if (plan.length === 0) return [];
    const author = await lookupUser(authorId, ctx).catch(() => null);
    const event = { senderId: authorId, senderName: author?.displayName || author?.username, text: post.content, url: postUrl(post.id, config.slugs), tag: `post:${post.id}` };
    return runPlan(plan, event, cands);
  }

  // 触发点：发了一条评论（POST /api/posts/:id/comments）。post = { id（uid）, authorId, visibility }，comment = { content }。
  async function commentCreated({ commenterId, ctx = {}, post, comment }) {
    if (!isEnabled()) return [];
    const cands = await candidates(commenterId, ctx);
    const plan = planCommentPushes({ postAuthorId: post.authorId, postVisibility: post.visibility, commenterId, text: comment.content, candidates: cands });
    if (plan.length === 0) return [];
    const who = await lookupUser(commenterId, ctx).catch(() => null);
    // 跳转地址（0.5.0）：定位到这条评论（/…/~p/<评论 id>：前端 GET /api/posts/<评论 id> 拿到所属动态和 commentId 并滚到它）；
    // 没给评论 id（旧调用方）时退回所属动态。tag 仍按动态合并。
    const event = { senderId: commenterId, senderName: who?.displayName || who?.username, text: comment.content, url: postUrl(comment.id ?? post.id, config.slugs), tag: `post:${post.id}` };
    return runPlan(plan, event, cands);
  }

  // 有界去重表，进程重启后清空。
  const coeditSeen = new Map();
  async function postCoedited({ editorId, ctx = {}, post, contributors = [], summary = '' }) {
    if (!isEnabled() || !['public', 'workspace'].includes(post?.visibility)) return [];
    const ids = [...new Set([post.authorId, ...contributors])].filter((id) => id != null && id !== editorId);
    const who = await lookupUser(editorId, ctx).catch(() => null);
    const event = {
      senderId: editorId,
      senderName: who?.displayName || who?.username,
      text: summary,
      url: postUrl(post.id, config.slugs),
      tag: `post:${post.id}`,
    };
    const results = [];
    for (const id of ids) {
      const user = await lookupUser(id, ctx).catch(() => null);
      if (!user || user.disabled || !['user', 'admin'].includes(user.role)) continue;
      const key = JSON.stringify([editorId, post.id, id]);
      const t = now();
      const last = coeditSeen.get(key);
      if (last !== undefined && t - last < COEDIT_WINDOW_MS) continue;
      // 在 await 前占位，避免并发事件重复发送。
      coeditSeen.delete(key);
      coeditSeen.set(key, t);
      if (coeditSeen.size > COEDIT_MEMO_MAX) {
        for (const [k, v] of coeditSeen) if (t - v >= COEDIT_WINDOW_MS) coeditSeen.delete(k);
        while (coeditSeen.size > COEDIT_MEMO_MAX) coeditSeen.delete(coeditSeen.keys().next().value);
      }
      const result = await notify(id, 'posts.coedit', event, { user, ctx });
      if (result.status !== 'sent' || !result.sent) coeditSeen.delete(key);
      results.push(result);
    }
    return results;
  }

  // 触发点：对一条动态（或评论）新加了一个回应。memo = { authorId, postId（跳转用：评论时是所属动态的 uid） }。
  // 只推给 memo 的作者（不推自己）。去抖：同一人对同一条 memo，REACTION_WINDOW_MS 内只推第一次
  // （反复点 / 取消 / 换表情都不再推；窗口过了再点才会再推）。去抖表在进程内存里，重启清零。
  // 返回 [] 表示没推（自己、被去抖、推送没开、作者没有设备……）。
  const reactionSeen = new Map(); // `${reactorId}:${memoKey}` → 上次推送的毫秒时间
  async function reactionAdded({ reactorId, ctx = {}, memo, memoKey, text = '' }) {
    if (!isEnabled() || reactorId === memo.authorId) return [];
    const key = `${reactorId}:${memoKey}`;
    const t = now();
    const last = reactionSeen.get(key);
    if (last !== undefined && t - last < REACTION_WINDOW_MS) return [];
    reactionSeen.set(key, t);
    if (reactionSeen.size > REACTION_MEMO_MAX) {
      for (const [k, v] of reactionSeen) if (t - v >= REACTION_WINDOW_MS) reactionSeen.delete(k);
      while (reactionSeen.size > REACTION_MEMO_MAX) reactionSeen.delete(reactionSeen.keys().next().value);
    }
    const author = await lookupUser(memo.authorId, ctx).catch(() => null);
    if (!author) return [];
    const cands = [{ id: memo.authorId, username: author.username, disabled: Boolean(author.disabled) }];
    const plan = planReactionPushes({ postAuthorId: memo.authorId, reactorId, candidates: cands });
    if (plan.length === 0) return [];
    const who = await lookupUser(reactorId, ctx).catch(() => null);
    // 跳转地址：回应的是评论时定位到这条评论（memo.locateId = 评论 id，0.5.0），否则是动态本身。
    const event = { senderId: reactorId, senderName: who?.displayName || who?.username, text, url: postUrl(memo.locateId ?? memo.postId, config.slugs), tag: `post:${memo.postId}` };
    return runPlan(plan, event, cands);
  }

  // 测试通知：给当前用户所有设备发一条；每用户每分钟最多 3 次。不看推送开关。
  // testId（可选，0.4.0）：客户端生成的回执标识，原样放进 payload.testId，前端在 Service Worker 里核对「真的收到了这一条」。
  // 不落库、不进日志。格式由路由校验（TEST_ID_RE）；这里再校验一次，防止别的调用方绕过。
  async function sendTest(userId, { testId } = {}) {
    requireEnabled();
    if (testId !== undefined && !(typeof testId === 'string' && TEST_ID_RE.test(testId))) throw new PushError('bad_request', 400, 'testId 只能是 8–64 位字母、数字、下划线或连字符');
    const t = now();
    const hits = (testHits.get(userId) || []).filter((x) => t - x < TEST_WINDOW_MS);
    if (hits.length >= TEST_LIMIT) {
      testHits.set(userId, hits);
      throw new PushError('rate_limited', 429, '测试通知发得太频繁了，请一分钟后再试');
    }
    hits.push(t);
    testHits.set(userId, hits);
    for (const [k, v] of testHits) if (v.every((x) => t - x >= TEST_WINDOW_MS)) testHits.delete(k);
    const lang = settings.getAll(userId).lang;
    const payload = buildPayload({ kind: 'test', lang, preview: true, services: config.services, event: { url: appUrl(config.slugs, 'settings'), tag: 'test' }, now });
    if (testId !== undefined) payload.testId = testId;
    return deliver(userId, payload);
  }

  // 后台执行，不阻塞主请求。出错只记一行（不带错误内容：里面可能有 endpoint）。
  function background(fn) {
    const p = Promise.resolve().then(fn).catch(() => {
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'push_error' }));
    });
    pending.add(p);
    p.finally(() => pending.delete(p));
    return p;
  }

  // 测试用：等后台的推送都做完。
  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  return {
    get enabled() { return isEnabled(); },
    apnsConfigError: () => apnsConfigInvalid,
    get publicKey() { return pcNow().enabled ? pcNow().publicKey : null; },
    subscribe, unsubscribe, subscribeApns, unsubscribeApns, listDevices, removeDevice, close: () => { stopUploadReminder(); native.close(); },
    notify, notifySora, setUploadReminderEligibility, uploadReminderSweep,
    startUploadReminder, stopUploadReminder,
    postCreated, postCoedited, commentCreated, reactionAdded, sendTest, background, idle,
  };
}
