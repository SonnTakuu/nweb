// 隔离账号（示例账号，给审核员用）：只记 user id，不改 Memos 的 user 表结构。规则见 store/acl.mjs 的 sameSide。
export const ISOLATION_MIGRATION = {
  version: 90,
  statements: [
    `CREATE TABLE nweb_isolated_user (user_id INTEGER PRIMARY KEY, created_ts INTEGER NOT NULL)`,
  ],
};
