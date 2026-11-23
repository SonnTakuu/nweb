// 第二批：标签页、按标签筛选（含层级前缀规则与边界）、按可见范围 / 属性 / 附件 / 时间筛选、排序方向。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, post, PNG } from './helpers.mjs';

let nweb, A, B, anon;
beforeEach(async () => {
  nweb = makeNweb();
  await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());

const mk = async (b, content, opts) => {
  const r = await post(b, content, opts);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
};
const ids = async (b, path) => {
  const r = await b.req('GET', path);
  assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`);
  return r.body.items.map((p) => p.content);
};

describe('按标签筛选（0.26.2 renderTagInList：自身 + 「x/」开头的子标签）', () => {
  test('层级前缀、大小写（ASCII 不分，非 ASCII 分）、_ 和 % 不是通配符、父标签不被子标签反向命中、多个 tag 是 AND', async () => {
    await mk(A, '#book');
    await mk(A, '#book/novel');
    await mk(A, '#book/novel/scifi');
    await mk(A, '#bookshelf'); // 前缀相同但不是层级
    await mk(A, '#Book');
    await mk(A, '#BOOK/Comic');
    await mk(A, '#a_b');
    await mk(A, '#aXb');
    await mk(A, '#r&d');
    await mk(A, '#家/菜谱');
    await mk(A, '#家');
    await mk(A, '#Ä');
    await mk(A, '#ä');
    await mk(A, '#book #travel');
    await mk(A, '`#book` in code'); // 代码里的不是标签
    const q = (t) => ids(B, `/api/posts?sort=asc&tag=${encodeURIComponent(t)}`);
    assert.deepEqual(await q('book'), ['#book', '#book/novel', '#book/novel/scifi', '#Book', '#BOOK/Comic', '#book #travel']);
    assert.deepEqual(await q('book/novel'), ['#book/novel', '#book/novel/scifi']);
    assert.deepEqual(await q('book/'), []);
    assert.deepEqual(await q('a_b'), ['#a_b']);
    assert.deepEqual(await q('a%b'), []);
    assert.deepEqual(await q('r&d'), ['#r&d']);
    assert.deepEqual(await q('%'), []); // % 不是通配符
    assert.deepEqual(await q('家'), ['#家/菜谱', '#家']);
    assert.deepEqual(await q('Ä'), ['#Ä']); // SQLite 的 lower() 只折叠 ASCII，和 0.26.2 的 LIKE 一样
    assert.deepEqual(await q('#book/novel'), ['#book/novel', '#book/novel/scifi']); // 前面带 # 也认
    assert.deepEqual(await ids(B, `/api/posts?tag=book&tag=travel`), ['#book #travel']);
    // 坏 payload（迁移来的旧数据）不让整条 SQL 失败
    nweb.db.prepare(`UPDATE memo SET payload = '{bad' WHERE content = '#aXb'`).run();
    assert.deepEqual(await q('aXb'), []);
    assert.equal((await B.req('GET', '/api/posts/tags')).status, 200);
  });

  test('参数校验：最多 5 个标签、控制字符、超长 → 400 bad_filter', async () => {
    const six = Array.from({ length: 6 }, (_, i) => `tag=t${i}`).join('&');
    assert.equal((await B.req('GET', `/api/posts?${six}`)).body.error.code, 'bad_filter');
    assert.equal((await B.req('GET', `/api/posts?tag=${'x'.repeat(101)}`)).body.error.code, 'bad_filter');
    assert.equal((await B.req('GET', `/api/posts?tag=a%01b`)).body.error.code, 'bad_filter');
    assert.equal((await B.req('GET', '/api/posts?tab=fav&tag=x')).body.error.code, 'bad_filter');
  });
});

describe('标签页', () => {
  test('当前用户看得到的范围；次数 = 带这个标签的动态条数；不含归档和评论；sort=count|recent|name；匿名只有公开的', async () => {
    const p1 = await mk(A, '#x #y', { visibility: 'public' });
    await mk(A, '#x', { visibility: 'workspace' });
    await mk(A, '#x #secret', { visibility: 'private' });
    const arch = await mk(A, '#archived', { visibility: 'public' });
    await A.req('PUT', `/api/posts/${arch.id}/archive`, { json: { archived: true } });
    await mk(B, '#y/z');
    const form = new FormData();
    form.set('content', '#fromcomment');
    await B.req('POST', `/api/posts/${p1.id}/comments`, { form });
    nweb.db.prepare(`UPDATE memo SET created_ts = 100 WHERE content = '#x #y'`).run();
    const tags = (b, s = '') => b.req('GET', `/api/posts/tags${s}`).then((r) => r.body);
    const strip = (items) => items.map(({ tag, count }) => [tag, count]);
    assert.deepEqual(strip((await tags(B)).items), [['x', 2], ['y', 1], ['y/z', 1]]);
    assert.deepEqual(strip((await tags(A)).items), [['x', 3], ['secret', 1], ['y', 1], ['y/z', 1]]);
    assert.deepEqual(strip((await tags(B, '?sort=name')).items).map((x) => x[0]), ['x', 'y', 'y/z']);
    const recent = (await tags(B, '?sort=recent')).items;
    assert.equal(recent.at(-1).tag, 'y'); // 只出现在最老的那条里
    assert.match(recent[0].lastUsedAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal((await tags(B)).truncated, false);
    assert.deepEqual(strip((await anon.req('GET', '/api/public/tags')).body.items), [['x', 1], ['y', 1]]);
    assert.equal((await B.req('GET', '/api/posts/tags?sort=nope')).status, 400);
  });
});

describe('其他筛选', () => {
  test('visibility（OR）、has=link|task|code|todo|attachment（AND）、from/to（显示时间，[from, to)）、sort=asc；和游标一起用不重不漏', async () => {
    await mk(A, 'plain', { visibility: 'private' });
    await mk(A, '[link](https://example.com)', { visibility: 'workspace' });
    await mk(A, '- [ ] todo', { visibility: 'public' });
    await mk(A, '- [x] done', { visibility: 'public' });
    await mk(A, '`code`', { visibility: 'workspace' });
    await mk(A, 'pic', { files: [{ bytes: PNG, name: 'p.png', type: 'image/png' }] });
    await mk(A, '[l](https://e.x) `c`', { visibility: 'public' });
    let ts = 1000;
    for (const r of nweb.db.prepare('SELECT id FROM memo ORDER BY id').all()) nweb.db.prepare('UPDATE memo SET created_ts = ? WHERE id = ?').run(ts += 100, r.id);
    assert.deepEqual(await ids(A, '/api/posts?visibility=private'), ['plain']);
    assert.deepEqual(await ids(A, '/api/posts?visibility=public&visibility=private&sort=asc'), ['plain', '- [ ] todo', '- [x] done', '[l](https://e.x) `c`']);
    assert.deepEqual(await ids(A, '/api/posts?visibility=public,private&sort=asc'), ['plain', '- [ ] todo', '- [x] done', '[l](https://e.x) `c`']);
    assert.deepEqual(await ids(B, '/api/posts?visibility=private'), []); // 别人的 private 照样看不到
    assert.deepEqual(await ids(A, '/api/posts?has=link'), ['[l](https://e.x) `c`', '[link](https://example.com)']);
    assert.deepEqual(await ids(A, '/api/posts?has=link&has=code'), ['[l](https://e.x) `c`']);
    assert.deepEqual(await ids(A, '/api/posts?has=task&sort=asc'), ['- [ ] todo', '- [x] done']);
    assert.deepEqual(await ids(A, '/api/posts?has=todo'), ['- [ ] todo']);
    assert.deepEqual(await ids(A, '/api/posts?has=attachment'), ['pic']);
    assert.deepEqual(await ids(A, '/api/posts?from=1200&to=1400&sort=asc'), ['[link](https://example.com)', '- [ ] todo']);
    assert.deepEqual(await ids(A, `/api/posts?from=${encodeURIComponent(new Date(1200_000).toISOString())}&to=1300`), ['[link](https://example.com)']);
    assert.deepEqual(await ids(anon, '/api/public/posts?has=code'), ['[l](https://e.x) `c`']);
    for (const bad of ['has=pdf', 'visibility=family', 'from=yesterday', 'from=200&to=100', 'sort=up']) {
      assert.equal((await A.req('GET', `/api/posts?${bad}`)).body.error.code, 'bad_filter', bad);
    }
    // 正序翻页
    for (let i = 0; i < 25; i++) await mk(A, `bulk${i}`, { visibility: 'workspace' });
    const seen = [];
    let cursor = '';
    for (let g = 0; g < 5; g++) {
      const r = await A.req('GET', `/api/posts?sort=asc${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...r.body.items.map((p) => p.content));
      if (!r.body.nextCursor) break;
      cursor = r.body.nextCursor;
    }
    assert.equal(seen.length, 32);
    assert.equal(new Set(seen).size, 32);
    assert.equal(seen[0], 'plain');
    assert.equal(seen.at(-1), 'bulk24');
  });
});
