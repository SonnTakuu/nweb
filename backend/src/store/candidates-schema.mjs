// 动态候选卡（T-056）。只保存网页需要的 Sora 草稿字段和处理状态。
export const CANDIDATES_MIGRATION = {
  version: 64,
  statements: [
    `CREATE TABLE nweb_candidate (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      candidate_id TEXT NOT NULL,
      title TEXT NOT NULL,
      draft TEXT NOT NULL,
      image_url TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dismissed', 'published')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      handled_at INTEGER,
      UNIQUE (user_id, candidate_id)
    )`,
    `CREATE INDEX nweb_candidate_active ON nweb_candidate (user_id, state, expires_at, updated_at DESC)`,
  ],
};

// v70：Sora 共享候选只保存候选卡和真实共同草稿的 uid。正文、照片和参与者
// 都由 memo / nweb_post_coedit 作为唯一来源，候选表不复制一份媒体或 ACL。
const SHARED_CANDIDATE_STATEMENTS = [
  `ALTER TABLE nweb_candidate ADD COLUMN group_id TEXT`,
  `ALTER TABLE nweb_candidate ADD COLUMN draft_post_id TEXT`,
  `ALTER TABLE nweb_candidate ADD COLUMN notify_claimed INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX nweb_candidate_group ON nweb_candidate (group_id, user_id, state)`,
  `CREATE INDEX nweb_candidate_draft_post ON nweb_candidate (draft_post_id)`,
  `CREATE INDEX nweb_post_media_source ON nweb_post_media_ref (provider, server_id, item_id)`,
];

// v70 同一原子迁移的第二段（s1b）：Sora 自动成稿的节流和回避记录。
// 日额度按 NWeb 用户和运行服务的当地日计算，不绑定 Immich server_id；
// 旧共享卡也按 created_at 计入。拒绝记录直接保留在候选行（state /
// handled_at / kind / group_id）中，避免再造一张会和候选状态分叉的冷却表。
// nweb_sora_event 是归组索引的唯一来源，照片索引和首轮 baseline 由归组层写入。
const SORA_CANDIDATE_STATEMENTS = [
  `ALTER TABLE nweb_candidate ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('trip', 'meal', 'outing'))`,
  `ALTER TABLE nweb_candidate ADD COLUMN deferred_members_json TEXT NOT NULL DEFAULT '[]'`,
  `CREATE INDEX nweb_candidate_sora_quota ON nweb_candidate (user_id, created_at) WHERE group_id IS NOT NULL`,
  `CREATE INDEX nweb_candidate_sora_dismissed ON nweb_candidate (user_id, kind, handled_at) WHERE state='dismissed'`,
  `CREATE TABLE nweb_sora_event (
    group_id TEXT PRIMARY KEY,
    kind TEXT,
    started_at INTEGER,
    ended_at INTEGER,
    photo_count INTEGER,
    photos_json TEXT,
    baseline INTEGER NOT NULL DEFAULT 0
  )`,
];

// 只有下面的组合迁移注册到 MIGRATIONS，这样 shared 与 s1b DDL 必须按顺序在同一个事务内完成。
export const SORA_CANDIDATES_MIGRATION = {
  version: 70,
  statements: [...SHARED_CANDIDATE_STATEMENTS, ...SORA_CANDIDATE_STATEMENTS],
};
