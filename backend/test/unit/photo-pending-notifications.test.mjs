import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { statements, PHOTO_PENDING_COEDIT_MIGRATION } from '../../src/store/photo-pending-schema.mjs';
// 0.6.24：手写的最小表结构补上 v54（共编）加的两列和 v56 的对照表。
const V54_V56 = `ALTER TABLE nweb_post_media_ref ADD COLUMN added_by INTEGER; ALTER TABLE nweb_post_media_ref ADD COLUMN binding_user_id TEXT; ${PHOTO_PENDING_COEDIT_MIGRATION.statements.join(';')}`;
import { createInbox } from '../../src/store/inbox.mjs';
import { createPhotoPendingNotifications } from '../../src/store/photo-pending-notifications.mjs';

const NOW = 2_000_000_000;
const DAY = 86400;
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE memo (id INTEGER PRIMARY KEY, uid TEXT, creator_id INTEGER);
    CREATE TABLE nweb_post_media_ref (id TEXT PRIMARY KEY, memo_id INTEGER, provider TEXT);
    CREATE TABLE activity (id INTEGER PRIMARY KEY, creator_id INTEGER, created_ts INTEGER, type TEXT, level TEXT, payload TEXT);
    CREATE TABLE inbox (id INTEGER PRIMARY KEY, created_ts INTEGER, sender_id INTEGER, receiver_id INTEGER, status TEXT, message TEXT);`);
  for (const sql of statements) db.exec(sql);
  db.exec(V54_V56);
  const inbox = createInbox(db);
  const reminders = createPhotoPendingNotifications({ db, insertSystemInTx: inbox.insertSystemInTx, now: () => NOW * 1000 });
  function add(id, user, created = NOW - 30 * DAY, { owner = user, bound = null, provider = 'pending' } = {}) {
    const memoId = db.prepare('INSERT INTO memo (uid, creator_id) VALUES (?,?)').run(`post-${id}`, owner).lastInsertRowid;
    db.prepare('INSERT INTO nweb_post_media_ref (id, memo_id, provider) VALUES (?,?,?)').run(id, memoId, provider);
    db.prepare('INSERT INTO nweb_photo_pending_refs (ref_id,user_id,device_id,local_id,preview_attachment_id,created_at,bound_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, user, 'device', 'local', 'preview', created, bound);
  }
  return { db, inbox, reminders, add };
}

test('30-day reminder goes to author once, not before boundary', () => {
  const { db, inbox, reminders, add } = setup();
  try {
    add('old', 1); add('young', 1, NOW - 30 * DAY + 1); add('other', 2);
    assert.equal(reminders.sweep(), 2);
    assert.equal(reminders.sweep(), 0);
    const one = inbox.page(1).items;
    assert.equal(one.length, 1);
    assert.deepEqual(one[0].system, { kind: 'photo_pending_overdue', ref: 'post-old', title: '照片待定引用已超过30天' });
    assert.equal(inbox.page(2).items.length, 1);
    inbox.remove(1, one[0].id);
    assert.equal(reminders.sweep(), 0);
    assert.equal(inbox.page(1).items.length, 0);
  } finally { db.close(); }
});

test('only live references owned by the author are eligible', () => {
  const { db, inbox, reminders, add } = setup();
  try {
    add('bound', 1, NOW - 31 * DAY, { bound: NOW });
    add('mismatch', 1, NOW - 31 * DAY, { owner: 2 });
    add('converted', 1, NOW - 31 * DAY, { provider: 'immich' });
    add('missing', 1, NOW - 31 * DAY);
    db.prepare('DELETE FROM memo WHERE uid=?').run('post-missing');
    assert.equal(reminders.sweep(), 0);
    assert.equal(inbox.page(1).items.length, 0);
    assert.equal(inbox.page(2).items.length, 0);
  } finally { db.close(); }
});

test('batch is bounded and subsequent passes advance', () => {
  const { db, inbox, reminders, add } = setup();
  try {
    for (let i = 0; i < 5; i++) add(`r${i}`, 1);
    assert.throws(() => reminders.sweep({ limit: 101 }), TypeError);
    assert.deepEqual([reminders.sweep({ limit: 2 }), reminders.sweep({ limit: 2 }), reminders.sweep({ limit: 2 })], [2, 2, 1]);
    assert.equal(inbox.page(1).items.length, 5);
  } finally { db.close(); }
});

test('failure rolls back the whole batch and retry delivers once', () => {
  const { db, inbox, reminders, add } = setup();
  try {
    add('r', 1);
    db.exec(`CREATE TRIGGER fail_mark BEFORE UPDATE OF overdue_notified_at ON nweb_photo_pending_refs BEGIN SELECT RAISE(ABORT, 'marker failure'); END`);
    assert.throws(() => reminders.sweep(), /marker failure/);
    assert.equal(inbox.page(1).items.length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 0);
    db.exec('DROP TRIGGER fail_mark');
    assert.equal(reminders.sweep(), 1);
    assert.equal(reminders.sweep(), 0);
    assert.equal(inbox.page(1).items.length, 1);
  } finally { db.close(); }
});
