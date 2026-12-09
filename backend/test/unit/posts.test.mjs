// 动态：可见性矩阵、列表与游标、发 / 改 / 删、置顶、归档、收藏、派生字段落库、附件全部规则、匿名公开接口。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeNweb, browser, login, post, PNG, JPG, MP4, PDF, leaves, SHARP } from './helpers.mjs';
import { PUBLIC_LIMIT_PER_MIN } from '../../src/routes/public.mjs';

let nweb, alice, bob, admin, A, B, M, anon;
const PW = { alice: 'alice-password-1', bob: 'bob-password-1', admin: 'admin-password-1' };

beforeEach(async () => {
  nweb = makeNweb();
  alice = await nweb.addUser({ username: 'alice', password: PW.alice, nickname: '爱丽丝' });
  bob = await nweb.addUser({ username: 'bob', password: PW.bob });
  admin = await nweb.addUser({ username: 'admin', password: PW.admin, role: 'admin' });
  A = await login(nweb, 'alice', PW.alice);
  B = await login(nweb, 'bob', PW.bob);
  M = await login(nweb, 'admin', PW.admin);
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());

const mk = async (b, content, opts) => {
  const r = await post(b, content, opts);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
};
const memoRow = (uid) => nweb.db.prepare('SELECT * FROM memo WHERE uid = ?').get(uid);
const filesOnDisk = () => (existsSync(join(nweb.dataDir, 'assets')) ? readdirSync(join(nweb.dataDir, 'assets')) : []);

describe('可见性矩阵', () => {
  test('作者 / 他人 / 管理员 / 匿名 × private / workspace / public × 正常 / 归档：详情、列表、附件', async () => {
    const posts = {};
    for (const vis of ['private', 'workspace', 'public']) {
      for (const archived of [false, true]) {
        const p = await mk(A, `${vis}-${archived}`, { visibility: vis, files: [{ bytes: PNG, name: 'p.png', type: 'image/png' }] });
        if (archived) assert.equal((await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } })).status, 200);
        posts[`${vis}-${archived}`] = p;
      }
    }
    // 期望：[作者, 他人, 管理员, 匿名]
    const expect = {
      'private-false': [1, 0, 0, 0], 'private-true': [1, 0, 0, 0],
      'workspace-false': [1, 1, 1, 0], 'workspace-true': [1, 0, 1, 0],
      'public-false': [1, 1, 1, 1], 'public-true': [1, 0, 1, 0],
    };
    const who = [['作者', A], ['他人', B], ['管理员', M], ['匿名', anon]];
    const latest = {};
    for (const [name, b] of who.slice(0, 3)) latest[name] = new Set((await b.req('GET', '/api/posts')).body.items.map((p) => p.id));
    const publicList = new Set((await anon.req('GET', '/api/public/posts')).body.items.map((p) => p.id));
    const archivedTab = new Set((await A.req('GET', '/api/posts?tab=archived')).body.items.map((p) => p.id));
    for (const [key, p] of Object.entries(posts)) {
      const archived = key.endsWith('true');
      for (const [i, [name, b]] of who.entries()) {
        const can = expect[key][i] === 1;
        const detail = name === '匿名' ? await b.req('GET', `/api/public/posts/${p.id}`) : await b.req('GET', `/api/posts/${p.id}`);
        assert.equal(detail.status, can ? 200 : 404, `${name} 看 ${key} 详情`);
        const att = name === '匿名' ? `/api/public/att/${p.attachments[0].id}` : p.attachments[0].url;
        assert.equal((await b.req('GET', att)).status, can ? 200 : 404, `${name} 看 ${key} 附件`);
        // 主列表只有未归档的；归档的只在作者自己的归档页
        const inList = name === '匿名' ? publicList.has(p.id) : latest[name].has(p.id);
        assert.equal(inList, can && !archived, `${name} 的列表里有没有 ${key}`);
      }
      assert.equal(archivedTab.has(p.id), archived, `作者归档页 ${key}`);
    }
    // 别人的归档页里没有 alice 的
    assert.deepEqual((await B.req('GET', '/api/posts?tab=archived')).body.items, []);
    assert.deepEqual((await M.req('GET', '/api/posts?tab=archived')).body.items, []);
    // 匿名访问登录接口 401
    assert.equal((await anon.req('GET', `/api/posts/${posts['public-false'].id}`)).status, 401);
  });
});

describe('列表与游标', () => {
  test('倒序、每页 20、游标翻页不重不漏、不返回总数；评论不进主列表；坏游标 400；pinnedFirst', async () => {
    const ids = [];
    for (let i = 0; i < 25; i++) ids.push((await mk(A, `p${i}`)).id);
    // 制造同一秒和不同秒：created_ts 由库控制
    ids.forEach((uid, i) => nweb.db.prepare('UPDATE memo SET created_ts = ? WHERE uid = ?').run(1000 + Math.floor(i / 3), uid));
    const p1 = await B.req('GET', '/api/posts');
    assert.equal(p1.body.items.length, 20);
    assert.equal('total' in p1.body, false);
    assert.match(p1.body.nextCursor, /^[01]\.\d+\.\d+$/);
    const p2 = await B.req('GET', `/api/posts?cursor=${p1.body.nextCursor}`);
    assert.equal(p2.body.items.length, 5);
    assert.equal(p2.body.nextCursor, null);
    assert.deepEqual([...p1.body.items, ...p2.body.items].map((p) => p.id), [...ids].reverse());
    // 评论（memo_relation COMMENT）不出现在主列表
    const c = await mk(B, 'a comment');
    nweb.db.prepare(`INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (?, ?, 'COMMENT')`).run(memoRow(c.id).id, memoRow(ids[0]).id);
    assert.ok(!(await A.req('GET', '/api/posts')).body.items.some((p) => p.id === c.id));
    for (const bad of ['abc', '1.2', '2.1.1', '%24']) assert.equal((await A.req('GET', `/api/posts?cursor=${bad}`)).body.error.code, 'bad_cursor');
    assert.equal((await A.req('GET', '/api/posts?tab=nope')).status, 400);
    // 置顶在前
    await A.req('PUT', `/api/posts/${ids[3]}/pin`, { json: { pinned: true } });
    const pf = await B.req('GET', '/api/posts?pinnedFirst=1');
    assert.equal(pf.body.items[0].id, ids[3]);
    const pf2 = await B.req('GET', `/api/posts?pinnedFirst=1&cursor=${pf.body.nextCursor}`);
    const all = [...pf.body.items, ...pf2.body.items].map((p) => p.id);
    assert.equal(new Set(all).size, 25);
    assert.equal(all.filter((x) => x === ids[3]).length, 1);
  });

  test('实例设置 displayWithUpdateTime：按 updated_ts 排序和显示', async () => {
    const x = await mk(A, 'x');
    const y = await mk(A, 'y');
    nweb.db.prepare('UPDATE memo SET created_ts = 100, updated_ts = 900 WHERE uid = ?').run(x.id);
    nweb.db.prepare('UPDATE memo SET created_ts = 200, updated_ts = 300 WHERE uid = ?').run(y.id);
    assert.deepEqual((await A.req('GET', '/api/posts')).body.items.map((p) => p.id), [y.id, x.id]);
    nweb.store.instance.put('MEMO_RELATED', { displayWithUpdateTime: true });
    const items = (await A.req('GET', '/api/posts')).body.items;
    assert.deepEqual(items.map((p) => p.id), [x.id, y.id]);
    assert.equal(items[0].displayTime, new Date(900_000).toISOString());
  });
});

describe('发 / 改 / 删', () => {
  test('发：返回形状、默认可见范围来自用户设置、库里各列与 payload（protojson）', async () => {
    const p = await mk(A, '  周末 #家/菜谱 [菜单](https://x) `code`\n- [ ] 买菜  ');
    assert.deepEqual(Object.keys(p).sort(), ['archived', 'attachments', 'author', 'authorId', 'can', 'comments', 'content', 'contributors', 'createdAt', 'displayTime', 'draft', 'fav', 'id', 'lastEditor', 'location', 'mediaOrder', 'participants', 'pinned', 'property', 'reactions', 'rev', 'tags', 'updatedAt', 'visibility']);
    assert.equal(p.content, '周末 #家/菜谱 [菜单](https://x) `code`\n- [ ] 买菜');
    assert.equal(p.visibility, 'workspace');
    assert.deepEqual(p.author, { id: alice.id, username: 'alice', displayName: '爱丽丝', avatarUrl: '' });
    assert.deepEqual(p.can, { edit: true, pin: true, archive: true, delete: true, contribute: false, revert: true, comment: true, react: true });
    assert.deepEqual(p.participants, []);
    assert.equal(p.draft, false);
    assert.deepEqual(p.tags, ['家/菜谱']);
    const row = memoRow(p.id);
    assert.match(row.uid, /^[A-Za-z0-9]{22}$/);
    assert.equal(row.creator_id, alice.id);
    assert.equal(row.visibility, 'PROTECTED');
    assert.equal(row.row_status, 'NORMAL');
    assert.equal(row.pinned, 0);
    assert.equal(row.payload, '{"property":{"hasLink":true,"hasTaskList":true,"hasCode":true,"hasIncompleteTasks":true},"tags":["家/菜谱"]}');
    assert.ok(Math.abs(row.created_ts - Date.now() / 1000) < 5);
    // 用户设置改成 private 后默认 private；显式指定优先；非法值 400
    await A.req('PUT', '/api/settings', { json: { post_visibility: 'private' } });
    assert.equal((await mk(A, 'v')).visibility, 'private');
    assert.equal((await mk(A, 'v', { visibility: 'public' })).visibility, 'public');
    for (const bad of ['family', 'PROTECTED']) assert.equal((await post(A, 'v', { visibility: bad })).body.error.code, 'bad_visibility');
    assert.equal((await post(A, '   ')).body.error.code, 'empty_post');
    const other = makeNweb({ postVisibility: 'private' });
    try {
      await other.addUser({ username: 'z', password: 'z-password-1' });
      assert.equal((await post(await login(other, 'z', 'z-password-1'), 'x')).body.post.visibility, 'private');
    } finally { other.cleanup(); }
  });

  test('正文上限按 UTF-8 字节（实例设置 contentLengthLimit，默认 8192）；禁止公开的设置生效', async () => {
    assert.equal((await post(A, 'a'.repeat(8192))).status, 201);
    const big = await post(A, '字'.repeat(2731)); // 8193 字节
    assert.equal(big.status, 400);
    assert.equal(big.body.error.code, 'content_too_long');
    nweb.store.instance.put('MEMO_RELATED', { contentLengthLimit: 10, disallowPublicVisibility: true });
    assert.equal((await post(A, '12345678901')).body.error.code, 'content_too_long');
    assert.equal((await post(A, 'ok', { visibility: 'public' })).body.error.code, 'public_disallowed');
    const p = await mk(A, 'ok');
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'public' } })).body.error.code, 'public_disallowed');
  });

  test('改：只有作者；改正文重算 tags/property、保留 location、updated_ts 设为现在；改可见范围；不认识的字段 400', async () => {
    const p = await mk(A, '#old - [ ] x');
    nweb.db.prepare(`UPDATE memo SET updated_ts = 1, payload = '{"property":{},"location":{"placeholder":"例示市","latitude":34.69,"longitude":135.5},"tags":["old"]}' WHERE uid = ?`).run(p.id);
    const r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '- [x] done #new', visibility: 'public' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.post.tags, ['new']);
    assert.equal(r.body.post.visibility, 'public');
    assert.deepEqual(r.body.post.location, { placeholder: '例示市', latitude: 34.69, longitude: 135.5, category: 'other', address: '', source: 'legacy', sourceId: null, coordsHidden: false });
    const row = memoRow(p.id);
    assert.equal(row.payload, '{"property":{"hasTaskList":true},"location":{"placeholder":"例示市","latitude":34.69,"longitude":135.5},"tags":["new"]}');
    assert.ok(row.updated_ts > 1);
    assert.equal(row.visibility, 'PUBLIC');
    for (const [b, status] of [[B, 403], [M, 403]]) assert.equal((await b.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'hijack' } })).status, status);
    assert.equal(memoRow(p.id).content, '- [x] done #new');
    for (const body of [{}, { pinned: true }, { content: 1 }, [1]]) assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: body })).status, 400, JSON.stringify(body));
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '' } })).body.error.code, 'empty_post');
    assert.equal((await A.req('PATCH', '/api/posts/nope', { json: { content: 'x' } })).status, 404);
  });

  test('删：作者可以；管理员可以删任何人的（包括看不到内容的 private）；他人 403 / 404；真删行并级联清理', async () => {
    const p = await mk(A, 'to delete', { visibility: 'workspace', files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    const id = memoRow(p.id).id;
    const c = await mk(B, 'comment');
    const cid = memoRow(c.id).id;
    nweb.db.prepare(`INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (?, ?, 'COMMENT'), (?, ?, 'REFERENCE')`).run(cid, id, id, cid);
    nweb.db.prepare(`INSERT INTO reaction (creator_id, content_id, reaction_type) VALUES (?, ?, '👍')`).run(bob.id, `memos/${p.id}`);
    await B.req('PUT', `/api/posts/${p.id}/fav`, { json: { fav: true } });
    assert.equal(filesOnDisk().length, 1);
    assert.equal((await B.req('DELETE', `/api/posts/${p.id}`)).status, 403);
    assert.deepEqual((await A.req('DELETE', `/api/posts/${p.id}`)).body, { ok: true });
    assert.equal(memoRow(p.id), undefined);
    assert.equal(memoRow(c.id), undefined); // 评论一起删
    for (const [sql, ...args] of [['SELECT count(*) AS n FROM memo_relation'], ['SELECT count(*) AS n FROM attachment'], ['SELECT count(*) AS n FROM reaction'], ['SELECT count(*) AS n FROM nweb_post_fav']]) {
      assert.equal(nweb.db.prepare(sql).get(...args).n, 0, sql);
    }
    assert.equal(filesOnDisk().length, 0);
    assert.equal((await A.req('DELETE', `/api/posts/${p.id}`)).status, 404);
    // 管理员删别人的 private
    const priv = await mk(B, 'secret', { visibility: 'private' });
    assert.equal((await M.req('GET', `/api/posts/${priv.id}`)).status, 404);
    assert.equal((await A.req('DELETE', `/api/posts/${priv.id}`)).status, 404);
    assert.equal((await M.req('DELETE', `/api/posts/${priv.id}`)).status, 200);
    assert.equal(memoRow(priv.id), undefined);
  });
});

describe('置顶、归档、收藏', () => {
  test('置顶：作者或管理员（看得到时）；他人 403；不改 updated_ts', async () => {
    const p = await mk(A, 'x');
    nweb.db.prepare('UPDATE memo SET updated_ts = 5 WHERE uid = ?').run(p.id);
    assert.equal((await A.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: true } })).body.post.pinned, true);
    assert.equal(memoRow(p.id).pinned, 1);
    assert.equal(memoRow(p.id).updated_ts, 5);
    assert.equal((await B.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: false } })).status, 403);
    assert.equal((await M.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: false } })).body.post.pinned, false);
    assert.equal((await A.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: 'yes' } })).status, 400);
    const priv = await mk(A, 'p', { visibility: 'private' });
    assert.equal((await M.req('PUT', `/api/posts/${priv.id}/pin`, { json: { pinned: true } })).status, 404);
  });

  test('归档 / 恢复：row_status 切换；归档后不在主列表；恢复后回来；他人 403', async () => {
    const p = await mk(A, 'x');
    assert.equal((await B.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } })).status, 403);
    assert.equal((await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } })).body.post.archived, true);
    assert.equal(memoRow(p.id).row_status, 'ARCHIVED');
    assert.ok(!(await A.req('GET', '/api/posts')).body.items.some((x) => x.id === p.id));
    assert.equal((await A.req('GET', '/api/posts?tab=archived')).body.items[0].id, p.id);
    assert.equal((await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: false } })).body.post.archived, false);
    assert.ok((await B.req('GET', '/api/posts')).body.items.some((x) => x.id === p.id));
  });

  test('收藏：私人的；只能收藏看得到的；收藏页按收藏时间倒序翻页，看不到了的跳过；列表带 fav', async () => {
    const ps = [];
    for (let i = 0; i < 23; i++) ps.push(await mk(B, `b${i}`));
    for (const p of ps) assert.deepEqual((await A.req('PUT', `/api/posts/${p.id}/fav`, { json: { fav: true } })).body, { id: p.id, fav: true });
    await A.req('PUT', `/api/posts/${ps[0].id}/fav`, { json: { fav: true } }); // 重复收藏不多一行
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_post_fav').get().n, 23);
    ps.forEach((p, i) => nweb.db.prepare('UPDATE nweb_post_fav SET created_ts = ? WHERE memo_uid = ?').run(1000 + i, p.id));
    assert.equal((await A.req('GET', '/api/posts')).body.items.find((x) => x.id === ps[22].id).fav, true);
    assert.equal((await B.req('GET', '/api/posts')).body.items.find((x) => x.id === ps[22].id).fav, false); // 收藏是私人的
    await B.req('PATCH', `/api/posts/${ps[21].id}`, { json: { visibility: 'private' } }); // 变得看不到
    const f1 = await A.req('GET', '/api/posts?tab=fav');
    assert.equal(f1.body.items.length, 19);
    assert.equal(f1.body.items[0].id, ps[22].id);
    assert.ok(f1.body.items.every((x) => x.fav));
    const f2 = await A.req('GET', `/api/posts?tab=fav&cursor=${encodeURIComponent(f1.body.nextCursor)}`);
    assert.deepEqual(f2.body.items.map((x) => x.id), [ps[2].id, ps[1].id, ps[0].id]);
    assert.equal(f2.body.nextCursor, null);
    // 看不到的不能收藏；但能取消
    const priv = await mk(B, 'p', { visibility: 'private' });
    assert.equal((await A.req('PUT', `/api/posts/${priv.id}/fav`, { json: { fav: true } })).status, 404);
    assert.equal((await A.req('PUT', `/api/posts/${ps[21].id}/fav`, { json: { fav: false } })).status, 200);
    assert.equal((await A.req('PUT', '/api/posts/..%2Fx/fav', { json: { fav: true } })).status, 404);
    assert.equal((await A.req('PUT', `/api/posts/${ps[0].id}/fav`, { json: { fav: 'yes' } })).status, 400);
    assert.equal((await A.req('GET', '/api/posts?tab=fav&cursor=abc')).status, 400);
    assert.deepEqual((await M.req('GET', '/api/posts?tab=fav')).body.items, []);
  });
});

describe('附件', () => {
  test('随动态上传图片、视频、文件；字段名 files 和 images 都认；库里只存相对引用；文件按模板落在 NWEB_DATA_DIR/assets/', async () => {
    const r = await post(A, '多种附件', { files: [
      { bytes: PNG, name: 'a.png', type: 'image/png' }, { bytes: MP4, name: 'v.mp4', type: 'video/mp4' }, { bytes: PDF, name: '说明.pdf', type: 'application/pdf' },
    ] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const atts = r.body.post.attachments;
    assert.deepEqual(atts.map((a) => [a.type, a.filename, a.size]), [['image/png', 'a.png', PNG.length], ['video/mp4', 'v.mp4', MP4.length], ['application/pdf', '说明.pdf', PDF.length]]);
    assert.deepEqual(Object.keys(atts[0]).sort(), ['addedBy', 'filename', 'height', 'id', 'size', 'thumbnailUrl', 'type', 'url', 'width']);
    const rows = nweb.db.prepare('SELECT * FROM attachment ORDER BY id').all();
    for (const row of rows) {
      assert.equal(row.storage_type, 'LOCAL');
      assert.equal(row.blob, null);
      assert.equal(row.payload, '{}');
      assert.match(row.reference, /^assets\/\d+_.+$/);
      assert.ok(existsSync(join(nweb.dataDir, row.reference)));
      assert.equal(row.memo_id, memoRow(r.body.post.id).id);
      assert.equal(row.creator_id, alice.id);
    }
    const old = await post(A, 'images 字段', { field: 'images', files: [{ bytes: JPG, name: 'b.jpg', type: 'image/jpeg' }] });
    assert.equal(old.body.post.attachments[0].type, 'image/jpeg');
    // 同一秒同名文件不覆盖
    const dup = await post(A, 'dup', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }, { bytes: JPG, name: 'a.png', type: 'image/png' }] });
    assert.equal(dup.status, 201);
    assert.equal(new Set(nweb.db.prepare('SELECT reference FROM attachment').all().map((x) => x.reference)).size, 6);
  });

  test('读取：内容、Content-Type、安全头、Cache-Control private；Range 206 / 416；非媒体强制下载；视频要缩略图（?thumbnail=true）回原文件并标明原因', async () => {
    const p = await mk(A, 'r', { files: [{ bytes: MP4, name: 'v.mp4', type: 'video/mp4' }, { bytes: new TextEncoder().encode('hello 世界'), name: 'n.txt', type: 'text/plain' }] });
    const [v, t] = p.attachments;
    const full = await B.req('GET', v.url);
    assert.equal(full.status, 200);
    assert.deepEqual(new Uint8Array(full.bytes), MP4);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
    assert.match(full.headers.get('cache-control'), /^private/);
    assert.match(full.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(full.headers.get('content-disposition'), null);
    const part = await B.req('GET', v.url, { headers: { range: 'bytes=4-11' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 4-11/${MP4.length}`);
    assert.equal(part.headers.get('content-length'), '8');
    assert.deepEqual(new Uint8Array(part.bytes), MP4.subarray(4, 12));
    const tail = await B.req('GET', v.url, { headers: { range: 'bytes=-4' } });
    assert.deepEqual(new Uint8Array(tail.bytes), MP4.subarray(MP4.length - 4));
    const bad = await B.req('GET', v.url, { headers: { range: `bytes=${MP4.length}-` } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${MP4.length}`);
    const txt = await B.req('GET', t.url);
    assert.equal(txt.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(txt.headers.get('content-disposition'), /^attachment; filename="n.txt"/);
    const sm = await B.req('GET', `${v.url}?thumbnail=true`);
    assert.deepEqual(new Uint8Array(sm.bytes), MP4);
    assert.equal(sm.headers.get('x-nweb-thumbnail'), 'original');
    assert.equal(sm.headers.get('x-nweb-thumbnail-reason'), 'unsupported_type');
    assert.equal(full.headers.get('x-nweb-thumbnail'), null); // 没要缩略图时不带这个头
  });

  test('上传限制：单文件大小上限（实例设置）、类型白名单与嗅探、文件名净化；不合格整体失败且不留文件', async () => {
    nweb.store.instance.put('STORAGE', { storageType: 'LOCAL', uploadSizeLimitMb: 1 });
    const big = new Uint8Array(1024 * 1024 + 1);
    big.set(PNG);
    const tooBig = await post(A, 'big', { files: [{ bytes: PNG, name: 'ok.png', type: 'image/png' }, { bytes: big, name: 'big.png', type: 'image/png' }] });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error.code, 'file_too_large');
    for (const f of [
      { bytes: new TextEncoder().encode('<html><script>alert(1)</script>'), name: 'x.html', type: 'text/html' },
      { bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), name: 'x.svg', type: 'image/svg+xml' },
      { bytes: MP4, name: 'fake.jpg', type: 'image/jpeg' },
      { bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0]), name: 'x.exe', type: 'application/octet-stream' },
    ]) {
      const r = await post(A, 't', { files: [{ bytes: PNG, name: 'ok.png', type: 'image/png' }, f] });
      assert.equal(r.status, 400, f.name);
      assert.equal(r.body.error.code, 'bad_file_type', f.name);
    }
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM attachment').get().n, 0);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 0);
    assert.deepEqual(filesOnDisk(), []);
    // 声称 png、实际 jpeg：按内容存成 image/jpeg；文件名里的路径被去掉
    const r = await post(A, 'n', { files: [{ bytes: JPG, name: '../../../etc/.passwd.png', type: 'image/png' }] });
    assert.equal(r.status, 201);
    assert.equal(r.body.post.attachments[0].type, 'image/jpeg');
    assert.equal(r.body.post.attachments[0].filename, 'passwd.png');
    const ref = nweb.db.prepare('SELECT reference FROM attachment').get().reference;
    assert.match(ref, /^assets\/\d+_passwd\.png$/);
    // 正文太长：在写文件之前就拒绝
    const long = await post(A, 'a'.repeat(9000), { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    assert.equal(long.body.error.code, 'content_too_long');
    assert.equal(filesOnDisk().length, 1);
  });

  test('路径穿越防护：库里的 reference 指到数据目录外（..、绝对路径）一律 404；模板写成绝对路径时退回默认模板', async () => {
    const p = await mk(A, 'x', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    const url = p.attachments[0].url;
    for (const ref of ['../../../../etc/passwd', '/etc/passwd', 'assets/../../outside.txt']) {
      nweb.db.prepare('UPDATE attachment SET reference = ?').run(ref);
      assert.equal((await A.req('GET', url)).status, 404, ref);
    }
    nweb.store.instance.put('STORAGE', { storageType: 'LOCAL', filepathTemplate: '/tmp/{filename}' });
    await mk(A, 'y', { files: [{ bytes: PNG, name: 'b.png', type: 'image/png' }] });
    assert.match(nweb.db.prepare(`SELECT reference FROM attachment WHERE filename = 'b.png'`).get().reference, /^assets\//);
    nweb.store.instance.put('STORAGE', { storageType: 'LOCAL', filepathTemplate: '../{filename}' });
    await mk(A, 'z', { files: [{ bytes: PNG, name: 'c.png', type: 'image/png' }] });
    assert.match(nweb.db.prepare(`SELECT reference FROM attachment WHERE filename = 'c.png'`).get().reference, /^assets\//);
  });

  test('数据库存储的旧附件（storage_type 为空、blob）能读；S3 / EXTERNAL 这一批当作不存在', async () => {
    const p = await mk(A, 'x', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    const url = p.attachments[0].url;
    nweb.db.prepare(`UPDATE attachment SET storage_type = '', reference = '', blob = ?`).run(Buffer.from('dbblob'));
    const r = await A.req('GET', url);
    assert.equal(r.bytes.toString(), 'dbblob');
    assert.equal((await A.req('GET', url, { headers: { range: 'bytes=2-3' } })).bytes.toString(), 'bl');
    nweb.db.prepare(`UPDATE attachment SET storage_type = 'EXTERNAL', reference = 'https://evil.example/x'`).run();
    assert.equal((await A.req('GET', url)).status, 404);
  });

  test('单独上传、列出自己的、绑定到动态、改动态时换附件（解绑不删）、删除自己的附件；鉴权', async () => {
    const up = async (b, bytes = PNG, name = 'u.png') => {
      const form = new FormData();
      form.set('file', new File([bytes], name, { type: 'image/png' }));
      return b.req('POST', '/api/attachments', { form });
    };
    const a1 = (await up(A)).body.attachment;
    const a2 = (await up(A, JPG, 'v.jpg')).body.attachment;
    assert.equal(a1.memoId, null);
    assert.equal((await A.req('GET', a1.url)).status, 200); // 没挂上：上传者自己能看
    assert.equal((await B.req('GET', a1.url)).status, 404); // 别人不能
    assert.equal((await M.req('GET', a1.url)).status, 404);
    assert.equal((await B.req('GET', `/api/attachments/${a1.id}`)).status, 404);
    assert.deepEqual((await A.req('GET', '/api/attachments?unused=1')).body.items.map((x) => x.id).sort(), [a1.id, a2.id].sort());
    assert.deepEqual((await B.req('GET', '/api/attachments')).body.items, []);

    const p = await mk(A, 'with ids', { attachmentIds: [a2.id, a1.id] });
    assert.deepEqual(p.attachments.map((x) => x.id), [a2.id, a1.id]); // 顺序 = 请求里的顺序
    assert.equal((await B.req('GET', a1.url)).status, 200); // 挂上 workspace 动态后，别人能看
    assert.equal((await A.req('GET', `/api/attachments/${a1.id}`)).body.attachment.memoId, p.id);
    // 改附件列表：去掉 a1（解绑、文件保留）、换顺序
    const a3 = (await up(A, PNG, 'w.png')).body.attachment;
    const r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [a3.id, a2.id] } });
    assert.deepEqual(r.body.post.attachments.map((x) => x.id), [a3.id, a2.id]);
    assert.equal(nweb.db.prepare('SELECT memo_id FROM attachment WHERE uid = ?').get(a1.id).memo_id, null);
    assert.equal(filesOnDisk().length, 3);
    assert.equal((await B.req('GET', a1.url)).status, 404);
    // 删除：只能删自己的
    assert.equal((await B.req('DELETE', `/api/attachments/${a1.id}`)).status, 404);
    assert.deepEqual((await A.req('DELETE', `/api/attachments/${a1.id}`)).body, { ok: true });
    assert.equal(filesOnDisk().length, 2);
    assert.equal((await A.req('GET', a1.url)).status, 404);
    await A.req('DELETE', `/api/posts/${p.id}`);
    // 未登录 401
    assert.equal((await anon.req('POST', '/api/attachments', { form: new FormData() })).status, 401);
    assert.equal((await A.req('POST', '/api/attachments', { form: new FormData() })).status, 400);
  });
});

describe('匿名公开接口', () => {
  test('只给必要字段：作者只有用户名（0.6.3，进主页用）、显示名和头像；没有收藏、权限、用户 ID、邮箱；附件地址走 /api/public/att', async () => {
    nweb.db.prepare(`UPDATE user SET email = 'alice-secret@example.com' WHERE username = 'alice'`).run();
    const p = await mk(A, '公开 #x', { visibility: 'public', files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    await A.req('PUT', `/api/posts/${p.id}/fav`, { json: { fav: true } });
    const list = await anon.req('GET', '/api/public/posts');
    assert.equal(list.status, 200);
    assert.equal(list.body.nextCursor, null);
    const item = list.body.items[0];
    assert.deepEqual(Object.keys(item).sort(), ['attachments', 'author', 'comments', 'content', 'createdAt', 'displayTime', 'id', 'location', 'mediaOrder', 'pinned', 'property', 'reactions', 'tags', 'updatedAt', 'visibility']);
    assert.deepEqual(item.author, { username: 'alice', displayName: '爱丽丝', avatarUrl: '' });
    assert.equal(item.attachments[0].url, `/api/public/att/${p.attachments[0].id}`);
    // 详情、评论里的作者同形；不带用户 id、邮箱、角色（查键和字符串值；id / url 是随机串，另按格式断言）
    const cf = new FormData();
    cf.set('content', '公开评论');
    assert.equal((await B.req('POST', `/api/posts/${p.id}/comments`, { form: cf })).status, 201);
    const detail = await anon.req('GET', `/api/public/posts/${p.id}`);
    assert.deepEqual(detail.body.post.author, item.author);
    const cms = await anon.req('GET', `/api/public/posts/${p.id}/comments`);
    assert.deepEqual(cms.body.items.map((x) => x.author.username), ['bob']);
    assert.deepEqual(Object.keys(cms.body.items[0].author).sort(), ['avatarUrl', 'displayName', 'username']);
    for (const body of [list.body, detail.body, cms.body]) {
      const { keys, strings } = leaves(body, { skipKeys: ['id', 'url', 'thumbnailUrl'] });
      assert.ok(!keys.some((k) => ['email', 'role', 'authorId', 'creatorId', 'userId'].includes(k)), JSON.stringify(keys));
      assert.ok(!strings.some((x) => x.includes('alice-secret') || x.includes('@example.com')));
    }
    for (const a of item.attachments) assert.match(a.url, /^\/api\/public\/att\/[A-Za-z0-9_-]+$/);
    const att = await anon.req('GET', item.attachments[0].url);
    assert.equal(att.status, 200);
    assert.match(att.headers.get('cache-control'), /^public/);
    // 登录接口的附件地址匿名不能用
    assert.equal((await anon.req('GET', p.attachments[0].url)).status, 401);
    // 带登录 Cookie 访问公开接口也按匿名处理：看不到自己的 workspace
    const w = await mk(A, 'ws');
    assert.equal((await A.req('GET', `/api/public/posts/${w.id}`)).status, 404);
    assert.equal((await anon.req('GET', `/api/public/att/${w.attachments[0]?.id ?? 'none'}`)).status, 404);
    assert.equal((await anon.req('GET', '/api/public/posts/..%2Fx')).status, 404);
    assert.equal((await anon.req('GET', '/api/public/posts?cursor=bad')).status, 400);
  });

  test('游标分页', async () => {
    for (let i = 0; i < 22; i++) await mk(B, `pub${i}`, { visibility: 'public' });
    await mk(B, 'ws only');
    const p1 = await anon.req('GET', '/api/public/posts');
    assert.equal(p1.body.items.length, 20);
    const p2 = await anon.req('GET', `/api/public/posts?cursor=${p1.body.nextCursor}`);
    assert.equal(p2.body.items.length, 2);
    assert.equal(p2.body.nextCursor, null);
  });

  test('同一匿名访客可连续读取 300 张公开图片，且不占用列表额度', async () => {
    const paths = [];
    const bytes = await SHARP({ create: { width: 32, height: 24, channels: 3, background: 'orange' } }).jpeg().toBuffer();
    for (let i = 0; i < 50; i++) {
      const files = Array.from({ length: 6 }, (_, j) => ({ bytes, name: `${i}-${j}.jpg`, type: 'image/jpeg' }));
      const p = await mk(A, '公开图片', { visibility: 'public', files });
      paths.push(...p.attachments.map(a => `/api/public/att/${a.id}`));
    }
    assert.equal(new Set(paths).size, 300);
    for (const [i, path] of paths.entries()) {
      const res = await anon.req('GET', path + (i % 2 ? '?thumbnail=true' : ''));
      assert.equal(res.status, 200, `图片 ${i + 1}`);
      assert.match(res.headers.get('content-type'), /^image\//);
    }
    for (let i = 0; i < 120; i++) assert.equal((await anon.req('GET', '/api/public/posts')).status, 200);
    const limited = await anon.req('GET', '/api/public/posts');
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get('content-type'), /charset=utf-8/i);
    assert.equal(limited.body.error.message, '请求太频繁了，请稍后再试');
    assert.match(limited.headers.get('retry-after'), /^[1-9]\d*$/);
    const hidden = await mk(A, '私有图片', { visibility: 'private', files: [{ bytes, name: 'private.jpg', type: 'image/jpeg' }] });
    const doc = await mk(A, '公开文件', { visibility: 'public', files: [{ bytes: PDF, name: 'test.pdf', type: 'application/pdf' }] });
    for (const id of [hidden.attachments[0].id, doc.attachments[0].id]) {
      assert.equal((await anon.req('GET', `/api/public/att/${id}`)).status, 429);
    }
    for (let i = 300; i < 600; i++) assert.equal((await anon.req('GET', paths[0])).status, 200);
    const imageLimited = await anon.req('GET', paths[0] + '?thumbnail=true');
    assert.equal(imageLimited.status, 429);
    assert.match(imageLimited.headers.get('retry-after'), /^[1-9]\d*$/);
  });

  test(`限速：同一来源每分钟 ${PUBLIC_LIMIT_PER_MIN} 次`, async () => {
    let t = 1_800_000_000_000;
    const n = makeNweb({ now: () => t, trustProxy: true });
    try {
      const ip = (x) => browser(n, { headers: { 'x-forwarded-for': x } });
      for (let i = 0; i < PUBLIC_LIMIT_PER_MIN; i++) assert.equal((await ip('192.0.2.1').req('GET', '/api/public/posts')).status, 200);
      const limited = await ip('192.0.2.1').req('GET', '/api/public/posts');
      assert.equal(limited.status, 429);
      assert.equal(limited.body.error.code, 'rate_limited');
      assert.equal((await ip('192.0.2.2').req('GET', '/api/public/posts')).status, 200);
      t += 60_000;
      assert.equal((await ip('192.0.2.1').req('GET', '/api/public/posts')).status, 200);
    } finally { n.cleanup(); }
  });
});
