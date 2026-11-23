import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

test('PM say publishes chat and collab only after commit, never after a rolled-back op insert', async () => {
  const f = await collabFamily();
  try {
    const boot = (await f.b.alice.req('GET', '/api/collab')).body;
    const seen = [];
    const publish = f.nweb.app.hub.publish;
    f.nweb.app.hub.publish = (...args) => { seen.push({ event: args[1], transaction: f.nweb.db.isTransaction }); return publish(...args); };
    f.nweb.db.exec("CREATE TRIGGER fail_op BEFORE INSERT ON nweb_collab_op BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    const failed = await f.pm('POST', '/say', { opId: f.op(), text: '不可推送' });
    assert.equal(failed.status, 500);
    assert.equal(seen.some(e => e.event === 'message.new'), false);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_line').get().n, 0);
    f.nweb.db.exec('DROP TRIGGER fail_op');
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
    const r = await f.pm('POST', '/say', { opId: f.op(), text: '/Users/example/report.log pid 1234', ctx: { kind: 'project', id: 'nweb' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.line.text, '/Users/example/report.log pid 1234');
    assert.ok(seen.some(e => e.event === 'message.new'));
    assert.ok(seen.some(e => e.event === 'collab.update'));
    assert.ok(seen.every(e => !e.transaction));
    const send = await f.b.alice.req('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, { json: { clientId: f.op(), kind: 'text', text: '补充', collabRef: { kind: 'project', id: 'nweb' } } });
    assert.equal(send.status, 201);
    const say = (await f.pm('GET', '/inbox')).body.items.find(i => i.kind === 'say');
    assert.equal(say.ctx.project, 'nweb');
    assert.equal(say.ctx.title, 'NWEB');
    assert.equal((await f.pm('POST', '/say', { opId: f.op(), text: '已收到', replyTo: say.seq })).status, 201);
    const idea = (await f.b.alice.req('POST', '/api/collab/ideas', { json: { clientId: f.op(), text: '密码: synthetic-secret' } })).body.idea;
    await f.b.alice.req('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, { json: { clientId: f.op(), kind: 'text', text: '补充灵感', collabRef: { kind: 'idea', id: idea.id } } });
    const ideaSay = (await f.pm('GET', '/inbox')).body.items.find(i => i.kind === 'say' && i.ctx.id === idea.id);
    assert.equal(ideaSay.ctx.title.includes('synthetic'), false);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
