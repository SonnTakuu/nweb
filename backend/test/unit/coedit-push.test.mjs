import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPush, COEDIT_MEMO_MAX, COEDIT_WINDOW_MS } from '../../src/push.mjs';
import { PUSH_KINDS, PUSH_SETTING_KEYS } from '../../src/push-kinds.mjs';
import { PUSH_DICT } from '../../src/push-dict.mjs';

function fixture() {
  let time = 1_000_000;
  const sent = [];
  const users = new Map([
    [1, { role: 'user', displayName: 'Author' }],
    [2, { role: 'user', displayName: 'Editor' }],
    [3, { role: 'admin' }],
    [4, { role: 'guest' }],
    [5, { role: 'user', disabled: true }],
  ]);
  const db = { prepare(sql) {
    if (sql.startsWith('SELECT count(*)')) return { get: () => ({ n: 1 }) };
    if (sql.startsWith('SELECT id, endpoint')) return { all: (id) => [{ id, endpoint: `https://fcm.googleapis.com/${id}`, p256dh: 'key', auth: 'auth' }] };
    if (sql.startsWith('UPDATE nweb_push_sub')) return { run: () => ({ changes: 1 }) };
    throw new Error(`unexpected SQL: ${sql}`);
  }, exec() {} };
  const preferences = new Map();
  const push = createPush({
    db,
    config: { push: { enabled: true, allowHosts: ['fcm.googleapis.com'] }, slugs: { posts: 'posts' } },
    settings: { getAll: (id) => ({ lang: 'en', ...preferences.get(id) }) },
    lookupUser: async (id) => users.get(id) ?? null,
    send: async (subscription, payload) => { sent.push({ id: Number(subscription.endpoint.split('/').at(-1)), payload: JSON.parse(payload) }); },
    now: () => time,
  });
  const event = { editorId: 2, post: { id: 'abc', authorId: 1, visibility: 'workspace', content: 'private content' }, contributors: [2, 3, 3, 4, 5, 6], summary: 'Added three photos' };
  return { push, event, sent, users, preferences, advance: (ms) => { time += ms; } };
}

test('coedit delivers to eligible author and contributors with summary', async () => {
  const { push, event, sent } = fixture();
  await push.postCoedited(event);
  assert.deepEqual(sent.map((s) => s.id).sort(), [1, 3]);
  assert.ok(sent.every((s) => s.payload.kind === 'posts.coedit' && s.payload.body === event.summary));
});

test('private and unknown visibility fail closed; public is allowed', async () => {
  const { push, event, sent } = fixture();
  for (const visibility of ['private', 'unknown']) {
    await push.postCoedited({ ...event, post: { ...event.post, visibility } });
  }
  assert.equal(sent.length, 0);
  await push.postCoedited({ ...event, post: { ...event.post, visibility: 'public' } });
  assert.equal(sent.length, 2);
});

test('window is per editor, post and receiver, expiring at ten minutes', async () => {
  const { push, event, sent, advance } = fixture();
  await push.postCoedited(event);
  advance(COEDIT_WINDOW_MS - 1);
  await push.postCoedited(event);
  assert.equal(sent.length, 2);
  await push.postCoedited({ ...event, post: { ...event.post, id: 'another' } });
  await push.postCoedited({ ...event, editorId: 3 });
  assert.equal(sent.length, 6);
  advance(1);
  await push.postCoedited(event);
  assert.equal(sent.length, 8);
});

test('settings and preview are respected, including after enabling', async () => {
  const { push, event, sent, preferences } = fixture();
  preferences.set(1, { 'push.posts.coedit': false });
  preferences.set(3, { 'push.preview': false, lang: 'zh' });
  await push.postCoedited(event);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 3);
  assert.ok(!JSON.stringify(sent[0].payload).includes(event.summary));
  preferences.delete(1);
  await push.postCoedited(event);
  assert.equal(sent.at(-1).id, 1);
});

test('bounded deduplication evicts the oldest key', async () => {
  const { push, event, sent } = fixture();
  event.contributors = [];
  for (let i = 0; i <= COEDIT_MEMO_MAX; i++) {
    await push.postCoedited({ ...event, post: { ...event.post, id: String(i) } });
  }
  assert.equal(sent.length, COEDIT_MEMO_MAX + 1);
  await push.postCoedited({ ...event, post: { ...event.post, id: '0' } });
  assert.equal(sent.length, COEDIT_MEMO_MAX + 2);
});

test('kind is registered with default-on setting and all translations', () => {
  assert.equal(PUSH_KINDS['posts.coedit'].setting, 'push.posts.coedit');
  assert.ok(PUSH_SETTING_KEYS.includes('push.posts.coedit'));
  for (const lang of ['en', 'zh', 'ja']) {
    assert.ok(PUSH_DICT[lang]['posts.coedit'].title);
    assert.ok(PUSH_DICT[lang]['posts.coedit'].hidden);
  }
});
