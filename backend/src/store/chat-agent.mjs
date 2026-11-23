// Agent 通道的更新队列（nweb_chat_agent_update / nweb_chat_agent_state，迁移 v41；协议见 05-聊天.md §18）。
// 投递语义「至少一次」：适配器带着 cursor 来取 = 确认 cursor 及之前的全部更新（删掉）；没确认的下次照发。
// 保留：未确认的更新最多留 RETAIN_MS（7 天）、每个 bot 最多 MAX_PENDING（1 万）条，超出丢最旧的（调用方记日志）。

import { writeTx } from '../db.mjs';

export const RETAIN_MS = 7 * 24 * 3600_000;
export const MAX_PENDING = 10_000;

export function createAgentStore({ db, now = Date.now }) {
  const tx = (fn) => (db.isTransaction ? fn() : writeTx(db, fn));
  const ensure = (bot) => db.prepare('INSERT INTO nweb_chat_agent_state (bot) VALUES (?) ON CONFLICT (bot) DO NOTHING').run(bot);

  function state(bot) {
    ensure(bot);
    return db.prepare('SELECT acked_id, next_id, last_seen_ms FROM nweb_chat_agent_state WHERE bot = ?').get(bot);
  }

  // 入队一条，返回 { updateId, dropped }（dropped = 因为超上限 / 过期被丢掉的条数）。
  function enqueue(bot, type, payload) {
    return tx(() => {
      ensure(bot);
      // 多 bot（docs/18b）：update_id 是整张表的主键，而 next_id 按 bot 各自分配——第二个 bot 会撞号。取「本 bot 的下一个」和「表里现有最大的 + 1」
      // 中大的那个：每个 bot 仍单调递增（中间可能跳号，协议只要求递增），表里不会重复。只有一个 bot 时和以前完全一样。
      const { next_id: own } = state(bot);
      const { m } = db.prepare('SELECT coalesce(max(update_id), 0) + 1 AS m FROM nweb_chat_agent_update WHERE bot != ?').get(bot);
      const id = Math.max(own, m);
      db.prepare('UPDATE nweb_chat_agent_state SET next_id = ? WHERE bot = ?').run(id + 1, bot);
      const t = now();
      db.prepare('INSERT INTO nweb_chat_agent_update (update_id, bot, type, payload, created_ms) VALUES (?, ?, ?, ?, ?)').run(id, bot, type, JSON.stringify({ update_id: id, type, ...payload }), t);
      let dropped = db.prepare('DELETE FROM nweb_chat_agent_update WHERE bot = ? AND created_ms < ?').run(bot, t - RETAIN_MS).changes;
      const { n } = db.prepare('SELECT count(*) AS n FROM nweb_chat_agent_update WHERE bot = ?').get(bot);
      if (n > MAX_PENDING) {
        dropped += db.prepare(`DELETE FROM nweb_chat_agent_update WHERE update_id IN (SELECT update_id FROM nweb_chat_agent_update WHERE bot = ? ORDER BY update_id LIMIT ?)`).run(bot, n - MAX_PENDING).changes;
      }
      return { updateId: id, dropped };
    });
  }

  // 确认 cursor 及之前的（删除），返回 cursor 之后的最多 limit 条。cursor 不能超过已分配的最大 id。
  function take(bot, cursor, limit) {
    return tx(() => {
      const s = state(bot);
      const maxId = s.next_id - 1;
      if (cursor !== null && cursor > maxId) return { error: 'bad_cursor' };
      const from = cursor === null ? s.acked_id : Math.max(cursor, 0);
      if (cursor !== null && cursor > s.acked_id) {
        db.prepare('UPDATE nweb_chat_agent_state SET acked_id = ? WHERE bot = ?').run(cursor, bot);
        db.prepare('DELETE FROM nweb_chat_agent_update WHERE bot = ? AND update_id <= ?').run(bot, cursor);
      }
      db.prepare('UPDATE nweb_chat_agent_state SET last_seen_ms = ? WHERE bot = ?').run(now(), bot);
      const rows = db.prepare('SELECT payload FROM nweb_chat_agent_update WHERE bot = ? AND update_id > ? ORDER BY update_id LIMIT ?').all(bot, from, limit);
      const updates = rows.map((r) => JSON.parse(r.payload));
      return { updates, cursor: updates.length ? updates.at(-1).update_id : from };
    });
  }

  // 只取不确认（0.5.0，长轮询的 after 参数）：after 之后的最多 limit 条。
  function peek(bot, after, limit) {
    return tx(() => {
      const s = state(bot);
      if (after > s.next_id - 1) return { error: 'bad_cursor' };
      db.prepare('UPDATE nweb_chat_agent_state SET last_seen_ms = ? WHERE bot = ?').run(now(), bot);
      const rows = db.prepare('SELECT payload FROM nweb_chat_agent_update WHERE bot = ? AND update_id > ? ORDER BY update_id LIMIT ?').all(bot, after, limit);
      const updates = rows.map((r) => JSON.parse(r.payload));
      return { updates, cursor: updates.length ? updates.at(-1).update_id : after };
    });
  }

  // 显式确认（0.5.0）：upTo = 确认它及之前的全部（同 cursor）；ids = 只确认这几条。之后把 acked_id 推到「最早一条还没确认的之前」。
  // → { acked, ackedUpTo, pending } | { error: 'bad_cursor' }
  function ack(bot, { upTo = null, ids = [] }) {
    return tx(() => {
      const s = state(bot);
      const maxId = s.next_id - 1;
      if ((upTo !== null && upTo > maxId) || ids.some((x) => x > maxId)) return { error: 'bad_cursor' };
      let acked = 0;
      if (upTo !== null) acked += db.prepare('DELETE FROM nweb_chat_agent_update WHERE bot = ? AND update_id <= ?').run(bot, upTo).changes;
      if (ids.length) acked += db.prepare(`DELETE FROM nweb_chat_agent_update WHERE bot = ? AND update_id IN (${ids.map(() => '?').join(',')})`).run(bot, ...ids).changes;
      const first = db.prepare('SELECT min(update_id) AS m FROM nweb_chat_agent_update WHERE bot = ?').get(bot).m;
      const upto = Math.max(s.acked_id, upTo ?? 0, first === null ? maxId : first - 1);
      db.prepare('UPDATE nweb_chat_agent_state SET acked_id = ?, last_seen_ms = ? WHERE bot = ?').run(upto, now(), bot);
      return { acked, ackedUpTo: upto, pending: pendingCount(bot) };
    });
  }

  const touch = (bot) => tx(() => { ensure(bot); db.prepare('UPDATE nweb_chat_agent_state SET last_seen_ms = ? WHERE bot = ?').run(now(), bot); });
  const pendingCount = (bot) => db.prepare('SELECT count(*) AS n FROM nweb_chat_agent_update WHERE bot = ?').get(bot).n;
  const setAgentRead = (convId, seq) => tx(() => db.prepare('UPDATE nweb_chat_conv SET agent_read_seq = max(agent_read_seq, min(?, last_seq)) WHERE id = ?').run(seq, convId));
  const agentReadSeq = (convId) => db.prepare('SELECT agent_read_seq FROM nweb_chat_conv WHERE id = ?').get(convId)?.agent_read_seq ?? 0;

  return { state, enqueue, take, peek, ack, touch, pendingCount, setAgentRead, agentReadSeq };
}
