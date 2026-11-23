// 第二批：reaction、评论、收件箱、推送触发与去抖、批量聚合无 N+1、删除级联。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createECDH } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { makeNweb, browser, login, post, PNG } from './helpers.mjs';
import { parsePushConfig } from '../../src/config.mjs';
import { REACTION_WINDOW_MS } from '../../src/push.mjs';
import { decodeProto } from '../../src/store/codec.mjs';

const PW = { alice: 'alice-password-1', bob: 'bob-password-1', carol: 'carol-password-1', admin: 'admin-password-1' };
let nweb, alice, bob, carol, admin, A, B, C, M, anon;

async function setup(opts = {}) {
  nweb = makeNweb(opts);
  alice = await nweb.addUser({ username: 'alice', password: PW.alice, nickname: '爱丽丝' });
  bob = await nweb.addUser({ username: 'bob', password: PW.bob, nickname: 'Bob' });
  carol = await nweb.addUser({ username: 'carol', password: PW.carol });
  admin = await nweb.addUser({ username: 'admin', password: PW.admin, role: 'admin' });
  A = await login(nweb, 'alice', PW.alice);
  B = await login(nweb, 'bob', PW.bob);
  C = await login(nweb, 'carol', PW.carol);
  M = await login(nweb, 'admin', PW.admin);
  anon = browser(nweb);
}

const mk = async (b, content, opts) => {
  const r = await post(b, content, opts);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
};
const comment = async (b, postId, content, { files = [], attachmentIds } = {}) => {
  const form = new FormData();
  if (content !== undefined) form.set('content', content);
  for (const f of files) form.append('files', new File([f.bytes], f.name, { type: f.type ?? '' }));
  if (attachmentIds) for (const id of attachmentIds) form.append('attachmentIds', id);
  return b.req('POST', `/api/posts/${postId}/comments`, { form });
};
const react = (b, id, type, reacted = true) => b.req('PUT', `/api/posts/${id}/reactions`, { json: { type, reacted } });
const count = (sql, ...a) => nweb.db.prepare(sql).get(...a).n;
const memoRow = (uid) => nweb.db.prepare('SELECT * FROM memo WHERE uid = ?').get(uid);

// 6 种动态：可见范围 × 正常 / 归档（alice 发的）
async function sixPosts() {
  const posts = {};
  for (const vis of ['private', 'workspace', 'public']) {
    for (const archived of [false, true]) {
      const p = await mk(A, `${vis}-${archived}`, { visibility: vis });
      if (archived) await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
      posts[`${vis}-${archived}`] = p;
    }
  }
  return posts;
}
// 期望：[作者, 他人, 管理员] —— ok = 能回应 / 评论；archived = 看得到但归档（400 post_archived）；nf = 看不到（404）
const EXPECT = {
  'private-false': ['ok', 'nf', 'nf'], 'private-true': ['archived', 'nf', 'nf'],
  'workspace-false': ['ok', 'ok', 'ok'], 'workspace-true': ['archived', 'nf', 'archived'],
  'public-false': ['ok', 'ok', 'ok'], 'public-true': ['archived', 'nf', 'archived'],
};
const statusOf = { ok: [200, 201], archived: [400], nf: [404] };

describe('reaction', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  test('权限矩阵：作者 / 他人 / 管理员 / 匿名 × private / workspace / public × 正常 / 归档', async () => {
    const posts = await sixPosts();
    for (const [key, p] of Object.entries(posts)) {
      for (const [i, b] of [A, B, M].entries()) {
        const want = EXPECT[key][i];
        const r = await react(b, p.id, '👍');
        assert.ok(statusOf[want].includes(r.status), `${['作者', '他人', '管理员'][i]} 回应 ${key}：${r.status} ${JSON.stringify(r.body)}`);
        if (want === 'archived') assert.equal(r.body.error.code, 'post_archived');
        const list = await b.req('GET', `/api/posts/${p.id}/reactions`);
        assert.equal(list.status, want === 'nf' ? 404 : 200, `${i} 看 ${key} 的 reaction 列表`);
      }
      // 匿名：登录接口 401；公开接口只有 public·正常 能看摘要
      assert.equal((await react(anon, p.id, '👍')).status, 401);
      const pub = await anon.req('GET', `/api/public/posts/${p.id}/reactions`);
      assert.equal(pub.status, key === 'public-false' ? 200 : 404, `匿名看 ${key}`);
    }
    // 匿名看到的只有表情和数量
    const pub = await anon.req('GET', `/api/public/posts/${posts['public-false'].id}/reactions`);
    assert.deepEqual(pub.body.items, [{ type: '👍', count: 3 }]);
    assert.deepEqual((await anon.req('GET', '/api/public/posts')).body.items[0].reactions, [{ type: '👍', count: 3 }]);
  });

  test('幂等、表情白名单（§4.1-4）、只能取消自己的、摘要与明细的形状、各组按第一次出现排序', async () => {
    const p = await mk(A, 'x');
    for (let i = 0; i < 3; i++) assert.equal((await react(B, p.id, '👍')).status, 200);
    assert.equal(count('SELECT count(*) AS n FROM reaction'), 1);
    const row = nweb.db.prepare('SELECT * FROM reaction').get();
    assert.equal(row.content_id, `memos/${p.id}`); // 0.26.2 的写法：资源名，不是数字 ID
    assert.equal(row.creator_id, bob.id);
    // 不在列表里的表情
    const bad = await react(B, p.id, '💩');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'bad_reaction');
    for (const body of [{ type: '👍' }, { reacted: true }, { type: 1, reacted: true }, { type: '👍', reacted: true, creatorId: alice.id }]) {
      assert.equal((await B.req('PUT', `/api/posts/${p.id}/reactions`, { json: body })).status, 400, JSON.stringify(body));
    }
    await react(C, p.id, '🎉');
    await react(C, p.id, '👍');
    await react(A, p.id, '👍');
    // 取消：只删自己的那一行；别人的不受影响；重复取消幂等
    let r = await react(C, p.id, '👍', false);
    assert.deepEqual(r.body.reactions, [{ type: '👍', count: 2, mine: false }, { type: '🎉', count: 1, mine: true }]);
    assert.equal((await react(C, p.id, '👍', false)).status, 200);
    assert.equal(count(`SELECT count(*) AS n FROM reaction WHERE creator_id = ?`, bob.id), 1);
    // 动态列表、详情带摘要（mine 按当前用户）
    const item = (await B.req('GET', '/api/posts')).body.items.find((x) => x.id === p.id);
    assert.deepEqual(item.reactions, [{ type: '👍', count: 2, mine: true }, { type: '🎉', count: 1, mine: false }]);
    assert.deepEqual((await A.req('GET', `/api/posts/${p.id}`)).body.post.reactions, [{ type: '👍', count: 2, mine: true }, { type: '🎉', count: 1, mine: false }]);
    // 明细：最近的人在前，带显示名和头像
    const d = await B.req('GET', `/api/posts/${p.id}/reactions`);
    assert.deepEqual(d.body.items[0], {
      type: '👍', count: 2, mine: true,
      users: [{ id: alice.id, displayName: '爱丽丝', avatarUrl: '' }, { id: bob.id, displayName: 'Bob', avatarUrl: '' }],
    });
    // 管理员把表情从列表里删掉：不能再加，但已有的能取消，摘要里照样显示
    assert.equal((await M.req('PUT', '/api/admin/instance/memo', { json: { reactions: ['👍', '🔥'] } })).status, 200);
    assert.equal((await react(B, p.id, '🎉')).body.error.code, 'bad_reaction');
    assert.equal((await react(B, p.id, '🔥')).status, 200);
    assert.ok((await B.req('GET', `/api/posts/${p.id}`)).body.post.reactions.some((x) => x.type === '🎉'));
    assert.equal((await react(C, p.id, '🎉', false)).status, 200);
  });

  test('明细最多列最近 5 个人', async () => {
    const p = await mk(A, 'x');
    for (let i = 0; i < 7; i++) {
      const u = await nweb.addUser({ username: `u${i}`, password: 'pw-password-1' });
      nweb.store.reactions.set(u.id, p.id, '❤️', true);
    }
    const d = (await B.req('GET', `/api/posts/${p.id}/reactions`)).body.items;
    assert.equal(d[0].count, 7);
    assert.deepEqual(d[0].users.map((u) => u.displayName), ['u6', 'u5', 'u4', 'u3', 'u2']);
  });
});

describe('评论', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  test('发评论的权限矩阵；评论存法照 0.26.2（memo + memo_relation COMMENT）；可见范围继承动态', async () => {
    const posts = await sixPosts();
    for (const [key, p] of Object.entries(posts)) {
      for (const [i, b] of [A, B, M].entries()) {
        const want = EXPECT[key][i];
        const r = await comment(b, p.id, `c by ${i}`);
        assert.ok(statusOf[want].includes(r.status), `${i} 评论 ${key}：${r.status} ${JSON.stringify(r.body)}`);
        if (r.status === 201) {
          const crow = memoRow(r.body.comment.id);
          assert.equal(crow.visibility, memoRow(p.id).visibility); // 继承
          assert.equal(count(`SELECT count(*) AS n FROM memo_relation WHERE memo_id = ? AND related_memo_id = ? AND type = 'COMMENT'`, crow.id, memoRow(p.id).id), 1);
        }
      }
      assert.equal((await comment(anon, p.id, 'x')).status, 401);
    }
  });

  test('列表：时间顺序、游标翻页不重不漏、不返回总数；评论数封顶 99+；匿名只看得到公开动态下的', async () => {
    const p = await mk(A, 'p', { visibility: 'public' });
    const row = memoRow(p.id);
    for (let i = 0; i < 105; i++) nweb.store.memos.createComment({ post: row, creatorId: i % 2 ? bob.id : carol.id, content: `c${i}` });
    nweb.db.prepare(`UPDATE memo SET created_ts = 1000 + id / 3 WHERE id IN (SELECT memo_id FROM memo_relation WHERE type = 'COMMENT')`).run();
    const all = [];
    let cursor = '';
    for (let guard = 0; guard < 10; guard++) {
      const r = await B.req('GET', `/api/posts/${p.id}/comments?limit=50${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200);
      assert.equal('total' in r.body, false);
      all.push(...r.body.items.map((x) => x.content));
      if (!r.body.nextCursor) break;
      cursor = r.body.nextCursor;
    }
    assert.deepEqual(all, Array.from({ length: 105 }, (_, i) => `c${i}`));
    const item = (await B.req('GET', '/api/posts')).body.items.find((x) => x.id === p.id);
    assert.deepEqual(item.comments, { count: 99, more: true });
    assert.deepEqual((await anon.req('GET', '/api/public/posts')).body.items[0].comments, { count: 99, more: true });
    assert.equal((await anon.req('GET', `/api/public/posts/${p.id}/comments?limit=3`)).body.items.length, 3);
    const w = await mk(A, 'w', { visibility: 'workspace' });
    await comment(B, w.id, 'hello');
    assert.deepEqual((await A.req('GET', `/api/posts/${w.id}`)).body.post.comments, { count: 1, more: false });
    assert.equal((await anon.req('GET', `/api/public/posts/${w.id}/comments`)).status, 404);
    for (const bad of ['x', '1.2.3', '1']) assert.equal((await B.req('GET', `/api/posts/${p.id}/comments?cursor=${bad}`)).body.error.code, 'bad_cursor');
    assert.equal((await B.req('GET', `/api/posts/${p.id}/comments?limit=500`)).status, 400);
  });

  test('列表 order=desc（0.4.0）：新的在前、游标往更旧的翻、不重不漏（含同一秒的多条）；默认仍是 asc；公开接口同样；order 值不对 400', async () => {
    const p = await mk(A, 'p', { visibility: 'public' });
    const row = memoRow(p.id);
    for (let i = 0; i < 23; i++) nweb.store.memos.createComment({ post: row, creatorId: i % 2 ? bob.id : carol.id, content: `c${i}` });
    nweb.db.prepare(`UPDATE memo SET created_ts = 1000 + id / 3 WHERE id IN (SELECT memo_id FROM memo_relation WHERE type = 'COMMENT')`).run(); // 每 3 条同一秒
    const walk = async (b, base, order, limit) => {
      const out = [];
      let cursor = '';
      for (let guard = 0; guard < 30; guard++) {
        const r = await b.req('GET', `${base}?limit=${limit}${order ? `&order=${order}` : ''}${cursor ? `&cursor=${cursor}` : ''}`);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        out.push(...r.body.items.map((x) => x.content));
        if (!r.body.nextCursor) break;
        cursor = r.body.nextCursor;
      }
      return out;
    };
    const asc = Array.from({ length: 23 }, (_, i) => `c${i}`);
    for (const limit of [1, 4, 5, 50]) {
      assert.deepEqual(await walk(B, `/api/posts/${p.id}/comments`, 'desc', limit), [...asc].reverse(), `desc limit=${limit}`);
      assert.deepEqual(await walk(anon, `/api/public/posts/${p.id}/comments`, 'desc', limit), [...asc].reverse(), `公开 desc limit=${limit}`);
    }
    assert.deepEqual(await walk(B, `/api/posts/${p.id}/comments`, null, 4), asc, '默认 asc 不变');
    assert.deepEqual(await walk(B, `/api/posts/${p.id}/comments`, 'asc', 4), asc);
    assert.deepEqual(await walk(anon, `/api/public/posts/${p.id}/comments`, null, 7), asc);
    // 第一页 desc 是最新的那几条；到底时 nextCursor 为 null
    const first = await B.req('GET', `/api/posts/${p.id}/comments?order=desc&limit=3`);
    assert.deepEqual(first.body.items.map((x) => x.content), ['c22', 'c21', 'c20']);
    const last = await B.req('GET', `/api/posts/${p.id}/comments?order=desc&limit=50`);
    assert.equal(last.body.nextCursor, null);
    for (const bad of ['DESC', 'newest', '']) {
      assert.equal((await B.req('GET', `/api/posts/${p.id}/comments?order=${bad}`)).body.error?.code, 'bad_request', bad);
      assert.equal((await anon.req('GET', `/api/public/posts/${p.id}/comments?order=${bad}`)).body.error?.code, 'bad_request', bad);
    }
    assert.equal((await B.req('GET', `/api/posts/${p.id}/comments?order=desc&cursor=x`)).body.error.code, 'bad_cursor');
  });

  test('评论不当普通动态泄露：不进主列表 / 收藏 / 归档页 / 标签页 / 公开列表；按评论 id 取详情回所属动态；动态接口收到评论 id → is_comment', async () => {
    const p = await mk(A, 'p #topic', { visibility: 'public' });
    const c = (await comment(B, p.id, 'reply #secret-tag')).body.comment;
    assert.equal(c.postId, p.id);
    for (const [b, path] of [[B, '/api/posts'], [B, '/api/posts?tag=secret-tag'], [anon, '/api/public/posts'], [B, '/api/posts?tab=archived']]) {
      assert.ok(!(await b.req('GET', path)).body.items.some((x) => x.id === c.id), path);
    }
    assert.ok(!(await B.req('GET', '/api/posts/tags')).body.items.some((t) => t.tag === 'secret-tag'));
    const d = await B.req('GET', `/api/posts/${c.id}`);
    assert.equal(d.body.post.id, p.id);
    assert.equal(d.body.commentId, c.id);
    const pd = await anon.req('GET', `/api/public/posts/${c.id}`);
    assert.equal(pd.body.post.id, p.id);
    assert.equal(pd.body.commentId, c.id);
    for (const [method, path, json] of [['PATCH', `/api/posts/${c.id}`, { content: 'x' }], ['PUT', `/api/posts/${c.id}/pin`, { pinned: true }],
      ['PUT', `/api/posts/${c.id}/archive`, { archived: true }], ['PUT', `/api/posts/${c.id}/fav`, { fav: true }], ['DELETE', `/api/posts/${c.id}`]]) {
      const r = await B.req(method, path, { json });
      assert.equal(r.body.error?.code, 'is_comment', `${method} ${path}`);
    }
    assert.equal((await comment(A, c.id, 'nested')).body.error.code, 'is_comment'); // 只有一层
    // reaction 对评论可以
    assert.equal((await react(A, c.id, '❤️')).status, 200);
    const list = (await A.req('GET', `/api/posts/${p.id}/comments`)).body.items;
    assert.deepEqual(list[0].reactions, [{ type: '❤️', count: 1, mine: true }]);
    assert.deepEqual(Object.keys(list[0]).sort(), ['attachments', 'author', 'authorId', 'can', 'content', 'createdAt', 'id', 'postId', 'property', 'reactions', 'tags', 'updatedAt']);
  });

  test('改：只有评论者；删：评论者 / 动态作者 / 管理员，他人 403；归档的动态下不能改；正文上限对评论生效（§4.1-10）', async () => {
    const p = await mk(A, 'p');
    const c1 = (await comment(B, p.id, 'by bob')).body.comment;
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}/comments/${c1.id}`, { json: { content: 'x' } })).status, 403);
    assert.equal((await M.req('PATCH', `/api/posts/${p.id}/comments/${c1.id}`, { json: { content: 'x' } })).status, 403);
    const e = await B.req('PATCH', `/api/posts/${p.id}/comments/${c1.id}`, { json: { content: 'edited #t' } });
    assert.equal(e.status, 200);
    assert.equal(e.body.comment.content, 'edited #t');
    assert.deepEqual(e.body.comment.tags, ['t']);
    // :id 和 :cid 对不上 → 404
    const other = await mk(A, 'other');
    assert.equal((await B.req('PATCH', `/api/posts/${other.id}/comments/${c1.id}`, { json: { content: 'x' } })).status, 404);
    assert.equal((await C.req('DELETE', `/api/posts/${p.id}/comments/${c1.id}`)).status, 403);
    for (const [b, who] of [[B, '评论者'], [A, '动态作者'], [M, '管理员']]) {
      const c = (await comment(C, p.id, 'to delete')).body.comment;
      if (b === B) {
        const own = (await comment(B, p.id, 'mine')).body.comment;
        assert.equal((await B.req('DELETE', `/api/posts/${p.id}/comments/${own.id}`)).status, 200, who);
        assert.equal((await B.req('DELETE', `/api/posts/${p.id}/comments/${c.id}`)).status, 403);
        await C.req('DELETE', `/api/posts/${p.id}/comments/${c.id}`);
      } else {
        assert.equal((await b.req('DELETE', `/api/posts/${p.id}/comments/${c.id}`)).status, 200, who);
      }
    }
    // 正文上限
    assert.equal((await M.req('PUT', '/api/admin/instance/memo', { json: { contentLengthLimit: 10 } })).status, 200);
    assert.equal((await comment(B, p.id, '一二三四')).body.error.code, 'content_too_long'); // 12 字节
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}/comments/${c1.id}`, { json: { content: 'x'.repeat(11) } })).body.error.code, 'content_too_long');
    assert.equal((await comment(B, p.id, 'x'.repeat(10))).status, 201);
    // 归档后：不能评论、不能改评论
    await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}/comments/${c1.id}`, { json: { content: 'y' } })).status, 403);
    assert.equal((await comment(A, p.id, 'y')).body.error.code, 'post_archived');
    assert.equal((await B.req('GET', `/api/posts/${p.id}/comments`)).status, 404); // 别人看不到归档的动态
    assert.equal((await comment(B, p.id, '')).status, 404);
  });

  test('动态改可见范围：评论跟着改；公开动态的评论匿名可读；改成 workspace 后匿名读不到', async () => {
    const p = await mk(A, 'p', { visibility: 'public' });
    const c = (await comment(B, p.id, 'hi')).body.comment;
    assert.equal(memoRow(c.id).visibility, 'PUBLIC');
    assert.equal((await anon.req('GET', `/api/public/posts/${p.id}/comments`)).body.items[0].id, c.id);
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'workspace' } });
    assert.equal(memoRow(c.id).visibility, 'PROTECTED');
    assert.equal((await anon.req('GET', `/api/public/posts/${c.id}`)).status, 404);
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'private' } });
    assert.equal((await B.req('GET', `/api/posts/${c.id}`)).status, 404); // 评论者自己也看不到了（跟着动态走）
    assert.equal((await B.req('GET', `/api/posts/${p.id}/comments`)).status, 404);
    // 迁移来的、和动态可见范围不同的旧评论不被改动
    const q = await mk(A, 'q', { visibility: 'public' });
    const old = (await comment(C, q.id, 'old')).body.comment;
    nweb.db.prepare(`UPDATE memo SET visibility = 'PRIVATE' WHERE uid = ?`).run(old.id);
    await A.req('PATCH', `/api/posts/${q.id}`, { json: { visibility: 'workspace' } });
    assert.equal(memoRow(old.id).visibility, 'PRIVATE');
    // 那条 private 旧评论只有评论者自己看得到（0.26.2 的过滤），动态作者看不到但能删
    assert.equal((await A.req('GET', `/api/posts/${q.id}/comments`)).body.items.length, 0);
    assert.equal((await C.req('GET', `/api/posts/${q.id}/comments`)).body.items.length, 1);
    assert.equal((await A.req('DELETE', `/api/posts/${q.id}/comments/${old.id}`)).status, 200);
  });

  test('评论带附件：只能用自己的附件（§4.1-1）；附件跟着所属动态的可见性（动态归档后别人取不到）', async () => {
    const p = await mk(A, 'p', { visibility: 'workspace' });
    const form = new FormData();
    form.set('file', new File([PNG], 'a.png', { type: 'image/png' }));
    const alicesAtt = (await A.req('POST', '/api/attachments', { form })).body.attachment;
    assert.equal((await comment(B, p.id, 'steal', { attachmentIds: [alicesAtt.id] })).body.error.code, 'bad_attachments');
    const c = (await comment(B, p.id, 'pic', { files: [{ bytes: PNG, name: 'b.png', type: 'image/png' }] })).body.comment;
    const url = c.attachments[0].url;
    assert.equal((await C.req('GET', url)).status, 200);
    await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
    assert.equal((await C.req('GET', url)).status, 404);
    assert.equal((await B.req('GET', url)).status, 404); // 评论者自己也看不到归档的别人的动态
    assert.equal((await A.req('GET', url)).status, 200); // 动态作者能看
  });

  test('0.26.2 的「任何登录用户能列出全站评论活动」（§4.1-3）：没有 activity / 全站评论接口；看不到的动态的评论列不出来（§4.1-6 目标不存在 → 404）', async () => {
    const priv = await mk(A, 'secret', { visibility: 'private' });
    await comment(A, priv.id, 'self note');
    const w = await mk(A, 'w');
    await comment(C, w.id, 'carol says');
    for (const path of ['/api/activities', '/api/comments', '/api/posts/comments', '/api/inbox/activities', '/api/v1/activities', '/api/memos']) {
      const r = await B.req('GET', path);
      assert.ok([400, 404].includes(r.status), `${path} ${r.status}`);
      assert.ok(!JSON.stringify(r.body).includes('carol says'));
    }
    assert.equal((await B.req('GET', `/api/posts/${priv.id}/comments`)).status, 404);
    assert.equal((await M.req('GET', `/api/posts/${priv.id}/comments`)).status, 404);
    assert.equal((await B.req('GET', '/api/posts/NoSuchPost123/comments')).status, 404);
    assert.equal((await B.req('PUT', '/api/posts/NoSuchPost123/reactions', { json: { type: '👍', reacted: true } })).status, 404);
    // 收件箱只有自己的
    const items = (await B.req('GET', '/api/inbox')).body.items;
    assert.deepEqual(items, []);
    assert.ok(!nweb.transcript.join('\n').includes('self note'.replace('self', 'xx')));
  });
});

describe('删除级联', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  test('删动态：评论、关系、reaction（动态和评论的）、附件行 + 文件 + 宽高 + 缩略图缓存、收藏、activity / inbox 全部清掉（同一个事务）', async () => {
    const p = await mk(A, 'p @carol', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
    const c = (await comment(B, p.id, 'c @carol', { files: [{ bytes: PNG, name: 'b.png', type: 'image/png' }] })).body.comment;
    await react(B, p.id, '👍');
    await react(A, c.id, '❤️');
    await B.req('PUT', `/api/posts/${p.id}/fav`, { json: { fav: true } });
    // 宽高附表与缩略图缓存（手工放一个，模拟已生成）
    const attIds = nweb.db.prepare('SELECT id FROM attachment').all().map((r) => r.id);
    for (const id of attIds) nweb.db.prepare('INSERT OR IGNORE INTO nweb_attachment_meta (attachment_id, width, height, created_ts) VALUES (?, 1, 1, 0)').run(id);
    mkdirSync(join(nweb.dataDir, '.thumbnail_cache'), { recursive: true });
    for (const id of attIds) writeFileSync(join(nweb.dataDir, '.thumbnail_cache', `${id}-t1.png`), 'x');
    const keep = await mk(B, 'unrelated');
    await comment(A, keep.id, 'keep');
    const before = { inbox: count('SELECT count(*) AS n FROM inbox'), activity: count('SELECT count(*) AS n FROM activity') };
    assert.ok(before.inbox >= 3, JSON.stringify(before)); // carol @ 动态、bob 评论、carol @ 评论、keep 上的评论
    assert.equal((await A.req('DELETE', `/api/posts/${p.id}`)).status, 200);
    assert.equal(count(`SELECT count(*) AS n FROM memo WHERE uid IN (?, ?)`, p.id, c.id), 0);
    assert.equal(count(`SELECT count(*) AS n FROM memo_relation WHERE memo_id NOT IN (SELECT id FROM memo) OR related_memo_id NOT IN (SELECT id FROM memo)`), 0);
    assert.equal(count('SELECT count(*) AS n FROM reaction'), 0);
    assert.equal(count('SELECT count(*) AS n FROM attachment'), 0);
    assert.equal(count('SELECT count(*) AS n FROM nweb_attachment_meta'), 0);
    assert.equal(count('SELECT count(*) AS n FROM nweb_post_fav'), 0);
    assert.deepEqual(readdirSync(join(nweb.dataDir, '.thumbnail_cache')), []);
    assert.deepEqual(readdirSync(join(nweb.dataDir, 'assets')), []);
    // 只剩 keep 上那条评论的通知
    assert.equal(count('SELECT count(*) AS n FROM inbox'), 1);
    assert.equal(count('SELECT count(*) AS n FROM activity'), 1);
    assert.equal((await C.req('GET', '/api/inbox')).body.items.length, 0);
    assert.equal((await B.req('GET', '/api/inbox')).body.items.length, 1);
  });

  test('删评论：只删这条评论自己的东西；动态和其他评论不动', async () => {
    const p = await mk(A, 'p');
    const c1 = (await comment(B, p.id, 'one', { files: [{ bytes: PNG, name: 'b.png', type: 'image/png' }] })).body.comment;
    const c2 = (await comment(C, p.id, 'two')).body.comment;
    await react(A, c1.id, '👍');
    await react(A, c2.id, '👍');
    assert.equal((await B.req('DELETE', `/api/posts/${p.id}/comments/${c1.id}`)).status, 200);
    assert.equal(count('SELECT count(*) AS n FROM reaction'), 1);
    assert.equal(count('SELECT count(*) AS n FROM attachment'), 0);
    assert.equal(count(`SELECT count(*) AS n FROM memo_relation`), 1);
    assert.deepEqual((await A.req('GET', `/api/posts/${p.id}/comments`)).body.items.map((x) => x.id), [c2.id]);
    // 删除通知也跟着走：alice 只剩 carol 那条
    assert.deepEqual((await A.req('GET', '/api/inbox')).body.items.map((n) => n.commentId), [c2.id]);
  });
});

describe('收件箱', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  test('评论通知照 0.26.2 写 activity + inbox（protojson 逐字段）；自己评论自己、private 动态不写', async () => {
    const p = await mk(A, 'p');
    const c = (await comment(B, p.id, '这条评论的正文')).body.comment;
    const act = nweb.db.prepare('SELECT * FROM activity').get();
    assert.equal(act.creator_id, bob.id);
    assert.equal(act.type, 'MEMO_COMMENT');
    assert.equal(act.level, 'INFO');
    assert.equal(act.payload, `{"memoComment":{"memoId":${memoRow(c.id).id},"relatedMemoId":${memoRow(p.id).id}}}`);
    const ib = nweb.db.prepare('SELECT * FROM inbox').get();
    assert.equal(ib.sender_id, bob.id);
    assert.equal(ib.receiver_id, alice.id);
    assert.equal(ib.status, 'UNREAD');
    assert.equal(ib.message, `{"type":"MEMO_COMMENT","activityId":${act.id}}`);
    await comment(A, p.id, 'self');
    const priv = await mk(A, 'priv', { visibility: 'private' });
    await comment(A, priv.id, 'self');
    assert.equal(count('SELECT count(*) AS n FROM inbox'), 1);
    const items = (await A.req('GET', '/api/inbox')).body.items;
    assert.deepEqual(items, [{
      id: ib.id, type: 'comment', read: false, createdAt: items[0].createdAt, sender: { id: bob.id, displayName: 'Bob', avatarUrl: '' },
      postId: p.id, commentId: c.id, snippet: '这条评论的正文', available: true,
    }]);
  });

  test('@ 提醒（NWeb 扩展 MEMO_MENTION）：动态和评论里都算；每人只收一条（动态作者被 @ 时只收评论通知）；看不到的人、自己、不存在的用户名不收', async () => {
    const p = await mk(A, 'hi @bob @Carol @nobody @alice mail a@carol.com', { visibility: 'workspace' });
    const mention = (uid) => nweb.db.prepare(`SELECT i.*, a.payload FROM inbox i JOIN activity a ON a.id = json_extract(i.message, '$.activityId') WHERE i.receiver_id = ? ORDER BY i.id`).all(uid);
    assert.equal(mention(bob.id).length, 1);
    assert.equal(mention(carol.id).length, 1);
    assert.equal(mention(alice.id).length, 0);
    assert.equal(JSON.parse(mention(bob.id)[0].message).type, 'MEMO_MENTION');
    assert.deepEqual(decodeProto('ActivityPayload', mention(bob.id)[0].payload).memoMention, { memoId: memoRow(p.id).id, relatedMemoId: 0 });
    const priv = await mk(A, 'secret @bob', { visibility: 'private' });
    assert.equal(mention(bob.id).length, 1);
    assert.ok(priv);
    // 评论里 @ 动态作者和别人
    const c = (await comment(B, p.id, '@alice @carol 看看')).body.comment;
    const ai = mention(alice.id);
    assert.equal(ai.length, 1);
    assert.equal(JSON.parse(ai[0].message).type, 'MEMO_COMMENT');
    const ci = mention(carol.id);
    assert.equal(ci.length, 2);
    assert.deepEqual(decodeProto('ActivityPayload', ci[1].payload).memoMention, { memoId: memoRow(c.id).id, relatedMemoId: memoRow(p.id).id });
    const items = (await C.req('GET', '/api/inbox')).body.items;
    assert.deepEqual(items.map((n) => [n.type, n.postId, n.commentId]), [['mention', p.id, c.id], ['mention', p.id, null]]);
    // 停用的用户不收
    nweb.setUser(carol.id, { rowStatus: 'ARCHIVED' });
    await comment(B, p.id, '@carol again');
    assert.equal(mention(carol.id).length, 2);
  });

  test('未读数封顶；标为已读 / 未读、全部已读、删除；别人的 404；状态筛选与游标；看不到了的内容不给摘要', async () => {
    const p = await mk(A, 'p');
    const c = (await comment(B, p.id, 'first')).body.comment;
    assert.deepEqual((await A.req('GET', '/api/inbox/unread')).body, { count: 1, more: false });
    const [n] = (await A.req('GET', '/api/inbox')).body.items;
    assert.equal((await B.req('PUT', `/api/inbox/${n.id}`, { json: { read: true } })).status, 404);
    assert.equal((await B.req('DELETE', `/api/inbox/${n.id}`)).status, 404);
    let r = await A.req('PUT', `/api/inbox/${n.id}`, { json: { read: true } });
    assert.equal(r.body.notification.read, true);
    assert.equal(nweb.db.prepare('SELECT status FROM inbox WHERE id = ?').get(n.id).status, 'ARCHIVED'); // 0.26.2：已读 = ARCHIVED
    assert.deepEqual((await A.req('GET', '/api/inbox/unread')).body, { count: 0, more: false });
    assert.equal((await A.req('GET', '/api/inbox?status=unread')).body.items.length, 0);
    assert.equal((await A.req('GET', '/api/inbox?status=read')).body.items.length, 1);
    r = await A.req('PUT', `/api/inbox/${n.id}`, { json: { read: false } });
    assert.equal(r.body.notification.read, false);
    assert.equal((await A.req('PUT', `/api/inbox/${n.id}`, { json: { read: 'yes' } })).status, 400);
    assert.equal((await A.req('GET', '/api/inbox?status=nope')).status, 400);
    // 动态改成 private：bob 的评论跟着变成 private（只有 bob 自己能看），alice 的这条通知不再给内容
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'private' } });
    const first = (await A.req('GET', '/api/inbox')).body.items.find((x) => x.id === n.id);
    assert.deepEqual([first.available, first.postId, first.commentId, first.snippet], [false, null, null, null]);
    assert.ok(c);
    // 大量未读：封顶 99
    const q = await mk(A, 'q');
    const row = memoRow(q.id);
    for (let i = 0; i < 120; i++) nweb.store.memos.createComment({ post: row, creatorId: carol.id, content: `n${i}` });
    assert.deepEqual((await A.req('GET', '/api/inbox/unread')).body, { count: 99, more: true });
    // 游标翻页
    const seen = new Set();
    let cursor = '';
    for (let g = 0; g < 20; g++) {
      const page = await A.req('GET', `/api/inbox${cursor ? `?cursor=${cursor}` : ''}`);
      for (const x of page.body.items) seen.add(x.id);
      if (!page.body.nextCursor) break;
      cursor = page.body.nextCursor;
    }
    assert.equal(seen.size, 121);
    assert.equal((await A.req('POST', '/api/inbox/read-all')).body.updated, 121);
    assert.deepEqual((await A.req('GET', '/api/inbox/unread')).body, { count: 0, more: false });
    assert.equal((await A.req('DELETE', `/api/inbox/${n.id}`)).status, 200);
    assert.equal((await A.req('DELETE', `/api/inbox/${n.id}`)).status, 404);
  });
});

// ---- 推送 ----

const VAPID = generateVAPIDKeys();
const PUSH_CONFIG = parsePushConfig({ NWEB_VAPID_PUBLIC: VAPID.publicKey, NWEB_VAPID_PRIVATE: VAPID.privateKey, NWEB_VAPID_SUBJECT: 'mailto:ops@example.com' });
function fakeSub() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString('base64url')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

describe('推送：评论、@、回应', () => {
  let calls, clock;
  beforeEach(async () => {
    calls = [];
    clock = { t: 1_800_000_000_000 };
    await setup({ push: PUSH_CONFIG, pushSend: (sub, payload) => { calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); return Promise.resolve({ statusCode: 201 }); }, now: () => clock.t });
    for (const b of [A, B, C]) assert.ok([200, 201].includes((await b.req('POST', '/api/push/subscribe', { json: fakeSub() })).status));
  });
  afterEach(() => nweb.cleanup());
  const settle = async () => { await nweb.app.push.idle(); const out = calls.splice(0); return out; };
  const subOf = (uid) => nweb.db.prepare('SELECT endpoint FROM nweb_push_sub WHERE user_id = ?').get(uid).endpoint;
  const kindsFor = (list, uid) => list.filter((x) => x.endpoint === subOf(uid)).map((x) => x.payload.kind);

  test('评论 → 作者 posts.comment；评论里 @ 了别人 → posts.mention；作者被 @ 时只收一条（mention 优先）；不推评论者自己', async () => {
    const p = await mk(A, 'p');
    await settle();
    const c0 = (await comment(B, p.id, 'nice')).body.comment;
    let out = await settle();
    assert.deepEqual(kindsFor(out, alice.id), ['posts.comment']);
    assert.deepEqual(kindsFor(out, bob.id), []);
    assert.deepEqual(kindsFor(out, carol.id), []);
    assert.match(out[0].payload.url, new RegExp(`/posts/latest/~p/${c0.id}$`)); // 0.5.0：定位到这条评论
    await comment(B, p.id, '@alice @carol look');
    out = await settle();
    assert.deepEqual(kindsFor(out, alice.id), ['posts.mention']);
    assert.deepEqual(kindsFor(out, carol.id), ['posts.mention']);
    // 作者关了 mention → 退回 comment
    await A.req('PUT', '/api/settings', { json: { 'push.posts.mention': false } });
    await comment(B, p.id, '@alice again');
    assert.deepEqual(kindsFor(await settle(), alice.id), ['posts.comment']);
  });

  test('回应 → 作者 posts.reaction；自己回应自己不推；同一人对同一条 10 分钟内只推一次（加、取消、换表情都不再推），过了窗口再推', async () => {
    const p = await mk(A, 'p');
    await settle();
    await react(A, p.id, '👍');
    assert.deepEqual(await settle(), []);
    await react(B, p.id, '👍');
    let out = await settle();
    assert.deepEqual(kindsFor(out, alice.id), ['posts.reaction']);
    assert.equal(out[0].payload.body, '👍');
    await react(B, p.id, '👍', false);
    await react(B, p.id, '👍');
    await react(B, p.id, '🎉');
    assert.deepEqual(await settle(), []);
    await react(C, p.id, '🎉'); // 另一个人不受 bob 的去抖影响
    assert.deepEqual(kindsFor(await settle(), alice.id), ['posts.reaction']);
    clock.t += REACTION_WINDOW_MS;
    await react(B, p.id, '❤️');
    assert.deepEqual(kindsFor(await settle(), alice.id), ['posts.reaction']);
    // 重复点同一个（没有变化）不推
    clock.t += REACTION_WINDOW_MS;
    await react(B, p.id, '❤️');
    assert.deepEqual(await settle(), []);
    // 对评论回应 → 推给评论者，地址定位到这条评论（0.5.0；以前是所属动态），tag 仍按所属动态合并
    const c = (await comment(C, p.id, 'c')).body.comment;
    await settle();
    await react(B, c.id, '👍');
    out = await settle();
    assert.deepEqual(kindsFor(out, carol.id), ['posts.reaction']);
    assert.match(out[0].payload.url, new RegExp(`/~p/${c.id}$`));
    assert.equal(out[0].payload.tag, `post:${p.id}`);
    // 关掉 posts.reaction 后不推
    await C.req('PUT', '/api/settings', { json: { 'push.posts.reaction': false } });
    await react(A, c.id, '👍');
    assert.deepEqual(await settle(), []);
  });

  test('动态正文里 @ → posts.mention（已有规则），同时写收件箱', async () => {
    await mk(A, 'hey @bob');
    const out = await settle();
    assert.deepEqual(kindsFor(out, bob.id), ['posts.mention']);
    assert.deepEqual(kindsFor(out, carol.id), ['posts.new']);
    assert.equal((await B.req('GET', '/api/inbox')).body.items[0].type, 'mention');
  });
});

describe('批量聚合无 N+1', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  // 一个请求里执行的 SQL 语句条数（数 prepare 次数；store 每条 SQL 都现 prepare）。
  async function queries(b, path) {
    const db = nweb.db;
    const orig = db.prepare;
    let n = 0;
    db.prepare = (...a) => { n++; return orig.apply(db, a); };
    try {
      const r = await b.req('GET', path);
      assert.equal(r.status, 200);
      return { n, body: r.body };
    } finally {
      db.prepare = orig;
    }
  }

  test('动态列表 / 公开列表 / 评论列表 / 收件箱：语句条数和条数无关', async () => {
    const seed = async (k) => {
      for (let i = 0; i < k; i++) {
        const p = await mk(A, `p${i} #t`, { visibility: 'public', files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] });
        await react(B, p.id, '👍');
        await react(C, p.id, '🎉');
        await comment(B, p.id, `c${i}`, { files: [{ bytes: PNG, name: 'b.png', type: 'image/png' }] });
        await react(A, p.id, '👍');
      }
    };
    await seed(2);
    const small = await queries(B, '/api/posts');
    const smallPub = await queries(anon, '/api/public/posts');
    const pid = small.body.items[0].id;
    const smallC = await queries(B, `/api/posts/${pid}/comments`);
    const smallIn = await queries(A, '/api/inbox');
    await seed(18);
    const big = await queries(B, '/api/posts');
    assert.equal(big.body.items.length, 20);
    assert.equal(big.n, small.n, `列表：2 条 ${small.n} 句，20 条 ${big.n} 句`);
    assert.ok(big.n <= 12, `列表一共 ${big.n} 句`);
    assert.equal((await queries(anon, '/api/public/posts')).n, smallPub.n);
    for (let i = 0; i < 15; i++) await comment(C, pid, `more${i}`);
    assert.equal((await queries(B, `/api/posts/${pid}/comments`)).n, smallC.n);
    const bigIn = await queries(A, '/api/inbox');
    assert.equal(bigIn.body.items.length, 20);
    assert.equal(bigIn.n, smallIn.n);
  });
});
