// 协作系统 v57：只追加新表，不改既有表。见 docs/30 §5.1。
export const COLLAB_MIGRATION = Object.freeze({
  version: 57,
  statements: [
    `CREATE TABLE nweb_collab_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE nweb_collab_project (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT, conv_uid TEXT, sort INTEGER NOT NULL DEFAULT 0, archived_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL)`,
    `CREATE TABLE nweb_collab_idea (id TEXT PRIMARY KEY, num INTEGER NOT NULL UNIQUE, project_id TEXT, title TEXT NOT NULL, text TEXT NOT NULL, said TEXT NOT NULL, state TEXT NOT NULL, created_by TEXT NOT NULL, rev INTEGER NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL)`,
    `CREATE TABLE nweb_collab_ticket (id TEXT PRIMARY KEY, num INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL, type TEXT NOT NULL, flow TEXT NOT NULL, title TEXT NOT NULL, said TEXT NOT NULL, understanding TEXT NOT NULL, added TEXT NOT NULL, state TEXT NOT NULL, step_key TEXT, step_since_ms INTEGER, waiting TEXT, depends TEXT NOT NULL, next_note TEXT, from_idea TEXT, reach TEXT NOT NULL, lanes TEXT NOT NULL, rev INTEGER NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, started_ms INTEGER, closed_ms INTEGER)`,
    `CREATE TABLE nweb_collab_step (ticket_id TEXT NOT NULL, pos INTEGER NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, owners TEXT NOT NULL, state TEXT NOT NULL, done_ms INTEGER, done_by TEXT, summary TEXT, artifact TEXT, PRIMARY KEY (ticket_id, pos))`,
    `CREATE TABLE nweb_collab_card (id TEXT PRIMARY KEY, num INTEGER NOT NULL UNIQUE, ticket_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, rev INTEGER NOT NULL, notify TEXT NOT NULL, issued_ms INTEGER NOT NULL, push_handled_ms INTEGER, seen_ms INTEGER, answer TEXT, answered_ms INTEGER, reply_client_id TEXT, withdrawn_ms INTEGER, withdraw_reason TEXT)`,
    `CREATE TABLE nweb_collab_message (id TEXT PRIMARY KEY, num INTEGER NOT NULL UNIQUE, kind TEXT NOT NULL, ticket_id TEXT, project_id TEXT, text TEXT NOT NULL, created_ms INTEGER NOT NULL, read_ms INTEGER, retracted_ms INTEGER)`,
    `CREATE TABLE nweb_collab_line (msg_uid TEXT PRIMARY KEY, conv_uid TEXT NOT NULL, who TEXT NOT NULL, ctx_kind TEXT NOT NULL, ctx_id TEXT, project_id TEXT, input TEXT NOT NULL, text TEXT, created_ms INTEGER NOT NULL, recalled_ms INTEGER, inbox_seq INTEGER)`,
    `CREATE TABLE nweb_collab_inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, dedupe TEXT NOT NULL UNIQUE, ctx TEXT NOT NULL, payload TEXT NOT NULL, created_ms INTEGER NOT NULL, deliver_ms INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, taken_ms INTEGER, taken_by TEXT, lease_until_ms INTEGER, done_ms INTEGER, result TEXT)`,
    `CREATE TABLE nweb_collab_event (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, actor TEXT NOT NULL, actor_ref TEXT, obj_kind TEXT NOT NULL, obj_id TEXT NOT NULL, action TEXT NOT NULL, detail TEXT)`,
    `CREATE TABLE nweb_collab_op (op_id TEXT PRIMARY KEY, route TEXT NOT NULL, body_hash TEXT NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL, created_ms INTEGER NOT NULL)`,
    `CREATE TABLE nweb_collab_client_op (client_id TEXT PRIMARY KEY, route TEXT NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL, created_ms INTEGER NOT NULL)`,
    `CREATE TABLE nweb_collab_file (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL, created_ms INTEGER NOT NULL)`,
    `CREATE TABLE nweb_collab_token (id INTEGER PRIMARY KEY AUTOINCREMENT, digest TEXT NOT NULL UNIQUE, label TEXT, created_ms INTEGER NOT NULL, created_by INTEGER, last_used_ms INTEGER, revoked_ms INTEGER)`,
    `CREATE INDEX nweb_collab_ticket_project_state ON nweb_collab_ticket (project_id, state)`,
    `CREATE INDEX nweb_collab_card_state_issued ON nweb_collab_card (state, issued_ms)`,
    `CREATE INDEX nweb_collab_card_ticket ON nweb_collab_card (ticket_id)`,
    `CREATE INDEX nweb_collab_message_ticket_created ON nweb_collab_message (ticket_id, created_ms)`,
    `CREATE INDEX nweb_collab_message_read ON nweb_collab_message (read_ms)`,
    `CREATE INDEX nweb_collab_line_ctx_created ON nweb_collab_line (ctx_kind, ctx_id, created_ms)`,
    `CREATE INDEX nweb_collab_inbox_state_deliver ON nweb_collab_inbox (state, deliver_ms)`,
    `CREATE INDEX nweb_collab_event_obj_id ON nweb_collab_event (obj_id)`,
  ],
});

// v60（BT1，T-044）：工单的「几件事」清单与结单结果；已有工单记成「到升级时为止都看过」（read:T-…，同灵感的已读做法）；
// 回执的去处只给 Owner 看升级之后回执的（resultsShownFrom）。见 docs/30 变更。
export const COLLAB_MIGRATION_2 = Object.freeze({
  version: 60,
  statements: [
    `ALTER TABLE nweb_collab_ticket ADD COLUMN asks TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE nweb_collab_ticket ADD COLUMN result TEXT`,
    `INSERT OR IGNORE INTO nweb_collab_state (key,value) SELECT 'read:' || id, CAST(CAST(strftime('%s','now') AS INTEGER) * 1000 AS TEXT) FROM nweb_collab_ticket`,
    // Receipts acked before this point carried internal notes ("not shown in phase 1", docs/30 P7): only later acks are shown to the Owner.
    `INSERT OR IGNORE INTO nweb_collab_state (key,value) VALUES ('resultsShownFrom', CAST(CAST(strftime('%s','now') AS INTEGER) * 1000 AS TEXT))`,
  ],
});
