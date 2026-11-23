// nweb_instance_setting：NWeb 自己的实例级（按项目）设置，key → JSON。只有管理员接口会写；读不限。
// 这个文件不认识任何具体的键，键的含义由使用方定（媒体来源的 media.* 见 src/media/service.mjs）。
// 注意别和 store/instance.mjs 混：那个读写的是 Memos 的 system_setting（BASIC / GENERAL / STORAGE / MEMO_RELATED）。

import { writeTx } from '../db.mjs';

export function createInstanceSettings(db, { now = () => Date.now() } = {}) {
  function get(key) {
    const row = db.prepare('SELECT value_json, updated_at, updated_by FROM nweb_instance_setting WHERE key = ?').get(key);
    if (!row) return null;
    try {
      return { value: JSON.parse(row.value_json), updatedAt: row.updated_at, updatedBy: row.updated_by ?? null };
    } catch {
      return null;
    }
  }

  // updatedBy：改它的管理员的 NWeb 用户 id（user.id）。
  function set(key, value, updatedBy = null) {
    const t = Math.floor(now() / 1000);
    writeTx(db, () => {
      db.prepare(`INSERT INTO nweb_instance_setting (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)
                  ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json,
                    updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(key, JSON.stringify(value), t, updatedBy);
    });
  }

  function remove(key) {
    writeTx(db, () => db.prepare('DELETE FROM nweb_instance_setting WHERE key = ?').run(key));
  }

  return { get, set, remove };
}
