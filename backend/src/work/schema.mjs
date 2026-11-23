// 聊天里的「项目」的建表迁移（v52，只加不删；db.mjs 的 MIGRATIONS 里引用这一条）。各表的说明见 work/store.mjs 开头。
// 单独一个文件、不 import 任何东西：db.mjs 在模块加载时就要用到它（避免循环引用时还没初始化）。

export const WORK_MIGRATION = Object.freeze({
  version: 52,
  statements: [
    `ALTER TABLE nweb_chat_conv ADD COLUMN agent_bot TEXT`,
    `CREATE INDEX IF NOT EXISTS nweb_chat_conv_agent_bot ON nweb_chat_conv (agent_bot) WHERE agent_bot IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS nweb_work_project (
      conv_uid TEXT PRIMARY KEY,
      keywords TEXT,
      updated_ms INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS nweb_work_snapshot (
      project_key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS nweb_work_card (
      card_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      hash TEXT NOT NULL,
      updated_ms INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS nweb_work_token (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('pm', 'connector')),
      digest TEXT NOT NULL UNIQUE,
      label TEXT,
      created_ms INTEGER NOT NULL,
      created_by INTEGER,
      last_used_ms INTEGER,
      revoked_ms INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS nweb_work_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ],
});
