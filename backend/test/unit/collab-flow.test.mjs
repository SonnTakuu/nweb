import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';
import { createCollabWriter } from '../../src/collab/writer.mjs';

export function fixture() {
  const db = openDb(':memory:');
  migrate(db);
  let time = Date.parse('2026-11-18T00:00:00Z');
  const store = createCollabStore({ db, now: () => time });
  const events = [];
  const service = createCollabService({ store, config: { collab: { ownerId: 1 } }, hub: { publish: (...args) => events.push(args) } });
  const writer = createCollabWriter({ store, service });
  return { db, store, service, writer, events, tick: ms => { time += ms; } };
}

test('full 17-step path with card modes, internal steps, channels and Owner close', () => {
  const f = fixture();
  const { writer: w, service: s, db } = f;
  try {
    w.project('nweb', { name: 'NWEB' }, true);
    let t = w.ticket(null, { project: 'nweb', title: '编辑照片', said: ['请做编辑'], result: '做完了，在 Proto 上看' }, true).ticket;
    assert.equal(t.steps.length, 17);
    assert.equal(t.step, 'intake');
    assert.equal(t.waitingOn.who, 'pm');
    w.message({ ticket: t.id, kind: 'intake', text: '收到了' });
    assert.equal(s.ticketView(t.id).step, 'research');
    for (const [kind, mode, extra, result] of [
      ['plan', 'yesno', { items: [{ q: '第一期这样做', rec: true }] }, { picks: { 1: true } }],
      ['proto', 'choice', { options: [{ key: 'A', title: '方案A', rec: true }] }, { choice: 'A' }],
    ]) {
      const { card } = w.card(null, { ticket: t.id, kind, todo: '请确认', ifNot: '暂停', see: { text: '在这里看' }, try: { none: '不用试' }, reply: { mode, ...extra } }, true);
      assert.equal(s.ticketView(t.id).column, 'wait');
      s.replyCard(card.id, { clientId: `reply-${card.id}-ok`, rev: card.rev, ok: true, ...result });
      f.tick(15001);
    }
    assert.equal(s.ticketView(t.id).step, 'split');
    w.message({ ticket: t.id, kind: 'start', text: '开工' });
    for (const key of ['build', 'review', 'merge']) w.step(t.id, { done: { key, by: 'pm', summary: '内部说明' } });
    w.message({ ticket: t.id, kind: 'ready', text: '已做好' });
    const c = w.card(null, { ticket: t.id, kind: 'canary', todo: '请试', ifNot: '不放出', see: {}, try: { steps: [{ do: '打开', expect: '能用' }] } }, true).card;
    s.replyCard(c.id, { clientId: 'canary-reply-ok', rev: 1, ok: true });
    w.message({ ticket: t.id, kind: 'integ', text: '测试过了' });
    for (const key of ['toDev', 'release']) {
      const c = w.card(null, { ticket: t.id, kind: key === 'toDev' ? 'dev' : 'release', todo: '批准', ifNot: '不放', see: {}, try: { none: '不用试' } }, true).card;
      s.replyCard(c.id, { clientId: `reply-${c.id}-ok`, rev: 1, ok: true });
      w.step(t.id, { done: { key } });
    }
    const close = w.card(null, { ticket: t.id, kind: 'close', todo: '结单', ifNot: '不结单', see: {}, try: { none: '不用试' } }, true).card;
    s.replyCard(close.id, { clientId: 'close-reply-ok', rev: 1, ok: true });
    t = s.ticketView(t.id);
    assert.equal(t.state, 'done');
    assert.equal(t.column, 'done');
    assert.ok(t.steps.every(step => step.state === 'done'));
    assert.equal(s.ticketView(t.id, { detail: true }).steps.find(s => s.key === 'build').summary, undefined);
    assert.equal(s.ticketView(t.id, { detail: true, pm: true }).steps.find(s => s.key === 'build').summary, '内部说明');
  } finally { db.close(); }
});
