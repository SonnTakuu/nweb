import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

test('export preserves raw after so restore does not turn defaults into explicit jumps', async () => {
  const a = await collabFamily(), b = await collabFamily();
  try {
    await a.pm('POST', '/projects', { opId: a.op(), id: 'nweb', name: 'NWEB' });
    const t = (await a.pm('POST', '/tickets', { opId: a.op(), project: 'nweb', title: 'test' })).body.ticket;
    await a.pm('POST', `/tickets/${t.id}/step`, { opId: a.op(), to: 'research' });
    const c = (await a.pm('POST', '/cards', { opId: a.op(), ticket: t.id, kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } })).body.card;
    const backup = (await a.pm('GET', '/export')).body;
    assert.equal(backup.cards[0].after, null);
    const imported = await b.pm('POST', '/import', { ...backup, opId: b.op() });
    assert.equal(imported.body.ok, true);
    for (const f of [a, b]) {
      await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'build' });
      const r = await f.b.alice.req('POST', `/api/collab/cards/${c.id}/reply`, { json: { clientId: f.op(), rev: c.rev, ok: true } });
      assert.equal(r.status, 200);
      assert.equal(r.body.ticket.step, 'build');
    }
  } finally { for (const f of [a, b]) { f.nweb.app.collab.stop(); f.nweb.cleanup(); } }
});
