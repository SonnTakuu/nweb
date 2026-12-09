import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';

let nweb;
let alice;
let bob;
let A;
let B;
let now;

beforeEach(async () => {
  now = 1_900_000_000_000;
  nweb = makeNweb({ now: () => now });
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
});

afterEach(() => nweb.cleanup());

async function createPost(browser, content, { visibility = 'workspace', draft = false, displayTime } = {}) {
  const form = new FormData();
  form.set('content', content);
  form.set('visibility', visibility);
  if (draft) form.set('draft', 'true');
  if (displayTime) form.set('displayTime', displayTime);
  return browser.req('POST', '/api/posts', { form });
}

function sharedCandidate(owner, participants, id, kind = 'trip') {
  return {
    id,
    groupId: `${id}-group`,
    kind,
    title: `候选 ${id}`,
    draft: `候选正文 ${id}`,
    uploaderIds: [owner],
    participantIds: participants,
  };
}

test('home/journal 聚合用完整 post，候选按本人权限返回且不重复', async () => {
  const familyPost = (await createPost(A, '家庭心情 #心情')).body.post;
  const privateDraft = (await createPost(A, '只给本人看的日记 #日记', { visibility: 'private', draft: true })).body.post;
  const active = nweb.store.candidates.put(alice.id, sharedCandidate(alice.id, [alice.id], 'active-trip'));

  const home = await A.req('GET', '/api/journal?scope=home&limit=20');
  assert.equal(home.status, 200);
  assert.ok(home.body.items.some((item) => item.type === 'post' && item.post.id === familyPost.id));
  assert.ok(home.body.items.some((item) => item.type === 'draft' && item.post.id === privateDraft.id));
  const candidateItem = home.body.items.find((item) => item.type === 'candidate' && item.candidate.id === active.id);
  assert.ok(candidateItem);
  assert.equal(candidateItem.kind, 'trip');
  assert.equal(candidateItem.post.draft, true);
  assert.equal(candidateItem.post.can.edit, true);
  assert.equal(Object.hasOwn(candidateItem.post, '_row'), false);

  const bobHome = await B.req('GET', '/api/journal?scope=home&limit=20');
  assert.equal(bobHome.status, 200);
  assert.equal(bobHome.body.items.some((item) => item.post?.id === privateDraft.id), false);
  assert.equal(bobHome.body.items.some((item) => item.type === 'candidate' && item.candidate.id === active.id), false);
  assert.equal(bobHome.body.items.some((item) => item.post?.id === familyPost.id), true);

  const dismissed = await A.req('POST', `/api/candidates/${active.id}/mark`, { json: { action: 'dismissed' } });
  assert.equal(dismissed.status, 200);
  const journal = await A.req('GET', '/api/journal?scope=journal&limit=20');
  const historical = journal.body.items.find((item) => item.type === 'candidate' && item.candidate.id === active.id);
  assert.equal(historical.state, 'dismissed');
  assert.equal(historical.post.draft, true);
  assert.equal(nweb.store.soraPreference.summary(alice.id).dismissed, 1);
});

test('共同草稿由另一位参与者发布后，参与者手记只保留已发 post', async () => {
  const candidate = nweb.store.candidates.put(alice.id, sharedCandidate(alice.id, [alice.id, bob.id], 'published-trip'));
  const before = await B.req('GET', '/api/journal?scope=journal&limit=20');
  assert.equal(before.body.items.some((item) => item.type === 'candidate' && item.candidate.id === candidate.id), true);
  const draft = (await A.req('GET', `/api/posts/${candidate.draftPostId}`)).body.post;
  const published = await A.req('PATCH', `/api/posts/${candidate.draftPostId}`, {
    json: { draft: false, visibility: 'workspace', baseRev: draft.rev },
  });
  assert.equal(published.status, 200);
  // A delayed acknowledgement from a different device cannot claim authorship of the publish.
  assert.equal(nweb.store.soraPreference.summary(alice.id).published, 1);
  assert.equal((await B.req('POST', `/api/candidates/${candidate.id}/mark`, { json: { action: 'published' } })).status, 200);
  assert.equal(nweb.store.soraPreference.summary(bob.id).published, 0);
  assert.equal((await A.req('POST', `/api/candidates/${candidate.id}/mark`, {
    json: { action: 'published', postId: candidate.draftPostId },
  })).status, 200);

  const journal = await B.req('GET', '/api/journal?scope=journal&limit=20');
  const samePost = journal.body.items.filter((item) => item.post?.id === candidate.draftPostId);
  assert.equal(samePost.length, 1);
  assert.equal(samePost[0].type, 'post');
  assert.equal(journal.body.items.some((item) => item.type === 'candidate' && item.candidate.id === candidate.id), false);
  assert.equal(nweb.store.soraPreference.summary(alice.id).published, 1);
});

test('limit=1 跨来源翻页无重复且会读完动态和候选', async () => {
  await createPost(A, '日记 1 #日记');
  await createPost(A, '日记 2 #日记');
  await createPost(A, '日记 3 #日记');
  const candidate = nweb.store.candidates.put(alice.id, sharedCandidate(alice.id, [alice.id], 'page-trip'));

  let cursor = '';
  const seen = new Set();
  for (let i = 0; i < 12; i += 1) {
    const path = `/api/journal?scope=journal&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await A.req('GET', path);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    for (const item of page.body.items) {
      const key = `${item.type}:${item.type === 'candidate' ? item.candidate?.id : item.post?.id}`;
      assert.equal(seen.has(key), false, `重复项 ${key}`);
      seen.add(key);
    }
    if (!page.body.nextCursor) break;
    cursor = page.body.nextCursor;
  }
  assert.equal(seen.has(`candidate:${candidate.id}`), true);
  assert.ok(seen.size >= 4);
});

test('回忆只从当前账号可看的已发布旧动态里选；同一批稳定，下一批换顺序', async () => {
  now = Date.now();
  const date = '2022-11-23T04:00:00.000Z';
  const old = async (browser, options) => {
    const response = await createPost(browser, '旧日记录', { displayTime: date, ...options });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.post.displayTime, date);
    return response.body.post.id;
  };
  const path = '/api/journal?scope=home';
  const batch = async (browser, seed) => {
    const result = await browser.req('GET', `${path}&memorySeed=${seed}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items, (await browser.req('GET', path)).body.items);
    return result.body.memories.map((row) => {
      assert.equal(row.type, 'post');
      assert.equal(row.at, Date.parse(date));
      return row.post.id;
    });
  };

  assert.equal((await createPost(A, '新动态')).status, 201);
  assert.deepEqual(await batch(B, 0), []);
  const privateId = await old(A, { visibility: 'private' });
  await old(A, { draft: true, visibility: 'private' });
  const archived = await old(A);
  assert.equal((await A.req('PUT', `/api/posts/${archived}/archive`, { json: { archived: true } })).status, 200);
  const shared = [await old(A), await old(B)];

  const first = await batch(B, 0);
  assert.deepEqual(new Set(first), new Set(shared));
  assert.deepEqual(await batch(B, 0), first);
  assert.deepEqual(await batch(B, 1), first.toReversed());
  assert.deepEqual(new Set(await batch(A, 0)), new Set([...shared, privateId]));
  assert.equal((await A.req('GET', `${path}&memorySeed=-1`)).status, 400);
  assert.equal((await A.req('GET', '/api/journal?scope=journal&memorySeed=0')).body.memories, undefined);
});


