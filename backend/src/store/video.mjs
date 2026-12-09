// 视频上传 / 截取 / 拍摄（0.6.11，10-视频与嵌入-接口契约.md）的四张 nweb_ 表和它们的 SQL。
//   nweb_video_upload   分片上传与发布前的草稿（文件在库文件夹下的 .nweb-pending/ 里，Emby 看不到）
//   nweb_video_job      截取 / 发布任务（进程重启后续跑）
//   nweb_video_capture  拍摄：等着自动发出的帧
//   nweb_video_file     经 NWEB 进库的文件（谁传的 / 截的；回收文件夹里的也在这里）
// 时间一律毫秒。*_json 列是 JSON 文本，读出来已解析。

import { writeTx } from '../db.mjs';

export const VIDEO_MIGRATION = Object.freeze({
  version: 48,
  statements: [
    `CREATE TABLE nweb_video_upload (
       id TEXT PRIMARY KEY,
       user_id INTEGER NOT NULL,
       status TEXT NOT NULL,
       file_name TEXT NOT NULL,
       size INTEGER NOT NULL,
       last_modified INTEGER,
       library_id TEXT NOT NULL,
       location TEXT NOT NULL,
       chunk_size INTEGER NOT NULL,
       received_json TEXT NOT NULL DEFAULT '[]',
       meta_json TEXT NOT NULL DEFAULT '{}',
       trim_json TEXT,
       cover_json TEXT,
       probe_json TEXT,
       item_id TEXT,
       job_id TEXT,
       error_json TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_video_upload_user ON nweb_video_upload (user_id, status)`,
    `CREATE TABLE nweb_video_job (
       id TEXT PRIMARY KEY,
       user_id INTEGER NOT NULL,
       kind TEXT NOT NULL,
       status TEXT NOT NULL,
       progress REAL,
       mode TEXT,
       source_json TEXT NOT NULL,
       request_json TEXT NOT NULL,
       state_json TEXT NOT NULL DEFAULT '{}',
       result_json TEXT,
       error_json TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_video_job_user ON nweb_video_job (user_id, status)`,
    `CREATE TABLE nweb_video_capture (
       id TEXT PRIMARY KEY,
       user_id INTEGER NOT NULL,
       status TEXT NOT NULL,
       item_id TEXT NOT NULL,
       position_sec REAL NOT NULL,
       title TEXT NOT NULL,
       visibility TEXT NOT NULL,
       frame_source TEXT NOT NULL,
       image_type TEXT NOT NULL,
       post_uid TEXT,
       send_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_video_capture_due ON nweb_video_capture (status, send_at)`,
    `CREATE TABLE nweb_video_file (
       id TEXT PRIMARY KEY,
       owner_id INTEGER NOT NULL,
       kind TEXT NOT NULL,
       library_id TEXT NOT NULL,
       location TEXT NOT NULL,
       path TEXT NOT NULL,
       item_id TEXT,
       title TEXT NOT NULL,
       size INTEGER NOT NULL DEFAULT 0,
       status TEXT NOT NULL DEFAULT 'active',
       trash_path TEXT,
       deleted_at INTEGER,
       created_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_video_file_owner ON nweb_video_file (owner_id, status, created_at)`,
    `CREATE INDEX nweb_video_file_item ON nweb_video_file (item_id)`,
    // 附件的拍摄位置（契约「追加 A」）：前端交上来的 lat / lng / takenAt，有才有行。SQL 在 store/attachments.mjs。
    `CREATE TABLE nweb_attachment_geo (
       attachment_id INTEGER PRIMARY KEY,
       lat REAL,
       lng REAL,
       taken_at INTEGER
     )`,
    // 动态里按引用附的图库媒体（契约「追加 B」）。SQL 在 store/media-refs.mjs。
    `CREATE TABLE nweb_post_media_ref (
       id TEXT PRIMARY KEY,
       memo_id INTEGER NOT NULL,
       position INTEGER NOT NULL,
       provider TEXT NOT NULL,
       item_id TEXT NOT NULL,
       type TEXT NOT NULL,
       width INTEGER,
       height INTEGER,
       lat REAL,
       lng REAL,
       taken_at INTEGER,
       created_ts INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_post_media_ref_memo ON nweb_post_media_ref (memo_id, position)`,
    // 「这个图库条目被动态用过」的记号（契约「追加 C」）：发布时记下，之后删动态也不撤销。刷图的随机模式不再抽它，删除 / 清理它会被拒绝。
    `CREATE TABLE nweb_media_used (
       provider TEXT NOT NULL,
       item_id TEXT NOT NULL,
       memo_uid TEXT,
       user_id INTEGER,
       used_at INTEGER NOT NULL,
       PRIMARY KEY (provider, item_id)
     )`,
  ],
});

const parse = (text, dflt = null) => { if (text === null || text === undefined) return dflt; try { return JSON.parse(text); } catch { return dflt; } };
const dump = (v) => (v === null || v === undefined ? null : JSON.stringify(v));

// 列名（下划线）↔ 属性名（小驼峰）；json 列自动编解码。
function table(db, name, cols, jsonCols) {
  const camel = (c) => c.replace(/_json$/, '').replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  const props = cols.map(camel);
  const fromRow = (r) => (r ? Object.fromEntries(cols.map((c, i) => [props[i], jsonCols.includes(c) ? parse(r[c]) : r[c]])) : null);
  const toCol = (prop) => cols[props.indexOf(prop)];
  const enc = (c, v) => (jsonCols.includes(c) ? dump(v) : (v ?? null));
  return {
    fromRow,
    get: (id) => fromRow(db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id)),
    insert(obj) {
      const used = cols.filter((c, i) => obj[props[i]] !== undefined);
      writeTx(db, () => db.prepare(`INSERT INTO ${name} (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
        .run(...used.map((c) => enc(c, obj[camel(c)]))));
      return this.get(obj.id);
    },
    update(id, patch) {
      const keys = Object.keys(patch).filter((k) => toCol(k));
      if (keys.length === 0) return this.get(id);
      writeTx(db, () => db.prepare(`UPDATE ${name} SET ${keys.map((k) => `${toCol(k)} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map((k) => enc(toCol(k), patch[k])), id));
      return this.get(id);
    },
    remove: (id) => writeTx(db, () => db.prepare(`DELETE FROM ${name} WHERE id = ?`).run(id)),
    where: (sql, ...args) => db.prepare(`SELECT * FROM ${name} WHERE ${sql}`).all(...args).map(fromRow),
    count: (sql, ...args) => db.prepare(`SELECT count(*) AS n FROM ${name} WHERE ${sql}`).get(...args).n,
  };
}

export function createVideoStore(db) {
  const uploads = table(db, 'nweb_video_upload',
    ['id', 'user_id', 'status', 'file_name', 'size', 'last_modified', 'library_id', 'location', 'chunk_size', 'received_json', 'meta_json', 'trim_json',
      'cover_json', 'probe_json', 'item_id', 'job_id', 'error_json', 'created_at', 'updated_at', 'expires_at'],
    ['received_json', 'meta_json', 'trim_json', 'cover_json', 'probe_json', 'error_json']);
  const jobs = table(db, 'nweb_video_job',
    ['id', 'user_id', 'kind', 'status', 'progress', 'mode', 'source_json', 'request_json', 'state_json', 'result_json', 'error_json', 'created_at', 'updated_at'],
    ['source_json', 'request_json', 'state_json', 'result_json', 'error_json']);
  const captures = table(db, 'nweb_video_capture',
    ['id', 'user_id', 'status', 'item_id', 'position_sec', 'title', 'visibility', 'frame_source', 'image_type', 'post_uid', 'send_at', 'created_at', 'updated_at'], []);
  const files = table(db, 'nweb_video_file',
    ['id', 'owner_id', 'kind', 'library_id', 'location', 'path', 'item_id', 'title', 'size', 'status', 'trash_path', 'deleted_at', 'created_at'], []);

  return {
    uploads: {
      ...uploads,
      // 同一个人、同一个文件（名字 + 大小 + 修改时间 + 库）还没传完的那一个（续传用）。
      findResumable: (userId, { fileName, size, lastModified, libraryId }, now) => uploads.where(
        `user_id = ? AND status = 'uploading' AND file_name = ? AND size = ? AND library_id = ? AND ifnull(last_modified, -1) = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
        userId, fileName, size, libraryId, lastModified ?? -1, now)[0] ?? null,
      listOpen: (userId) => uploads.where(`user_id = ? AND status IN ('uploading','pending','publishing','failed') ORDER BY created_at DESC`, userId),
      countUploading: (userId, now) => uploads.count(`user_id = ? AND status = 'uploading' AND expires_at > ?`, userId, now),
      listExpired: (now) => uploads.where(`status = 'uploading' AND expires_at <= ?`, now),
    },
    jobs: {
      ...jobs,
      listFor: (userId, { active, since }) => (active
        ? jobs.where(`user_id = ? AND status IN ('queued','running','importing') ORDER BY created_at DESC`, userId)
        : jobs.where(`user_id = ? AND (status IN ('queued','running','importing') OR updated_at >= ?) ORDER BY created_at DESC LIMIT 100`, userId, since)),
      countActive: (userId) => jobs.count(`user_id = ? AND status IN ('queued','running')`, userId),
      listUnfinished: () => jobs.where(`status IN ('queued','running','importing') ORDER BY created_at ASC`),
    },
    captures: {
      ...captures,
      listScheduled: () => captures.where(`status = 'scheduled' ORDER BY send_at ASC`),
      listStaleHeld: (before) => captures.where(`status = 'held' AND updated_at < ?`, before),
      countSince: (userId, since) => captures.count(`user_id = ? AND created_at >= ?`, userId, since),
      // 抢占式改状态：只有当前是 from 才改成 to，返回是否改成了（自动发出和「点胶囊」同时到时只有一个赢）。
      transition(id, from, to, now) {
        return writeTx(db, () => db.prepare(`UPDATE nweb_video_capture SET status = ?, updated_at = ? WHERE id = ? AND status = ?`).run(to, now, id, from).changes === 1);
      },
    },
    files: {
      ...files,
      byItem: (itemId) => files.where(`item_id = ? AND status = 'active' LIMIT 1`, itemId)[0] ?? null,
      isTrashed: (itemId) => files.count(`item_id = ? AND status = 'trashed'`, itemId) > 0,
      trashedItemIds: (libraryId) => db.prepare(`SELECT item_id FROM nweb_video_file WHERE library_id = ? AND status = 'trashed' AND item_id IS NOT NULL`).all(libraryId).map((r) => r.item_id),
      listMine: (ownerId, { before = Number.MAX_SAFE_INTEGER, limit = 50 }) => files.where(
        `owner_id = ? AND status = 'active' AND item_id IS NOT NULL AND created_at < ? ORDER BY created_at DESC LIMIT ?`, ownerId, before, limit),
      listTrash: () => files.where(`status = 'trashed' ORDER BY deleted_at DESC`),
    },
  };
}
