import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { realPng } from './chat-helpers.mjs';

test('collab.update reasons/changed/counts are body-free, Owner-only, commit-only and replay does not emit', async () => {
  const f = await collabFamily();
  const events = [];
  const publish = f.nweb.app.hub.publish;
  f.nweb.app.hub.publish = (...args) => { if (args[1].startsWith('collab.')) events.push(args); return publish(...args); };
  const marker = '只许在对象正文中出现';
  async function expect(reason, key, id, fn) {
    const start = events.length;
    const r = await fn();
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const updates = events.slice(start).filter(e => e[1] === 'collab.update');
    assert.ok(updates.some(e => e[2].reasons.includes(reason)), reason);
    for (const e of updates) {
      assert.deepEqual(e[0], [1]);
      assert.equal(typeof e[2].counts.wait, 'number');
      assert.equal(JSON.stringify(e[2]).includes(marker), false);
      assert.deepEqual(Object.keys(e[2].changed).sort(), ['projects', 'ideas', 'tickets', 'cards', 'messages'].sort());
    }
    if (id) assert.ok(updates.some(e => e[2].changed[key].includes(id)));
    return r.body;
  }
  try {
    await expect('project_changed', 'projects', 'nweb', () => f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' }));
    await expect('import', 'projects', 'other', () => f.pm('POST', '/import', { opId: f.op(), projects: [{ id: 'other', name: marker }] }));
    const mark = events.length;
    await f.pm('POST', '/import', { opId: f.op(), dryRun: true, projects: [{ id: 'dry-run', name: marker }] });
    assert.equal(events.length, mark);
    const invalid = await f.pm('POST', '/import', { opId: f.op(), projects: [{ id: 'rolled-back', name: marker }], tickets: [{ project: 'missing', title: 'bad' }] });
    assert.equal(invalid.body.ok, false);
    assert.equal(events.length, mark);
    const t = (await expect('ticket_created', 'tickets', null, () => f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: marker, result: '做完了' }, 201))).ticket;
    await expect('ticket_changed', 'tickets', t.id, () => f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), nextNote: marker }));
    await expect('ticket_moved', 'tickets', t.id, () => f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), to: 'research' }));
    await expect('reach_changed', 'tickets', t.id, () => f.pm('PUT', `/tickets/${t.id}/reach/dev`, { opId: f.op(), state: 'on' }));
    const c = (await expect('card_issued', 'cards', null, () => f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'plan', todo: marker, ifNot: '暂停', see: { text: marker }, try: { none: '不用试' } }, 201))).card;
    const revised = (await expect('card_revised', 'cards', c.id, () => f.pm('PATCH', `/cards/${c.id}`, { opId: f.op(), todo: '请确认' }))).card;
    await expect('card_answered', 'cards', c.id, () => f.b.alice.req('POST', `/api/collab/cards/${c.id}/reply`, { json: { clientId: f.op(), rev: revised.rev, ok: true } }));
    const withdrawn = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'plan', todo: '确认', ifNot: '暂停', try: { none: '不用试' } })).body.card;
    await expect('card_withdrawn', 'cards', withdrawn.id, () => f.pm('POST', `/cards/${withdrawn.id}/withdraw`, { opId: f.op(), reason: marker }));
    const messageBody = { opId: f.op(), ticket: t.id, kind: 'info', text: marker };
    const m = (await expect('message_posted', 'tickets', t.id, () => f.pm('POST', '/messages', messageBody, 201))).message;
    const before = events.length;
    await f.pm('POST', '/messages', messageBody, 201);
    assert.equal(events.length, before);
    await expect('read', 'tickets', t.id, () => f.b.alice.req('POST', '/api/collab/read', { json: { ticket: t.id } }));
    await expect('message_retracted', 'messages', m.id, () => f.pm('POST', `/messages/${m.id}/retract`, { opId: f.op() }));
    const i = (await expect('idea_created', 'ideas', null, () => f.b.alice.req('POST', '/api/collab/ideas', { json: { clientId: f.op(), text: marker } }))).idea;
    await expect('idea_changed', 'ideas', i.id, () => f.b.alice.req('POST', `/api/collab/ideas/${i.id}/action`, { json: { clientId: f.op(), action: 'make_ticket' } }));
    await expect('idea_converted', 'ideas', i.id, () => f.pm('POST', `/ideas/${i.id}/convert`, { opId: f.op(), tickets: [{ project: 'nweb', title: marker }] }, 201));
    await expect('ticket_closed', 'tickets', t.id, () => f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), close: true }));
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('limits: JSON/upload/pagination/arrays/lanes/tokens and retained op records are bounded', async () => {
  let now = Date.now();
  const f = await collabFamily({ now: () => now });
  try {
    for (const path of ['/tickets?limit=0', '/tickets?limit=51', '/cards?limit=999', '/inbox?limit=101', '/inbox?wait=51', '/inbox?lease=3601']) assert.equal((await f.pm('GET', path)).status, 400);
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    assert.equal((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '字'.repeat(81) })).status, 400);
    assert.equal((await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '边界', said: Array(21).fill('原话') })).status, 400);
    const huge = await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: 'a'.repeat(256 * 1024) });
    assert.equal(huge.status, 413);
    const overFile = await f.nweb.app.request(`/api/collab/pm/files?opId=${f.op()}`, { method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'image/png' }, body: new Uint8Array(10 * 1024 * 1024 + 1) });
    assert.equal(overFile.status, 413);
    for (let i = 1; i < 10; i++) assert.equal((await f.b.boss.req('POST', '/api/admin/collab/tokens', { json: { label: `token ${i}` } })).status, 201);
    assert.equal((await f.b.boss.req('POST', '/api/admin/collab/tokens', { json: { label: 'over limit' } })).status, 409);
    const expired = { opId: f.op(), kind: 'info', text: '旧记录' };
    await f.pm('POST', '/messages', expired, 201);
    now += 31 * 86400_000;
    await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: '触发到期清理' }, 201);
    assert.equal(f.nweb.db.prepare('SELECT 1 FROM nweb_collab_op WHERE op_id=?').get(expired.opId), undefined);
    assert.ok(f.nweb.app.collab.service.list('messages', { limit: '1' }).more);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
