// Agent 通道（05-聊天.md §18）：NWEB 作为聊天平台，由外部适配器（例如 Hermes 侧的 nweb 平台插件）主动连进来。
// 这个文件管「更新」的投递：入队（落库）、长轮询（挂起 / 唤醒 / 超时）、单连接顶替、在线判断。
// 发消息、取文件等 bot 侧的动作在 service.mjs（要用到消息视图、推送、SSE），路由在 routes/agent.mjs。

import { addrPrefixOf } from '../ratelimit.mjs';

export { addrPrefixOf };
export const POLL_MAX_SEC = 50;

export const POLL_BATCH = 100;
export const ONLINE_MS = 60_000;

export function createAgentChannel({ agentStore, bot, now = Date.now, log = () => {}, onlineMs = ONLINE_MS }) {
  let waiter = null; // 当前挂起的长轮询：{ wake, close }
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, bot, ...extra }));

  function enqueue(type, payload) {
    const { updateId, dropped } = agentStore.enqueue(bot, type, payload);
    // 审计：每条交给适配器的更新一行（类型、update_id、用户 id、会话 id），不含内容。
    logLine('agent_update', { type, updateId, userId: payload.from?.id ?? null, conversationId: payload.conversation?.id ?? null });
    if (dropped) logLine('agent_updates_dropped', { dropped });
    if (waiter) waiter.wake();
    return updateId;
  }

  // cursor：上次收到的最后一个 update_id（= 确认它及之前的）；null = 从上次确认的位置接着取。
  // opts.after（0.5.0）：只取 after 之后的、不确认（与 cursor 二选一，路由层保证）。
  // opts.tokenIndex / opts.addr：这次连接用的是第几个令牌、来源地址——被下一个连接顶替时，旧连接的结束标记里带上顶替者的
  //   { at（ISO 时间）, addrPrefix（/24 或 /48）, sameToken }，便于区分「自己重连」和「配置重复（两个实例在抢）」。
  // → { updates, cursor } | { updates: [], cursor, closed: 'superseded', supersededBy } | { error: 'bad_cursor' }
  async function poll(cursor, timeoutSec, signal, opts = {}) {
    const who = { at: new Date(now()).toISOString(), addrPrefix: addrPrefixOf(opts.addr), tokenIndex: opts.tokenIndex ?? null };
    if (waiter) waiter.close(who);
    const after = opts.after ?? null;
    const fetch = (pos) => (after !== null ? agentStore.peek(bot, pos, POLL_BATCH) : agentStore.take(bot, pos, POLL_BATCH));
    let r = fetch(after !== null ? after : cursor);
    if (r.error || r.updates.length || timeoutSec <= 0) return r;
    const ack = r.cursor;
    return new Promise((resolve) => {
      let done = false;
      const me = {};
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (waiter === me) waiter = null;
        resolve(value);
      };
      me.wake = () => {
        r = fetch(ack);
        if (r.updates.length) finish(r);
      };
      me.close = (next = null) => finish({
        updates: [], cursor: ack, closed: 'superseded',
        ...(next ? { supersededBy: { at: next.at, addrPrefix: next.addrPrefix, sameToken: next.tokenIndex !== null && next.tokenIndex === who.tokenIndex } } : {}),
      });
      // 服务这边收掉通道（改了助手设置换通道、关停）：回一页空的，让插件照常重连——不能回 superseded（插件会当成「被别的实例顶替」而永久停下）
      me.shutdown = () => finish({ updates: [], cursor: ack });
      const onAbort = () => finish({ updates: [], cursor: ack, closed: 'aborted' });
      const timer = setTimeout(() => { agentStore.touch(bot); finish({ updates: [], cursor: ack }); }, timeoutSec * 1000);
      signal?.addEventListener?.('abort', onAbort);
      waiter = me;
    });
  }

  function ack(req) {
    return agentStore.ack(bot, req);
  }

  const online = () => Boolean(waiter) || (agentStore.state(bot).last_seen_ms ?? 0) > now() - onlineMs;
  const close = () => { if (waiter) waiter.shutdown(); };

  return { bot, enqueue, poll, ack, online, close, pending: () => agentStore.pendingCount(bot) };
}
