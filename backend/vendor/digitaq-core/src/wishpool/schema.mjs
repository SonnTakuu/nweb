// 许愿池的表（T-373，接口约定 §1）。只加不删；时间一律 ISO 8601 UTC 文本。迁移号由宿主定：wishpoolMigration(n)。
export const WISHPOOL_TABLE_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS dq_wish_pool (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wisher_sub TEXT NOT NULL,
  name TEXT NOT NULL,
  descr TEXT NOT NULL DEFAULT '',
  yen_target INTEGER NOT NULL,
  color TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','funded','redeemed','used')),
  client_id TEXT,
  created_at TEXT NOT NULL, funded_at TEXT, redeemed_at TEXT, used_at TEXT
)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS dq_wish_pool_client ON dq_wish_pool(wisher_sub, client_id) WHERE client_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS dq_wish_pool_wisher ON dq_wish_pool(wisher_sub, id)',
  'CREATE TABLE IF NOT EXISTS dq_wish_viewer (pool_id INTEGER NOT NULL, sub TEXT NOT NULL, PRIMARY KEY (pool_id, sub))',
  'CREATE INDEX IF NOT EXISTS dq_wish_viewer_sub ON dq_wish_viewer(sub, pool_id)',
  'CREATE TABLE IF NOT EXISTS dq_wish_cowisher (pool_id INTEGER NOT NULL, sub TEXT NOT NULL, PRIMARY KEY (pool_id, sub))',
  'CREATE INDEX IF NOT EXISTS dq_wish_cowisher_sub ON dq_wish_cowisher(sub, pool_id)',
  `CREATE TABLE IF NOT EXISTS dq_wish_sponsorship (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL, sponsor_sub TEXT NOT NULL,
  yen_offered INTEGER NOT NULL, yen_accepted INTEGER NOT NULL, coupons INTEGER NOT NULL,
  client_id TEXT, created_at TEXT NOT NULL
)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS dq_wish_sponsorship_client ON dq_wish_sponsorship(sponsor_sub, client_id) WHERE client_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS dq_wish_sponsorship_pool ON dq_wish_sponsorship(pool_id, id)',
  `CREATE TABLE IF NOT EXISTS dq_wish_deposit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL, sub TEXT NOT NULL, delta INTEGER NOT NULL,
  client_id TEXT NOT NULL, created_at TEXT NOT NULL
)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS dq_wish_deposit_client ON dq_wish_deposit(sub, client_id)',
  'CREATE INDEX IF NOT EXISTS dq_wish_deposit_pool ON dq_wish_deposit(pool_id, sub)',
  `CREATE TABLE IF NOT EXISTS dq_wish_card (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL UNIQUE, holder_sub TEXT NOT NULL,
  price_coupons INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','used')),
  created_at TEXT NOT NULL, used_at TEXT
)`,
  'CREATE INDEX IF NOT EXISTS dq_wish_card_holder ON dq_wish_card(holder_sub, id)',
  `CREATE TABLE IF NOT EXISTS dq_wish_share (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL, sponsor_sub TEXT NOT NULL, coupons INTEGER NOT NULL,
  created_at TEXT NOT NULL, acked_at TEXT,
  UNIQUE (pool_id, sponsor_sub)
)`,
  'CREATE INDEX IF NOT EXISTS dq_wish_share_pending ON dq_wish_share(sponsor_sub, acked_at)',
]);

export const WISHPOOL_TABLES = Object.freeze(['dq_wish_pool', 'dq_wish_viewer', 'dq_wish_cowisher', 'dq_wish_sponsorship', 'dq_wish_deposit', 'dq_wish_card', 'dq_wish_share']);

export function wishpoolMigration(version) {
  return Object.freeze({ version, tables: WISHPOOL_TABLES, statements: WISHPOOL_TABLE_SQL });
}

export function ensureWishpoolSchema(db) {
  for (const s of WISHPOOL_TABLE_SQL) db.exec(s);
}
