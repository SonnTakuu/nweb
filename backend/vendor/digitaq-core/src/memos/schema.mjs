// memos 存储的表结构：Memos 0.26.2 的 10 张表（原样，见 memos-0.26.2-LATEST.sql）＋memos 存储会读写的 nweb_ 附表。
//
// 两种用法：
// 1. 全新的库：ensureMemosSchema(db) 建全部表并写默认实例设置（与 NWEB 建库时一致）。
// 2. 已有部分 Memos 表的宿主库（例如 Sora：已有 system_setting / user / user_setting / attachment）：
//    只补缺的表（CREATE TABLE IF NOT EXISTS），已有的表不改；实例设置只补缺的键（INSERT OR IGNORE）。
//    已有表缺列时抛错，不擅自改结构。
// NWEB 自己的库仍由 NWEB 的迁移建（结构相同，NWEB 侧有测试核对两边一致）。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProto } from './codec.mjs';
import { tableExists, columnsOf } from '../db.mjs';

export const MEMOS_SCHEMA_SQL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'memos-0.26.2-LATEST.sql'), 'utf8');
export const MEMOS_TABLES = Object.freeze(['system_setting', 'user', 'user_setting', 'memo', 'memo_relation', 'attachment', 'activity', 'idp', 'inbox', 'reaction']);
// 0.26.2 全新建库时 BASIC.schemaVersion 写的值（见 NWEB db.mjs 的说明）。
export const MEMOS_SCHEMA_VERSION = '0.26.5';
export const DEFAULT_REACTIONS = Object.freeze(['👍', '👎', '❤️', '🎉', '😄', '😕', '😢', '😡']);

// memos 存储（memos / attachments / coedit / memo-location / search）会读写的 NWEB 附表，结构与 NWEB 迁移后的最终形状一致。
export const EXTENSION_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS nweb_post_fav (user_id INTEGER NOT NULL, memo_uid TEXT NOT NULL, created_ts INTEGER NOT NULL, PRIMARY KEY (user_id, memo_uid))`,
  `CREATE INDEX IF NOT EXISTS nweb_post_fav_by_time ON nweb_post_fav (user_id, created_ts DESC, memo_uid DESC)`,
  `CREATE TABLE IF NOT EXISTS nweb_attachment_meta (attachment_id INTEGER PRIMARY KEY, width INTEGER NOT NULL, height INTEGER NOT NULL, created_ts INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS nweb_attachment_geo (attachment_id INTEGER PRIMARY KEY, lat REAL, lng REAL, taken_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS nweb_memo_location (
    memo_id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '', hide_coords INTEGER NOT NULL DEFAULT 0, updated_ts INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS nweb_post_media_ref (
    id TEXT PRIMARY KEY, memo_id INTEGER NOT NULL, position INTEGER NOT NULL, provider TEXT NOT NULL, item_id TEXT NOT NULL, type TEXT NOT NULL,
    width INTEGER, height INTEGER, lat REAL, lng REAL, taken_at INTEGER, created_ts INTEGER NOT NULL,
    added_by INTEGER, binding_user_id TEXT, server_id TEXT)`,
  `CREATE INDEX IF NOT EXISTS nweb_post_media_ref_memo ON nweb_post_media_ref (memo_id, position)`,
  `CREATE TABLE IF NOT EXISTS nweb_post_revisions (
    post_uid TEXT NOT NULL, rev INTEGER NOT NULL, editor_id INTEGER NOT NULL, at INTEGER NOT NULL, content TEXT NOT NULL,
    media_json TEXT NOT NULL, summary TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (post_uid, rev))`,
  `CREATE TABLE IF NOT EXISTS nweb_post_coedit (
    post_uid TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, contributors_json TEXT NOT NULL DEFAULT '[]', unavailable_attachments_json TEXT,
    participants_json TEXT NOT NULL DEFAULT '[]', draft INTEGER NOT NULL DEFAULT 0, media_order_json TEXT NOT NULL DEFAULT '[]')`,
  // 动态候选卡（Sora 草稿）：memos 的「最新」列表要排除已收起的自动草稿，所以列表 SQL 会读它。
  `CREATE TABLE IF NOT EXISTS nweb_candidate (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, candidate_id TEXT NOT NULL, title TEXT NOT NULL, draft TEXT NOT NULL,
    image_url TEXT NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dismissed', 'published')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, handled_at INTEGER,
    group_id TEXT, draft_post_id TEXT, notify_claimed INTEGER NOT NULL DEFAULT 0,
    kind TEXT CHECK (kind IS NULL OR kind IN ('trip', 'meal', 'outing')), deferred_members_json TEXT NOT NULL DEFAULT '[]',
    UNIQUE (user_id, candidate_id))`,
  `CREATE INDEX IF NOT EXISTS nweb_candidate_draft_post ON nweb_candidate (draft_post_id)`,
  `CREATE INDEX IF NOT EXISTS nweb_idx_inbox_receiver ON inbox (receiver_id, status, created_ts DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS nweb_idx_memo_creator_status ON memo (creator_id, row_status, created_ts)`,
]);
export const EXTENSION_TABLES = Object.freeze(['nweb_post_fav', 'nweb_attachment_meta', 'nweb_attachment_geo', 'nweb_memo_location', 'nweb_post_media_ref', 'nweb_post_revisions', 'nweb_post_coedit', 'nweb_candidate']);

/** Memos 建库脚本 → 一条条「没有才建」的语句。 */
export function memosTableStatements() {
  return MEMOS_SCHEMA_SQL.split(';').map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean)
    .map((s) => s.replace(/^CREATE TABLE (\w+)/, 'CREATE TABLE IF NOT EXISTS $1').replace(/^CREATE INDEX (\w+)/, 'CREATE INDEX IF NOT EXISTS $1'));
}

/** 每张 Memos 表应有的列（从建库脚本里在内存库上量出来）。 */
let expected = null;
export async function expectedColumns(DatabaseSync) {
  if (expected) return expected;
  const m = new DatabaseSync(':memory:');
  m.exec(MEMOS_SCHEMA_SQL);
  for (const s of EXTENSION_STATEMENTS) m.exec(s);
  expected = Object.fromEntries([...MEMOS_TABLES, ...EXTENSION_TABLES].map((t) => [t, [...columnsOf(m, t)]]));
  m.close();
  return expected;
}

/** 已有表缺哪些列：{ table: [col…] }；都齐返回 {}。 */
export function missingColumns(db, expectedMap) {
  const out = {};
  for (const [t, cols] of Object.entries(expectedMap)) {
    if (!tableExists(db, t)) continue;
    const have = columnsOf(db, t);
    const miss = cols.filter((c) => !have.has(c));
    if (miss.length) out[t] = miss;
  }
  return out;
}

/**
 * 建（补）memos 存储需要的表与默认实例设置。幂等。在调用方的事务里执行也可以。
 * storage：附件默认存法（'LOCAL' 本地文件，或 'DATABASE'）。
 * 返回 { created: [新建的表…] }。
 */
export function ensureMemosSchema(db, { storage = 'LOCAL', fts = true } = {}) {
  const before = new Set([...MEMOS_TABLES, ...EXTENSION_TABLES].filter((t) => tableExists(db, t)));
  for (const s of memosTableStatements()) db.exec(s);
  for (const s of EXTENSION_STATEMENTS) db.exec(s);
  const put = db.prepare('INSERT OR IGNORE INTO system_setting (name, value) VALUES (?, ?)');
  put.run('BASIC', encodeProto('InstanceBasicSetting', { schemaVersion: MEMOS_SCHEMA_VERSION }));
  put.run('GENERAL', encodeProto('InstanceGeneralSetting', { disallowUserRegistration: true }));
  put.run('MEMO_RELATED', encodeProto('InstanceMemoRelatedSetting', { contentLengthLimit: 8192, reactions: DEFAULT_REACTIONS }));
  put.run('STORAGE', encodeProto('InstanceStorageSetting', { storageType: storage, filepathTemplate: 'assets/{timestamp}_{filename}', uploadSizeLimitMb: 30 }));
  // 全文索引（FTS5 + trigram）。没有 FTS5 的构建：不建，搜索退回 LIKE（search.mjs 启动时看表在不在）。
  if (fts && !tableExists(db, 'nweb_memo_fts')) {
    try {
      db.exec(`CREATE VIRTUAL TABLE nweb_memo_fts USING fts5(body, files, tokenize = 'trigram')`);
      db.exec(`INSERT INTO nweb_memo_fts (rowid, body, files)
               SELECT m.id, m.content, coalesce((SELECT group_concat(a.filename, ' ') FROM attachment a WHERE a.memo_id = m.id), '') FROM memo m`);
    } catch {}
  }
  return { created: [...MEMOS_TABLES, ...EXTENSION_TABLES].filter((t) => !before.has(t)) };
}
