import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';

async function setup(t) {
  const n = makeNweb();
  t.after(() => n.cleanup());
  const add = (username, role = 'user') => n.addUser({ username, password: 'test-password', role });
  const author = await add('author', 'admin');
  const b = await add('bee');
  const c = await add('cee');
  const a = await login(n, 'author', 'test-password');
  const settings = async () => (await a.req('GET', '/api/settings')).body.settings;
  const put = async (json) => a.req('PUT', '/api/settings', { json });
  const create = async (fields = {}) => {
    const form = new FormData();
    form.set('content', 'post');
    for (const [k, v] of Object.entries(fields)) form.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    const r = await a.req('POST', '/api/posts', { form });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.post;
  };
  return { n, a, author, b, c, add, settings, put, create };
}
const ids = (post) => post.participants.map((u) => u.id);

test('upgrade keeps legacy inheritance live, without seeding personal settings or rewriting posts', async (t) => {
  const { n, b, create, settings, put } = await setup(t);
  const old = await create({ participants: [b.id] });
  const legacy = (name) => n.store.nwebInstance.put({ autoParticipantsAuthor: name });
  legacy(' AuThOr ');
  for (let i = 0; i < 2; i++) {
    migrate(n.db);
    n.reopen();
    const s = await settings();
    assert.equal(s.post_editors, 'family');
    assert.equal(s.post_editors_source, 'legacy');
    assert.deepEqual(s.post_editors_custom, []);
    assert.equal(n.db.prepare("SELECT count(*) AS n FROM nweb_user_setting WHERE key='post_editors'").get().n, 0);
    assert.deepEqual(n.store.coedit.config(old.id).participants, [b.id]);
  }
  legacy('nobody');
  assert.equal((await settings()).post_editors, 'me');
  legacy('author');
  assert.equal((await put({ post_editors: 'me' })).status, 200);
  assert.equal((await settings()).post_editors_source, 'personal');
  assert.equal((await settings()).post_editors, 'me');
  assert.deepEqual(n.store.coedit.config(old.id).participants, [b.id]);
});

test('settings validate atomically; shape only, up to 100 distinct positive integer IDs', async (t) => {
  const { a, settings, put } = await setup(t);
  const schema = (await a.req('GET', '/api/settings/schema')).body.items;
  assert.equal(schema.find((x) => x.key === 'post_editors_custom').type, 'list');
  const valid = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal((await put({ post_editors_custom: valid })).status, 200);
  for (const list of [null, {}, [1, 1], [0], [-1], [1.1], ['1'], [...valid, 101]]) {
    assert.equal((await put({ post_editors: 'family', post_editors_custom: list })).status, 400);
  }
  assert.equal((await put({ post_editors: 'all' })).status, 400);
  const s = await settings();
  assert.equal(s.post_editors_source, 'default');
  assert.deepEqual(s.post_editors_custom, valid);
});

test('creation uses explicit list including empty; otherwise resolves current eligible defaults', async (t) => {
  const { n, author, b, c, add, put, create } = await setup(t);
  const iso = await add('isolated');
  n.store.users.setIsolated(iso.id, true);
  const guest = await add('guest');
  n.setUser(guest.id, { role: 'GUEST' });
  assert.deepEqual(ids(await create()), []);
  n.store.nwebInstance.put({ autoParticipantsAuthor: 'author' });
  assert.deepEqual(ids(await create({ participants: [] })), []);
  assert.deepEqual(ids(await create({ participants: [c.id] })), [c.id]);
  assert.equal((await put({ post_editors: 'me' })).status, 200);
  assert.deepEqual(ids(await create()), []);
  n.store.nwebInstance.put({ autoParticipantsAuthor: '' });
  assert.equal((await put({ post_editors: 'family' })).status, 200);
  assert.deepEqual(ids(await create()), [b.id, c.id]);
  assert.deepEqual(ids(await create({ visibility: 'private' })), []);
  assert.deepEqual(ids(await create({ visibility: 'private', participants: [b.id] })), [b.id]);
  assert.equal((await put({ post_editors: 'custom', post_editors_custom: [author.id, b.id, c.id, iso.id, guest.id, 99999] })).status, 200);
  n.setUser(c.id, { rowStatus: 'ARCHIVED' });
  assert.deepEqual(ids(await create()), [b.id]);
  assert.deepEqual(ids(await create({ visibility: 'private' })), []);
});

test('draft publish resolves preferences at publication, not draft creation', async (t) => {
  const { a, b, c, put, create } = await setup(t);
  await put({ post_editors: 'family' });
  const draft = await create({ draft: true, visibility: 'private', participants: [b.id] });
  assert.deepEqual(ids(draft), [b.id]);
  await put({ post_editors: 'custom', post_editors_custom: [c.id] });
  const r = await a.req('PATCH', `/api/posts/${draft.id}`, { json: { draft: false, visibility: 'workspace', baseRev: 1 } });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.body.post), [b.id, c.id]);
});

test('explicit personal family is future-only even for the legacy author', async (t) => {
  const { n, a, b, c, create, put } = await setup(t);
  n.store.nwebInstance.put({ autoParticipantsAuthor: 'author' });
  const old = await create();
  assert.equal((await put({ post_editors: 'family' })).status, 200);
  const personal = await create({ participants: [b.id] });
  const r = await a.req('POST', '/api/admin/users', { json: { username: 'newbie', password: 'newbie-password', displayName: 'N' } });
  assert.equal(r.status, 201);
  assert.deepEqual(n.store.coedit.config(old.id).participants, [b.id, c.id]);
  assert.deepEqual(n.store.coedit.config(personal.id).participants, [b.id]);
  assert.deepEqual(ids(await create()), [b.id, c.id, r.body.user.id]);
});
