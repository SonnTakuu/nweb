import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';

test('Owner startup, board and counts use persisted projects and filter scope', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const store = createCollabStore({ db });
    const svc = createCollabService({ store, config: { collab: { ownerId: 1 } } });
    assert.equal(svc.board({ project: 'all' }).counts.idea, 0);
    assert.deepEqual(svc.projects(), []);
    assert.throws(() => svc.board({ channel: 'unknown' }), e => e.code === 'bad_field');
    assert.throws(() => svc.board({ project: 'missing' }), e => e.code === 'not_found');
  } finally { db.close(); }
});
