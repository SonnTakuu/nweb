import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { say } from './chat-helpers.mjs';

async function seed(f) {
  await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '测试工单' })).body.ticket;
  const card = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'plan', todo: '请确认', ifNot: '不开工', see: {}, try: { none: '不用试' } })).body.card;
  return { t, card };
}

test('regressions: masks cannot bypass secret refusal, PM card-context say works and metadata is safe', async () => {
  const f = await collabFamily();
  try {
    assert.equal((await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: '［已隐藏］ 密码：abcdefg' })).status, 422);
    const { card } = await seed(f);
    const response = await f.pm('POST', '/say', { opId: f.op(), text: '关于这张卡', ctx: { kind: 'card', id: card.id } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    const sent = await say(f.b.alice, home, 'nwcp_' + 'a'.repeat(30));
    assert.equal(sent.status, 201);
    const items = (await f.pm('GET', '/inbox')).body.items;
    assert.equal(items.at(-1).say.text, '［已隐藏］');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('regressions: wrong-step card approval cannot complete internal build; later unblock success resolves blocked', async () => {
  const f = await collabFamily();
  try {
    const { t, card } = await seed(f);
    await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'build' });
    const r = await f.b.alice.req('POST', `/api/collab/cards/${card.id}/reply`, { json: { clientId: f.op(), rev: 1, ok: true } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ticket.step, 'build');
    for (const ok of [false, true]) {
      const c = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'unblock', todo: '请解除', ifNot: '暂停', see: {}, try: { none: '无需试' } })).body.card;
      await f.b.alice.req('POST', `/api/collab/cards/${c.id}/reply`, { json: { clientId: f.op(), rev: 1, ok, ...(ok ? {} : { text: '做不了' }) } });
    }
    assert.equal((await f.pm('GET', `/tickets/${t.id}`)).body.ticket.blocked, false);
    assert.equal((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '边界', added: ['字'.repeat(201)] })).status, 400);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('regressions: line changes bump ETag and publish correct object without text', async () => {
  const f = await collabFamily();
  try {
    const idea = (await f.pm('POST', '/ideas', { opId: f.op(), title: '灵感', text: '以后做' })).body.idea;
    const before = await f.b.alice.req('GET', `/api/collab/ideas/${idea.id}`);
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    await say(f.b.alice, home, '再聊一下', { collabRef: { kind: 'idea', id: idea.id } });
    const after = await f.b.alice.req('GET', `/api/collab/ideas/${idea.id}`, { headers: { 'if-none-match': before.headers.get('etag') } });
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(after.body.idea.state, 'talking');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
