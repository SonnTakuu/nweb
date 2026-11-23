import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { createCollabLines } from '../../src/collab/lines.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';

const seed = {
  projects: [{ id: 'nweb', name: 'NWEB' }],
  tickets: [{ id: 'T-014', project: 'nweb', title: '工单标题' }],
  cards: [{ id: 'C-042', ticket: 'T-014', kind: 'release', todo: '确认', ifNot: '不放出', try: { none: '无需试' }, answer: { ok: true } }],
};

test('imported answers are marked and audited; nonempty space rejects dry run', async () => {
  const f = await collabFamily();
  try {
    const result = await f.pm('POST', '/import', { opId: f.op(), ...seed });
    assert.equal(result.body.ok, true, JSON.stringify(result.body));
    assert.equal((await f.pm('GET', '/cards/C-042')).body.card.answer.imported, true);
    const ownerAnswer = (await f.b.alice.req('GET', '/api/collab/cards')).body.cards.find(c => c.id === 'C-042').answer;
    assert.equal(ownerAnswer.imported, true);
    for (const field of ['receipt', 'committed', 'undoUntil']) assert.equal(Object.hasOwn(ownerAnswer, field), false);
    const audit = f.nweb.db.prepare("SELECT actor FROM nweb_collab_event WHERE obj_id='C-042' AND action='imported_answer'").get();
    assert.equal(audit?.actor, 'pm');
    for (const dryRun of [true, false]) {
      const blocked = await f.pm('POST', '/import', { opId: f.op(), dryRun });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.error.code, 'bad_transition');
    }
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('owner clientId cannot cross routes', async () => {
  const f = await collabFamily();
  try {
    const store = createCollabStore({ db: f.nweb.db, now: () => Date.now() });
    const s = createCollabService({ store, config: { collab: { ownerId: 1 } } });
    const idea = s.createIdea({ clientId: 'same-client-123', text: '测试' });
    assert.throws(() => s.ideaAction(idea.idea.id, { clientId: 'same-client-123', action: 'park' }), e => e.status === 409);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('say inbox context includes project and title', async () => {
  const f = await collabFamily();
  try {
    const r = await f.pm('POST', '/import', { opId: f.op(), ...seed });
    assert.equal(r.body.ok, true);
    const store = createCollabStore({ db: f.nweb.db, now: () => Date.now() });
    const lines = createCollabLines({ store, config: { collab: { intake: 'inbox' } } });
    for (const [kind, id, title] of [['ticket', 'T-014', '工单标题'], ['card', 'C-042', '工单标题'], ['project', 'nweb', 'NWEB'], ['none', null, null]]) {
      lines.created({ msgUid: `ctx-${kind}`, convUid: 'conv', ctx: { kind, ...(id ? { id } : {}) }, text: '你好' });
      const row = f.nweb.db.prepare('SELECT ctx FROM nweb_collab_inbox WHERE dedupe=?').get(`say:ctx-${kind}`);
      const ctx = JSON.parse(row.ctx);
      assert.equal(ctx.title, title);
      assert.equal(ctx.project, kind === 'none' ? null : 'nweb');
    }
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});


test('pending cards on terminal tickets cannot be answered', async () => {
  const f = await collabFamily();
  try {
    const pending = { ...seed, cards: [{ ...seed.cards[0], answer: undefined }] };
    assert.equal((await f.pm('POST', '/import', { opId: f.op(), ...pending })).body.ok, true);
    const store = createCollabStore({ db: f.nweb.db, now: () => Date.now() });
    const service = createCollabService({ store, config: { collab: { ownerId: 1 } } });
    for (const state of ['done', 'dropped']) {
      f.nweb.db.prepare('UPDATE nweb_collab_ticket SET state=? WHERE id=?').run(state, 'T-014');
      assert.throws(() => service.replyCard('C-042', { clientId: `reply-${state}-123`, rev: 1, ok: true }), e => e.status === 409 && e.code === 'card_not_pending');
    }
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('parking an idea clears its PM-line unread count', async () => {
  const f = await collabFamily();
  try {
    const store = createCollabStore({ db: f.nweb.db, now: () => Date.now() });
    const service = createCollabService({ store, config: { collab: { ownerId: 1 } } });
    const idea = service.createIdea({ clientId: 'new-idea-123', text: '灵感' }).idea;
    const lines = createCollabLines({ store, config: { collab: { intake: 'inbox' } } });
    lines.created({ msgUid: 'pm-unread', convUid: 'conv', ctx: { kind: 'idea', id: idea.id }, who: 'pm', text: '回话' });
    assert.equal(service.getIdea(idea.id).unread, 1);
    assert.equal(service.ideaAction(idea.id, { clientId: 'park-idea-123', action: 'park' }).idea.unread, 0);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('v57 indexes events by object', async () => {
  const f = await collabFamily();
  try {
    const indexes = f.nweb.db.prepare("PRAGMA index_list('nweb_collab_event')").all();
    assert.ok(indexes.some(index => f.nweb.db.prepare(`PRAGMA index_info('${index.name}')`).all().some(col => col.name === 'obj_id')));
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
