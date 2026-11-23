import { test } from 'node:test';
import assert from 'node:assert/strict';
import { family, say } from './chat-helpers.mjs';
import { parseWorkConfig } from '../../src/work/config.mjs';

test('Owner HTTP bootstrap builds home PM conversation; writes require session and chat is indexed', async () => {
  const f = await family({ work: parseWorkConfig({ NWEB_PM_AGENT: 'dev', NWEB_PM_ALLOW_USERS: '1' }) });
  const { nweb, b } = f;
  try {
    nweb.config.collab = { enabled: true, ownerId: 1, intake: 'inbox', leaseSec: 600, tokens: [] };
    nweb.reopen();
    const boot = await b.alice.req('GET', '/api/collab');
    assert.equal(boot.status, 200, JSON.stringify(boot.body));
    assert.ok(boot.body.homeConvUid);
    assert.equal((await b.bob.req('GET', '/api/collab')).status, 404);
    const sent = await say(b.alice, boot.body.homeConvUid, '记住这句话');
    assert.equal(sent.status, 201);
    const rows = nweb.db.prepare('SELECT * FROM nweb_collab_line').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, '记住这句话');
    const conv = (await b.alice.req('GET', `/api/chat/conversations/${boot.body.homeConvUid}`)).body.conversation;
    assert.equal(conv.work, null);
    assert.equal(conv.collab.home, true);
    assert.equal(nweb.db.prepare("SELECT count(*) n FROM nweb_chat_agent_update WHERE type='message'").get().n, 0);
  } finally { nweb.app.collab?.stop(); nweb.cleanup(); }
});
