// Applied by the owning migration; timestamps are Unix seconds.
export const statements = [
  `CREATE TABLE nweb_photo_pending_refs (
    ref_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
    local_id TEXT NOT NULL, preview_attachment_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, bound_at INTEGER, asset_id TEXT, server_id TEXT,
    notified_at INTEGER, overdue_notified_at INTEGER
  )`,
  `CREATE INDEX nweb_photo_pending_lookup ON nweb_photo_pending_refs (user_id, device_id, local_id, bound_at)`,
  `CREATE INDEX nweb_photo_pending_cleanup ON nweb_photo_pending_refs (bound_at)`
];

// v56（0.6.22 共编衔接，docs/19h）：待定照片换成原件后的「稳定身份 → 原件」对照。
// 引用号不变；这张照片后来被去掉、v55 的清理又删了待定记录，作者恢复旧版时仍能认出它已经是哪张原件。
// 动态删除时一并删（store/media-refs.mjs deleteInTx）。时间是 Unix 秒。
export const PHOTO_PENDING_COEDIT_MIGRATION = Object.freeze({
  version: 56,
  statements: [
    `CREATE TABLE nweb_post_ref_bound (
      ref_id TEXT PRIMARY KEY, memo_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      asset_id TEXT NOT NULL, server_id TEXT NOT NULL, binding_user_id TEXT, bound_at INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_post_ref_bound_memo ON nweb_post_ref_bound (memo_id)`,
  ],
});
