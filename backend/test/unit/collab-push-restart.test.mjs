import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { PUSH_CONFIG, fakeSender, fakeSub } from './chat-helpers.mjs';
import { PUSH_KINDS } from '../../src/push-kinds.mjs';

async function setup(t) {
  const sender = fakeSender();
  const f = await collabFamily({ push: PUSH_CONFIG, pushSend: sender.send });
  f.nweb.app.push.subscribe(1, fakeSub());
  await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '重启工单' })).body.ticket;
  const moreTickets = [];
  for (const title of ['重启工单二', '重启工单三', '重启工单四', '重启工单五']) {
    moreTickets.push((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title })).body.ticket);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const issue = async (target = ticket, extra = {}) => {
    const r = await f.pm('POST', '/cards', { opId: f.op(), ticket: target.id, kind: 'plan', todo: '请确认', ifNot: '暂停', try: { none: '不用试' }, advance: false, ...extra });
    assert.equal(r.status, 201);
    return r.body.card;
  };
  const restart = async () => {
    f.nweb.app.collab.stop();
    f.nweb.reopen();
    await f.nweb.app.push.idle();
  };
  return { f, sender, issue, restart, moreTickets };
}
const done = f => { f.nweb.app.collab.stop(); f.nweb.cleanup(); };

test('disabling push.collab.card through settings suppresses issuance and restart pushes', async t => {
  const { f, sender, issue, restart } = await setup(t);
  try {
    const r = await f.b.alice.req('PUT', '/api/settings', { json: { 'push.collab.card': false } });
    assert.equal(r.status, 200);
    assert.equal(r.body.settings['push.collab.card'], false);
    assert.equal((await f.b.alice.req('GET', '/api/settings')).body.settings['push.collab.card'], false);
    await issue();
    t.mock.timers.tick(60000);
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 0);
    await issue();
    await restart();
    assert.equal(sender.calls.length, 0);
  } finally { done(f); }
});

test('collab card push is registered for settings UI and exposed by settings schema', async t => {
  const { f } = await setup(t);
  try {
    const r = await f.b.alice.req('GET', '/api/settings/schema');
    assert.equal(r.status, 200);
    const item = r.body.items.find(i => i.key === 'push.collab.card');
    assert.equal(item.group, 'push');
    assert.equal(item.type, 'bool');
    assert.equal(item.default, true);
    assert.equal(PUSH_KINDS['collab.card'].ui, true);
  } finally { done(f); }
});

test('startup merges unsent pending cards once and never replays them on the next restart', async t => {
  const { f, sender, issue, restart, moreTickets } = await setup(t);
  try {
    await issue(); await issue(moreTickets[0]); await issue(moreTickets[1], { notify: 'silent' });
    const answered = await issue(moreTickets[2]), withdrawn = await issue(moreTickets[3]);
    assert.equal((await f.b.alice.req('POST', `/api/collab/cards/${answered.id}/reply`, { json: { clientId: f.op(), rev: answered.rev, ok: true } })).status, 200);
    assert.equal((await f.pm('POST', `/cards/${withdrawn.id}/withdraw`, { opId: f.op(), reason: '收回' })).status, 200);
    assert.equal(sender.calls.length, 0);
    await restart();
    assert.equal(sender.calls.length, 1);
    assert.equal(sender.calls[0].payload.body, '有 2 张卡等你');
    await restart();
    t.mock.timers.tick(60000);
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 1);
  } finally { done(f); }
});

test('cards already pushed in a normal window do not push again after restart', async t => {
  const { f, sender, issue, restart } = await setup(t);
  try {
    await issue();
    t.mock.timers.tick(60000);
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 1);
    await restart();
    assert.equal(sender.calls.length, 1);
  } finally { done(f); }
});

test('imported pending cards stay silent across restart', async t => {
  const sender = fakeSender();
  const f = await collabFamily({ push: PUSH_CONFIG, pushSend: sender.send });
  try {
    f.nweb.app.push.subscribe(1, fakeSub());
    const r = await f.pm('POST', '/import', { opId: f.op(), projects: [{ id: 'nweb', name: 'NWEB' }], tickets: [{ id: 'T-014', project: 'nweb', title: '导入' }], cards: [{ id: 'C-042', ticket: 'T-014', kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } }] });
    assert.equal(r.body.ok, true);
    f.nweb.app.collab.stop(); f.nweb.reopen();
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 0);
  } finally { done(f); }
});
