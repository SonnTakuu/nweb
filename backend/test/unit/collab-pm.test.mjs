import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';

test('PM HTTP isolation and persisted opId replay return original result, not duplicate', async () => {
  const f = await collabFamily();
  try {
    assert.equal((await f.pm('GET', '/me')).status, 200);
    assert.equal((await f.b.alice.req('GET', '/api/collab/pm/me')).status, 401);
    for (const path of ['/api/agent/me', '/api/work', '/api/chat/me']) {
      const r = await f.nweb.app.request(path, { headers: { authorization: `Bearer ${f.token}` } });
      assert.ok([401, 404].includes(r.status));
    }
    const project = { opId: f.op(), id: 'nweb', name: 'NWEB' };
    const a = await f.pm('POST', '/projects', project);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const replay = await f.pm('POST', '/projects', { name: 'NWEB', id: 'nweb', opId: project.opId });
    assert.equal(replay.headers.get('x-collab-replayed'), '1');
    assert.deepEqual(replay.body, a.body);
    assert.equal((await f.pm('POST', '/projects', { ...project, name: '不同' })).status, 409);
    const req = { opId: 'inbox-131-ticket', project: 'nweb', title: '相同件只能建一次' };
    const created = await f.pm('POST', '/tickets', req);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const again = await f.pm('POST', '/tickets', req);
    assert.equal(again.body.ticket.id, created.body.ticket.id);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_ticket').get().n, 1);
    const before = f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_event').get().n;
    const bad = await f.pm('POST', '/messages', { opId: f.op(), kind: 'info', text: '令牌：secret-example' });
    assert.equal(bad.status, 422);
    assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_collab_event').get().n, before);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
