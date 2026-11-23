import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollab } from '../../src/collab/index.mjs';
import { collabFamily } from './collab-helpers.mjs';

test('a missing project bot never treats a null-bot Sora conversation as collab', () => {
  const db = openDb(':memory:'); migrate(db);
  let hooks;
  const c = createCollab({ db, config: { dataDir: process.cwd(), collab: { enabled: true, ownerId: 1 } }, workAccess: { allowed: () => true }, chat: { projectBot: () => null, setCollab: h => { hooks = h; } }, chatStore: {} });
  try {
    assert.equal(hooks.active(1, { type: 'assistant', agent_bot: null }), false);
    assert.equal(hooks.active(1, { type: 'assistant', agent_bot: 'sora' }), false);
  } finally { c.stop(); db.close(); }
});

test('card reply/more shapes, empty done defaults and replay status remain contractual', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '形状' })).body.ticket;
    const base = { ticket: t.id, kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } };
    for (const [extra, field] of [[{ reply: { items: [{ q: 'yes?' }] } }, 'reply.mode'], [{ more: [{ title: '标题', text: '正文' }] }, 'more[0]']]) {
      const bad = await f.pm('POST', '/cards', { ...base, ...extra, opId: f.op() });
      assert.equal(bad.status, 400); assert.equal(bad.body.error.field, field);
    }
    const body = { ...base, more: [['标题', '正文']], opId: f.op() };
    const a = await f.pm('POST', '/cards', body), b = await f.pm('POST', '/cards', body);
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    assert.deepEqual(b.body, a.body); assert.equal(b.headers.get('x-collab-replayed'), '1');
    await f.pm('POST', `/cards/${a.body.card.id}/withdraw`, { opId: f.op(), reason: '测试' });
    const moved = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), done: {} });
    assert.equal(moved.status, 200); assert.equal(moved.body.ticket.step, 'research');
    const detail = (await f.pm('GET', `/tickets/${t.id}`)).body.ticket;
    assert.equal(detail.steps.find(s => s.key === 'intake').doneBy, 'pm');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
