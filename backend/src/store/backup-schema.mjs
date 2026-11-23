// 照片备份（BI3）的建表迁移 v53。SQL 的使用方和每张表的说明在 store/backup.mjs。
// 这个文件不能 import db.mjs（db.mjs 引用它）。v52 归 projects 线。

export const BACKUP_MIGRATION = Object.freeze({
  version: 53,
  statements: [
    `CREATE TABLE nweb_backup_device (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL DEFAULT '',
      purpose TEXT NOT NULL DEFAULT 'photo-background-upload',
      server_id TEXT NOT NULL,
      immich_user_id TEXT NOT NULL,
      bound_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX nweb_backup_device_user ON nweb_backup_device (user_id)`,
    `CREATE TABLE nweb_backup_live (
      user_id INTEGER NOT NULL,
      server_id TEXT NOT NULL,
      immich_user_id TEXT NOT NULL,
      live_hash TEXT NOT NULL,
      photo_asset_id TEXT,
      video_asset_id TEXT,
      linked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, server_id, immich_user_id, live_hash)
    )`,
    `CREATE TABLE nweb_backup_upload (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      device_id TEXT,
      meta_json TEXT NOT NULL,
      length INTEGER,
      received INTEGER NOT NULL DEFAULT 0,
      interop TEXT NOT NULL DEFAULT '',
      style TEXT NOT NULL DEFAULT 'complete',
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_backup_upload_user ON nweb_backup_upload (user_id)`,
    `CREATE TABLE nweb_backup_report (
      user_id INTEGER NOT NULL,
      device_key TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      os TEXT NOT NULL DEFAULT '',
      counts_json TEXT NOT NULL DEFAULT '{}',
      last_run_at TEXT,
      last_run_kind TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_key)
    )`,
  ],
});
