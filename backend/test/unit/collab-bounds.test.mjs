import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { realPng, sendVoice } from './chat-helpers.mjs';

test('per-source rate buckets: regular 600 and polling 240 are independent', async () => {
  const f = await collabFamily();
  try {
    for (let i = 0; i < 240; i++) assert.equal((await f.pm('GET', '/inbox')).status, 200);
    assert.equal((await f.pm('GET', '/inbox')).status, 429);
    for (let i = 0; i < 600; i++) assert.equal((await f.pm('GET', '/me')).status, 200);
    const blocked = await f.pm('GET', '/me');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('seven-day unreferenced image cleanup retains referenced images, and query safety ceiling fails explicitly', async () => {
  let now = Date.now();
  const f = await collabFamily({ now: () => now });
  try {
    const collab = f.nweb.app.collab;
    const png = await realPng();
    const keep = collab.files.put(png, 'image/png', 'keep.png');
    const remove = collab.files.put(png, 'image/png', 'remove.png');
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const t = (await f.pm('POST', '/tickets', { opId: f.op(), project: 'nweb', title: '图片引用' })).body.ticket;
    await f.pm('POST', '/cards', { opId: f.op(), ticket: t.id, kind: 'plan', todo: '请看', ifNot: '不动', see: { images: [{ fileId: keep.fileId }] }, try: { none: '无需试' } });
    now += 8 * 86400_000;
    collab.files.sweep();
    assert.equal(collab.files.owner(keep.fileId).type, 'image/png');
    assert.throws(() => collab.files.owner(remove.fileId), e => e.code === 'not_found');
    collab.store.tx(() => {
      const insert = f.nweb.db.prepare('INSERT INTO nweb_collab_project(id,name,sort,created_ms,updated_ms) VALUES(?,?,0,?,?)');
      for (let i = 0; i < 10000; i++) insert.run(`limit-${i}`, 'project', now, now);
    });
    assert.throws(() => collab.service.projects(), e => e.code === 'too_large');
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('voice pending bound rolls back chat insert and file binding; collab-off ignores old references', async () => {
  const f = await collabFamily();
  try {
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    const collab = f.nweb.app.collab;
    collab.store.tx(() => { for (let i = 0; i < 1000; i++) collab.store.setState(`voice:limit-${i}`, Date.now() + 90000); });
    f.nweb.app.chat.setBridges({ stt: { available: true, transcribe: () => new Promise(() => {}) } });
    const before = f.nweb.db.prepare('SELECT count(*) n FROM nweb_chat_msg').get().n;
    const r = await sendVoice(f.b.alice, home);
    assert.equal(r.status, 429);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_chat_msg').get().n, before);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_line').get().n, 0);
    collab.stop();
    f.nweb.app.chat.transcriber.stop();
    f.nweb.config.collab.enabled = false;
    f.nweb.reopen();
    const sent = await f.b.alice.req('POST', `/api/chat/conversations/${home}/messages`, { json: { clientId: f.op(), kind: 'text', text: '普通聊天', collabRef: { kind: 'nonexistent' } } });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.message.collabRef, undefined);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_line').get().n, 0);
  } finally { f.nweb.app.chat.transcriber.stop(); f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
