import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

test('import is atomic, validates whole batch, preserves IDs and histories, dryRun and export round trip', async () => {
  const f = await collabFamily();
  try {
    const seed = { projects: [{ id: 'nweb', name: 'NWEB' }], tickets: [{ id: 'T-014', project: 'nweb', title: '导入工单', step: 'build', doneSteps: ['ask', 'intake', 'research', 'plan'], reach: { dev: { state: 'on', version: '0.6.28' } } }],
      cards: [{ id: 'C-042', ticket: 'T-014', kind: 'plan', todo: '请确认', ifNot: '不开工', see: { text: '说明' }, try: { none: '无需试' }, answer: { ok: true, at: '2026-11-18T00:00:00Z' } }] };
    const dry = await f.pm('POST', '/import', { opId: f.op(), dryRun: true, ...seed });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual(dry.body.problems, []);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_ticket').get().n, 0);
    const broken = await f.pm('POST', '/import', { ...seed, opId: f.op(), messages: [{ kind: 'bad', text: '不合规' }] });
    assert.equal(broken.body.ok, false);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_project').get().n, 0);
    const real = await f.pm('POST', '/import', { opId: f.op(), ...seed });
    assert.equal(real.body.ok, true, JSON.stringify(real.body));
    assert.equal(real.body.created.cards, 1);
    const t = (await f.pm('GET', '/tickets/T-014')).body.ticket;
    assert.equal(t.step, 'build');
    assert.equal(t.reach.dev.version, '0.6.28');
    assert.equal((await f.pm('GET', '/cards/C-042')).body.card.state, 'answered');
    const next = await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '下一张' });
    assert.equal(next.body.ticket.id, 'T-015');
    const backup = (await f.pm('GET', '/export')).body;
    assert.equal(backup.tickets.length, 2);
    assert.equal(backup.cards[0].id, 'C-042');
    assert.equal(backup.inbox, undefined);
    const g = await collabFamily();
    try {
      const restore = await g.pm('POST', '/import', { ...backup, opId: g.op() });
      assert.equal(restore.body.ok, true, JSON.stringify(restore.body));
      assert.equal((await g.pm('GET', '/tickets/T-014')).body.ticket.step, 'build');
    } finally { g.nweb.app.collab.stop(); g.nweb.cleanup(); }
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
