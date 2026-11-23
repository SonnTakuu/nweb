// 第四批：RSS（feeds.mjs、routes/feeds.mjs）、服务端 Markdown → 安全 HTML（render-html.mjs）、分享页元信息注入（static.mjs）、robots.txt。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeNweb, browser, login, post, PNG } from './helpers.mjs';
import { renderSafeHtml, plainText, itemTitle } from '../../src/render-html.mjs';
import { injectHead } from '../../src/static.mjs';

const PW = 'alice-password-1';
const INDEX = '<!doctype html><html><head><meta charset="utf-8"><title>NWeb</title></head><body><script>/*app*/</script></body></html>';
let nweb, webDir, alice, A, M;
const get = (path, headers = {}) => nweb.app.request(path, { headers });

beforeEach(async () => {
  webDir = mkdtempSync(join(tmpdir(), 'nweb-web-'));
  writeFileSync(join(webDir, 'index.html'), INDEX);
  nweb = makeNweb({ webDir, services: { photos: null, videos: null, posts: { en: 'Family Notes', zh: '家', ja: null }, chat: null } });
  alice = await nweb.addUser({ username: 'alice', password: PW, nickname: 'Alice <A&B>' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', PW);
  M = await login(nweb, 'boss', 'boss-password-1');
});
afterEach(() => { nweb.cleanup(); rmSync(webDir, { recursive: true, force: true }); });

describe('安全 HTML', () => {
  test('原始 HTML 一律转义；javascript: / data: / 协议相对链接不生成；站内路径补成绝对地址；外链加 rel', () => {
    const md = [
      '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[y](data:text/html,<b>)', '[z](//evil.example.com/a)',
      '![p](/api/public/att/abc)', '[ok](https://example.com/?a=1&b="2")', '**粗** ~~删~~ #标签 - [ ] 任务', '| a | b |\n|---|---|\n| 1 | 2 |', 'https://bare.example.com',
    ].join('\n\n');
    const html = renderSafeHtml(md, { origin: 'https://nweb.test' });
    assert.ok(!/<script/i.test(html) && !/<img[^>]*onerror/i.test(html), html);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!/href="javascript:/i.test(html) && !/href="data:/i.test(html) && !/href="\/\/evil/.test(html));
    assert.ok(html.includes('<img src="https://nweb.test/api/public/att/abc" alt="p" referrerpolicy="no-referrer">'));
    assert.ok(html.includes('href="https://example.com/?a=1&amp;b=%222%22" rel="nofollow noopener noreferrer"'), html);
    assert.ok(html.includes('<strong>粗</strong>') && html.includes('<s>删</s>') && html.includes('#标签') && html.includes('<table>'));
    assert.ok(html.includes('href="https://bare.example.com"'));
    assert.ok(!html.includes('<input'));
  });

  test('标题规则（0.26.2 generateItemTitle）与纯文字摘要', () => {
    assert.equal(itemTitle('## 今天\n正文'), '今天');
    assert.equal(itemTitle('   \n第二行'), 'Memo');
    const long = `${'word '.repeat(30)}end`;
    const t = itemTitle(long);
    assert.ok(t.endsWith('...') && [...t].length <= 103 && !t.slice(0, -3).endsWith(' '));
    assert.equal(itemTitle('字'.repeat(120)), `${'字'.repeat(100)}...`);
    assert.equal(plainText('**a** [b](https://x) `c`\n\n```\nd\n```'), 'a b c d');
    assert.equal([...plainText('长'.repeat(300), { max: 10 })].length, 10);
  });
});

describe('RSS', () => {
  test('/explore/rss.xml 只含公开、未归档的动态（不含评论、私密、工作区）；作者只写显示名（没有邮箱）；图片附件用绝对地址', async () => {
    await nweb.store.users.updateProfile(alice.id, { email: 'alice@example.com' });
    const form = new FormData();
    form.set('content', '# 公开的标题\n<b>正文</b> & 更多');
    form.set('visibility', 'public');
    form.append('files', new File([PNG], 'p.png', { type: 'image/png' }));
    const pub = (await A.req('POST', '/api/posts', { form })).body.post;
    await post(A, '工作区的', { visibility: 'workspace' });
    await post(A, '私密的', { visibility: 'private' });
    const arch = (await post(A, '归档的公开', { visibility: 'public' })).body.post;
    await A.req('PUT', `/api/posts/${arch.id}/archive`, { json: { archived: true } });
    const cf = new FormData();
    cf.set('content', '公开动态下的评论');
    await A.req('POST', `/api/posts/${pub.id}/comments`, { form: cf });
    assert.equal((await get('/explore/rss.xml')).status, 404, '默认关');
    assert.equal((await M.req('PUT', '/api/admin/instance/nweb', { json: { rssEnabled: true } })).status, 200);
    const r = await get('/explore/rss.xml');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/rss+xml; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'public, max-age=600');
    assert.ok(r.headers.get('etag') && r.headers.get('last-modified'));
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    const xml = await r.text();
    assert.equal((xml.match(/<item>/g) ?? []).length, 1);
    assert.ok(xml.includes('<title>公开的标题</title>'));
    assert.ok(xml.includes('<title>Family Notes</title>'));
    assert.ok(!xml.includes('工作区的') && !xml.includes('私密的') && !xml.includes('归档的公开') && !xml.includes('公开动态下的评论'));
    assert.ok(!xml.includes('alice@example.com'));
    assert.ok(xml.includes('<dc:creator>Alice &lt;A&amp;B&gt;</dc:creator>'));
    assert.ok(xml.includes(`<link>https://nweb.test/family-notes/latest/~p/${pub.id}</link>`));
    assert.ok(xml.includes(`https://nweb.test/api/public/att/${pub.attachments[0].id}`));
    assert.ok(!xml.includes('<b>') && xml.includes('&amp;lt;b&amp;gt;'), '原始 HTML 在条目 HTML 里也是转义过的文字');
    // 条件请求
    assert.equal((await get('/explore/rss.xml', { 'if-none-match': r.headers.get('etag') })).status, 304);
    assert.equal((await get('/explore/rss.xml', { 'if-modified-since': r.headers.get('last-modified') })).status, 304);
    // 改成私密立即从订阅里消失（没有有效期缓存）
    await A.req('PATCH', `/api/posts/${pub.id}`, { json: { visibility: 'private' } });
    const r2 = await get('/explore/rss.xml', { 'if-none-match': r.headers.get('etag') });
    assert.equal(r2.status, 200);
    assert.ok(!(await r2.text()).includes('公开的标题'));
  });

  test('/u/<用户名>/rss.xml：只含这个人的公开动态；不存在、停用、没有公开动态一律 404；实例设置关掉 RSS 后两个都 404', async () => {
    const bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
    const B = await login(nweb, 'bob', 'bob-password-1');
    await post(A, 'alice 公开', { visibility: 'public' });
    await post(B, 'bob 公开', { visibility: 'public' });
    assert.equal((await get('/u/alice/rss.xml')).status, 404, '默认关');
    assert.equal((await M.req('PUT', '/api/admin/instance/nweb', { json: { rssEnabled: true } })).status, 200);
    const xml = await (await get('/u/alice/rss.xml')).text();
    assert.ok(xml.includes('alice 公开') && !xml.includes('bob 公开'));
    assert.equal((await get('/u/ALICE/rss.xml')).status, 200, '用户名不区分大小写（唯一时）');
    assert.equal((await get('/u/nobody/rss.xml')).status, 404);
    assert.equal((await get('/u/boss/rss.xml')).status, 404, '没有公开动态');
    nweb.setUser(bob.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await get('/u/bob/rss.xml')).status, 404);
    assert.equal((await M.req('PUT', '/api/admin/instance/nweb', { json: { rssEnabled: false } })).status, 200);
    assert.equal((await get('/explore/rss.xml')).status, 404);
    assert.equal((await get('/u/alice/rss.xml')).status, 404);
    assert.equal((await browser(nweb).req('GET', '/api/config')).body.auth.rss, false);
  });
});

describe('分享页元信息', () => {
  test('公开动态：注入 <title>、og:*、twitter:*（严格转义）；评论地址用所属动态；非公开 / 不存在 / 写法不对：与普通页面一字不差', async () => {
    const form = new FormData();
    form.set('content', '"><script>alert(1)</script> 标题\n第二行 **粗**');
    form.set('visibility', 'public');
    form.append('files', new File([PNG], 'p.png', { type: 'image/png' }));
    const pub = (await A.req('POST', '/api/posts', { form })).body.post;
    const priv = (await post(A, '私密的秘密', { visibility: 'private' })).body.post;
    const ws = (await post(A, '工作区的', { visibility: 'workspace' })).body.post;
    const plain = await (await get('/family-notes/latest/')).text();
    assert.equal(plain, INDEX);
    const r = await get(`/family-notes/latest/~p/${pub.id}`);
    const html = await r.text();
    assert.ok(!html.includes('<script>alert(1)</script>'), html);
    assert.ok(html.includes('<meta property="og:title" content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; 标题">'));
    assert.ok(html.includes(`<meta property="og:image" content="https://nweb.test/api/public/att/${pub.attachments[0].id}?thumbnail=true">`));
    assert.ok(html.includes(`<meta property="og:url" content="https://nweb.test/family-notes/latest/~p/${pub.id}">`));
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.ok(html.includes('<meta property="og:site_name" content="Family Notes">'));
    assert.equal((html.match(/<title>/g) ?? []).length, 1, '原来的 <title> 被替换');
    assert.ok(html.includes('<script>/*app*/</script>'), '前端脚本原样');
    assert.notEqual(r.headers.get('etag'), (await get('/family-notes/latest/')).headers.get('etag'));
    // 评论的地址 → 所属动态的元信息
    const cf = new FormData();
    cf.set('content', '评论');
    const cm = (await A.req('POST', `/api/posts/${pub.id}/comments`, { form: cf })).body.comment;
    assert.ok((await (await get(`/family-notes/latest/~p/${cm.id}`)).text()).includes(`~p/${pub.id}">`));
    // 不泄露：私密、工作区、不存在、坏写法、别的服务路径都和普通页面一样（含 ETag）
    const base = await get('/family-notes/latest/');
    for (const p of [`/family-notes/latest/~p/${priv.id}`, `/family-notes/latest/~p/${ws.id}`, '/family-notes/latest/~p/NoSuchPost123', '/family-notes/latest/~p/bad!id', `/photos/~p/${pub.id}`]) {
      const x = await get(p);
      assert.equal(await x.text(), INDEX, p);
      assert.equal(x.headers.get('etag'), base.headers.get('etag'), p);
    }
    // 归档后不再注入
    await A.req('PUT', `/api/posts/${pub.id}/archive`, { json: { archived: true } });
    assert.equal(await (await get(`/family-notes/latest/~p/${pub.id}`)).text(), INDEX);
  });

  test('injectHead：有 <head> 插在开头；没有就放在 doctype 之后；去掉第一个 <title>', () => {
    assert.equal(injectHead('<html><head><title>x</title></head></html>', '<t>'), '<html><head>\n<t>\n</head></html>');
    assert.equal(injectHead('<!doctype html><p>', '<t>'), '<!doctype html>\n<t>\n<p>');
    assert.equal(injectHead('<header>', '<t>'), '<t>\n<header>');
  });
});

describe('robots.txt 与 X-Robots-Tag；0.26.2 分享链接', () => {
  test('默认 Disallow: / 并给页面和公开接口加 noindex；打开收录后只拦接口和账户页面、不再加 noindex', async () => {
    let r = await get('/robots.txt');
    assert.equal(await r.text(), 'User-agent: *\nDisallow: /\n');
    assert.equal((await get('/')).headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal((await get('/api/public/posts')).headers.get('x-robots-tag'), 'noindex, nofollow');
    await M.req('PUT', '/api/admin/instance/nweb', { json: { allowSearchIndexing: true } });
    r = await get('/robots.txt');
    const txt = await r.text();
    assert.ok(txt.includes('Disallow: /api/') && txt.includes('Allow: /api/public/') && txt.includes('Disallow: /settings/') && txt.includes('Allow: /'));
    assert.equal((await get('/')).headers.get('x-robots-tag'), null);
    assert.equal((await get('/api/public/posts')).headers.get('x-robots-tag'), null);
    assert.equal((await M.req('GET', '/api/admin/instance/nweb')).body.values.allowSearchIndexing, true);
  });

  test('/memos/<uid> → 302 到 NWeb 的动态页（不查库）；坏写法 404', async () => {
    const r = await get('/memos/AbCdEf123');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/family-notes/latest/~p/AbCdEf123');
    assert.equal((await get('/memos/..%2Fx')).status, 404);
  });

  test('/m/<uid>（0.6.4，Memos 0.22–0.24 的分享链接）与 /memos/<uid> 完全一致：同一个跳转地址、不查库（不存在和存在一样）、坏写法 404', async () => {
    const priv = (await post(A, '只给自己看的', { visibility: 'private' })).body.post; // 访客不可见
    for (const uid of ['AbCdEf123', 'no-such-memo-uid', priv.id]) {
      const a = await get(`/m/${uid}`);
      const b = await get(`/memos/${uid}`);
      assert.deepEqual([a.status, a.headers.get('location')], [302, `/family-notes/latest/~p/${uid}`], uid);
      assert.deepEqual([a.status, a.headers.get('location')], [b.status, b.headers.get('location')], uid);
    }
    for (const bad of ['..%2Fx', '%00', 'a%2Fb']) {
      const a = await get(`/m/${bad}`);
      const b = await get(`/memos/${bad}`);
      assert.deepEqual([a.status, await a.text()], [b.status, await b.text()], bad);
      assert.equal(a.status, 404, bad);
    }
  });
});
