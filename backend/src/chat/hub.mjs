// 聊天的实时通道：进程内发布订阅 + SSE 长连接（05-聊天.md §6）。单实例足够；多实例要换成共享的消息总线（见 05 §6.6）。
//
// - 每个浏览器标签页一条 GET /api/chat/events。连接建立后先发 `retry:` 和一个 `ready` 事件（connectionId、心跳间隔）。
// - 事件 id：`<bootId>.<该用户的序号>`，每个用户单独递增。可续传的事件（新消息、编辑撤回、已读、会话变化、未读变化……）
//   在内存里给每个用户留最近 bufferSize 条 / bufferMs 毫秒；重连时带 Last-Event-ID 就补发它之后的；
//   太旧、进程重启过（bootId 不同）、或 id 认不出来 → 发一个 `resync`，前端重新拉列表和当前会话。
// - 不可续传的瞬时事件（正在输入、助手的增量文本）不带 id、不进缓冲：浏览器的 Last-Event-ID 不受影响。
// - 心跳：每 heartbeatMs 发一行注释 `: ping` 和一个具名事件 `ping`（瞬时、不带 id；0.6.0 加，EventSource 看不到注释行），同时复查会话是否还有效、用户是否被停用（checkAlive），失效就断开。
//   推送事件时也会复查（同一连接最多每 recheckMs 一次），停用 / 登出后不会再收到任何事件。
// - 每用户最多 maxPerUser 条连接：超了把最早的一条踢掉（先发 `replaced` 再关），不拒绝新的——
//   手机切后台、网络切换时旧连接常常要过一阵才被发现断了，拒绝新连接会让刷新的页面一直连不上。
// - 「正在看哪个会话」：前端经 POST /api/chat/presence 上报（connectionId、conversationId、visible、active）。
//   isViewing(userId, convUid) 为真时，推送可以跳过（service 里用；可靠性取舍见 05 §8）。

import { randomBytes } from 'node:crypto';

export const HEARTBEAT_MS = 25_000;
export const MAX_CONN_PER_USER = 5;
export const BUFFER_SIZE = 300;
export const BUFFER_MS = 10 * 60_000;
export const RECHECK_MS = 5_000;
export const PRESENCE_TTL_MS = 5 * 60_000;

const enc = new TextEncoder();

export function createHub({
  now = Date.now, heartbeatMs = HEARTBEAT_MS, maxPerUser = MAX_CONN_PER_USER, bufferSize = BUFFER_SIZE, bufferMs = BUFFER_MS,
  recheckMs = RECHECK_MS, checkAlive = () => true, log = () => {},
} = {}) {
  const bootId = randomBytes(4).toString('hex');
  const conns = new Map(); // connId → conn
  const byUser = new Map(); // userId → Set<conn>
  const users = new Map(); // userId → { n, buf: [{ n, t, frame }] }

  const userState = (userId) => {
    let s = users.get(userId);
    if (!s) { s = { n: 0, buf: [] }; users.set(userId, s); }
    return s;
  };

  function write(conn, text) {
    if (conn.closed) return false;
    // 读不动的连接（客户端卡住、网络断了还没被发现）：积压超过 2000 帧就断开，免得内存一直涨；客户端会带 Last-Event-ID 重连。
    if (conn.controller.desiredSize !== null && conn.controller.desiredSize < -2000) { close(conn); return false; }
    try {
      conn.controller.enqueue(enc.encode(text));
      return true;
    } catch {
      close(conn);
      return false;
    }
  }

  function close(conn, finalFrame) {
    if (conn.closed) return;
    if (finalFrame) { try { conn.controller.enqueue(enc.encode(finalFrame)); } catch {} }
    conn.closed = true;
    try { conn.controller.close(); } catch {}
    conns.delete(conn.id);
    const set = byUser.get(conn.userId);
    if (set) {
      set.delete(conn);
      if (set.size === 0) byUser.delete(conn.userId);
    }
  }

  const frame = (id, type, data) => `${id ? `id: ${id}\n` : ''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

  function alive(conn, force = false) {
    const t = now();
    if (!force && t - conn.checkedAt < recheckMs) return true;
    conn.checkedAt = t;
    let ok = false;
    try { ok = checkAlive(conn.userId, conn.sessionHash); } catch { ok = false; }
    if (!ok) close(conn, frame(null, 'unauthorized', {}));
    return ok;
  }

  // 新连接。lastEventId：请求头 Last-Event-ID（或查询参数 lastEventId，给不能设请求头的客户端）。
  function connect(userId, { sessionHash = null, lastEventId = null } = {}) {
    const id = randomBytes(9).toString('base64url');
    let conn;
    const stream = new ReadableStream({
      start(controller) {
        conn = { id, userId, sessionHash, controller, closed: false, presence: { conversationId: null, visible: false, active: undefined, at: 0 }, checkedAt: now(), openedAt: now() };
        conns.set(id, conn);
        let set = byUser.get(userId);
        if (!set) { set = new Set(); byUser.set(userId, set); }
        set.add(conn);
        // 超过上限：踢掉最早的。
        while (set.size > maxPerUser) {
          const oldest = [...set].sort((a, b) => a.openedAt - b.openedAt)[0];
          close(oldest, frame(null, 'replaced', {}));
        }
        write(conn, `retry: 3000\n\n`);
        write(conn, frame(null, 'ready', { connectionId: id, heartbeatMs }));
        if (lastEventId) replay(conn, lastEventId);
      },
      cancel() { if (conn) close(conn); },
    });
    return { id, stream };
  }

  function replay(conn, lastEventId) {
    const s = userState(conn.userId);
    const m = /^([0-9a-f]{8})\.(\d{1,15})$/.exec(String(lastEventId));
    prune(s);
    const oldest = s.buf[0]?.n ?? s.n + 1;
    if (!m || m[1] !== bootId || Number(m[2]) > s.n || Number(m[2]) < oldest - 1) {
      write(conn, frame(null, 'resync', { reason: !m || m[1] !== bootId ? 'restarted' : 'too_old' }));
      return;
    }
    const after = Number(m[2]);
    for (const e of s.buf) if (e.n > after) write(conn, e.frame);
  }

  function prune(s) {
    const t = now();
    while (s.buf.length > bufferSize || (s.buf.length && t - s.buf[0].t > bufferMs)) s.buf.shift();
  }

  // 发给一批用户（这些用户的所有连接）。durable = 可续传（带 id、进缓冲）。
  function publish(userIds, type, data, { durable = true, exceptConn = null } = {}) {
    for (const userId of new Set(userIds)) {
      let text;
      if (durable) {
        const s = userState(userId);
        s.n += 1;
        text = frame(`${bootId}.${s.n}`, type, data);
        s.buf.push({ n: s.n, t: now(), frame: text });
        prune(s);
      } else {
        text = frame(null, type, data);
      }
      const set = byUser.get(userId);
      if (!set) continue;
      for (const conn of [...set]) {
        if (conn.id === exceptConn) continue;
        if (alive(conn)) write(conn, text);
      }
    }
  }

  function heartbeat() {
    for (const conn of [...conns.values()]) {
      // 注释行（让代理不超时）+ 具名事件 ping（EventSource 看得到注释行以外的；瞬时，不带 id，不进补发缓冲）。
      if (alive(conn, true)) write(conn, `: ping\n\n${frame(null, 'ping', {})}`);
    }
  }
  const timer = setInterval(heartbeat, heartbeatMs);
  timer.unref?.();

  function setPresence(userId, connId, { conversationId, visible, active }) {
    const conn = conns.get(connId);
    if (!conn || conn.userId !== userId) return false;
    // active：前端判断「人正在用」（页面可见且窗口有焦点或 120 秒内有操作）。旧前端不带 → undefined，按只看 visible 的老行为。
    conn.presence = { conversationId: conversationId ?? null, visible: Boolean(visible), active: typeof active === 'boolean' ? active : undefined, at: now() };
    return true;
  }

  // 这个用户有没有一条活着的连接正开着这个会话、页面可见、人在用（active !== false），且上报没过期（5 分钟内）。
  function isViewing(userId, convUid) {
    const set = byUser.get(userId);
    if (!set) return false;
    const t = now();
    for (const conn of set) {
      const p = conn.presence;
      if (!conn.closed && p.visible && p.active !== false && p.conversationId === convUid && t - p.at < PRESENCE_TTL_MS) return true;
    }
    return false;
  }

  function closeUser(userId) {
    for (const conn of [...(byUser.get(userId) ?? [])]) close(conn, frame(null, 'unauthorized', {}));
  }

  const count = (userId) => (userId === undefined ? conns.size : byUser.get(userId)?.size ?? 0);
  const stop = () => { clearInterval(timer); for (const c of [...conns.values()]) close(c); };

  return { bootId, connect, publish, setPresence, isViewing, closeUser, count, heartbeat, stop, connectedUsers: () => [...byUser.keys()], connectionsOf: (u) => [...(byUser.get(u) ?? [])].map((c) => c.id) };
}
