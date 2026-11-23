import { test } from 'node:test';
import assert from 'node:assert/strict';
import { login, makeNweb } from './helpers.mjs';

test('草稿里的提及、搜索结果和发布事件只在允许的范围内出现', async (t) => {
  const app = makeNweb();
  t.after(() => app.cleanup());
  const clients = {};
  const users = {};
  for (const name of ['author', 'editor', 'other']) {
    users[name] = await app.addUser({ username: name, password: name + '-password' });
    clients[name] = await login(app, name, name + '-password');
  }
  const events = [];
  app.store.memos.hooks.changed = change => events.push(change.event);
  const form = new FormData();
  form.set('content', 'draft-only-secret @other');
  form.set('visibility', 'private');
  form.set('draft', 'true');
  form.set('participants', JSON.stringify([users.editor.id]));
  const create = await clients.author.req('POST', '/api/posts', { form });
  assert.equal(create.status, 201, JSON.stringify(create.body));
  const { id } = create.body.post;
  assert.equal((await clients.editor.req('GET', '/api/posts/' + id)).status, 200);
  assert.equal((await clients.other.req('GET', '/api/posts/' + id)).status, 404);
  const search = await clients.other.req('GET', '/api/posts?q=draft-only-secret');
  assert.equal(search.status, 200);
  assert.deepEqual(search.body.items, []);
  const inbox = await clients.other.req('GET', '/api/inbox');
  assert.equal(inbox.status, 200);
  assert.deepEqual(inbox.body.items, []);
  assert.equal((await clients.author.req('PATCH', '/api/posts/' + id, { json: { visibility: 'public' } })).status, 400);
  assert.equal((await clients.author.req('DELETE', '/api/posts/' + id)).status, 200);
  assert.deepEqual(events, []);
});
