// nweb_user_setting 表（NWeb 的每用户设置；登记表和校验在 src/settings.mjs）。
// Memos 的 user_setting 表照建，但这一批不读不写（用户级设置以 NWeb 的为准，02 规格 §2d）。

import { writeTx } from '../db.mjs';

export function createUserSettingStore(db) {
  const rows = (userId) => db.prepare('SELECT key, value FROM nweb_user_setting WHERE user_id = ?').all(userId);

  // changes：{ key: JSON 文本 }。inTx=true 时由调用方提供事务（例如建用户时一起写 lang）。
  function put(userId, changes, { inTx = false } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const run = () => {
      const stmt = db.prepare(`INSERT INTO nweb_user_setting (user_id, key, value, updated_ts) VALUES (?, ?, ?, ?)
                               ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts`);
      for (const [key, text] of Object.entries(changes)) stmt.run(userId, key, text, now);
    };
    if (inTx) run(); else writeTx(db, run);
  }

  return { rows, put };
}
