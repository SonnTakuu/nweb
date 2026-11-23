import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, dm, openEvents } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { SESSION_ICONS, ICON_COLORS, iconColor } from '../../src/chat/session-meta.mjs';

const TOKEN = 'test-session-meta-token-only';
const cfg = (bridge = 'channel') => ({ ...DEFAULT_CHAT_CONFIG, agentTokens: [TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge, agent: 'sora' } });
let f;
const streams = [];
afterEach(async () => {
  for (const ev of streams.splice(0)) await ev.close();
  if (f) { f.nweb.app.chat.setBridges({ channel: null }); f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});
const agent = (method, path, json) => browser(f.nweb, { headers: { authorization: ['Bearer', TOKEN].join(' ') } }).req(method, `/api/agent${path}`, { json });
const create = async (title) => (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant', title } })).body.conversation;
const patch = (id, json, user = 'alice') => f.b[user].req('PATCH', `/api/chat/conversations/${id}`, { json });
const get = async (id) => (await f.b.alice.req('GET', `/api/chat/conversations/${id}`)).body.conversation;
const suggest = (id, fields = ['title', 'icon']) => f.b.alice.req('POST', `/api/chat/conversations/${id}/suggest`, { json: { fields } });

test('user title/icon provenance and atomic validation; real and virtual non-assistant shapes', async () => {
  f = await family({ chat: cfg() });
  const c = await create();
  assert.deepEqual([c.icon, c.titleSource, c.iconSource], [null, 'auto', 'none']);
  assert.equal((await create('manual')).titleSource, 'user');
  const r = await patch(c.id, { title: 'My title', icon: { name: 'calendar' } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.conversation.titleSource, r.body.conversation.iconSource, r.body.conversation.icon], ['user', 'user', { name: 'calendar', color: iconColor(c.id) }]);
  assert.equal((await patch(c.id, { title: 'must not write', icon: { name: 'missing' } })).body.error.code, 'bad_icon');
  assert.equal((await get(c.id)).title, 'My title');
  const cleared = (await patch(c.id, { title: '', icon: null })).body.conversation;
  assert.deepEqual([cleared.title, cleared.titleSource, cleared.icon, cleared.iconSource], [null, 'auto', null, 'none']);
});

test('automatic agent metadata is independent and once-only, explicit user title is protected', async () => {
  f = await family({ chat: cfg() });
  const c = await create();
  await say(f.b.alice, c.id, 'First line');
  assert.equal((await get(c.id)).titleSource, 'auto');
  let r = await agent('PATCH', `/conversations/${c.id}`, { title: 'Agent title', icon: { name: 'book', color: 'blue' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.applied, true);
  let v = await get(c.id);
  assert.deepEqual([v.title, v.titleSource, v.iconSource], ['Agent title', 'agent', 'agent']);
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title: 'second', icon: { name: 'cat' } })).body.applied, false);
  await patch(c.id, { title: 'User title', icon: { name: 'heart', color: 'rose' } });
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title: 'cannot', icon: { name: 'dog' } })).body.applied, false);
  assert.deepEqual((await get(c.id)).icon, { name: 'heart', color: 'rose' });
  await patch(c.id, { title: 'User title', icon: null });
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title: 'cannot', icon: { name: 'dog' } })).body.applied, true);
  v = await get(c.id);
  assert.equal(v.title, 'User title');
  assert.equal(v.icon.name, 'dog');
  const user = await create('user initial');
  assert.equal((await agent('PATCH', `/conversations/${user.id}`, { title: 'cannot' })).body.applied, false);
  const made = await agent('POST', '/conversations', { userId: f.users.alice.id, title: 'agent initial' });
  assert.equal(made.body.conversation.titleSource, 'agent');
});

test('suggest queues once with bounded plain context, redelivers until ack and explicitly overrides user', async () => {
  f = await family({ chat: cfg() });
  const c = await create('user title');
  await patch(c.id, { icon: { name: 'cat' } });
  await say(f.b.alice, c.id, '**Hello** [friend](https://private.example)');
  const ev = await openEvents(f.nweb, f.b.alice); streams.push(ev);
  await agent('GET', '/updates?timeout=0');
  const req = await suggest(c.id);
  assert.equal(req.status, 202);
  const requestId = req.body.requestId;
  assert.ok(requestId);
  assert.equal((await suggest(c.id, ['title'])).body.requestId, requestId);
  const updates = (await agent('GET', '/updates?timeout=0')).body.updates;
  const u = updates.find((x) => x.type === 'conversation_meta_request');
  assert.ok(u);
  assert.equal(u.requestId, requestId);
  assert.deepEqual(u.fields, ['title', 'icon']);
  assert.equal(u.from.lang, 'en');
  assert.equal(u.context.title, 'user title');
  assert.equal(u.context.recentText, 'Hello friend');
  assert.equal(u.conversation.icon.name, 'cat');
  assert.deepEqual((await agent('GET', '/updates?timeout=0')).body.updates, updates);
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId, title: 'Explicit', icon: { name: 'calendar' } })).body.applied, true);
  const done = await ev.next('conversation.suggest');
  assert.deepEqual(done.data, { conversationId: c.id, requestId, status: 'done' });
  assert.ok(ev.events.some((e) => e.type === 'conversation.update' && e.data.conversation.title === 'Explicit' && e.data.conversation.icon?.name === 'calendar'));
  const v = await get(c.id);
  assert.deepEqual([v.title, v.titleSource, v.icon.name, v.iconSource], ['Explicit', 'agent', 'calendar', 'agent']);
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId, title: 'duplicate', icon: { name: 'book' } })).body.error.code, 'unknown_request');
  await agent('POST', '/updates/ack', { ids: [u.update_id] });
  assert.ok(!(await agent('GET', '/updates?timeout=0')).body.updates.some((x) => x.update_id === u.update_id));
});

test('public config and agent me advertise the same real icon palette', async () => {
  f = await family({ chat: cfg() });
  const pub = (await f.b.alice.req('GET', '/api/config')).body.chat.assistant;
  const bot = (await agent('GET', '/me')).body;
  assert.deepEqual(pub.icons, SESSION_ICONS);
  assert.deepEqual(pub.iconColors, ICON_COLORS);
  assert.deepEqual(bot.icons, SESSION_ICONS);
  assert.deepEqual(bot.iconColors, ICON_COLORS);
  assert.equal(SESSION_ICONS.length, 48);
  assert.equal(new Set(SESSION_ICONS).size, 48);
  assert.equal(ICON_COLORS.length, 8);
});

for (const bridge of ['off', 'echo', 'channel']) test(`suggest rejects unavailable metadata adapter (${bridge})`, async () => {
  f = await family({ chat: cfg(bridge) });
  const c = await create();
  const r = await suggest(c.id);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'assistant_offline');
});

test('user access matches rename, non-assistant icon and suggest are rejected without writes', async () => {
  f = await family({ chat: cfg() });
  const c = await create();
  for (const user of ['bob', 'boss']) {
    assert.equal((await patch(c.id, { icon: { name: 'cat' } }, user)).status, 404);
    assert.equal((await f.b[user].req('POST', `/api/chat/conversations/${c.id}/suggest`, { json: { fields: ['title'] } })).status, 404);
  }
  const d = await dm(f.b.alice, f.users.bob.id);
  const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id], title: 'Group' } })).body.conversation;
  const notify = (await f.b.alice.req('GET', '/api/chat/conversations/notify')).body.conversation;
  for (const conv of [d, g, notify]) {
    assert.deepEqual([conv.icon, conv.titleSource, conv.iconSource], [null, null, null]);
    assert.equal((await patch(conv.id, { title: 'untouched', icon: { name: 'cat' } })).body.error.code, 'not_assistant');
    assert.equal((await suggest(conv.id)).status, 400);
  }
  assert.equal((await patch(g.id, { title: 'Renamed' })).body.conversation.title, 'Renamed');
  const virtual = (await f.b.alice.req('GET', `/api/chat/dm/${f.users.carol.id}`)).body.conversation;
  assert.deepEqual([virtual.icon, virtual.titleSource, virtual.iconSource], [null, null, null]);
  await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } });
  assert.equal((await patch(c.id, { title: 'x' })).status, 403);
  assert.equal((await suggest(c.id)).status, 403);
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title: 'x' })).status, 404);
});

test('invalid user/agent metadata is rejected atomically with stable codes and scope', async () => {
  f = await family({ chat: cfg() });
  const c = await create('keep');
  for (const icon of [{ name: 'unknown' }, { name: 'cat', color: 'unknown' }, { name: 'cat', color: null }, [], 'cat', {}, { name: 'cat', extra: 1 }]) {
    assert.equal((await patch(c.id, { title: 'no', icon })).body.error.code, 'bad_icon');
    assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title: 'no', icon })).body.error.code, 'bad_icon');
  }
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { icon: null })).body.error.code, 'bad_icon');
  for (const title of ['x'.repeat(65), 42]) {
    assert.equal((await patch(c.id, { title })).body.error.code, 'bad_title');
    assert.equal((await agent('PATCH', `/conversations/${c.id}`, { title })).body.error.code, 'bad_title');
  }
  for (const body of [{}, { name: 'x' }, { title: 'x', extra: true }]) assert.equal((await patch(c.id, body)).body.error.code, 'bad_request');
  assert.equal((await get(c.id)).title, 'keep');
  const notify = (await f.b.alice.req('GET', '/api/chat/conversations/notify')).body.conversation;
  assert.equal((await agent('PATCH', `/conversations/${notify.id}`, { title: 'x' })).body.error.code, 'not_assistant');
  const d = await dm(f.b.alice, f.users.bob.id);
  assert.equal((await agent('PATCH', `/conversations/${d.id}`, { title: 'x' })).status, 404);
  assert.equal((await agent('PATCH', '/conversations/not-found', { title: 'x' })).status, 404);
  assert.equal((await f.b.alice.req('PATCH', `/api/agent/conversations/${c.id}`, { json: { title: 'x' } })).status, 401);
});

for (const fields of [[], ['bad'], ['title', 'title'], ['title', 'icon', 'title'], 'title', null]) test(`suggest validates fields ${JSON.stringify(fields)}`, async () => {
  f = await family({ chat: cfg() });
  const c = await create();
  assert.equal((await suggest(c.id, fields)).body.error.code, 'bad_request');
});

test('explicit id is conversation-bound and only the requested fields can complete it', async () => {
  f = await family({ chat: cfg() });
  const a = await create('A'); const b = await create('B');
  await agent('GET', '/updates?timeout=0');
  const requestId = (await suggest(a.id, ['icon'])).body.requestId;
  assert.equal((await agent('PATCH', `/conversations/${b.id}`, { requestId, icon: { name: 'cat' } })).body.error.code, 'unknown_request');
  assert.equal((await agent('PATCH', `/conversations/${a.id}`, { requestId: 'wrong', icon: { name: 'cat' } })).body.error.code, 'unknown_request');
  assert.equal((await agent('PATCH', `/conversations/${a.id}`, { requestId, title: 'wrong field' })).body.error.code, 'bad_request');
  assert.equal((await agent('PATCH', `/conversations/${a.id}`, { requestId, icon: { name: 'bad' } })).body.error.code, 'bad_icon');
  assert.equal((await suggest(a.id, ['title'])).body.requestId, requestId);
  assert.equal((await agent('PATCH', `/conversations/${a.id}`, { requestId, icon: { name: 'cat' } })).body.applied, true);
  assert.equal((await get(a.id)).title, 'A');
});

test('30 seconds expires with SSE timeout, late response cannot write and a new request can start', async () => {
  f = await family({ chat: cfg() });
  const c = await create('keep');
  const ev = await openEvents(f.nweb, f.b.alice); streams.push(ev);
  await agent('GET', '/updates?timeout=0');
  const requestId = (await suggest(c.id, ['title'])).body.requestId;
  const timeout = await ev.next('conversation.suggest', { timeout: 32_000 });
  assert.deepEqual(timeout.data, { conversationId: c.id, requestId, status: 'timeout' });
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId, title: 'late' })).body.error.code, 'unknown_request');
  assert.equal((await get(c.id)).title, 'keep');
  const next = (await suggest(c.id, ['title'])).body.requestId;
  assert.ok(next && next !== requestId);
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId: next, title: 'fresh' })).body.applied, true);
});

test('context is latest visible plain text bounded to 2000 codepoints', async () => {
  f = await family({ chat: cfg() });
  const c = await create();
  const hidden = (await say(f.b.alice, c.id, 'do not include hidden')).body.message;
  await f.b.alice.req('DELETE', `/api/chat/conversations/${c.id}/messages/${hidden.id}`);
  const recalled = (await say(f.b.alice, c.id, 'do not include recall')).body.message;
  await f.b.alice.req('DELETE', `/api/chat/conversations/${c.id}/messages/${recalled.id}?for=all`);
  await say(f.b.alice, c.id, 'do not include invisible', { effect: { kind: 'bubble', name: 'invisible' } });
  await say(f.b.alice, c.id, '😀'.repeat(2100));
  await agent('GET', '/updates?timeout=0');
  await suggest(c.id, ['title']);
  const u = (await agent('GET', '/updates?timeout=0')).body.updates.find((x) => x.type === 'conversation_meta_request');
  assert.equal([...u.context.recentText].length, 2000);
  assert.equal(u.context.recentText, '😀'.repeat(2000));
  await agent('PATCH', `/conversations/${c.id}`, { requestId: u.requestId, title: 'done' });
});


test('deletion invalidates a pending request and cannot affect other sessions', async () => {
  f = await family({ chat: cfg() });
  const a = await create(); const b = await create();
  await agent('GET', '/updates?timeout=0');
  const ra = (await suggest(a.id, ['title'])).body.requestId;
  const rb = (await suggest(b.id, ['title'])).body.requestId;
  await f.b.alice.req('DELETE', `/api/chat/conversations/${a.id}`);
  assert.equal((await agent('PATCH', `/conversations/${a.id}`, { requestId: ra, title: 'late' })).status, 404);
  assert.equal((await agent('PATCH', `/conversations/${b.id}`, { requestId: rb, title: 'B' })).body.applied, true);
});

test('deadline is checked even if timer has not run; bridge replacement invalidates outstanding request', async () => {
  let clock = Date.now();
  f = await family({ chat: cfg(), now: () => clock });
  const c = await create('keep');
  await agent('GET', '/updates?timeout=0');
  const requestId = (await suggest(c.id, ['title'])).body.requestId;
  clock += 30_000;
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId, title: 'late' })).body.error.code, 'unknown_request');
  const next = (await suggest(c.id, ['title'])).body.requestId;
  f.nweb.app.chat.setBridges({ channel: null });
  assert.equal((await agent('PATCH', `/conversations/${c.id}`, { requestId: next, title: 'wrong bridge' })).body.error.code, 'unknown_request');
  assert.equal((await get(c.id)).title, 'keep');
});


test('session metadata labels are supplied consistently in en/zh/ja', async () => {
  const { readFileSync } = await import('node:fs');
  const dict = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-chat-session-meta.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(dict.en).sort(), Object.keys(dict.zh).sort());
  assert.deepEqual(Object.keys(dict.en).sort(), Object.keys(dict.ja).sort());
  for (const lang of ['en', 'zh', 'ja']) {
    for (const key of ['edit', 'title', 'icon', 'color', 'generateTitle', 'chooseIcon', 'generating', 'offline', 'timeout', 'clearIcon']) assert.ok(dict[lang][`chat.sessionMeta.${key}`]);
  }
});
