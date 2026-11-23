import { writeTx } from '../db.mjs';

const DAY = 86400;
export const MAX_PENDING_REMINDERS = 100;

// insertSystemInTx must write through the same db without starting a transaction.
// The reminder marker and both existing inbox rows commit or roll back together.
export function createPhotoPendingNotifications({ db, insertSystemInTx, now = () => Date.now() }) {
  function sweep({ limit = MAX_PENDING_REMINDERS } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PENDING_REMINDERS) throw new TypeError('invalid reminder limit');
    const t = Math.floor(now() / 1000);
    return writeTx(db, () => {
      const rows = db.prepare(`SELECT p.ref_id, p.user_id, m.uid FROM nweb_photo_pending_refs p
        JOIN nweb_post_media_ref r ON r.id=p.ref_id AND r.provider='pending'
        JOIN memo m ON m.id=r.memo_id AND COALESCE(r.added_by, m.creator_id)=p.user_id
        WHERE p.bound_at IS NULL AND p.overdue_notified_at IS NULL AND p.created_at<=?
        ORDER BY p.created_at, p.ref_id LIMIT ?`).all(t - 30 * DAY, limit);
      const mark = db.prepare('UPDATE nweb_photo_pending_refs SET overdue_notified_at=? WHERE ref_id=? AND user_id=? AND bound_at IS NULL AND overdue_notified_at IS NULL');
      for (const row of rows) {
        insertSystemInTx({ receiverId: row.user_id, kind: 'photo_pending_overdue', ref: row.uid, title: '照片待定引用已超过30天', t });
        mark.run(t, row.ref_id, row.user_id);
      }
      return rows.length;
    });
  }
  return { sweep };
}
