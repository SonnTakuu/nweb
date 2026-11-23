import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';
import { createCollabWriter } from '../../src/collab/writer.mjs';

test('PM ideas convert transactionally, reach and lanes validated, secrets rejected', () => {
  const db = openDb(':memory:'); migrate(db);
  const store = createCollabStore({ db });
  const service = createCollabService({ store, config: { collab: { ownerId: 1 } } });
  const w = createCollabWriter({ store, service });
  try {
    w.project('nweb', { name: 'NWEB' }, true);
    const idea = w.idea(null, { title: '灵感', text: '以后做', said: ['原话'] }, true).idea;
    const r = store.tx(() => w.convert(idea.id, { tickets: [{ project: 'nweb', title: '工单' }] }));
    assert.equal(r.idea.state, 'converted');
    assert.deepEqual(r.tickets[0].said, ['原话']);
    assert.equal(r.tickets[0].fromIdea, idea.id);
    assert.throws(() => w.convert(idea.id, { tickets: [] }), e => e.code === 'bad_transition');
    const id = r.tickets[0].id;
    assert.throws(() => w.reach(id, 'dev', { state: 'partial' }), e => e.code === 'bad_field');
    w.reach(id, 'dev', { state: 'on', look: { text: '去看', link: { channel: 'dev', query: 'go=photos' } } });
    assert.equal(service.board({ channel: 'dev' }).tickets.length, 1);
    w.lane(id, 'L1', { kind: 'hermes', ref: 't_example', title: '执行线', state: 'doing', note: '内部信息' });
    assert.equal(service.ticketView(id).lanes[0].ref, undefined);
    assert.equal(service.ticketView(id, { pm: true }).lanes[0].ref, 't_example');
    assert.throws(() => w.message({ kind: 'info', text: '密码：abcdefg' }), e => e.code === 'looks_like_secret' && e.extra.field === 'text');
    assert.throws(() => w.card(null, { ticket: id, kind: 'plan', todo: '请看', ifNot: '不动', see: { link: { url: 'http://example.com' } }, try: { none: '无需试' } }, true), e => e.code === 'bad_field');
  } finally { db.close(); }
});
