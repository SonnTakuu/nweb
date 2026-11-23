// NWEB_REQUIRE_LOGIN=on：没登录只显示登录页。匿名拿不到公开帖、公开图、公开视频、RSS、分享跳转；登录后行为不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, browser, post } from './helpers.mjs';

async function setup(requireLogin) {
  const nweb = makeNweb({ requireLogin });
  await nweb.addUser({ username: 'alice', password: 'alice-password-1', role: 'user' });
  const a = await login(nweb, 'alice', 'alice-password-1');
  const p = await post(a, 'PUBTEXT-public post', { visibility: 'public' });
  assert.equal(p.status, 201);
  return { nweb, a, id: (p.body.post ?? p.body).id, anon: browser(nweb) };
}

test('开关开：匿名请求公开帖、公开图、公开视频、公开用户、RSS、分享跳转都拿不到（401）', async () => {
  const { nweb, a, id, anon } = await setup(true);
  try {
    for (const path of ['/api/public/posts', `/api/public/posts/${id}`, '/api/public/tags', '/api/public/users/alice', '/api/public/photos', '/api/public/photos/1',
      '/api/public/videos', '/api/public/videos/1', '/api/public/media', '/api/posts', `/api/posts/${id}`, '/explore/rss.xml', '/u/alice/rss.xml', `/m/${id}`, `/memos/${id}`]) {
      const r = await anon.req('GET', path);
      assert.equal(r.status, 401, `${path} → ${r.status}`);
      assert.doesNotMatch(Buffer.from(r.bytes).toString(), /PUBTEXT/);
    }
    // 登录页要用的接口照常
    assert.equal((await anon.req('GET', '/api/health')).status, 200);
    assert.equal((await anon.req('GET', '/api/config')).status, 200);
    assert.equal((await anon.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'bad-password-0' } })).status, 401);
    // 登录后不变
    const l = await a.req('GET', '/api/posts?limit=5');
    assert.equal(l.status, 200);
    assert.match(JSON.stringify(l.body), /PUBTEXT/);
    assert.equal((await a.req('GET', `/api/posts/${id}`)).status, 200);
  } finally { nweb.cleanup(); }
});

test('开关关（默认）：公开帖对匿名照旧可见', async () => {
  const { nweb, id, anon } = await setup(false);
  try {
    const r = await anon.req('GET', '/api/public/posts');
    assert.equal(r.status, 200);
    assert.match(JSON.stringify(r.body), /PUBTEXT/);
  } finally { nweb.cleanup(); }
});
