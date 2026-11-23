// T-055：家人两两共享档位。user_a/user_b 用数值排序后保存，保证双方看到同一份设置。
// level=posts 是默认档位；library 才允许照片库，并继续受关系图的相识日限制。
export const FAMILY_SHARING_MIGRATION = Object.freeze({
  version: 67,
  statements: [
    `CREATE TABLE nweb_family_share (
      user_a INTEGER NOT NULL,
      user_b INTEGER NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('posts','library')),
      updated_at INTEGER NOT NULL,
      updated_by INTEGER NOT NULL,
      PRIMARY KEY (user_a, user_b),
      CHECK (user_a < user_b)
    )`,
    `CREATE INDEX nweb_family_share_b ON nweb_family_share (user_b, user_a)`,
  ],
});
