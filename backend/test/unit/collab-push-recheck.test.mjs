import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

async function setup(t) {
  const f = await collabFamily();
  const calls = [];
  Object.defineProperty(f.nweb.app.push, 'enabled', { value: true, configurable: true });
  f.nweb.app.push.background = fn => fn();
  f.nweb.app.push.notify = (...args) => calls.push(args);
  await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '测试工单' })).body.ticket;
  const ticket2 = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '测试工单二' })).body.ticket;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const issue = async (target = ticket) => {
    const r = await f.pm('POST', '/cards', { opId: f.op(), ticket: target.id, kind: 'plan', todo: '请确认', ifNot: '暂停', try: { none: '不用试' }, advance: false });
    assert.equal(r.status, 201);
    return r.body.card;
  };
  const reply = async card => assert.equal((await f.b.alice.req('POST', `/api/collab/cards/${card.id}/reply`, { json: { clientId: f.op(), rev: card.rev, ok: true } })).status, 200);
  return { f, calls, issue, reply, ticket2 };
}
const done = f => { f.nweb.app.collab.stop(); f.nweb.cleanup(); };

test('withdrawn card is not pushed when the merge window expires', async t => {
  const { f, calls, issue } = await setup(t);
  try {
    const c = await issue();
    assert.equal((await f.pm('POST', `/cards/${c.id}/withdraw`, { opId: f.op(), reason: '收回' })).status, 200);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 0);
  } finally { done(f); }
});

test('fully answered batch is not pushed when the merge window expires', async t => {
  const { f, calls, issue, reply, ticket2 } = await setup(t);
  try {
    const a = await issue(), b = await issue(ticket2);
    await reply(a); await reply(b);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 0);
  } finally { done(f); }
});

test('batch reduced to one pending card uses that card text and deep link', async t => {
  const { f, calls, issue, reply, ticket2 } = await setup(t);
  try {
    const a = await issue(), b = await issue(ticket2);
    await reply(a);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 1);
    assert.match(calls[0][2].text, /方案 卡.*测试工单.*请确认/);
    assert.match(calls[0][2].url, new RegExp(`card=${b.id}&`));
  } finally { done(f); }
});
