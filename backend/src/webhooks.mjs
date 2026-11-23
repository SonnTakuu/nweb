// Webhook（第四批，02 规格 F48；0.26.2 的 plugin/webhook 与 server/router/api/v1/memo_service.go dispatchMemoRelatedWebhook）。
//
// 0.26.2 的行为（已核实）：
//   - 用户级，存在 user_setting WEBHOOKS（id / title / url）。memo 创建、修改、删除后，向 **memo 作者自己的** 全部 webhook 异步 POST；
//     评论也是 memo（CreateMemoComment 先调 CreateMemo），所以评论者发评论会触发 **评论者自己的** webhook，动态作者的不会被触发
//     （0.26.2 没有「别人评论了我的动态」这种事件）。置顶、归档走 UpdateMemo，也算 updated。
//   - 请求体：Go encoding/json 序列化的 WebhookRequestPayload {url, activityType, creator, memo}，memo 是 v1 的 Memo 结构
//     （字段名是蛇形的 json tag：create_time 等；Timestamp 是 {"seconds":…}；枚举是数字：state NORMAL=1 ARCHIVED=2，visibility PRIVATE=1 PROTECTED=2 PUBLIC=3）。
//     activityType：memos.memo.created | memos.memo.updated | memos.memo.deleted。
//   - 不签名；只有 Content-Type 一个头；超时 30 秒；不重试；要求 2xx 并且响应 JSON 里 code == 0；
//     地址不能解析到回环 / RFC1918 / 链路本地 / fc00::/7（保存时和连接时都查）。
// NWeb 的做法（与 0.26.2 不同处写在 04 说明文档「第四批」）：
//   - 请求体形状照 0.26.2（旧的接收端不用改），多一个 nweb 字段 {version: 1, comment: bool}；memo 里**不放 reactions 和 relations**
//     （里面有别人的回应、别人的动态摘要——不属于「这个用户自己的内容」）。评论的 parent 只给资源名。
//   - 事件范围：只为该用户自己的 memo 触发（动态的发、改、置顶、归档、删；自己发的评论的发、改、删——可在设置里关掉评论）。
//     别人评论我的动态、别人回应我的动态都**不触发**（同 0.26.2；那些内容属于别人）。管理员删掉某人的动态时，触发的是作者本人的 webhook。
//     标签批量改名不触发（是批处理，不是编辑）。
//   - 可选签名：X-NWeb-Signature: sha256=<hex(HMAC-SHA256(密钥, `${时间戳}.${请求体}`))>；另有 X-NWeb-Event、X-NWeb-Delivery、X-NWeb-Timestamp。
//   - 成功 = 2xx（不再要求响应体 code == 0，响应体读到 64 KiB 就丢，不存）。不跟随重定向（3xx 算失败、不重试）。
//   - 落库的投递队列（重启不丢）；失败重试：超时 / 连不上 / DNS 失败 / 5xx / 408 / 429 重试，间隔 RETRY_DELAYS_MS（指数退避，共 6 次）；
//     4xx、地址被拒（内网、回环、元数据……）不重试。同一个 webhook 的事件按顺序一条条发。全局并发 MAX_CONCURRENT。
//   - 连续 AUTO_DISABLE_AFTER 条投递最终失败 → 自动停用，并往该用户的收件箱写一条系统通知（kind = webhook_disabled）。
//     重新启用时清零。「发送测试」「重发」不计入。
//   - 出站一律经 outbound.mjs 的地址守卫（解析一次、固定地址连接、防重绑定）。默认只许公网；实例设置 nweb.webhookAllowPrivateNetwork
//     打开后允许私网（回环、链路本地 / 元数据仍然不行）。只收 https；NWEB_OUTBOUND_HTTP=on 时也收 http。
//   - 日志一行 {event:'webhook', delivery, webhook, host, status, ms, code}：只有主机名，不记路径、查询串、请求体、响应体。
//   - 签名密钥加密存（secret-box.mjs，aad = webhook:<用户 id>:<webhook id>），只写不回显（生成的那一次除外）。

import { createHmac, randomBytes } from 'node:crypto';
import { AppError } from './errors.mjs';
import { OutboundError } from './outbound.mjs';
import { seal, open as openSecret, SecretUnavailable } from './secret-box.mjs';
import { isoFromSec } from './store/codec.mjs';

export const WEBHOOK_EVENTS = Object.freeze(['memos.memo.created', 'memos.memo.updated', 'memos.memo.deleted']);
export const TEST_EVENT = 'nweb.test';
export const MAX_WEBHOOKS_PER_USER = 10;
export const MAX_WEBHOOK_TITLE = 64;
export const RETRY_DELAYS_MS = Object.freeze([30_000, 120_000, 600_000, 1_800_000, 7_200_000]); // 第 2–6 次之前等多久
export const AUTO_DISABLE_AFTER = 5;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_MAX_RESPONSE = 64 * 1024;
export const MAX_CONCURRENT = 4;
export const KEEP_DELIVERIES = 50;
export const DELIVERY_MAX_AGE_MS = 30 * 86400 * 1000;
const POLL_MS = 5000;

// 地址被拒这类原因不重试（再发也一样）。
const PERMANENT = new Set(['syntax', 'protocol', 'credentials', 'loopback', 'metadata', 'self', 'single_label', 'unspecified', 'multicast', 'private', 'reserved', 'bad_ip']);
const permanentReason = (r) => PERMANENT.has(r) || (r.startsWith('dns_') && r !== 'dns');

const ts = (sec) => (sec ? { seconds: sec } : undefined);
const STATE_NUM = { NORMAL: 1, ARCHIVED: 2 };
const VIS_NUM = { private: 1, workspace: 2, public: 3 };

// 正文的纯文字摘要（0.26.2 的 snippet：goldmark 渲染成纯文字后取 64 字；这里粗略去掉 Markdown 记号）。
export function plainSnippet(content, n = 64) {
  const t = String(content ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1').replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '').replace(/[*_~]{1,3}/g, '').replace(/\s+/g, ' ').trim();
  const cp = [...t];
  return cp.length > n ? cp.slice(0, n).join('') : t;
}

// 0.26.2 形状的 memo（Go encoding/json；omitempty 的零值不写）。post = store.memos.get() 的结果；atts = 这条的附件行。
export function memoPayload(post, { atts = [], parentUid = null, displayWithUpdateTime = false }) {
  const row = post._row;
  const prop = post.property ?? {};
  const property = {};
  if (prop.hasLink) property.has_link = true;
  if (prop.hasTaskList) property.has_task_list = true;
  if (prop.hasCode) property.has_code = true;
  if (prop.hasIncompleteTasks) property.has_incomplete_tasks = true;
  const loc = post._location?.payload;
  const m = {
    name: `memos/${post.id}`,
    state: STATE_NUM[row.row_status] ?? 1,
    creator: `users/${row.creator_id}`,
    create_time: ts(row.created_ts),
    update_time: ts(row.updated_ts),
    display_time: ts(displayWithUpdateTime ? row.updated_ts : row.created_ts),
    ...(post.content ? { content: post.content } : {}),
    visibility: VIS_NUM[post.visibility] ?? 1,
    ...(post.tags?.length ? { tags: post.tags } : {}),
    ...(post.pinned ? { pinned: true } : {}),
    ...(atts.length ? {
      attachments: atts.map((a) => ({
        name: `attachments/${a.uid}`, create_time: ts(a.created_ts), filename: a.filename,
        ...(a.storage_type === 'EXTERNAL' ? { external_link: a.reference } : {}), type: a.type, ...(a.size ? { size: a.size } : {}), memo: `memos/${post.id}`,
      })),
    } : {}),
    property,
    ...(parentUid ? { parent: `memos/${parentUid}` } : {}),
    ...(post.content ? { snippet: plainSnippet(post.content) } : {}),
    ...(loc ? { location: { ...(loc.placeholder ? { placeholder: loc.placeholder } : {}), ...(loc.latitude ? { latitude: loc.latitude } : {}), ...(loc.longitude ? { longitude: loc.longitude } : {}) } } : {}),
  };
  return m;
}

// 显示用的地址：只给协议、主机、端口；有路径或查询串时写成 /…（路径里也常有令牌，例如聊天软件的 webhook 地址）。
export function maskUrl(text) {
  try {
    const u = new URL(text);
    const rest = (u.pathname && u.pathname !== '/') || u.search ? '/…' : '/';
    return { url: `${u.protocol}//${u.host}${rest}`, host: u.hostname };
  } catch { return { url: null, host: null }; }
}

export function signBody(secret, timestamp, body) {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export function createWebhookService({ store, config, outbound, log = () => {}, now = () => Date.now(), version = '0', autoStart = true }) {
  const key = config.secretKey;
  const aadOf = (userId, id) => `webhook:${userId}:${id}`;
  let active = 0;
  let running = null;
  let timer = null;
  let lastPrune = 0;
  const sec = () => Math.floor(now() / 1000);
  const allowPrivate = () => store.nwebInstance.get().webhookAllowPrivateNetwork;

  const bad = (m) => new AppError(400, 'bad_webhook', m);
  const nf = () => new AppError(404, 'not_found', '没有这个 webhook');

  async function checkUrl(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2048) throw bad('请填写 webhook 地址（最长 2048 个字符）');
    try {
      await outbound.check(text.trim(), { allowPrivate: allowPrivate() });
    } catch (err) {
      if (!(err instanceof OutboundError)) throw err;
      const hint = err.reason === 'protocol' ? (outbound.allowHttp ? '只收 http 或 https 地址' : '只收 https 地址')
        : err.reason === 'dns' ? '这个地址的域名解析不出来'
          : /private|single_label/.test(err.reason) ? '这个地址在内网；要用内网地址请管理员打开「允许 Webhook 指向内网地址」'
            : '这个地址不允许（回环、元数据服务、本站自己等）';
      throw new AppError(400, 'webhook_url_blocked', hint, undefined, { reason: err.reason });
    }
    return text.trim();
  }

  function checkEvents(v) {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length === 0 || v.some((e) => !WEBHOOK_EVENTS.includes(e))) throw bad(`事件只能从 ${WEBHOOK_EVENTS.join('、')} 里选，至少一个`);
    const set = new Set(v);
    // 全选时存空数组（= 0.26.2 的行为，以后新增的事件也会收到）
    return set.size === WEBHOOK_EVENTS.length ? [] : WEBHOOK_EVENTS.filter((e) => set.has(e));
  }
  function checkTitle(v) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t || [...t].length > MAX_WEBHOOK_TITLE || /[\u0000-\u001f\u007f]/.test(t)) throw bad(`名称不能是空的，最多 ${MAX_WEBHOOK_TITLE} 个字`);
    return t;
  }
  // secret：'generate' = 生成一个（只在这次响应里给）；字符串（16–256 个可见字符）= 用它；null = 不签名。
  function checkSecret(v) {
    if (v === undefined) return undefined;
    if (v === null) return { value: '' };
    if (v === 'generate') return { value: `whsec_${randomBytes(32).toString('base64url')}`, generated: true };
    if (typeof v !== 'string' || v.length < 16 || v.length > 256 || /[\s\u0000-\u001f\u007f]/.test(v)) throw bad('签名密钥要是 16–256 个不含空白的字符，或者写 "generate" 让服务器生成');
    return { value: v };
  }

  function view(userId, w) {
    const last = store.webhooks.lastOf(userId, w.id);
    return {
      id: w.id, title: w.title, ...maskUrl(w.url),
      events: w.nwebEvents.length ? [...w.nwebEvents] : [...WEBHOOK_EVENTS], includeComments: !w.nwebExcludeComments,
      enabled: !w.nwebDisabled, disabledReason: w.nwebDisabled ? (w.nwebDisabledReason || 'manual') : null,
      hasSecret: Boolean(w.nwebSecret), failStreak: w.nwebFailStreak || 0,
      createdAt: w.nwebCreatedAt ? isoFromSec(w.nwebCreatedAt) : null, updatedAt: w.nwebUpdatedAt ? isoFromSec(w.nwebUpdatedAt) : null,
      lastDelivery: last ? deliveryView(last) : null,
    };
  }
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  function deliveryView(d) {
    return {
      id: d.id, event: d.event, memoId: d.memo_uid ?? null, state: d.state, attempts: d.attempts, manual: d.manual === 1,
      nextAt: d.state === 'pending' ? iso(d.next_at) : null, lastStatus: d.last_status ?? null, lastMs: d.last_ms ?? null,
      lastError: d.last_error ?? null, lastAttemptAt: iso(d.last_attempt_at), createdAt: iso(d.created_at),
      canResend: d.has_payload === undefined ? Boolean(d.payload) : d.has_payload === 1,
    };
  }

  // ---- 管理接口 ----

  const list = (userId) => store.webhooks.list(userId).map((w) => view(userId, w));

  async function create(userId, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('请提交 webhook 的名称和地址');
    const unknown = Object.keys(body).find((k) => !['title', 'url', 'events', 'includeComments', 'secret'].includes(k));
    if (unknown) throw bad(`不认识的字段「${String(unknown).slice(0, 40)}」`);
    const title = checkTitle(body.title);
    const events = checkEvents(body.events) ?? [];
    if (body.includeComments !== undefined && typeof body.includeComments !== 'boolean') throw bad('includeComments 只能是 true 或 false');
    const secret = checkSecret(body.secret);
    const url = await checkUrl(body.url);
    const t = sec();
    const w = store.webhooks.add(userId, {
      title, url, nwebEvents: events, nwebExcludeComments: body.includeComments === false, nwebDisabled: false, nwebDisabledReason: '', nwebFailStreak: 0,
      nwebCreatedAt: t, nwebUpdatedAt: t, nwebSecret: '',
    }, { max: MAX_WEBHOOKS_PER_USER, limitError: () => new AppError(409, 'webhook_limit', `每人最多 ${MAX_WEBHOOKS_PER_USER} 个 webhook`) });
    let saved = w;
    if (secret?.value) saved = store.webhooks.update(userId, w.id, (x) => ({ ...x, nwebSecret: seal(key, secret.value, aadOf(userId, w.id)) }));
    return { webhook: view(userId, saved), ...(secret?.generated ? { secret: secret.value } : {}) };
  }

  async function update(userId, id, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) throw bad('请提交要修改的内容');
    const unknown = Object.keys(body).find((k) => !['title', 'url', 'events', 'includeComments', 'secret', 'enabled'].includes(k));
    if (unknown) throw bad(`不认识的字段「${String(unknown).slice(0, 40)}」`);
    if (!store.webhooks.get(userId, id)) throw nf();
    const title = body.title !== undefined ? checkTitle(body.title) : undefined;
    const events = checkEvents(body.events);
    if (body.includeComments !== undefined && typeof body.includeComments !== 'boolean') throw bad('includeComments 只能是 true 或 false');
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw bad('enabled 只能是 true 或 false');
    const secret = checkSecret(body.secret);
    const url = body.url !== undefined ? await checkUrl(body.url) : undefined;
    const saved = store.webhooks.update(userId, id, (w) => ({
      ...w,
      ...(title !== undefined ? { title } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(events !== undefined ? { nwebEvents: events } : {}),
      ...(body.includeComments !== undefined ? { nwebExcludeComments: !body.includeComments } : {}),
      ...(body.enabled === true ? { nwebDisabled: false, nwebDisabledReason: '', nwebFailStreak: 0 } : {}),
      ...(body.enabled === false ? { nwebDisabled: true, nwebDisabledReason: 'manual' } : {}),
      ...(secret !== undefined ? { nwebSecret: secret.value ? seal(key, secret.value, aadOf(userId, id)) : '' } : {}),
      nwebUpdatedAt: sec(),
    }));
    if (!saved) throw nf();
    return { webhook: view(userId, saved), ...(secret?.generated ? { secret: secret.value } : {}) };
  }

  function remove(userId, id) {
    if (!store.webhooks.remove(userId, id)) throw nf();
  }

  function deliveries(userId, id) {
    if (!store.webhooks.get(userId, id)) throw nf();
    return store.webhooks.recent(userId, id, KEEP_DELIVERIES).map(deliveryView);
  }

  // 发送测试：不排队，当场发一次（不重试、不计入连续失败），返回这次的记录。停用着的也能测。
  async function test(userId, id) {
    const w = store.webhooks.get(userId, id);
    if (!w) throw nf();
    const body = JSON.stringify({ url: w.url, activityType: TEST_EVENT, creator: `users/${userId}`, memo: null, nweb: { version: 1, test: true } });
    const did = store.webhooks.enqueue({ userId, webhookId: id, event: TEST_EVENT, payload: body, manual: true, at: now() });
    await attempt(store.webhooks.getDelivery(did));
    return deliveryView(store.webhooks.getDelivery(did));
  }

  // 重发某一次投递（新建一条 manual 投递，当场发一次）。
  async function resend(userId, id, did) {
    const w = store.webhooks.get(userId, id);
    const d = typeof did === 'string' && did.length <= 64 ? store.webhooks.getDelivery(did) : null;
    if (!w || !d || d.user_id !== userId || d.webhook_id !== id) throw new AppError(404, 'not_found', '没有这次投递');
    if (!d.payload) throw new AppError(409, 'delivery_gone', '这次投递的内容已经清掉了（对应的动态已删除，或者记录太旧），不能重发');
    if (d.state === 'pending') throw new AppError(409, 'delivery_pending', '这次投递还在排队，不用重发');
    const nid = store.webhooks.enqueue({ userId, webhookId: id, event: d.event, memoUid: d.memo_uid, payload: d.payload, manual: true, at: now() });
    await attempt(store.webhooks.getDelivery(nid));
    return deliveryView(store.webhooks.getDelivery(nid));
  }

  // ---- 触发（store/memos.mjs 的 hooks.changed 调这里；在请求的写事务提交之后）----
  // change = { event: 'created'|'updated'|'deleted', post（store.memos.get 的结果；删除时是删之前的快照）, parentUid（评论时）}
  function onMemoChange({ event, post, parentUid = null }) {
    try {
      const ownerId = post?._row?.creator_id;
      if (!ownerId) return;
      const owner = store.users.getById(ownerId);
      if (!owner || owner.disabled) return;
      const activityType = `memos.memo.${event}`;
      const hooks = store.webhooks.list(ownerId).filter((w) => !w.nwebDisabled
        && (w.nwebEvents.length === 0 || w.nwebEvents.includes(activityType)) && !(parentUid && w.nwebExcludeComments));
      if (hooks.length === 0) return;
      const atts = store.attachments.forMemos([post._row.id]).get(post._row.id) ?? [];
      const memo = memoPayload(post, { atts, parentUid, displayWithUpdateTime: store.instance.memoRelated().displayWithUpdateTime });
      const at = now();
      store.webhooks.enqueueMany(hooks.map((w) => ({
        userId: ownerId, webhookId: w.id, event: activityType, memoUid: post.id, at,
        payload: JSON.stringify({ url: w.url, activityType, creator: `users/${ownerId}`, memo, nweb: { version: 1, comment: Boolean(parentUid) } }),
      })));
      if (event === 'deleted') store.webhooks.forgetMemo(post.id);
      kick();
    } catch (err) {
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'webhook_enqueue_failed', code: err?.code ?? 'internal' }));
    }
  }

  // ---- 投递 ----

  async function attempt(d) {
    const at = now();
    // 投递结束时：删除事件、或者那条 memo 已经不在了（排队期间被删）→ 清掉正文（之后不能重发）。
    const gone = () => d.event === 'memos.memo.deleted' || (d.memo_uid && !store.memos.getRow(d.memo_uid));
    const finalOf = (state, extra) => store.webhooks.record(d.id, { state, at, ...extra, clearPayload: state !== 'pending' && Boolean(gone()) });
    const w = store.webhooks.get(d.user_id, d.webhook_id);
    const owner = store.users.getById(d.user_id);
    if (!w) return store.webhooks.cancel(d.id, 'webhook_deleted');
    if (!owner || owner.disabled) return store.webhooks.cancel(d.id, 'user_disabled');
    if (w.nwebDisabled && !d.manual) return store.webhooks.cancel(d.id, 'webhook_disabled');
    let secret = '';
    try { secret = openSecret(key, w.nwebSecret, aadOf(d.user_id, w.id)); } catch (err) {
      if (!(err instanceof SecretUnavailable)) throw err;
      return finish(d, w, { ok: false, retry: false, error: 'secret_unavailable', status: null, ms: 0 }, finalOf);
    }
    const stamp = String(sec());
    const headers = {
      'content-type': 'application/json', 'user-agent': `NWeb-Webhook/${version}`,
      'x-nweb-event': d.event, 'x-nweb-delivery': d.id, 'x-nweb-timestamp': stamp,
      ...(secret ? { 'x-nweb-signature': signBody(secret, stamp, d.payload) } : {}),
    };
    let result;
    try {
      const res = await outbound.request(w.url, { method: 'POST', headers, body: d.payload, allowPrivate: allowPrivate(), timeoutMs: WEBHOOK_TIMEOUT_MS, maxBytes: WEBHOOK_MAX_RESPONSE });
      const ok = res.status >= 200 && res.status < 300;
      const retry = !ok && (res.status >= 500 || res.status === 408 || res.status === 429);
      result = { ok, retry, status: res.status, ms: res.ms, error: ok ? null : res.status >= 300 && res.status < 400 ? 'redirect' : `status_${res.status}` };
    } catch (err) {
      if (!(err instanceof OutboundError)) throw err;
      // 响应体太大但状态码是 2xx：对方收到了，算成功（响应体本来就不要）。
      if (err.reason === 'too_large' && err.status >= 200 && err.status < 300) result = { ok: true, retry: false, status: err.status, ms: now() - at, error: null };
      else result = { ok: false, retry: !permanentReason(err.reason), status: err.status ?? null, ms: now() - at, error: err.reason };
    }
    return finish(d, w, result, finalOf);
  }

  function finish(d, w, r, finalOf) {
    const manual = d.manual === 1;
    const attemptsSoFar = d.attempts + 1;
    let state;
    let nextAt = null;
    if (r.ok) state = 'success';
    else if (!manual && r.retry && attemptsSoFar <= RETRY_DELAYS_MS.length) { state = 'pending'; nextAt = now() + RETRY_DELAYS_MS[attemptsSoFar - 1]; }
    else state = 'failed';
    finalOf(state, { nextAt, status: r.status, ms: r.ms, error: r.error });
    log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'webhook', delivery: d.id, webhook: d.webhook_id, host: maskUrl(w.url).host, status: r.status, ms: r.ms, code: r.ok ? 'ok' : r.error, state }));
    if (manual || state === 'pending') return;
    // 连续失败计数（只算排队投递的最终结果）。
    let disabledNow = false;
    store.webhooks.update(d.user_id, w.id, (x) => {
      if (state === 'success') return x.nwebFailStreak ? { ...x, nwebFailStreak: 0 } : x;
      const streak = (x.nwebFailStreak || 0) + 1;
      if (streak >= AUTO_DISABLE_AFTER && !x.nwebDisabled) {
        disabledNow = true;
        return { ...x, nwebFailStreak: streak, nwebDisabled: true, nwebDisabledReason: 'auto_failures', nwebUpdatedAt: sec() };
      }
      return { ...x, nwebFailStreak: streak };
    });
    if (disabledNow) {
      try { store.inbox.insertSystem({ receiverId: d.user_id, kind: 'webhook_disabled', ref: w.id, title: w.title }); } catch {}
    }
  }

  // 处理到期的投递，直到没有为止（或达到单轮上限）。同一时间只跑一轮。
  function runOnce() {
    if (running) return running;
    // 注意：IIFE 里没有 await 时会同步跑完，finally 早于这里的赋值——所以先 await 一下再干活。
    running = (async () => {
      await null;
      try {
        for (let round = 0; round < 50; round++) {
          const batch = store.webhooks.due(now(), MAX_CONCURRENT - active);
          if (batch.length === 0) break;
          const lockMs = WEBHOOK_TIMEOUT_MS + 30_000;
          const mine = batch.filter((d) => store.webhooks.lock(d.id, now() + lockMs, now()));
          if (mine.length === 0) break;
          active += mine.length;
          await Promise.all(mine.map((d) => attempt(d).catch(() => store.webhooks.record(d.id, { state: 'failed', at: now(), error: 'internal' })).finally(() => { active--; })));
        }
        if (now() - lastPrune > 3600_000) {
          lastPrune = now();
          store.webhooks.prune({ keep: KEEP_DELIVERIES, maxAgeMs: DELIVERY_MAX_AGE_MS, nowMs: now() });
        }
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function kick() {
    if (!autoStart) return;
    setImmediate(() => { runOnce(); });
  }

  function start() {
    if (!autoStart || timer) return;
    timer = setInterval(() => { runOnce(); }, POLL_MS);
    timer.unref?.();
    kick(); // 启动时把上次没发完的捡起来（重启不丢）
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { list, create, update, remove, deliveries, test, resend, onMemoChange, runOnce, start, stop, checkUrl };
}
