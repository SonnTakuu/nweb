import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

const cleanup = f => { f.nweb.app.collab.stop(); f.nweb.cleanup(); };
async function setup(f) {
  await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '测试' })).body.ticket;
  await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'research' });
  const c = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } })).body.card;
  return { t, c };
}
test('reply is immediately visible to PM and undo route is gone', async () => {
  const f = await collabFamily();
  try {
    const { t, c } = await setup(f);
    const reply = await f.b.alice.req('POST', `/api/collab/cards/${c.id}/reply`, { json: { clientId: f.op(), rev: c.rev, ok: true } });
    assert.equal(reply.status, 200);
    assert.equal(Object.hasOwn(reply.body, 'undoUntil'), false);
    const item = (await f.pm('GET', '/inbox')).body.items[0];
    assert.equal(item.kind, 'card_reply');
    assert.equal((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '来自批复', fromInbox: [item.seq] })).status, 201);
    assert.equal(reply.body.card.answer.receipt, 'queued');
    assert.equal((await f.pm('GET', '/cards?state=answered')).body.cards[0].id, c.id);
    assert.ok((await f.pm('GET', `/tickets/${t.id}`)).body.events.some(e => e.action === 'answered'));
    assert.equal((await f.b.alice.req('POST', `/api/collab/cards/${c.id}/undo`, { json: { clientId: f.op() } })).status, 404);
  } finally { cleanup(f); }
});

test('PM reads and export retain ordinary paths and pid text, channels are wrapped, after shows effective defaults', async () => {
  const f = await collabFamily();
  try {
    const { c } = await setup(f);
    const value = 'pid 1234 /Users/example/report.log';
    const i = (await f.pm('POST', '/ideas', { opId: f.op(), title: '普通文字', text: value })).body.idea;
    assert.equal((await f.pm('GET', `/ideas/${i.id}`)).body.idea.text, value);
    assert.equal((await f.pm('GET', '/export')).body.ideas[0].text, value);
    assert.ok(Array.isArray((await f.pm('GET', '/channels')).body.channels));
    assert.deepEqual(c.after, { ok: { step: 'proto' }, fix: { step: 'research' } });
  } finally { cleanup(f); }
});

test('family PAT calls to collab are hidden for reads and writes; owner writes remain forbidden', async () => {
  const f = await collabFamily();
  try {
    for (const [who, expected] of [[f.b.bob, 404], [f.b.alice, 403]]) {
      const issued = await who.req('POST', '/api/tokens', { json: { name: 'test', scopes: ['chat:write'] } });
      assert.equal(issued.status, 201);
      const headers = { authorization: `Bearer ${issued.body.secret}`, 'content-type': 'application/json' };
      const r = await f.nweb.app.request('/api/collab/ideas', { method: 'POST', headers, body: JSON.stringify({ clientId: f.op(), text: 'test' }) });
      assert.equal(r.status, expected);
      if (expected === 404) assert.equal((await f.nweb.app.request('/api/collab/bootstrap', { headers })).status, 404);
    }
  } finally { cleanup(f); }
});
