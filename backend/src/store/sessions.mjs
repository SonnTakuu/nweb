// nweb_session 表。会话 ID 的原文不进库，只存 SHA-256（调用方传 idHash）。

import { createHash } from 'node:crypto';
import { writeTx } from '../db.mjs';

// 对外的会话 id（「已登录设备」列表里用）：由 id_hash 再算一次 SHA-256 取前 22 位——不能反推出 id_hash，更不能反推出 Cookie。
export const publicSessionId = (idHash) => createHash('sha256').update(`nweb-session:${idHash}`).digest('base64url').slice(0, 22);
// 最近活动时间最多每 TOUCH_EVERY 秒写一次（每个请求都写库太浪费）。
export const TOUCH_EVERY = 60;

export function createSessionStore(db) {
  function insert({ idHash, userId, role, createdAt, expiresAt, ua = null, addrPrefix = null }) {
    writeTx(db, () => {
      db.prepare('DELETE FROM nweb_session WHERE expires_at <= ?').run(createdAt);
      db.prepare('INSERT INTO nweb_session (id_hash, user_id, created_at, expires_at, role, last_seen_at, ua, addr_prefix) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(idHash, userId, createdAt, expiresAt, role, createdAt, ua, addrPrefix);
    });
  }

  // 有效会话 + 用户当前的角色与状态（一次主键查询）。用户已不存在时 userRole 为 null。
  // 顺带记最近活动（第三批）：距上次记录超过 TOUCH_EVERY 秒才写。
  function find(idHash, now) {
    const r = db.prepare(`SELECT s.user_id, s.last_seen_at, u.role AS user_role, u.row_status
                          FROM nweb_session s LEFT JOIN user u ON u.id = s.user_id
                          WHERE s.id_hash = ? AND s.expires_at > ?`).get(idHash, now);
    if (r && (r.last_seen_at ?? 0) <= now - TOUCH_EVERY) {
      try { writeTx(db, () => db.prepare('UPDATE nweb_session SET last_seen_at = ? WHERE id_hash = ?').run(now, idHash)); } catch {}
    }
    return r ? { userId: r.user_id, userRole: r.user_role ?? null, rowStatus: r.row_status ?? null } : null;
  }

  // 一个用户的全部有效会话（最近活动的在前）：[{ idHash, createdAt, lastSeenAt, expiresAt, ua, addrPrefix }]。
  const listForUser = (userId, now) => db.prepare(`SELECT id_hash, created_at, last_seen_at, expires_at, ua, addr_prefix FROM nweb_session
      WHERE user_id = ? AND expires_at > ? ORDER BY coalesce(last_seen_at, created_at) DESC, created_at DESC`).all(userId, now)
    .map((r) => ({ idHash: r.id_hash, createdAt: r.created_at, lastSeenAt: r.last_seen_at ?? r.created_at, expiresAt: r.expires_at, ua: r.ua ?? '', addrPrefix: r.addr_prefix ?? null }));

  const remove = (idHash) => writeTx(db, () => db.prepare('DELETE FROM nweb_session WHERE id_hash = ?').run(idHash));

  // 删掉该用户的全部会话（停用、管理员重置密码）；exceptHash 给「改密码后保留当前这台设备」用。
  function removeForUser(userId, exceptHash = null) {
    return writeTx(db, () => (exceptHash
      ? db.prepare('DELETE FROM nweb_session WHERE user_id = ? AND id_hash != ?').run(userId, exceptHash)
      : db.prepare('DELETE FROM nweb_session WHERE user_id = ?').run(userId)).changes);
  }

  const countForUser = (userId) => db.prepare('SELECT count(*) AS n FROM nweb_session WHERE user_id = ?').get(userId).n;

  return { insert, find, remove, removeForUser, countForUser, listForUser };
}
