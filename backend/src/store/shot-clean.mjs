// 截图/录屏清理（I-008）。三张表：
//   nweb_shot_flag  手机备份时带来的「这是截图/录屏」标记（来自 PhotoKit mediaSubtypes，权威）；
//   nweb_shot_batch 已生成过的候选批次（一批一张卡）；
//   nweb_shot_seen  出现在任何批次里的条目——同一张不会再进下一批，包括「这批不清理」和恢复后的。
import { writeTx } from '../db.mjs';

export const SHOT_CLEAN_MIGRATION = Object.freeze({
  version: 97,
  statements: [
    `CREATE TABLE nweb_shot_flag (
      server_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('screenshot', 'recording')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, asset_id)
    )`,
    `CREATE TABLE nweb_shot_batch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      server_id TEXT NOT NULL,
      asset_ids_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'trashed', 'dismissed', 'stale')),
      created_at INTEGER NOT NULL,
      handled_at INTEGER
    )`,
    `CREATE INDEX nweb_shot_batch_user ON nweb_shot_batch (user_id, state)`,
    `CREATE TABLE nweb_shot_seen (
      user_id INTEGER NOT NULL,
      server_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      PRIMARY KEY (user_id, server_id, asset_id)
    )`,
  ],
});

export function createShotClean(db, { now = Date.now } = {}) {
  const sec = () => Math.floor(now() / 1000);
  const setFlag = (serverId, assetId, kind) => {
    db.prepare(`INSERT INTO nweb_shot_flag (server_id, asset_id, kind, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (server_id, asset_id) DO UPDATE SET kind = excluded.kind`).run(serverId, assetId, kind, sec());
  };
  // 标记过的、还没出现在该成员任何批次里的条目，先传的先出 → [{id, kind}]
  const flagged = (userId, serverId, limit) => db.prepare(`SELECT f.asset_id AS id, f.kind FROM nweb_shot_flag f
    WHERE f.server_id = ? AND NOT EXISTS (SELECT 1 FROM nweb_shot_seen s WHERE s.user_id = ? AND s.server_id = f.server_id AND s.asset_id = f.asset_id)
    ORDER BY f.created_at, f.asset_id LIMIT ?`).all(serverId, userId, limit);
  const kindOf = (serverId, ids) => {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      for (const r of db.prepare(`SELECT asset_id, kind FROM nweb_shot_flag WHERE server_id = ? AND asset_id IN (${part.map(() => '?').join(',')})`).all(serverId, ...part)) out.set(r.asset_id, r.kind);
    }
    return out;
  };
  const seenAmong = (userId, serverId, ids) => {
    const out = new Set();
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      for (const r of db.prepare(`SELECT asset_id FROM nweb_shot_seen WHERE user_id = ? AND server_id = ? AND asset_id IN (${part.map(() => '?').join(',')})`).all(userId, serverId, ...part)) out.add(r.asset_id);
    }
    return out;
  };
  const row = (r) => (r ? { id: r.id, userId: r.user_id, serverId: r.server_id, ids: JSON.parse(r.asset_ids_json), state: r.state, createdAt: r.created_at } : null);
  const active = (userId, serverId) => row(db.prepare(`SELECT * FROM nweb_shot_batch WHERE user_id = ? AND server_id = ? AND state = 'active' ORDER BY id DESC LIMIT 1`).get(userId, serverId));
  const get = (userId, id) => row(db.prepare('SELECT * FROM nweb_shot_batch WHERE user_id = ? AND id = ?').get(userId, id));
  // 建批次并把条目记入 seen（同一事务）。
  const create = (userId, serverId, ids) => writeTx(db, () => {
    const id = db.prepare('INSERT INTO nweb_shot_batch (user_id, server_id, asset_ids_json, created_at) VALUES (?, ?, ?, ?)').run(userId, serverId, JSON.stringify(ids), sec()).lastInsertRowid;
    const ins = db.prepare('INSERT INTO nweb_shot_seen (user_id, server_id, asset_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    for (const a of ids) ins.run(userId, serverId, a);
    return Number(id);
  });
  const finish = (userId, id, state) => db.prepare(`UPDATE nweb_shot_batch SET state = ?, handled_at = ? WHERE user_id = ? AND id = ? AND state = 'active'`).run(state, sec(), userId, id).changes;
  return { setFlag, flagged, kindOf, seenAmong, active, get, create, finish };
}
