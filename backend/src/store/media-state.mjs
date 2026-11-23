// nweb_media_state：NWEB_READ_STATE=local 时照片的「已读」（每人一份）。source 是来源名（这一版只有 emby），item_id 是来源里的条目 ID。

import { writeTx } from '../db.mjs';

const CHUNK = 500;

export function createMediaState(db, { now = () => Date.now() } = {}) {
  // → Map(itemId → bool)，只含库里有记录的条目。
  function reads(userId, source, itemIds) {
    const out = new Map();
    for (let i = 0; i < itemIds.length; i += CHUNK) {
      const chunk = itemIds.slice(i, i + CHUNK);
      const rows = db.prepare(`SELECT item_id, read FROM nweb_media_state WHERE user_id = ? AND source = ? AND item_id IN (${chunk.map(() => '?').join(',')})`)
        .all(userId, source, ...chunk);
      for (const r of rows) out.set(r.item_id, r.read === 1);
    }
    return out;
  }

  function setRead(userId, source, itemId, read) {
    writeTx(db, () => {
      db.prepare(`INSERT INTO nweb_media_state (user_id, source, item_id, read, updated_at) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT (user_id, source, item_id) DO UPDATE SET read = excluded.read, updated_at = excluded.updated_at`)
        .run(userId, source, itemId, read ? 1 : 0, Math.floor(now() / 1000));
    });
  }

  // 一次把多张标为已读（刷图「标记为已读完」，一个事务）。
  function setReadMany(userId, source, itemIds) {
    writeTx(db, () => {
      const st = db.prepare(`INSERT INTO nweb_media_state (user_id, source, item_id, read, updated_at) VALUES (?, ?, ?, 1, ?)
                  ON CONFLICT (user_id, source, item_id) DO UPDATE SET read = 1, updated_at = excluded.updated_at`);
      const t = Math.floor(now() / 1000);
      for (const id of itemIds) st.run(userId, source, id, t);
    });
  }

  return { reads, setRead, setReadMany };
}
