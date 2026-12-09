// Memos 0.26.2 自身的 14 条权限 / 行为问题（02 规格 §4.1）：每条一个反例，证明 NWeb 没有把它带过来。
// 另外：整条流程下密码、会话 ID、密码哈希不出现在日志和响应正文里。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeNweb, browser, login, post, PNG, leaves } from './helpers.mjs';

let nweb, alice, bob, admin, A, B, M;
const PW = { alice: 'alice-password-1', bob: 'bob-password-1', admin: 'admin-password-1' };
beforeEach(async () => {
  nweb = makeNweb();
  alice = await nweb.addUser({ username: 'alice', password: PW.alice });
  bob = await nweb.addUser({ username: 'bob', password: PW.bob });
  admin = await nweb.addUser({ username: 'admin', password: PW.admin, role: 'admin' });
  A = await login(nweb, 'alice', PW.alice);
  B = await login(nweb, 'bob', PW.bob);
  M = await login(nweb, 'admin', PW.admin);
});
afterEach(() => nweb.cleanup());

const upload = async (b) => {
  const form = new FormData();
  form.set('file', new File([PNG], 'p.png', { type: 'image/png' }));
  return (await b.req('POST', '/api/attachments', { form })).body.attachment;
};

test('§4.1-1 不能把别人的附件挂到自己的动态上；改附件列表时没列出的旧附件只解绑、不删文件', async () => {
  const bobs = await upload(B);
  const r = await post(A, 'steal', { attachmentIds: [bobs.id] });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'bad_attachments');
  const mine = (await post(A, 'mine', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] })).body.post;
  assert.equal((await A.req('PATCH', `/api/posts/${mine.id}`, { json: { attachmentIds: [bobs.id] } })).status, 400);
  // 已经挂在别的动态上的（哪怕是自己的）也不能挂
  const p2 = (await post(A, 'p2')).body.post;
  assert.equal((await A.req('PATCH', `/api/posts/${p2.id}`, { json: { attachmentIds: [mine.attachments[0].id] } })).status, 400);
  assert.equal(nweb.db.prepare('SELECT memo_id FROM attachment WHERE uid = ?').get(bobs.id).memo_id, null);
  // 去掉附件：只解绑
  const ref = nweb.db.prepare('SELECT reference FROM attachment WHERE uid = ?').get(mine.attachments[0].id).reference;
  assert.equal((await A.req('PATCH', `/api/posts/${mine.id}`, { json: { attachmentIds: [] } })).status, 200);
  assert.ok(nweb.db.prepare('SELECT 1 FROM attachment WHERE uid = ?').get(mine.attachments[0].id));
  assert.ok(existsSync(join(nweb.dataDir, ref)));
});

test('§4.1-2 普通用户不能停用自己（没有这种接口，管理员接口 403）；改密码必须验旧密码', async () => {
  assert.equal((await B.req('PATCH', `/api/admin/users/${bob.id}`, { json: { disabled: true } })).status, 403);
  assert.equal((await M.req('PATCH', `/api/admin/users/${admin.id}`, { json: { disabled: true } })).body.error.code, 'cannot_disable_self');
  assert.equal((await B.req('POST', '/api/auth/password', { json: { newPassword: 'bob-new-pass-1' } })).status, 400);
  assert.equal((await B.req('POST', '/api/auth/password', { json: { oldPassword: 'guess-guess', newPassword: 'bob-new-pass-1' } })).body.error.code, 'wrong_password');
  await login(nweb, 'bob', PW.bob);
});

test('§4.1-3 没有列出全站 activity 的接口；评论会写 activity / inbox，但只有收件人自己在收件箱里看得到', async () => {
  const p = (await post(A, 'x')).body.post;
  const form = new FormData();
  form.set('content', 'bob-comment-marker');
  assert.equal((await B.req('POST', `/api/posts/${p.id}/comments`, { form })).status, 201);
  assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM activity WHERE type = 'MEMO_COMMENT'`).get().n, 1);
  const M2 = await login(nweb, 'admin', PW.admin);
  for (const b of [B, M2]) {
    for (const path of ['/api/activities', '/api/v1/activities', '/api/posts/activities', '/api/inbox/activities', '/api/admin/activities', '/api/comments']) {
      const r = await b.req('GET', path);
      assert.ok([400, 403, 404].includes(r.status), path);
      assert.ok(!JSON.stringify(r.body).includes('bob-comment-marker'), path);
    }
    assert.deepEqual((await b.req('GET', '/api/inbox')).body.items, []); // bob（评论者）和管理员的收件箱里都没有
  }
  assert.equal((await A.req('GET', '/api/inbox')).body.items[0].snippet, 'bob-comment-marker');
  const id = (await A.req('GET', '/api/inbox')).body.items[0].id;
  assert.equal((await B.req('PUT', `/api/inbox/${id}`, { json: { read: true } })).status, 404);
  assert.equal((await M2.req('DELETE', `/api/inbox/${id}`)).status, 404);
});

test('§4.1-4 reaction：按实例表情列表校验；同一人重复点同一个表情幂等（不 500、不重复插行）；不能替别人点或取消；心形是私人收藏，和 reaction 无关', async () => {
  const p = (await post(A, 'x')).body.post;
  assert.equal((await B.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '💩', reacted: true } })).body.error.code, 'bad_reaction');
  for (let i = 0; i < 3; i++) assert.equal((await B.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: true } })).status, 200);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM reaction').get().n, 1);
  // 请求体里塞别人的 ID 没用（多余字段直接 400）；取消只删自己的行
  assert.equal((await A.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: false, creatorId: bob.id } })).status, 400);
  await A.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: false } });
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM reaction WHERE creator_id = ?').get(bob.id).n, 1);
  // 0.26.2 的 POST /reactions 和按 reaction ID 删除的接口不存在
  assert.equal((await B.req('POST', `/api/posts/${p.id}/reactions`, { json: { reactionType: '👍' } })).status, 404);
  assert.equal((await M.req('DELETE', `/api/posts/${p.id}/reactions/1`)).status, 404);
  for (let i = 0; i < 3; i++) assert.equal((await B.req('PUT', `/api/posts/${p.id}/fav`, { json: { fav: true } })).status, 200);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_post_fav').get().n, 1);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM reaction').get().n, 1);
});

test('§4.1-5 没有公开的建用户 / 注册接口：引导只在空库能用；非管理员看不到用户列表', async () => {
  const anon = browser(nweb);
  assert.equal((await anon.req('POST', '/api/setup', { json: { username: 'evil', displayName: 'E', password: 'evil-pass-1' } })).body.error.code, 'setup_done');
  assert.equal((await anon.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'evil', displayName: 'E', password: 'evil-pass-1' } })).status, 401);
  for (const p of ['/api/users', '/api/auth/signup', '/api/v1/users']) assert.equal((await anon.req('POST', p, { json: { username: 'evil' } })).status, 404, p);
  assert.equal((await B.req('GET', '/api/admin/users')).status, 403);
  assert.equal(nweb.store.users.count(), 3);
});

test('§4.1-6 目标动态不存在时一律 404，不会 500', async () => {
  for (const [m, p, json] of [['GET', '/api/posts/doesnotexist'], ['PATCH', '/api/posts/doesnotexist', { content: 'x' }], ['DELETE', '/api/posts/doesnotexist'],
    ['PUT', '/api/posts/doesnotexist/pin', { pinned: true }], ['PUT', '/api/posts/doesnotexist/archive', { archived: true }],
    ['PUT', '/api/posts/doesnotexist/fav', { fav: true }], ['GET', '/api/posts/att/doesnotexist'], ['GET', '/api/public/posts/doesnotexist'],
    ['GET', '/api/attachments/doesnotexist'], ['GET', '/api/posts/doesnotexist/comments'], ['POST', '/api/posts/doesnotexist/comments'],
    ['GET', '/api/posts/doesnotexist/reactions'], ['PUT', '/api/posts/doesnotexist/reactions', { type: '👍', reacted: true }],
    ['PATCH', '/api/posts/doesnotexist/comments/doesnotexist2', { content: 'x' }], ['DELETE', '/api/posts/doesnotexist/comments/doesnotexist2'],
    ['GET', '/api/public/posts/doesnotexist/comments'], ['GET', '/api/public/posts/doesnotexist/reactions'], ['PUT', '/api/inbox/99999', { read: true }],
    ['DELETE', '/api/inbox/99999']]) {
    assert.equal((await A.req(m, p, json ? { json } : {})).status, 404, `${m} ${p}`);
  }
  // 附件挂着的动态行被外部删掉了（孤儿 memo_id）：也是 404
  const p = (await post(A, 'x', { visibility: 'public', files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] })).body.post;
  nweb.db.prepare('DELETE FROM memo WHERE uid = ?').run(p.id);
  assert.equal((await B.req('GET', p.attachments[0].url)).status, 404);
  assert.equal((await A.req('GET', p.attachments[0].url)).status, 404);
});

test('§4.1-7 别人归档的动态：拿到链接也看不到，归档页也不列', async () => {
  const p = (await post(A, 'archived', { visibility: 'public', files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] })).body.post;
  await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
  assert.equal((await B.req('GET', `/api/posts/${p.id}`)).status, 404);
  assert.equal((await B.req('GET', p.attachments[0].url)).status, 404);
  assert.equal((await browser(nweb).req('GET', `/api/public/posts/${p.id}`)).status, 404);
  assert.deepEqual((await B.req('GET', '/api/posts?tab=archived')).body.items, []);
  assert.equal((await A.req('GET', '/api/posts?tab=archived')).body.items.length, 1);
  // 第二批：别人归档的动态，评论、reaction 也拿不到、做不了；作者自己也不能再评论 / 回应
  assert.equal((await B.req('GET', `/api/posts/${p.id}/comments`)).status, 404);
  assert.equal((await B.req('GET', `/api/posts/${p.id}/reactions`)).status, 404);
  assert.equal((await B.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: true } })).status, 404);
  assert.equal((await A.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: true } })).body.error.code, 'post_archived');
  assert.equal((await browser(nweb).req('GET', `/api/public/posts/${p.id}/comments`)).status, 404);
  assert.equal((await browser(nweb).req('GET', `/api/public/att/${p.attachments[0].id}?thumbnail=true`)).status, 404);
});

test('§4.1-8 停用用户后，他手上已有的会话立即失效（不是等令牌过期）', async () => {
  assert.equal((await B.req('GET', '/api/posts')).status, 200);
  await M.req('PATCH', `/api/admin/users/${bob.id}`, { json: { disabled: true } });
  assert.equal((await B.req('GET', '/api/posts')).status, 401);
  // 就算有人直接改库停用（绕过接口），下一次请求也会被挡
  nweb.setUser(alice.id, { rowStatus: 'ARCHIVED' });
  assert.equal((await A.req('GET', '/api/auth/me')).status, 401);
});

test('§4.1-9 附件 payload 里不存任何存储凭据；响应里不暴露存储路径、存储方式', async () => {
  const p = (await post(A, 'x', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] })).body.post;
  const row = nweb.db.prepare('SELECT payload, reference FROM attachment').get();
  assert.equal(row.payload, '{}');
  const text = nweb.transcript.join('\n');
  assert.ok(!text.includes(row.reference));
  // 逐个查键和字符串值，不在整段 JSON 上搜短子串（id、uid 是随机串，里面碰巧会出现「s3」之类）。
  const { keys, strings: values } = leaves(p);
  const att = p.attachments[0];
  assert.deepEqual(Object.keys(att).sort(), ['addedBy', 'filename', 'height', 'id', 'size', 'thumbnailUrl', 'type', 'url', 'width']);
  assert.deepEqual(keys.filter((k) => /^(storage_?type|reference|s3|s3_?object|external_?link|path|payload)$/i.test(k)), []);
  assert.ok(!values.some((v) => v.includes(row.reference) || v.includes(nweb.config.dataDir) || /^(LOCAL|S3|DATABASE|EXTERNAL)$/.test(v)));
  assert.equal(att.url, `/api/posts/att/${att.id}`);
});

test('§4.1-10 正文上限按字节算、报错写明是字节；管理员可以设得比 8192 小', async () => {
  const r = await post(A, '字'.repeat(2731));
  assert.equal(r.body.error.code, 'content_too_long');
  assert.match(r.body.error.message, /字节/);
  nweb.store.instance.put('MEMO_RELATED', { contentLengthLimit: 100 });
  assert.equal((await post(A, 'a'.repeat(101))).status, 400);
  assert.equal((await post(A, 'a'.repeat(100))).status, 201);
});

test('§4.1-11 实例设置里的 additionalScript / additionalStyle 不会被注入任何页面或响应', async () => {
  nweb.store.instance.put('GENERAL', { disallowUserRegistration: true, additionalScript: 'alert("xss-marker")', additionalStyle: 'body{x-marker:1}' });
  for (const p of ['/', '/api/config', '/api/public/posts']) {
    const res = await nweb.app.request(p);
    const text = await res.text();
    assert.ok(!text.includes('xss-marker') && !text.includes('x-marker'), p);
  }
});

test('§4.1-12 改正文时 updated_ts 会更新', async () => {
  const p = (await post(A, 'v1')).body.post;
  nweb.db.prepare('UPDATE memo SET updated_ts = 1 WHERE uid = ?').run(p.id);
  const r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'v2' } });
  assert.ok(nweb.db.prepare('SELECT updated_ts FROM memo WHERE uid = ?').get(p.id).updated_ts > 1);
  assert.notEqual(r.body.post.updatedAt, new Date(1000).toISOString());
});

test('§4.1-13 没有删除用户的接口（只能停用），不会留下孤儿数据', async () => {
  await post(B, 'bob post');
  assert.equal((await M.req('DELETE', `/api/admin/users/${bob.id}`)).status, 404);
  assert.ok(nweb.store.users.getById(bob.id));
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo WHERE creator_id = ?').get(bob.id).n, 1);
});

test('§4.1-14 用户名查重不区分大小写（Tom 和 tom 不能并存）', async () => {
  for (const name of ['Bob', 'BOB', 'bOb']) {
    assert.equal((await M.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: name, displayName: 'x', password: 'xx-pass-123' } })).body.error.code, 'username_taken', name);
  }
  assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM user WHERE lower(username) = 'bob'`).get().n, 1);
});

test('整条流程：密码、会话 ID、密码哈希不出现在访问日志和响应正文里；日志只有规定字段', async () => {
  const n = makeNweb();
  try {
    const anon = browser(n);
    const setupPw = 'setup-admin-pw-77';
    await anon.req('POST', '/api/setup', { json: { username: 'root', displayName: 'Root', password: setupPw } });
    await browser(n).req('POST', '/api/auth/signin', { json: { username: 'root', password: 'wrong-pw-xyz-1' } });
    await anon.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'u1', displayName: 'U1', password: 'u1-password-1' } });
    await anon.req('POST', '/api/admin/users/2/password', { json: { password: 'u1-password-2' } });
    const u = await login(n, 'u1', 'u1-password-2');
    await u.req('POST', '/api/auth/password', { json: { oldPassword: 'u1-password-2', newPassword: 'u1-password-3' } });
    const p = (await post(u, 'hi', { files: [{ bytes: PNG, name: 'a.png', type: 'image/png' }] })).body.post;
    await u.req('GET', p.attachments[0].url);
    await u.req('GET', '/api/auth/me');
    await anon.req('GET', '/api/admin/users');
    await u.req('POST', '/api/auth/signout');
    const bodies = n.transcript.map((t) => t.slice(t.indexOf('\n') + 1)).join('\n');
    const logs = n.logs.join('\n');
    for (const s of [setupPw, 'wrong-pw-xyz-1', 'u1-password-1', 'u1-password-2', 'u1-password-3', ...n.secrets]) {
      assert.ok(!logs.includes(s), '日志里出现了秘密');
      assert.ok(!bodies.includes(s), '响应正文里出现了秘密');
    }
    assert.ok(n.secrets.size >= 2);
    assert.ok(!bodies.includes('$2a$'));
    for (const line of n.logs) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['method', 'ms', 'path', 'status', 'time', 'userId']);
  } finally { n.cleanup(); }
});
