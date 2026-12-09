import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { parsePushConfig } from '../../src/config.mjs';
import { setupImmich } from './immich-helpers.mjs';

test('定时扫描把两本图库的照片纳入同一私密草稿，发送器尊重通知开关，重跑不重发', async t => {
  const vapid = generateVAPIDKeys();
  const push = parsePushConfig({ NWEB_VAPID_PUBLIC: vapid.publicKey, NWEB_VAPID_PRIVATE: vapid.privateKey, NWEB_VAPID_SUBJECT: 'mailto:test@example.invalid' });
  const sent = [];
  const now = Date.parse('2026-11-20T09:00:00Z');
  const f = await setupImmich({ nwebOpts: { push, defaultLang: 'zh', now: () => now,
    pushSend: async (sub, payload) => { sent.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); return { statusCode: 201 }; },
  } });
  t.after(f.teardown);
  const boss = await f.connect();
  const dad = await f.bound('dad');
  const mom = await f.bound('mom');
  const kid = await f.login('kid');
  f.im.state.assets.clear();
  await mom.req('PATCH', '/api/settings/notifications', { json: { sora: false } });
  for (const [role, user] of Object.entries(f.users)) {
    const key = createECDH('prime256v1');
    key.generateKeys();
    f.nweb.app.push.subscribe(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/test-' + role,
      keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } });
  }
  const baseline = await f.nweb.app.sora.runOnce({ full: true });
  assert.deepEqual(baseline, { photos: 0, groups: 0, drafts: 0, cards: 0, sent: 0, pushFailures: 0 });

  const assets = Array.from({length: 6}, (_, i) => f.im.addAsset(i % 2 ? f.fam.mom : f.fam.dad, {
    fileCreatedAt: new Date(now - (12 - i / 6) * 3600000).toISOString(),
    city: '横滨', latitude: 35.45, longitude: 139.63,
  }));
  const face = f.im.addPerson(f.fam.dad, { name: 'Kid', assets: [assets[0]] });
  // 绑账户只能本人或管理员：爸爸先建挂脸的节点，管理员再把它绑到 kid 的账户。
  const node = await dad.req('POST', '/api/people-graph/persons', { json: { immichPersonId: face.id } });
  assert.equal(node.status, 201, JSON.stringify(node.body));
  const bound = await boss.req('PATCH', `/api/people-graph/persons/${node.body.node.id}`, { json: { userId: f.users.kid.id } });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const first = await f.nweb.app.sora.runOnce();
  assert.deepEqual(first, { photos: 6, groups: 1, drafts: 1, cards: 3, sent: 1, pushFailures: 0 });
  const list = async client => (await client.req('GET', '/api/candidates')).body.candidates;
  const cards = await list(dad);
  assert.equal(cards.length, 1);
  assert.equal((await list(mom))[0].id, cards[0].id);
  assert.equal((await list(kid))[0].id, cards[0].id);
  assert.deepEqual(await list(boss), []);
  assert.deepEqual((await dad.req('GET', '/api/posts?tab=latest')).body.items, []);
  const opened = await kid.req('GET', '/api/posts/' + cards[0].draftPostId);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.post.content, '# ' + cards[0].title + '\n\n' + cards[0].draft);
  assert.equal((await boss.req('GET', '/api/posts/' + cards[0].draftPostId)).status, 404);
  assert.equal((await f.raw(kid, cards[0].imageUrl)).res.status, 200);
  assert.equal((await f.raw(boss, cards[0].imageUrl)).res.status, 404);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].endpoint.endsWith('test-dad'));
  assert.equal(sent[0].body, 'Sora 整理好了一条动态，要发吗？');
  const second = await f.nweb.app.sora.runOnce();
  assert.deepEqual(second, { photos: 6, groups: 1, drafts: 0, cards: 0, sent: 0, pushFailures: 0 });
  assert.equal(sent.length, 1);
  const uid = cards[0].draftPostId;
  assert.equal((await list(dad))[0].draftPostId, uid);
  const baseRev = f.nweb.store.coedit.rev(uid);
  const publish = { draft: false, baseRev, visibility: 'workspace' };
  assert.equal((await kid.req('PATCH', '/api/posts/' + uid, { json: { ...publish, visibility: 'public' } })).status, 403);
  const published = await kid.req('PATCH', '/api/posts/' + uid, { json: publish });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.post.id, uid);
  assert.equal(published.body.post.visibility, 'workspace');
  assert.deepEqual(await list(mom), []);
  assert.deepEqual(await list(dad), []);
  assert.equal((await boss.req('GET', '/api/posts/' + uid)).status, 200);
  assert.deepEqual((await dad.req('GET', '/api/posts?tab=latest')).body.items.map(p => p.id), [uid]);
});
