import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

async function setup(t) {
  const f = await collabFamily();
  const calls = [];
  Object.defineProperty(f.nweb.app.push, 'enabled', { value: true, configurable: true });
  f.nweb.app.push.background = fn => fn();
  f.nweb.app.push.notify = (...args) => { calls.push(args); };
  const p = await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  assert.equal(p.status, 201);
  const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '测试工单' })).body.ticket;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { f, ticket, calls };
}
const issue = (f, ticket, extra = {}) => f.pm('POST', '/cards', { opId: f.op(), ticket: ticket.id, kind: 'plan', todo: '请确认', ifNot: '暂停', try: { none: '不用试' }, ...extra });

test('new card pushes after fixed 60 second window', async t => {
  const { f, ticket, calls } = await setup(t);
  try {
    const card = await issue(f, ticket);
    assert.equal(card.status, 201);
    t.mock.timers.tick(59999);
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 1);
    assert.equal(calls[0][1], 'collab.card');
    assert.match(calls[0][2].text, /方案 卡.*测试工单.*请确认/);
    assert.match(calls[0][2].url, new RegExp(`card=${card.body.card.id}`));
    const link = new URL(calls[0][2].url, 'https://nweb.invalid');
    assert.equal(link.searchParams.get('ticket'), ticket.id);
    const detail = await f.b.alice.req('GET', `/api/collab/tickets/${link.searchParams.get('ticket')}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.cards.some(c => c.id === link.searchParams.get('card')));
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
