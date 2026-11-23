import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

test('asked idea accepts a non-state patch', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const created = await f.b.alice.req('POST', '/api/collab/ideas', { json: { clientId: f.op(), text: 'idea' } });
    const id = created.body.idea.id;
    await f.b.alice.req('POST', `/api/collab/ideas/${id}/action`, { json: { clientId: f.op(), action: 'make_ticket' } });
    const result = await f.pm('PATCH', `/ideas/${id}`, { opId: f.op(), project: 'nweb' });
    assert.equal(result.status, 200);
    assert.equal(result.body.idea.state, 'asked');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});


test('direct close withdraws pending cards and permits non-state ticket edits', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: 'Ticket', result: 'Done' })).body.ticket;
    const card = (await f.pm('POST', '/cards', { opId: f.op(), ticket: ticket.id, kind: 'unblock', todo: 'Do', ifNot: 'Blocked', try: { none: 'None' } })).body.card;
    const closed = await f.pm('POST', `/tickets/${ticket.id}/step`, { opId: f.op(), close: true });
    assert.equal(closed.body.ticket.pendingCards.length, 0);
    assert.equal((await f.pm('GET', `/cards/${card.id}`)).body.card.state, 'withdrawn');
    assert.equal((await f.pm('PATCH', `/tickets/${ticket.id}`, { opId: f.op(), title: 'Updated' })).status, 200);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('ordinary pid text is accepted', async () => {
  const f = await collabFamily();
  try {
    const result = await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: 'pid 1234' });
    assert.equal(result.status, 201);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('rewinding keeps erased completion details in audit', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: 'Ticket', result: 'Done' })).body.ticket;
    await f.pm('POST', `/tickets/${ticket.id}/step`, { opId: f.op(), done: { summary: 'completed intake' } });
    await f.pm('POST', `/tickets/${ticket.id}/step`, { opId: f.op(), to: 'ask' });
    const events = f.nweb.db.prepare("SELECT detail FROM nweb_collab_event WHERE obj_id=? AND detail IS NOT NULL").all(ticket.id);
    assert.ok(events.some(e => e.detail.includes('completed intake')));
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('unknown PM route and nested fields are rejected with precise field', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const ticket = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: 'Ticket', result: 'Done' })).body.ticket;
    const reopen = await f.pm('POST', '/inbox/999/reopen', { typo: true });
    assert.equal(reopen.status, 400);
    assert.equal(reopen.body.error.field, 'typo');
    for (const [path, body, field] of [
      [`/tickets/${ticket.id}`, { addSaid: ['x'] }, 'addSaid'],
      [`/tickets/${ticket.id}/step`, { done: { typo: 1 } }, 'done.typo'],
    ]) {
      const result = await f.pm(path.endsWith('/step') ? 'POST' : 'PATCH', path, { opId: f.op(), ...body });
      assert.equal(result.status, 400);
      assert.equal(result.body.error.code, 'bad_field');
      assert.equal(result.body.error.field, field);
    }
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});


test('unknown nested import fields are rejected before import', async () => {
  const f = await collabFamily();
  try {
    const result = await f.pm('POST', '/import', { opId: f.op(), projects: [{ id: 'nweb', name: 'NWEB', typo: true }] });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.field, 'projects[0].typo');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});


test('unknown nested import reach fields identify their full path', async () => {
  const f = await collabFamily();
  try {
    const result = await f.pm('POST', '/import', { opId: f.op(), tickets: [{ project: 'nweb', title: 'Ticket', reach: { proto: { state: 'on', typo: 1 } } }] });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.field, 'tickets[0].reach.proto.typo');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
