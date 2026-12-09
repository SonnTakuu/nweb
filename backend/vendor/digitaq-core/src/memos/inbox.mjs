// activity + inbox（站内通知，02 规格 §5.6，0.26.2 的表结构与 protojson 编码）。
//
// 写入规则：
//   - 评论（0.26.2 原样）：评论的 visibility ≠ PRIVATE，并且评论者 ≠ 动态作者时，写
//       activity(creator_id=评论者, type='MEMO_COMMENT', level='INFO', payload={"memoComment":{"memoId":<评论 id>,"relatedMemoId":<动态 id>}})
//       inbox(sender_id=评论者, receiver_id=动态作者, status='UNREAD', message={"type":"MEMO_COMMENT","activityId":<activity.id>})
//   - @ 提醒（NWeb 扩展，0.26.2 没有）：同样的两行，type 写 'MEMO_MENTION'，
//       activity.payload = {"memoMention":{"memoId":<含 @ 的那条>,"relatedMemoId":<评论所属动态，动态正文里 @ 时省略>}}
//     0.26.2 列收件箱时按 JSON_EXTRACT(message,'$.type') = 'MEMO_COMMENT' 过滤，读不到这些行，迁回去也无害。
//   - reaction 不进收件箱（0.26.2 也不进），只推送。
//   - 系统通知（NWeb 扩展，第四批）：type 'NWEB_SYSTEM'，sender = receiver（库里 sender_id 不能为空），
//       activity.payload = {"nwebSystem":{"kind":"webhook_disabled","ref":"<webhook id>","title":"<webhook 名称>"}}。
// 状态：0.26.2 只有 UNREAD / ARCHIVED 两种，前端「标为已读」就是改成 ARCHIVED；删除是真删行。NWeb 照做：read = ARCHIVED。
// 不对外提供 activity 的列表（修 §4.1-3：0.26.2 任何登录用户都能列出全站评论活动）；activity 只作为收件箱的内部数据。

import { encodeProto, decodeProto, nowSec } from './codec.mjs';
import { writeTx } from '../db.mjs';

export const INBOX_PAGE_SIZE = 20;
export const UNREAD_CAP = 99;
export const INBOX_CURSOR = /^(\d{1,12})\.(\d{1,15})$/;
// 收件箱里 NWeb 认识的类型（0.26.2 的历史遗留 VERSION_UPDATE 等一律不列，和 0.26.2 一样）。
const TYPES = ['MEMO_COMMENT', 'MEMO_MENTION', 'NWEB_SYSTEM', 'MEMO_COEDIT'];
const TYPE_SQL = `json_valid(i.message) AND json_extract(i.message, '$.type') IN ('MEMO_COMMENT','MEMO_MENTION','NWEB_SYSTEM','MEMO_COEDIT')`;

export function createInbox(db) {
  function insertInTx({ senderId, receiverId, type, memoId, relatedMemoId = 0, t = nowSec() }) {
    const payload = type === 'MEMO_COMMENT'
      ? encodeProto('ActivityPayload', { memoComment: { memoId, relatedMemoId } })
      : encodeProto('ActivityPayload', { memoMention: { memoId, relatedMemoId } });
    const a = db.prepare(`INSERT INTO activity (creator_id, created_ts, type, level, payload) VALUES (?, ?, ?, 'INFO', ?)`)
      .run(senderId, t, type, payload);
    const activityId = Number(a.lastInsertRowid);
    db.prepare(`INSERT INTO inbox (created_ts, sender_id, receiver_id, status, message) VALUES (?, ?, ?, 'UNREAD', ?)`)
      .run(t, senderId, receiverId, encodeProto('InboxMessage', { type, activityId }));
    return activityId;
  }

  function insertSystemInTx({ receiverId, kind, ref = '', title = '', t = nowSec() }) {
    const a = db.prepare(`INSERT INTO activity (creator_id, created_ts, type, level, payload) VALUES (?, ?, 'NWEB_SYSTEM', 'WARN', ?)`)
      .run(receiverId, t, encodeProto('ActivityPayload', { nwebSystem: { kind, ref, title } }));
    db.prepare(`INSERT INTO inbox (created_ts, sender_id, receiver_id, status, message) VALUES (?, ?, ?, 'UNREAD', ?)`)
      .run(t, receiverId, receiverId, encodeProto('InboxMessage', { type: 'NWEB_SYSTEM', activityId: Number(a.lastInsertRowid) }));
  }
  function insertSystem(options) {
    return writeTx(db, () => insertSystemInTx(options));
  }

  // 收件人自己的一页（created_ts DESC, id DESC）。status：'unread' | 'read' | 'all'。
  // 返回原始数据（发送者、activity 里的 memo id），可见性判断与摘要由调用方做。
  // id：只取这一条（改状态后回给前端用）。
  function page(receiverId, { cursor = '', status = 'all', limit = INBOX_PAGE_SIZE, id = null } = {}) {
    const where = ['i.receiver_id = ?', TYPE_SQL];
    const args = [receiverId];
    if (id !== null) { where.push('i.id = ?'); args.push(id); }
    if (status === 'unread') where.push(`i.status = 'UNREAD'`);
    if (status === 'read') where.push(`i.status = 'ARCHIVED'`);
    const m = cursor ? INBOX_CURSOR.exec(cursor) : null;
    if (m) {
      where.push('(i.created_ts < ? OR (i.created_ts = ? AND i.id < ?))');
      args.push(Number(m[1]), Number(m[1]), Number(m[2]));
    }
    const rows = db.prepare(`SELECT i.id, i.created_ts, i.sender_id, i.status, i.message, a.payload AS activity_payload
                             FROM inbox i LEFT JOIN activity a ON a.id = CAST(json_extract(i.message, '$.activityId') AS INTEGER)
                             WHERE ${where.join(' AND ')} ORDER BY i.created_ts DESC, i.id DESC LIMIT ?`).all(...args, limit + 1);
    const items = rows.slice(0, limit).map((r) => {
      const msg = decodeProto('InboxMessage', r.message);
      const payload = decodeProto('ActivityPayload', r.activity_payload ?? '{}');
      if (msg.type === 'NWEB_SYSTEM') {
        const sys = payload.nwebSystem ?? { kind: '', ref: '', title: '' };
        return { id: r.id, createdTs: r.created_ts, senderId: null, type: 'NWEB_SYSTEM', unread: r.status === 'UNREAD', memoId: null, relatedMemoId: null, system: sys };
      }
      const ref = msg.type === 'MEMO_COEDIT' ? payload.memoCoedit : msg.type === 'MEMO_COMMENT' ? payload.memoComment : payload.memoMention;
      return {
        id: r.id,
        createdTs: r.created_ts,
        senderId: r.sender_id,
        type: TYPES.includes(msg.type) ? msg.type : 'MEMO_COMMENT',
        unread: r.status === 'UNREAD',
        memoId: ref?.memoId || null,
        summary: ref?.summary ?? null,
        relatedMemoId: ref?.relatedMemoId || null,
      };
    });
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit ? `${last.createdTs}.${last.id}` : null };
  }

  // 未读数（封顶：最多数到 UNREAD_CAP + 1，用带 LIMIT 的子查询，不做全表计数）。
  function unreadCount(receiverId) {
    const { n } = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM inbox i WHERE i.receiver_id = ? AND i.status = 'UNREAD' AND ${TYPE_SQL} LIMIT ?)`)
      .get(receiverId, UNREAD_CAP + 1);
    return { count: Math.min(n, UNREAD_CAP), more: n > UNREAD_CAP };
  }

  // 只改收件人自己的；不是自己的 / 不存在 → false（路由回 404，不区分）。
  function setRead(receiverId, id, read) {
    const r = db.prepare(`UPDATE inbox SET status = ? WHERE id = ? AND receiver_id = ? AND ${TYPE_SQL.replaceAll('i.', '')}`)
      .run(read ? 'ARCHIVED' : 'UNREAD', id, receiverId);
    return r.changes > 0;
  }

  function markAllRead(receiverId) {
    return db.prepare(`UPDATE inbox SET status = 'ARCHIVED' WHERE receiver_id = ? AND status = 'UNREAD' AND ${TYPE_SQL.replaceAll('i.', '')}`)
      .run(receiverId).changes;
  }

  // 删除一条（0.26.2 的 DeleteUserNotification 是真删 inbox 行；activity 行留着，和 0.26.2 一样）。
  function remove(receiverId, id) {
    return db.prepare(`DELETE FROM inbox WHERE id = ? AND receiver_id = ? AND ${TYPE_SQL.replaceAll('i.', '')}`).run(id, receiverId).changes > 0;
  }

  // 删动态 / 评论时：引用这些 memo 的 activity 和指向这些 activity 的 inbox 行一起删（0.26.2 不删，会留下点开就 404 的通知）。
  // 在调用方的写事务里执行。activity / inbox 没有按 payload 的索引，这里是全表扫描（这两张表很小：只有评论和 @ 会写）。
  function deleteForMemosInTx(memoIds) {
    if (memoIds.length === 0) return;
    const marks = memoIds.map(() => '?').join(',');
    const ids = db.prepare(`SELECT id FROM activity WHERE json_valid(payload) AND (
        json_extract(payload, '$.memoComment.memoId') IN (${marks}) OR json_extract(payload, '$.memoComment.relatedMemoId') IN (${marks})
        OR json_extract(payload, '$.memoMention.memoId') IN (${marks}) OR json_extract(payload, '$.memoMention.relatedMemoId') IN (${marks})
        OR json_extract(payload, '$.memoCoedit.memoId') IN (${marks}))`)
      .all(...memoIds, ...memoIds, ...memoIds, ...memoIds, ...memoIds).map((r) => r.id);
    if (ids.length === 0) return;
    const am = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM inbox WHERE json_valid(message) AND CAST(json_extract(message, '$.activityId') AS INTEGER) IN (${am})`).run(...ids);
    db.prepare(`DELETE FROM activity WHERE id IN (${am})`).run(...ids);
  }

  return { insertInTx, insertSystem, insertSystemInTx, page, unreadCount, setRead, markAllRead, remove, deleteForMemosInTx };
}
