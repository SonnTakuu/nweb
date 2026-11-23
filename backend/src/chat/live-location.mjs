// 实时定位共享（0.6.5，05-聊天.md §25）：某个成员在某个会话（单聊 / 群聊）里的一次共享。SQL 在 store/chat-live.mjs。
// 没有时长（产品决定：网页 / PWA 关了以后几乎拿不到后台定位）：点开即开始；前端在前台时定期上报位置或心跳，
// 超过 timeoutMs（NWEB_CHAT_LIVE_TIMEOUT_SEC，默认 300 秒）没收到就由服务端结束并清除；60 秒没收到在返回对象里标 stale。
//
// 隐私（硬要求）：
// - 每条共享只存最新一个位置（覆盖，不追加），不存轨迹；结束时整行删除。会话里只留不含坐标的系统消息（live_location_started / _ended）。
// - 坐标不进日志、推送、会话摘要、搜索（系统消息本来就不进全文索引，卡片里也没有坐标）、SSE 续传缓冲（share.* 事件一律 durable:false）、
//   Agent 通道（只允许单聊 / 群聊，bot 根本碰不到这两种会话）。
// - 只有会话的活跃成员能开、能看（access() 的规则：非成员、访客、管理员看别人的会话一律 404）；位置只有共享者本人能报。
// - 不允许「只看不共享」（产品决定，硬约束）：只有自己在这个会话里有进行中的共享的成员才拿得到别人的坐标——
//   列表接口对没在共享的成员只给名单和人数（location 一律 null，locked: true）；share.update（带坐标）只发给正在共享的成员；
//   share.start / share.end（不含坐标）发给全体成员。自己的共享一结束，就不再收到别人的位置。
// - 实例开关 nweb 组 chatLiveLocation（默认开）：关掉后接口 404，进行中的全部结束（reason = turned_off）。
//
// 依赖（service.mjs 里装配）：cs（聊天 store）、ls（本功能的 store）、hub、store（users / nwebInstance）、access、systemMessage、
// pushStarted（按普通消息的推送规则推「某某开始共享实时位置」）、activeMemberIds、now、log。

import { AppError } from '../errors.mjs';

export const LIVE_TIMEOUT_MS_DEFAULT = 300_000; // 心跳超时：5 分钟没有位置或心跳就结束（NWEB_CHAT_LIVE_TIMEOUT_SEC）
export const LIVE_REPORT_MIN_MS = 3000; // 同一共享最快每 3 秒收一次（位置或心跳）
export const LIVE_PUBLISH_MIN_MS = 3000; // share.update 对同一共享的下发最快每 3 秒一条（合并）
export const LIVE_STALE_MS = 60_000; // 超过 60 秒没收到位置或心跳 = stale（不结束；前端显示「已暂停更新 / 上次更新于…」）
export const LIVE_SWEEP_MS = 15_000; // 进程内扫描超时的间隔
export const LIVE_REASONS = Object.freeze(['stopped', 'timeout', 'left', 'removed', 'disabled', 'hidden', 'turned_off']);
const LOCATION_KEYS = ['latitude', 'longitude', 'accuracy', 'heading', 'speed'];

const bad = (code, message) => new AppError(400, code, message);
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());
const num = (v) => typeof v === 'number' && Number.isFinite(v);

// 位置校验：{latitude, longitude, accuracy, heading?, speed?}；不合格 400 bad_location。精度原样保存，不做模糊。
export function checkLocation(raw) {
  const no = () => bad('bad_location', '位置不对：要有 latitude（-90–90）、longitude（-180–180）、accuracy（0–100000 米），heading（0–360）与 speed（0–1000 米每秒）可选');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw no();
  if (Object.keys(raw).some((k) => !LOCATION_KEYS.includes(k))) throw no();
  const { latitude, longitude, accuracy, heading = null, speed = null } = raw;
  if (!num(latitude) || latitude < -90 || latitude > 90) throw no();
  if (!num(longitude) || longitude < -180 || longitude > 180) throw no();
  if (!num(accuracy) || accuracy < 0 || accuracy > 100_000) throw no();
  if (heading !== null && (!num(heading) || heading < 0 || heading > 360)) throw no();
  if (speed !== null && (!num(speed) || speed < 0 || speed > 1000)) throw no();
  return { lat: latitude, lng: longitude, accuracy, heading, speed };
}

export function createLiveLocation({ cs, ls, hub, store, access, resolveUid = (_u, uid) => uid, systemMessage, pushStarted, activeMemberIds, now = Date.now, log = () => {}, sweepMs = LIVE_SWEEP_MS, timeoutMs = LIVE_TIMEOUT_MS_DEFAULT }) {
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...extra })); // 只记 id、时长、原因，不记坐标
  const enabled = () => store.nwebInstance.get().chatLiveLocation !== false;
  const lastPub = new Map(); // share id → 上次下发 share.update 的时间
  const pendingPub = new Map(); // share id → 合并下发的定时器

  function requireOn() {
    if (!enabled()) throw new AppError(404, 'not_found', '没有这个接口');
  }
  // 会话：本人是活跃成员（否则 404）；只支持单聊 / 群聊（通知、助手会话里没有别人可以看）。
  function convFor(userId, uid) {
    requireOn();
    const { conv, me } = access(userId, resolveUid(userId, uid));
    if (conv.type !== 'dm' && conv.type !== 'group') throw bad('live_location_unsupported', '只有单聊和群聊能共享实时位置');
    return { conv, me };
  }

  const alive = (row, t = now()) => row.seen_ms > t - timeoutMs;
  // share 对象：updatedAt = 最近一次收到位置或心跳；location.at = 这个位置是什么时候收到的（心跳不改它）。
  // withLocation = false：坐标一律不给（给没在共享的成员看的名单、share.start）。
  function view(row, viewerId, conv, t = now(), withLocation = true) {
    const u = store.users.getById(row.user_id);
    return {
      id: row.uid,
      conversationId: conv.uid,
      user: { id: row.user_id, username: u?.username ?? null, displayName: u?.displayName ?? null, avatarUrl: u?.avatarUrl ?? '' },
      mine: row.user_id === viewerId,
      startedAt: iso(row.started_ms),
      updatedAt: iso(row.seen_ms),
      stale: t - row.seen_ms > LIVE_STALE_MS,
      location: row.lat === null || !withLocation ? null : { latitude: row.lat, longitude: row.lng, accuracy: row.accuracy, heading: row.heading, speed: row.speed, at: iso(row.located_ms) },
    };
  }
  // 这个会话里正在共享（没超时、仍是活跃成员）的人：只有他们能看到别人的坐标。
  function sharingIds(convId, t = now()) {
    const active = new Set(activeMemberIds(convId));
    return new Set(ls.forConv(convId).filter((r) => alive(r, t) && active.has(r.user_id)).map((r) => r.user_id));
  }
  const canSee = (convId, userId) => sharingIds(convId).has(userId);
  // 瞬时事件（durable:false）：不进续传缓冲（坐标不在内存里多留），重连后前端重新拉列表。
  // share.start：发给全体活跃成员，不含坐标。share.update：带坐标，只发给正在共享的成员（含共享者自己的其他标签页）。
  function publish(type, conv, row) {
    if (type === 'share.update') {
      for (const u of sharingIds(conv.id)) hub.publish([u], type, { conversationId: conv.uid, share: view(row, u, conv) }, { durable: false });
      return;
    }
    for (const u of activeMemberIds(conv.id)) hub.publish([u], type, { conversationId: conv.uid, share: view(row, u, conv, now(), false) }, { durable: false });
  }
  function publishUpdate(conv, row) {
    const t = now();
    const since = t - (lastPub.get(row.id) ?? 0);
    if (since >= LIVE_PUBLISH_MIN_MS && !pendingPub.has(row.id)) {
      lastPub.set(row.id, t);
      publish('share.update', conv, row);
      return;
    }
    if (pendingPub.has(row.id)) return; // 已经排着一条：到时取最新的发
    const timer = setTimeout(() => {
      pendingPub.delete(row.id);
      const fresh = ls.byId(row.id);
      const c = fresh ? cs.getConvById(fresh.conv_id) : null;
      if (!fresh || !c) return;
      lastPub.set(row.id, now());
      publish('share.update', c, fresh);
    }, Math.max(0, LIVE_PUBLISH_MIN_MS - since));
    timer.unref?.();
    pendingPub.set(row.id, timer);
  }

  // 结束一条共享：删行（坐标随之没了）→ 系统消息（不含坐标）→ share.end。
  function endRow(row, reason) {
    const gone = ls.end(row.id);
    if (!gone) return false;
    clearTimeout(pendingPub.get(row.id));
    pendingPub.delete(row.id);
    lastPub.delete(row.id);
    const conv = cs.getConvById(row.conv_id);
    if (!conv) return true;
    systemMessage(conv, 'live_location_ended', { actorId: row.user_id, reason });
    const ids = [...new Set([...activeMemberIds(conv.id), row.user_id])];
    for (const u of ids) hub.publish([u], 'share.end', { conversationId: conv.uid, shareId: row.uid, userId: row.user_id, reason }, { durable: false });
    logLine('chat_live_end', { conversationId: conv.uid, shareId: row.uid, reason });
    return true;
  }

  // 列表：自己在共享 → 全部人的最新位置（locked:false）；没在共享 → 只有名单和人数，location 一律 null（locked:true）。
  function list(userId, uid) {
    const { conv } = convFor(userId, uid);
    sweep();
    const t = now();
    const rows = ls.forConv(conv.id).filter((r) => alive(r, t));
    const locked = !rows.some((r) => r.user_id === userId);
    return { items: rows.map((r) => view(r, userId, conv, t, !locked)), count: rows.length, sharing: !locked, locked };
  }

  // 开始：点开即开始，不带时长。body = {} 或 {location}。已经在共享 → 200 回原来那条（当一次心跳 / 位置上报）。
  function start(userId, uid, body) {
    const { conv } = convFor(userId, uid);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'location')) throw bad('bad_request', '只能给 location（可选）');
    const loc = body.location === undefined || body.location === null ? null : checkLocation(body.location);
    sweep();
    const { row, created } = ls.start(conv.id, userId);
    let cur = row;
    if (loc) cur = ls.setLocation(row.id, loc) ?? row;
    if (created) {
      const { msg } = systemMessage(conv, 'live_location_started', { actorId: userId });
      pushStarted(cs.getConvById(conv.id), msg, userId);
      publish('share.start', conv, cur);
      if (loc) publishUpdate(conv, cur); // 带了初始位置：正在共享的人马上能看到
      logLine('chat_live_start', { conversationId: conv.uid, shareId: cur.uid });
    } else {
      publishUpdate(conv, cur);
    }
    return { share: view(cur, userId, conv), created };
  }

  // 上报：body = 位置 {latitude, longitude, accuracy, heading?, speed?}，或 {}（心跳：「我还在」，位置没变 / 拿不到新位置时也发）。
  function report(userId, uid, body) {
    const { conv } = convFor(userId, uid);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('bad_location', '请求格式不对');
    const loc = Object.keys(body).length === 0 ? null : checkLocation(body);
    let row = ls.get(conv.id, userId);
    if (row && !alive(row)) { endRow(row, 'timeout'); row = null; }
    if (!row) throw new AppError(404, 'not_sharing', '你没有在这个会话里共享位置（或已经超时结束）');
    const since = now() - row.seen_ms;
    if (since < LIVE_REPORT_MIN_MS) {
      const wait = LIVE_REPORT_MIN_MS - since;
      throw new AppError(429, 'rate_limited', '位置报得太频繁了（每 3 秒最多一次）', { 'retry-after': String(Math.ceil(wait / 1000)) });
    }
    const upd = loc ? ls.setLocation(row.id, loc) : ls.touch(row.id);
    if (!upd) throw new AppError(404, 'not_sharing', '你没有在这个会话里共享位置（或已经超时结束）');
    publishUpdate(conv, upd);
    return { share: view(upd, userId, conv) };
  }

  function stop(userId, uid) {
    const { conv } = convFor(userId, uid);
    const row = ls.get(conv.id, userId);
    if (row) endRow(row, alive(row) ? 'stopped' : 'timeout');
    return { ok: true, ended: Boolean(row) };
  }

  // service 的钩子：退群 / 被移出 / 对自己删除会话（在成员变化之前调）、账号停用。
  function endForMember(convId, userId, reason) {
    const row = ls.get(convId, userId);
    if (row) endRow(row, reason);
  }
  function endForUser(userId, reason) {
    for (const row of ls.forUser(userId)) endRow(row, reason);
  }

  // 扫描：功能关了 → 全部结束；心跳超时的结束；共享者不在会话里 / 停用了的兜底结束。启动时、定时、读写前各扫一次。
  function sweep() {
    let n = 0;
    if (!enabled()) {
      for (const row of ls.all()) if (endRow(row, 'turned_off')) n++;
      return n;
    }
    for (const row of ls.timedOut(now() - timeoutMs)) if (endRow(row, 'timeout')) n++;
    for (const row of ls.orphans()) {
      const u = store.users.getById(row.user_id);
      if (endRow(row, !u || u.disabled ? 'disabled' : 'left')) n++;
    }
    return n;
  }

  // 会话对象里的轻量字段：{ count（进行中的人数）, mine（我在不在共享） }。功能关着时恒为 {0, false}。
  function countsFor(convIds, userId) {
    if (!enabled()) return new Map();
    return ls.countsFor(convIds, userId, now() - timeoutMs);
  }

  let timer = null;
  function startTimer() {
    if (timer || !sweepMs) return;
    timer = setInterval(() => { try { sweep(); } catch { logLine('chat_live_sweep_error'); } }, sweepMs);
    timer.unref?.();
  }
  function stopTimer() {
    clearInterval(timer);
    timer = null;
    for (const t of pendingPub.values()) clearTimeout(t);
    pendingPub.clear();
  }
  try { sweep(); } catch { logLine('chat_live_sweep_error'); } // 重启后先扫一遍（超时的、功能关着时残留的）
  startTimer();

  return { enabled, canSee, list, start, report, stop, endForMember, endForUser, sweep, countsFor, stopTimer };
}
