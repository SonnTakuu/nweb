// BT1 (T-044): asks checklist, close needs a result, "where it went" on what the Owner said, server-side read state of PM lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { collabFamily } from './collab-helpers.mjs';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from '../../src/collab/schema.mjs';

const stop = f => { f.nweb.app.collab.stop(); f.nweb.cleanup(); };

test('asks: create, add, mark done / dropped with a note, reopen; bad input refused', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const r = await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '两件事', asks: ['照片能编辑', '视频也能'] }, 201);
    assert.equal(r.status, 201);
    const t = r.body.ticket;
    assert.deepEqual(t.asks.map(a => [a.n, a.text, a.state, a.note]), [[1, '照片能编辑', 'open', null], [2, '视频也能', 'open', null]]);
    assert.equal(t.result, null);
    let p = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), askAdd: ['顺便修闪烁'], askMark: [{ n: 1, state: 'done', note: '已上 Proto：照片页右上角「编辑」' }] });
    assert.equal(p.status, 200);
    assert.deepEqual(p.body.ticket.asks.map(a => [a.n, a.state]), [[1, 'done'], [2, 'open'], [3, 'open']]);
    assert.ok(p.body.ticket.asks[0].at);
    p = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), askMark: [{ n: 2, state: 'dropped', note: '并入 T-050' }, { n: 1, state: 'dropped', note: '改主意了' }] });
    assert.deepEqual(p.body.ticket.asks.map(a => [a.n, a.state, a.note]), [[1, 'dropped', '改主意了'], [2, 'dropped', '并入 T-050'], [3, 'open', null]]);
    for (const bad of [
      { askMark: [{ n: 1, state: 'done' }] },
      { askMark: [{ n: 9, state: 'done', note: 'x' }] },
      { askMark: [{ n: 1, state: 'finished', note: 'x' }] },
      { askAdd: ['字'.repeat(201)] },
      { askMark: [{ n: 1, state: 'done', note: 'x', extra: 1 }] },
      { result: '   ' },
      { result: null },
      { askMark: [{ n: 3, state: 'open' }] },
    ]) {
      const res = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), ...bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.body.error.code, 'bad_field');
    }
    const obj = await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '对象写法', asks: [{ text: 'x' }] });
    assert.equal(obj.status, 400);   // create takes plain strings only
    const owner = (await f.b.alice.req('GET', `/api/collab/tickets/${t.id}`)).body.ticket;
    assert.equal(owner.asks.length, 3);
    // a ticket without asks shows as before (empty list)
    const old = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '老样子' })).body.ticket;
    assert.deepEqual(old.asks, []);
  } finally { stop(f); }
});

test('close needs the result sentence and every ask done or dropped (direct close and close card)', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '结单闸门', asks: ['一', '二'] })).body.ticket;
    let r = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), close: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'close_incomplete');
    assert.equal(r.body.error.needResult, true);
    assert.deepEqual(r.body.error.openAsks, [1, 2]);
    r = await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'close', todo: '结单', ifNot: '不结', try: { none: '不用试' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'close_incomplete');
    await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), result: '照片编辑上了 Proto，在照片页右上角', askMark: [{ n: 1, state: 'done', note: '好了' }] });
    r = await f.pm('POST', `/tickets/${t.id}/step`, { opId: f.op(), close: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.needResult, false);
    assert.deepEqual(r.body.error.openAsks, [2]);
    assert.equal((await f.pm('GET', `/tickets/${t.id}`)).body.ticket.state, 'run');
    await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), askMark: [{ n: 2, state: 'dropped', note: '他说不要了' }] });
    r = await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'close', todo: '结单', ifNot: '不结', try: { none: '不用试' } });
    assert.equal(r.status, 201);
    const card = r.body.card;
    r = await f.b.alice.req('POST', `/api/collab/cards/${card.id}/reply`, { json: { clientId: f.op(), rev: card.rev, ok: true } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ticket.state, 'done');
    assert.equal(r.body.ticket.result, '照片编辑上了 Proto，在照片页右上角');
    // an old ticket (no asks) still needs the result
    const old = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '老工单' })).body.ticket;
    r = await f.pm('POST', `/tickets/${old.id}/step`, { opId: f.op(), close: true });
    assert.equal(r.body.error.code, 'close_incomplete');
    assert.deepEqual(r.body.error.openAsks, []);
    await f.pm('PATCH', `/tickets/${old.id}`, { opId: f.op(), result: '做完了' });
    assert.equal((await f.pm('POST', `/tickets/${old.id}/step`, { opId: f.op(), close: true })).status, 200);
  } finally { stop(f); }
});

test('ack of what he said needs where it went; numbers must exist; the Owner sees it on the line and by msgs', async () => {
  const f = await collabFamily();
  try {
    const boot = (await f.b.alice.req('GET', '/api/collab')).body;
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const sent = await f.b.alice.req('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, { json: { clientId: f.op(), kind: 'text', text: '照片要能编辑，视频也要' } });
    assert.equal(sent.status, 201);
    const uid = sent.body.message.id;
    const item = (await f.pm('GET', '/inbox', undefined)).body.items.find(i => i.kind === 'say');
    let r = await f.pm('POST', '/inbox/ack', { seqs: [item.seq] });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.field, 'result');
    r = await f.pm('POST', '/inbox/ack', { seqs: [item.seq], result: { tickets: ['T-999'] } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.field, 'result.tickets[0]');
    r = await f.pm('POST', '/inbox/ack', { seqs: [item.seq], result: { note: '字'.repeat(201) } });
    assert.equal(r.status, 400);
    const a = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '照片编辑', fromInbox: [item.seq] })).body.ticket;
    const b = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '视频编辑', fromInbox: [item.seq] })).body.ticket;
    let lines = (await f.b.alice.req('GET', `/api/collab/lines?msgs=${uid}`)).body.lines;
    assert.equal(lines[0].receipt, 'queued');
    assert.equal(lines[0].result, null);
    r = await f.pm('POST', '/inbox/ack', { seqs: [item.seq], result: { tickets: [a.id, b.id, a.id], note: '拆成两张' } });
    assert.equal(r.status, 200);
    lines = (await f.b.alice.req('GET', `/api/collab/lines?msgs=${uid},nope`)).body.lines;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].receipt, 'handled');
    assert.deepEqual(lines[0].result, { tickets: [a.id, b.id], note: '拆成两张' });
    assert.equal((await f.b.alice.req('GET', '/api/collab/lines?msgs=')).status, 400);
    assert.equal((await f.b.alice.req('GET', `/api/collab/lines?msgs=${uid}&ticket=${a.id}`)).status, 400);
    // a card reply is acked without a result as before
    const card = (await f.pm('POST', '/cards', { opId: f.op(), ticket: a.id, kind: 'unblock', todo: '装', ifNot: '不行', try: { none: '无' } })).body.card;
    await f.b.alice.req('POST', `/api/collab/cards/${card.id}/reply`, { json: { clientId: f.op(), rev: card.rev, ok: true } });
    const reply = (await f.pm('GET', '/inbox')).body.items.find(i => i.kind === 'card_reply');
    assert.equal((await f.pm('POST', '/inbox/ack', { seqs: [reply.seq] })).status, 200);
  } finally { stop(f); }
});

test('PM lines on a ticket are unread until the Owner opens it; read state is on the server', async () => {
  const f = await collabFamily();
  try {
    await f.b.alice.req('GET', '/api/collab');
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '未读' })).body.ticket;
    const card = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'unblock', todo: '装', ifNot: '不行', try: { none: '无' } })).body.card;
    assert.equal((await f.b.alice.req('GET', '/api/collab/board')).body.tickets.find(x => x.id === t.id).newLines, 0);
    await f.pm('POST', '/say', { opId: f.op(), text: '记下了', ctx: { kind: 'ticket', id: t.id } });
    await f.pm('POST', '/say', { opId: f.op(), text: '卡上补一句', ctx: { kind: 'card', id: card.id } });
    let board = (await f.b.alice.req('GET', '/api/collab/board')).body;
    assert.equal(board.tickets.find(x => x.id === t.id).newLines, 2);
    assert.equal(board.cards.find(x => x.id === card.id).seenAt, null);
    const read = await f.b.alice.req('POST', '/api/collab/read', { json: { ticket: t.id } });
    assert.equal(read.status, 200);
    assert.equal(read.body.read, 3);   // two lines + the unseen card
    board = (await f.b.alice.req('GET', '/api/collab/board')).body;
    assert.equal(board.tickets.find(x => x.id === t.id).newLines, 0);
    assert.ok(board.cards.find(x => x.id === card.id).seenAt);
  } finally { stop(f); }
});

test('v60 adds the columns and marks existing tickets as read at upgrade time', () => {
  const db = new DatabaseSync(':memory:');
  for (const sql of COLLAB_MIGRATION.statements) db.exec(sql);
  db.exec(`INSERT INTO nweb_collab_ticket (id,num,project_id,type,flow,title,said,understanding,added,state,depends,reach,lanes,rev,created_ms,updated_ms)
    VALUES ('T-001',1,'nweb','feature','full','old','[]','','[]','run','[]','{}','[]',1,1,1)`);
  const before = Date.now();
  for (const sql of COLLAB_MIGRATION_2.statements) db.exec(sql);
  const row = db.prepare('SELECT asks, result FROM nweb_collab_ticket').get();
  assert.equal(row.asks, '[]');
  assert.equal(row.result, null);
  const mark = JSON.parse(db.prepare("SELECT value FROM nweb_collab_state WHERE key='read:T-001'").get().value);
  assert.ok(mark >= Math.floor(before / 1000) * 1000);
  const from = JSON.parse(db.prepare("SELECT value FROM nweb_collab_state WHERE key='resultsShownFrom'").get().value);
  assert.ok(from >= Math.floor(before / 1000) * 1000 && from <= Date.now());
  db.close();
});

test('F1: notes acked before the upgrade never reach the Owner; acks after it do', async () => {
  const f = await collabFamily();
  try {
    const boot = (await f.b.alice.req('GET', '/api/collab')).body;
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const say = async text => (await f.b.alice.req('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, { json: { clientId: f.op(), kind: 'text', text } })).body.message.id;
    const oldUid = await say('旧的一句');
    const oldItem = (await f.pm('GET', '/inbox')).body.items.find(i => i.kind === 'say');
    // an old-style ack: written straight into the inbox as 0.6.33 allowed (no validation, long internal note)
    const secretish = '内部备注：交给 dev 卡 t_abc123 处理，' + '长'.repeat(240);
    f.nweb.db.prepare("UPDATE nweb_collab_inbox SET state='done',done_ms=?,result=? WHERE seq=?").run(Date.now() - 1000, JSON.stringify({ note: secretish, tickets: 'T-001' }), oldItem.seq);
    // the upgrade happened now
    f.nweb.db.prepare("INSERT INTO nweb_collab_state (key,value) VALUES ('resultsShownFrom',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(Date.now()));
    await new Promise(r => setTimeout(r, 5));
    const newUid = await say('新的一句');
    const newItem = (await f.pm('GET', '/inbox')).body.items.find(i => i.kind === 'say' && i.seq !== oldItem.seq);
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '新' })).body.ticket;
    assert.equal((await f.pm('POST', '/inbox/ack', { seqs: [newItem.seq], result: { tickets: [t.id], note: '记下了' } })).status, 200);
    const res = await f.b.alice.req('GET', `/api/collab/lines?msgs=${oldUid},${newUid}`);
    const raw = JSON.stringify(res.body);
    assert.ok(!raw.includes('内部备注') && !raw.includes('t_abc123'));
    const byUid = Object.fromEntries(res.body.lines.map(l => [l.msgUid, l]));
    assert.equal(byUid[oldUid].receipt, 'handled');
    assert.equal(byUid[oldUid].result, null);
    assert.deepEqual(byUid[newUid].result, { tickets: [t.id], note: '记下了' });
  } finally { stop(f); }
});

test('S2: while a close card is pending, edits that reopen the close are refused; the Owner still closes it', async () => {
  const f = await collabFamily();
  try {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '结单竞态', asks: ['一'] })).body.ticket;
    await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), result: '做完了', askMark: [{ n: 1, state: 'done', note: '好了' }] });
    const card = (await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'close', todo: '结单', ifNot: '不结', try: { none: '不用试' } })).body.card;
    let r = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), askAdd: ['再加一件'] });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'close_pending');
    r = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), result: null });
    assert.equal(r.status, 400);   // a result can be rewritten, never cleared
    r = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), askMark: [{ n: 1, state: 'open' }] });
    assert.equal(r.status, 400);   // a settled ask is never reopened
    r = await f.pm('PATCH', `/tickets/${t.id}`, { opId: f.op(), result: '做完了，在 Proto 照片页' });
    assert.equal(r.status, 200);   // rewording stays allowed
    r = await f.b.alice.req('POST', `/api/collab/cards/${card.id}/reply`, { json: { clientId: f.op(), rev: card.rev, ok: true } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ticket.state, 'done');
    assert.equal(r.body.ticket.result, '做完了，在 Proto 照片页');
    assert.deepEqual(r.body.ticket.asks.map(a => a.state), ['done']);
  } finally { stop(f); }
});

test('export -> import keeps asks (object form converted on import) and the result', async () => {
  const a = await collabFamily();
  let data;
  try {
    await a.pm('POST', '/projects', { opId: a.op(), id: 'nweb', name: 'NWEB' });
    const t = (await a.pm('POST', '/tickets', { opId: a.op(), project: 'nweb', title: '搬家', asks: ['一', '二', '三'] })).body.ticket;
    await a.pm('PATCH', `/tickets/${t.id}`, { opId: a.op(), result: '好了', askMark: [{ n: 1, state: 'done', note: '做了' }, { n: 3, state: 'dropped', note: '不要了' }] });
    data = (await a.pm('GET', '/export')).body;
  } finally { stop(a); }
  const b = await collabFamily();
  try {
    const r = await b.pm('POST', '/import', { opId: b.op(), ...data });
    assert.equal(r.body.ok, true, JSON.stringify(r.body.problems));
    const t = (await b.pm('GET', `/tickets/${data.tickets[0].id}`)).body.ticket;
    assert.deepEqual(t.asks.map(x => [x.n, x.text, x.state, x.note]), [[1, '一', 'done', '做了'], [2, '二', 'open', null], [3, '三', 'dropped', '不要了']]);
    assert.equal(t.result, '好了');
  } finally { stop(b); }
});
