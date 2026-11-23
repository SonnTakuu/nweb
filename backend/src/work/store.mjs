// 聊天里的「项目」（docs/18、18b）的表（迁移 v52，只加不删）和 SQL。
//
// - nweb_chat_conv.agent_bot：助手会话属于哪个 bot（NULL = 主助手，老会话全是 NULL；'pm' 之类 = 第二个 bot 的会话）。
//   项目会话 = agent_bot 是 PM 的助手会话：一个项目会话就是 Hermes 里 PM 的一个会话（对话编号 = 会话 uid）。
// - nweb_work_project：项目会话的看板设置（标题关键词；没有这一行 = 用默认：会话标题当关键词）。
// - nweb_work_snapshot：连接器推来的每个项目（键 = 会话 uid，或 'all' = 整板）的「四块」快照。NWEB 不存卡的正本，只存最近一次读到的样子。
// - nweb_work_card：快照里出现过的卡的只读详情（正文、评论、关键事件），连接器已经过滤过、NWEB 收的时候再过滤一遍。
// - nweb_work_token：管理员在 NWEB 里签发的令牌（PM 适配器用 / 连接器用），只存 SHA-256 摘要，明文只在签发时给一次。
// - nweb_work_state：连接器最近一次来过的时间、它报的 Hermes 状态等（键值）。

import { writeTx } from '../db.mjs';

export { WORK_MIGRATION } from './schema.mjs';

export function createWorkStore({ db, now = Date.now }) {
  const tx = (fn) => (db.isTransaction ? fn() : writeTx(db, fn));
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };

  // ---- 项目会话（读 nweb_chat_conv：只读，不改聊天的表）----
  // 某个 bot 的全部项目会话（活跃成员 = 主人）。→ [{ uid, title, owner_id, created_ms }]
  const projectConvs = (bot) => db.prepare(`SELECT c.uid, c.title, c.icon, c.icon_color, m.user_id AS owner_id, c.created_ms FROM nweb_chat_conv c
      JOIN nweb_chat_member m ON m.conv_id = c.id AND m.left_ms IS NULL
      WHERE c.type = 'assistant' AND c.agent_bot = ? ORDER BY c.id`).all(bot);
  const projectConv = (bot, uid) => db.prepare(`SELECT c.uid, c.title, c.icon, c.icon_color, m.user_id AS owner_id, c.created_ms FROM nweb_chat_conv c
      JOIN nweb_chat_member m ON m.conv_id = c.id AND m.left_ms IS NULL
      WHERE c.type = 'assistant' AND c.agent_bot = ? AND c.uid = ?`).get(bot, uid) ?? null;

  // ---- 项目设置 ----
  const keywordsOf = (uid) => {
    const r = db.prepare('SELECT keywords FROM nweb_work_project WHERE conv_uid = ?').get(uid);
    return r && r.keywords !== null ? parse(r.keywords) : null; // null = 没设（用默认）
  };
  const setKeywords = (uid, keywords) => db.prepare(`INSERT INTO nweb_work_project (conv_uid, keywords, updated_ms) VALUES (?, ?, ?)
      ON CONFLICT (conv_uid) DO UPDATE SET keywords = excluded.keywords, updated_ms = excluded.updated_ms`).run(uid, keywords === null ? null : JSON.stringify(keywords), now());
  const keywordsSettings = () => new Map(db.prepare('SELECT conv_uid, keywords FROM nweb_work_project').all().map((r) => [r.conv_uid, r.keywords === null ? null : parse(r.keywords)]));
  const settingsVersion = () => db.prepare('SELECT coalesce(max(updated_ms), 0) AS t, count(*) AS n FROM nweb_work_project').get();

  // ---- 快照 ----
  const getSnapshot = (key) => {
    const r = db.prepare('SELECT data, hash, version, updated_ms FROM nweb_work_snapshot WHERE project_key = ?').get(key);
    return r ? { data: parse(r.data), hash: r.hash, version: r.version, updatedMs: r.updated_ms } : null;
  };
  const snapshotKeys = () => db.prepare('SELECT project_key FROM nweb_work_snapshot').all().map((r) => r.project_key);
  const snapshotHashes = () => new Map(db.prepare('SELECT project_key, hash FROM nweb_work_snapshot').all().map((r) => [r.project_key, r.hash]));
  // 写一个项目的快照：内容没变（hash 相同）就不动版本号。→ { changed, version }
  function putSnapshot(key, data, hash) {
    return tx(() => {
      const cur = db.prepare('SELECT hash, version FROM nweb_work_snapshot WHERE project_key = ?').get(key);
      if (cur && cur.hash === hash) return { changed: false, version: cur.version };
      const version = (cur?.version ?? 0) + 1;
      db.prepare(`INSERT INTO nweb_work_snapshot (project_key, data, hash, version, updated_ms) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (project_key) DO UPDATE SET data = excluded.data, hash = excluded.hash, version = excluded.version, updated_ms = excluded.updated_ms`)
        .run(key, JSON.stringify(data), hash, version, now());
      return { changed: true, version };
    });
  }
  const removeSnapshot = (key) => db.prepare('DELETE FROM nweb_work_snapshot WHERE project_key = ?').run(key).changes > 0;

  // ---- 卡详情 ----
  const getCard = (id) => {
    const r = db.prepare('SELECT data, updated_ms FROM nweb_work_card WHERE card_id = ?').get(id);
    return r ? { data: parse(r.data), updatedMs: r.updated_ms } : null;
  };
  const cardHashes = () => new Map(db.prepare('SELECT card_id, hash FROM nweb_work_card').all().map((r) => [r.card_id, r.hash]));
  function putCard(id, data, hash) {
    const cur = db.prepare('SELECT hash FROM nweb_work_card WHERE card_id = ?').get(id);
    if (cur && cur.hash === hash) return false;
    db.prepare(`INSERT INTO nweb_work_card (card_id, data, hash, updated_ms) VALUES (?, ?, ?, ?)
        ON CONFLICT (card_id) DO UPDATE SET data = excluded.data, hash = excluded.hash, updated_ms = excluded.updated_ms`).run(id, JSON.stringify(data), hash, now());
    return true;
  }
  const removeCard = (id) => db.prepare('DELETE FROM nweb_work_card WHERE card_id = ?').run(id).changes > 0;
  // 全量快照时：不在这次名单里的卡详情删掉（看板上没了，就不留）。
  function keepOnlyCards(ids) {
    const keep = new Set(ids);
    const gone = db.prepare('SELECT card_id FROM nweb_work_card').all().map((r) => r.card_id).filter((id) => !keep.has(id));
    for (const id of gone) removeCard(id);
    return gone;
  }

  // ---- 状态（键值）----
  const getState = (key) => { const r = db.prepare('SELECT value FROM nweb_work_state WHERE key = ?').get(key); return r ? parse(r.value) : null; };
  const setState = (key, value) => db.prepare(`INSERT INTO nweb_work_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, JSON.stringify(value));

  // ---- 令牌（只存摘要）----
  const insertToken = ({ kind, digest, label, createdBy }) => {
    const r = db.prepare('INSERT INTO nweb_work_token (kind, digest, label, created_ms, created_by) VALUES (?, ?, ?, ?, ?)').run(kind, digest, label, now(), createdBy);
    return Number(r.lastInsertRowid);
  };
  const activeTokenDigests = (kind) => db.prepare('SELECT id, digest FROM nweb_work_token WHERE kind = ? AND revoked_ms IS NULL ORDER BY id').all(kind);
  const listTokens = () => db.prepare('SELECT id, kind, label, created_ms, created_by, last_used_ms, revoked_ms FROM nweb_work_token ORDER BY id').all();
  const revokeToken = (id) => db.prepare('UPDATE nweb_work_token SET revoked_ms = ? WHERE id = ? AND revoked_ms IS NULL').run(now(), id).changes > 0;
  const touchToken = (id) => db.prepare('UPDATE nweb_work_token SET last_used_ms = ? WHERE id = ?').run(now(), id);

  return {
    tx, projectConvs, projectConv,
    keywordsOf, setKeywords, keywordsSettings, settingsVersion,
    getSnapshot, snapshotKeys, snapshotHashes, putSnapshot, removeSnapshot,
    getCard, cardHashes, putCard, removeCard, keepOnlyCards,
    getState, setState,
    insertToken, activeTokenDigests, listTokens, revokeToken, touchToken,
  };
}
