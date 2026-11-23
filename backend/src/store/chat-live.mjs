// 实时定位共享的表（nweb_chat_live_share，迁移 v46；设计见 05-聊天.md §25）。这一功能的 SQL 全在这里。
// 隐私：每条共享只有一行、只存最新一个位置；结束 = 删行（坐标随之消失），不留轨迹、不留历史行。

import { writeTx } from '../db.mjs';
import { newUid } from './codec.mjs';

export function createLiveStore({ db, now = Date.now }) {
  const tx = (fn) => (db.isTransaction ? fn() : writeTx(db, fn));
  const COLS = 's.id, s.uid, s.conv_id, s.user_id, s.started_ms, s.seen_ms, s.lat, s.lng, s.accuracy, s.heading, s.speed, s.located_ms';

  const get = (convId, userId) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s WHERE s.conv_id = ? AND s.user_id = ?`).get(convId, userId) ?? null;
  const byId = (id) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s WHERE s.id = ?`).get(id) ?? null;

  // 开始（已有就只刷新 seen_ms：每人每会话至多一条）。→ { row, created }
  function start(convId, userId) {
    return tx(() => {
      const t = now();
      const prev = get(convId, userId);
      if (prev) {
        db.prepare('UPDATE nweb_chat_live_share SET seen_ms = ? WHERE id = ?').run(t, prev.id);
        return { row: byId(prev.id), created: false };
      }
      db.prepare(`INSERT INTO nweb_chat_live_share (uid, conv_id, user_id, started_ms, seen_ms) VALUES (?, ?, ?, ?, ?)`).run(newUid(), convId, userId, t, t);
      return { row: get(convId, userId), created: true };
    });
  }

  // 心跳（「我还在」，不带新坐标）：只刷新 seen_ms。→ 更新后的行；共享已经不在了 → null。
  function touch(id) {
    return tx(() => (db.prepare('UPDATE nweb_chat_live_share SET seen_ms = ? WHERE id = ?').run(now(), id).changes === 1 ? byId(id) : null));
  }

  // 覆盖最新位置（不追加）。→ 更新后的行；共享已经不在了 → null。
  function setLocation(id, { lat, lng, accuracy, heading, speed }) {
    return tx(() => {
      const t = now();
      const r = db.prepare('UPDATE nweb_chat_live_share SET lat = ?, lng = ?, accuracy = ?, heading = ?, speed = ?, located_ms = ?, seen_ms = ? WHERE id = ?')
        .run(lat, lng, accuracy, heading, speed, t, t, id);
      return r.changes === 1 ? byId(id) : null;
    });
  }

  // 结束 = 删行。→ 删掉的那一行（删之前读出，只给调用方发事件用；不含坐标的字段由调用方挑）；没有 → null。
  function end(id) {
    return tx(() => {
      const r = byId(id);
      if (!r) return null;
      db.prepare('DELETE FROM nweb_chat_live_share WHERE id = ?').run(id);
      return r;
    });
  }

  const forConv = (convId) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s WHERE s.conv_id = ? ORDER BY s.started_ms, s.id`).all(convId);
  const forUser = (userId) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s WHERE s.user_id = ? ORDER BY s.id`).all(userId);
  // 心跳超时的（seen_ms ≤ before）。
  const timedOut = (before, limit = 500) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s WHERE s.seen_ms <= ? ORDER BY s.seen_ms LIMIT ?`).all(before, limit);
  const all = (limit = 10_000) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s ORDER BY s.id LIMIT ?`).all(limit);
  // 共享者已不是活跃成员 / 账号已停用的（兜底扫描用：正常情况下退群、停用时就已经结束了）。
  const orphans = (limit = 500) => db.prepare(`SELECT ${COLS} FROM nweb_chat_live_share s
      LEFT JOIN nweb_chat_member m ON m.conv_id = s.conv_id AND m.user_id = s.user_id AND m.left_ms IS NULL
      LEFT JOIN user u ON u.id = s.user_id
      WHERE m.user_id IS NULL OR u.id IS NULL OR u.row_status != 'NORMAL' LIMIT ?`).all(limit);

  // 一批会话：进行中（没超时：seen_ms > after）的共享人数、我是不是在共享。Map<convId, {count, mine}>。
  function countsFor(convIds, userId, after) {
    const out = new Map();
    if (convIds.length === 0) return out;
    const marks = convIds.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT conv_id, count(*) AS n, max(user_id = ?) AS mine FROM nweb_chat_live_share
        WHERE conv_id IN (${marks}) AND seen_ms > ? GROUP BY conv_id`).all(userId, ...convIds, after)) {
      out.set(r.conv_id, { count: r.n, mine: r.mine === 1 });
    }
    return out;
  }

  return { get, byId, start, touch, setLocation, end, forConv, forUser, timedOut, all, orphans, countsFor };
}
