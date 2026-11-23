import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, MIGRATIONS } from '../../src/db.mjs';

test('v57 adds the collab tables and indexes to an existing v56 database', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db, MIGRATIONS.filter((m) => m.version <= 56));
    assert.equal(migrate(db), MIGRATIONS.at(-1).version);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'nweb_collab_%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(names, ['card', 'client_op', 'event', 'file', 'idea', 'inbox', 'line', 'message', 'op', 'project', 'state', 'step', 'ticket', 'token'].map((x) => `nweb_collab_${x}`));
    assert.equal(migrate(db), MIGRATIONS.at(-1).version);
    const columns = db.prepare('PRAGMA table_info(nweb_collab_inbox)').all().map((c) => c.name);
    assert.ok(columns.includes('dedupe') && columns.includes('deliver_ms') && columns.includes('lease_until_ms'));
  } finally {
    db.close();
  }
});
