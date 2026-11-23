import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { say, upload, realPng } from './chat-helpers.mjs';

async function seeded(f) {
  await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '工单', result: '做完了' })).body.ticket;
  const issue = async kind => (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind, todo: '请确认', ifNot: '暂停', see: {}, try: { none: '不用试' } })).body.card;
  return { t, issue };
}

test('Owner read PAT is accepted, every Owner write rejects PAT, off/bad identity/foreign token fail closed', async () => {
  const f = await collabFamily();
  try {
    const minted = await f.b.alice.req('POST', '/api/tokens', { json: { name: 'temporary', expiresInDays: 7, scopes: ['read'] } });
    assert.equal(minted.status, 201);
    const headers = { authorization: `Bearer ${minted.body.secret}`, 'content-type': 'application/json' };
    assert.equal((await f.nweb.app.request('/api/collab', { headers })).status, 200);
    for (const path of ['/api/collab/read', '/api/collab/ideas', '/api/collab/cards/C-001/reply', '/api/collab/ideas/I-001/action']) {
      const r = await f.nweb.app.request(path, { method: 'POST', headers, body: '{}' });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).error.code, 'token_not_allowed');
    }
    assert.equal((await f.nweb.app.request('/api/collab/pm/me', { headers })).status, 401);
    assert.equal((await f.b.bob.req('GET', '/api/collab')).status, 404);
    assert.equal((await f.nweb.app.request('/api/collab/pm/me', { headers: { authorization: 'Bearer nwpm_not-collab' } })).status, 401);
    f.nweb.config.collab.enabled = false;
    assert.equal((await f.pm('GET', '/me')).status, 404);
    assert.equal((await f.b.alice.req('GET', '/api/collab')).status, 404);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('Owner replies: validation, idempotency, immediate visibility and ordered delivery', async () => {
  let now = Date.now();
  const f = await collabFamily({ now: () => now });
  try {
    const { t, issue } = await seeded(f);
    await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'research' });
    const card = await issue('plan');
    const url = `/api/collab/cards/${card.id}`;
    assert.equal((await f.b.alice.req('POST', `${url}/reply`, { json: { clientId: f.op(), rev: 2, ok: true } })).body.error.code, 'card_changed');
    assert.equal((await f.b.alice.req('POST', `${url}/reply`, { json: { clientId: f.op(), rev: 1, ok: false } })).status, 400);
    const clientId = f.op();
    const first = await f.b.alice.req('POST', `${url}/reply`, { json: { clientId, rev: 1, ok: true } });
    const retry = await f.b.alice.req('POST', `${url}/reply`, { json: { clientId, rev: 1, ok: true } });
    assert.deepEqual(retry.body, first.body);
    assert.equal((await f.pm('GET', '/inbox?state=all')).body.items.length, 1);
    assert.equal((await f.pm('GET', '/inbox/1')).status, 200);
    assert.equal((await f.pm('GET', `/cards/${card.id}`)).body.card.answer.ok, true);
    assert.equal((await f.b.alice.req('POST', `${url}/undo`, { json: { clientId: f.op() } })).status, 404);
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    await say(f.b.alice, home, '批复后说的话');
    const inbox = (await f.pm('GET', '/inbox?take=1&consumer=unit')).body;
    assert.deepEqual(inbox.items.map(i => i.kind), ['card_reply', 'say']);
    const other = await issue('unblock');
    await f.pm('POST', `/cards/${other.id}/withdraw`, { opId: f.op(), reason: '不需要了' });
    assert.equal((await f.b.alice.req('POST', `/api/collab/cards/${other.id}/reply`, { json: { clientId: f.op(), rev: 1, ok: true } })).body.error.code, 'card_not_pending');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('skip/unskip, custom steps and direct PM close preserve independent workflow snapshots', async () => {
  const f = await collabFamily();
  try {
    const { t } = await seeded(f);
    let r = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), skip: ['proto', 'trial'] });
    assert.equal(r.body.ticket.steps.find(s => s.key === 'proto').state, 'skipped');
    r = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), unskip: ['proto'], to: 'build' });
    assert.equal(r.body.ticket.step, 'build');
    const steps = (await f.pm('GET', `/tickets/${t.id}`)).body.ticket.steps;
    const custom = [...steps.map(({ key, name, owners }) => ({ key, name, owners })), { key: 'x-extra', name: '补充步骤', owners: ['pm'] }];
    r = await f.pm('PUT', `/tickets/${t.id}/steps`, { opId: f.op(), steps: custom });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ticket.stepCount, 18);
    assert.equal((await f.pm('PUT', `/tickets/${t.id}/steps`, { opId: f.op(), steps: custom.filter(s => s.key !== 'ask') })).status, 409);
    r = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), close: true });
    assert.equal(r.body.ticket.state, 'done');
    assert.equal((await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'build' })).status, 409);
    assert.equal((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '另一张' })).body.ticket.stepCount, 17);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
