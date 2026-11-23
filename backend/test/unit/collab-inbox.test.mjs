import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createInbox } from '../../src/collab/inbox.mjs';

test('inbox ordering, take/lease/ack/release/reopen, dedupe and bounded parameters', async () => {
  const db = openDb(':memory:'); migrate(db);
  let t = 100000;
  const store = createCollabStore({ db, now: () => t });
  const events = [];
  const inbox = createInbox({ store, config: { collab: { ownerId: 1, leaseSec: 60 } }, hub: { publish: (...a) => events.push(a) } });
  try {
    store.enqueue({ kind: 'card_reply', dedupe: 'reply:1', ctx: { kind: 'card', id: 'C-001' }, payload: {} });
    store.enqueue({ kind: 'say', dedupe: 'say:2', ctx: { kind: 'none' }, payload: { say: { msgUid: 'm2' } } });
    let r = await inbox.poll({ take: '1', consumer: 'pm', limit: '1' });
    assert.equal(r.items[0].seq, 1); assert.equal(r.pending, 1);
    t += 60001;
    r = await inbox.poll({ take: '1', consumer: 'pm' });
    assert.equal(r.items[0].attempts, 1);
    assert.equal(r.items[0].state, 'taken');
    assert.deepEqual(inbox.ack({ seqs: [1, 99] }), { ok: true, acked: [1], already: [], unknown: [99] });
    assert.deepEqual(inbox.ack({ seqs: [1] }).already, [1]);
    inbox.release({ seqs: [2] });
    assert.equal(inbox.get(2).item.state, 'new');
    inbox.reopen(1);
    assert.equal(inbox.get(1).item.state, 'new');
    assert.equal(store.enqueue({ kind: 'say', dedupe: 'say:2', ctx: {}, payload: {} }).seq, 2);
    for (const q of [{ limit: '101' }, { wait: '51' }, { lease: '59' }, { consumer: 'with space' }]) await assert.rejects(inbox.poll(q), e => e.code === 'bad_field');
    assert.equal(events.filter(e => e[1] === 'collab.receipt').length, 4);
  } finally { inbox.stop(); db.close(); }
});

test('new enqueue wakes long poll and only one listener remains; abort frees it', async () => {
  const db = openDb(':memory:'); migrate(db);
  const store = createCollabStore({ db });
  const inbox = createInbox({ store, config: { collab: { ownerId: 1 } } });
  try {
    const a = inbox.poll({ wait: '1', consumer: 'first' });
    const b = inbox.poll({ wait: '1', consumer: 'second' });
    assert.equal((await a).closed, 'superseded');
    setTimeout(() => store.enqueue({ kind: 'say', dedupe: 'wake', ctx: {}, payload: {} }), 5);
    assert.equal((await b).items.length, 1);
    const c = new AbortController();
    inbox.ack({ seqs: [1], result: { note: '已回答' } });
    const waiting = inbox.poll({ wait: '50' }, c.signal);
    c.abort();
    assert.equal((await waiting).closed, 'aborted');
  } finally { inbox.stop(); db.close(); }
});
