import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { realPng, upload, say } from './chat-helpers.mjs';

test('PM screenshot upload is bounded, content checked, replayed, Owner readable, attachment gate is per-inbox item', async () => {
  const f = await collabFamily();
  try {
    const png = await realPng();
    const path = `/api/collab/pm/files?opId=${f.op()}&name=shot.png`;
    const headers = { authorization: `Bearer ${f.token}`, 'content-type': 'image/png' };
    const r = await f.nweb.app.request(path, { method: 'POST', headers, body: png });
    assert.equal(r.status, 201);
    const file = await r.json();
    assert.ok(file.fileId);
    const replay = await f.nweb.app.request(path, { method: 'POST', headers, body: png });
    assert.equal(replay.headers.get('x-collab-replayed'), '1');
    assert.equal((await replay.json()).fileId, file.fileId);
    assert.equal((await f.b.alice.req('GET', `/api/collab/files/${file.fileId}`)).status, 200);
    const bad = await f.nweb.app.request(`/api/collab/pm/files?opId=${f.op()}`, { method: 'POST', headers, body: 'not a png' });
    assert.equal(bad.status, 400);
    const boot = (await f.b.alice.req('GET', '/api/collab')).body;
    const up = await upload(f.b.alice, boot.homeConvUid, { bytes: png, name: 'picture.png', type: 'image/png', kind: 'image' });
    const sent = await say(f.b.alice, boot.homeConvUid, '', { kind: 'image', fileId: up.body.file.id });
    assert.equal(sent.status, 201);
    const items = (await f.pm('GET', '/inbox')).body.items;
    const item = items.find(i => i.kind === 'say');
    assert.equal(item.say.files[0].name, 'picture.png');
    const attachment = await f.nweb.app.request(`/api/collab/pm/inbox/${item.seq}/files/0`, { headers: { authorization: `Bearer ${f.token}` } });
    assert.equal(attachment.status, 200);
    assert.equal((await f.nweb.app.request(`/api/collab/pm/inbox/${item.seq}/files/1`, { headers: { authorization: `Bearer ${f.token}` } })).status, 404);
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
