// Sora 写作 / 手记入口的个人操作偏好。
// 每一行只属于操作它的成员；不把共同草稿的其他参与者偏好写进同一行。
export const SORA_PREFERENCE_MIGRATION = {
  version: 82,
  statements: [
    `CREATE TABLE nweb_sora_preference_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('published', 'dismissed', 'rephrase')),
      kind TEXT NOT NULL CHECK (kind IN ('trip', 'meal', 'outing', 'diary', 'mood', 'health', 'unknown')),
      candidate_id TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_sora_preference_user ON nweb_sora_preference_event (user_id, created_at DESC, id DESC)`,
    `CREATE INDEX nweb_sora_preference_summary ON nweb_sora_preference_event (user_id, kind, action, created_at DESC)`,
    // 这些是可以准确归到某一位成员的既有操作：每位成员的 dismissed 行
    // 本来就独立保存；published 只迁移旧的个人卡（group_id 为空）。
    // 共享草稿发布时整组行会一起变成 published，旧数据没有发布者，不能把它猜给全组。
    `INSERT INTO nweb_sora_preference_event (user_id, action, kind, candidate_id, created_at)
      SELECT user_id, 'dismissed', COALESCE(kind, 'diary'), candidate_id,
        COALESCE(handled_at, updated_at, created_at)
      FROM nweb_candidate WHERE state='dismissed'`,
    `INSERT INTO nweb_sora_preference_event (user_id, action, kind, candidate_id, created_at)
      SELECT user_id, 'published', COALESCE(kind, 'diary'), candidate_id,
        COALESCE(handled_at, updated_at, created_at)
      FROM nweb_candidate WHERE state='published' AND group_id IS NULL`,
  ],
};


