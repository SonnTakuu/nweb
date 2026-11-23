// nweb_post_fav：NWeb 自己的收藏（私人的，别人看不到；卡片上的心形）。

import { writeTx } from '../db.mjs';

export const FAV_PAGE_SIZE = 20;
// 收藏页游标：上一页最后一行的「收藏时间.动态 ID」。
export const FAV_CURSOR = /^(\d{1,12})\.([A-Za-z0-9_-]{1,64})$/;

export function createFavs(db) {
  function set(userId, uid, fav) {
    writeTx(db, () => {
      if (fav) {
        db.prepare(`INSERT INTO nweb_post_fav (user_id, memo_uid, created_ts) VALUES (?, ?, ?)
                    ON CONFLICT (user_id, memo_uid) DO NOTHING`).run(userId, uid, Math.floor(Date.now() / 1000));
      } else {
        db.prepare('DELETE FROM nweb_post_fav WHERE user_id = ? AND memo_uid = ?').run(userId, uid);
      }
    });
  }

  function setOf(userId, uids) {
    if (!userId || uids.length === 0) return new Set();
    const marks = uids.map(() => '?').join(',');
    return new Set(db.prepare(`SELECT memo_uid FROM nweb_post_fav WHERE user_id = ? AND memo_uid IN (${marks})`).all(userId, ...uids).map((r) => r.memo_uid));
  }

  function page(userId, cursor) {
    const m = cursor ? cursor.match(FAV_CURSOR) : null;
    const rows = m
      ? db.prepare(`SELECT memo_uid, created_ts FROM nweb_post_fav WHERE user_id = ?
                      AND (created_ts < ? OR (created_ts = ? AND memo_uid < ?))
                    ORDER BY created_ts DESC, memo_uid DESC LIMIT ?`).all(userId, Number(m[1]), Number(m[1]), m[2], FAV_PAGE_SIZE + 1)
      : db.prepare(`SELECT memo_uid, created_ts FROM nweb_post_fav WHERE user_id = ?
                    ORDER BY created_ts DESC, memo_uid DESC LIMIT ?`).all(userId, FAV_PAGE_SIZE + 1);
    const pageRows = rows.slice(0, FAV_PAGE_SIZE);
    const last = pageRows.at(-1);
    return { uids: pageRows.map((r) => r.memo_uid), nextCursor: rows.length > FAV_PAGE_SIZE ? `${last.created_ts}.${last.memo_uid}` : null };
  }

  return { set, setOf, page };
}
