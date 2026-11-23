import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { buildPayload } from '../../src/push.mjs';

async function setup(t, withTicket = true) {
  const f = await collabFamily();
  const calls = [];
  Object.defineProperty(f.nweb.app.push, 'enabled', { value: true, configurable: true });
  f.nweb.app.push.background = fn => fn();
  f.nweb.app.push.notify = (...args) => calls.push(args);
  let ticket;
  if (withTicket) {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '路径 /Users/test/private' })).body.ticket;
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { f, ticket, calls };
}
const body = ticket => ({ ticket: ticket.id, kind: 'plan', todo: '检查 /Users/test/code', ifNot: '暂停', try: { none: '不用试' }, advance: false });
const issue = (f, ticket, extra = {}) => f.pm('POST', '/cards', { opId: f.op(), ...body(ticket), ...extra });
const done = f => { f.nweb.app.collab.stop(); f.nweb.cleanup(); };

test('fixed window merges cards without extending and starts a new window', async t => {
  const { f, ticket, calls } = await setup(t);
  try {
    const ticket2 = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '路径二 /Users/test/private' })).body.ticket;
    assert.equal((await issue(f, ticket)).status, 201);
    t.mock.timers.tick(59000);
    assert.equal((await issue(f, ticket2)).status, 201);
    t.mock.timers.tick(1000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][2].text, '有 2 张卡等你');
    assert.match(calls[0][2].url, /collab=cards/);
    assert.equal((await issue(f, ticket)).status, 201);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 2);
    assert.doesNotMatch(calls[1][2].text, /\/Users\/test/);
    assert.match(calls[1][2].text, /［本机路径］/);
  } finally { done(f); }
});

test('silent cards, messages, revisions, rollback and replay never generate pushes', async t => {
  const { f, ticket, calls } = await setup(t);
  try {
    assert.equal((await issue(f, ticket, { notify: 'silent' })).status, 201);
    assert.equal((await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: '消息', ticket: ticket.id })).status, 201);
    assert.throws(() => f.nweb.app.collab.store.tx(() => { f.nweb.app.collab.writer.card(null, body(ticket), true); throw new Error('rollback'); }), /rollback/);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 0);
    const opId = f.op();
    const first = await f.pm('POST', '/cards', { ...body(ticket), opId });
    assert.equal(first.status, 201);
    assert.equal((await f.pm('POST', '/cards', { ...body(ticket), opId })).status, 201);
    const revision = await f.pm('PATCH', `/cards/${first.body.card.id}`, { opId: f.op(), todo: '修改' });
    assert.equal(revision.status, 200, JSON.stringify(revision.body));
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 1);
    assert.match(calls[0][2].text, /检查/);
  } finally { done(f); }
});

test('successful and dry-run imports never push', async t => {
  const { f, calls } = await setup(t, false);
  try {
    const seed = { projects: [{ id: 'nweb', name: 'NWEB' }], tickets: [{ id: 'T-014', project: 'nweb', title: '导入' }], cards: [{ id: 'C-042', ticket: 'T-014', kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } }] };
    assert.equal((await f.pm('POST', '/import', { opId: f.op(), dryRun: true, ...seed })).body.ok, true);
    assert.equal((await f.pm('POST', '/import', { opId: f.op(), ...seed })).body.ok, true);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 0);
  } finally { done(f); }
});

test('configured maximum window uses 300 seconds', async t => {
  const { f, ticket, calls } = await setup(t);
  try {
    f.nweb.config.collab.pushMergeSec = 300;
    assert.equal((await issue(f, ticket)).status, 201);
    t.mock.timers.tick(299999);
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1);
    assert.equal(calls.length, 1);
  } finally { done(f); }
});

test('registered push payload hides content when previews are disabled', () => {
  const event = { text: '方案 卡 · 测试工单 · 请确认', url: '/chat/list?collab=card&card=C-001', tag: 'collab:cards' };
  const shown = buildPayload({ kind: 'collab.card', lang: 'zh', preview: true, event });
  assert.equal(shown.body, event.text);
  const hidden = buildPayload({ kind: 'collab.card', lang: 'zh', preview: false, event });
  assert.equal(hidden.body, '你有新的协作卡片');
  assert.equal(hidden.url, event.url);
});

test('final card payload redacts secrets revealed by Markdown decoding', () => {
  const event = { text: '方案 卡 · 查看 &#47;Users&#47;test&#47;private · 密码&#58;synthetic-only', url: '/chat/list?collab=card&card=C-001' };
  const payload = buildPayload({ kind: 'collab.card', lang: 'zh', preview: true, event });
  assert.doesNotMatch(payload.body, /\/Users\/test|synthetic-only/);
  assert.match(payload.body, /［本机路径］/);
  assert.match(payload.body, /密码:［已隐藏］/);
});
