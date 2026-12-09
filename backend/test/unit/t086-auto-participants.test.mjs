import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, PNG } from './helpers.mjs';
import { spawnSync } from 'node:child_process';

async function setup() {
  const n = makeNweb();
  const sora = await n.addUser({ username: 'sora', password: 'sora-password', role: 'admin' });
  const b = await n.addUser({ username: 'bee', password: 'bee-password' });
  const c = await n.addUser({ username: 'cee', password: 'cee-password' });
  const guest = n.addUser ? await n.addUser({ username: 'gst', password: 'gst-password' }) : null;
  n.setUser(guest.id, { role: 'GUEST' });
  const off = await n.addUser({ username: 'off', password: 'off-password' });
  n.setUser(off.id, { rowStatus: 'ARCHIVED' });
  return { n, sora, b, c, guest, off, S: await login(n, 'sora', 'sora-password'), B: await login(n, 'bee', 'bee-password'), C: await login(n, 'cee', 'cee-password') };
}
const post = async (A, text = '一条', extra = {}) => {
  const form = new FormData();
  form.set('content', text);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  const r = await A.req('POST', '/api/posts', { form });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
};
const parts = (p) => p.participants.map((u) => u.id).sort((a, b) => a - b);

test('没配置作者：Sora 发的动态不自动加人，家人改不了', async () => {
  const { n, sora, S, B } = await setup();
  try {
    const p = await post(S);
    assert.deepEqual(p.participants, []);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '改', baseRev: 1 } })).status, 403);
  } finally { n.cleanup(); }
});

test('配置作者后：发布时全体正常家庭成员进名单，家人能改文字、加删照片；访客停用不进；删整条仍拒绝', async () => {
  const { n, sora, b, c, guest, off, S, B, C } = await setup();
  try {
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'Sora' });
    const att = n.store.attachments.create({ creatorId: sora.id, filename: 'a.png', type: 'image/png', bytes: PNG, storageType: 'DATABASE' }).uid;
    const p = await post(S, '原文', { attachmentIds: JSON.stringify([att]) });
    assert.deepEqual(parts(p), [b.id, c.id].sort((x, y) => x - y));
    const e = await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'B 改的', baseRev: 1 } });
    assert.equal(e.status, 200, JSON.stringify(e.body));
    // 加一张、删一张（B 上传的图加入，Sora 原来的图去掉）
    const mine = n.store.attachments.create({ creatorId: b.id, filename: 'b.png', type: 'image/png', bytes: PNG, storageType: 'DATABASE' }).uid;
    const add = await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id: mine }], baseRev: 2 } });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const del = await B.req('DELETE', `/api/posts/${p.id}/media/${att}`, { json: { baseRev: 3 } });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    const cur = (await B.req('GET', `/api/posts/${p.id}`)).body.post;
    assert.equal(cur.content, 'B 改的');
    assert.deepEqual(cur.attachments.map((x) => x.id), [mine]);
    // 冲突：C 用旧 baseRev 改文字
    const conflict = await C.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'C 旧版改', baseRev: 1 } });
    assert.equal(conflict.status, 409);
    // 删整条、改可见范围仍拒绝
    assert.equal((await B.req('DELETE', `/api/posts/${p.id}`)).status, 403);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'private', baseRev: 4 } })).status, 403);
    // 作者能去掉某人
    assert.equal((await S.req('DELETE', `/api/posts/${p.id}/participants/${c.id}`)).status, 200);
    assert.equal((await C.req('PATCH', `/api/posts/${p.id}`, { json: { content: '被移出', baseRev: 4 } })).status, 403);
    // 其他人发的不受影响
    const q = await post(B);
    assert.deepEqual(q.participants, []);
  } finally { n.cleanup(); }
});

test('草稿不自动加人，发布时才加', async () => {
  const { n, b, S, B } = await setup();
  try {
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const d = await post(S, '草稿', { visibility: 'private', draft: 'true' });
    assert.deepEqual(d.participants, []);
    assert.equal((await B.req('GET', `/api/posts/${d.id}`)).status, 404);
    const pub = await S.req('PATCH', `/api/posts/${d.id}`, { json: { draft: false, visibility: 'workspace', baseRev: 1 } });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.ok(parts(pub.body.post).includes(b.id));
  } finally { n.cleanup(); }
});

test('迁移补旧动态：只加不删、跑两遍一致；新加入的家人自动进名单；访客不进', async () => {
  const { n, sora, b, c, guest, S } = await setup();
  try {
    const p1 = await post(S, '旧 1');
    const p2 = await post(S, '旧 2');
    assert.deepEqual(p1.participants, []);
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const store = n.store;
    const first = store.coedit.syncAuto();
    const snap = () => [p1, p2].map((p) => store.coedit.config(p.id).participants.slice().sort((x, y) => x - y));
    const a = snap();
    assert.equal(first, 2);
    assert.deepEqual(a[0], [b.id, c.id].sort((x, y) => x - y));
    assert.equal(store.coedit.syncAuto(), 0);
    assert.deepEqual(snap(), a);
    // 新成员：管理员接口建号
    const adm = await login(n, 'sora', 'sora-password');
    const mk = await adm.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'newbie', password: 'newbie-password', displayName: 'N' } });
    assert.equal(mk.status, 201, JSON.stringify(mk.body));
    const nid = mk.body.user.id;
    assert.ok(store.coedit.config(p1.id).participants.includes(nid));
    // 访客不会被加入
    assert.ok(!store.coedit.config(p1.id).participants.includes(guest.id));
    // 作者去掉 B 后，B 不会因改显示名被加回
    await S.req('DELETE', `/api/posts/${p1.id}/participants/${b.id}`);
    await adm.req('PATCH', `/api/admin/users/${b.id}`, { json: { displayName: 'Bee2' } });
    assert.ok(!store.coedit.config(p1.id).participants.includes(b.id));
  } finally { n.cleanup(); }
});

// ---- 返工（审查 t_655248e3）----
test('私密动态不外泄：作者发 private 不自动加人，家人 404；草稿转发布若仍是 private 也不加；手动加的参与者照旧能看', async () => {
  const { n, b, c, S, B, C } = await setup();
  try {
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const p = await post(S, '私密', { visibility: 'private' });
    assert.deepEqual(p.participants, []);
    assert.equal((await B.req('GET', `/api/posts/${p.id}`)).status, 404);
    // 草稿 → 发布但仍 private：不加
    const d = await post(S, '草稿', { visibility: 'private', draft: 'true' });
    const pub = await S.req('PATCH', `/api/posts/${d.id}`, { json: { draft: false, baseRev: 1 } });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.deepEqual(parts(pub.body.post), []);
    assert.equal((await B.req('GET', `/api/posts/${d.id}`)).status, 404);
    // 作者手动加的参与者行为不变
    assert.equal((await S.req('POST', `/api/posts/${p.id}/participants`, { json: { userId: c.id } })).status, 200);
    assert.equal((await C.req('GET', `/api/posts/${p.id}`)).status, 200);
    assert.equal((await B.req('GET', `/api/posts/${p.id}`)).status, 404);
  } finally { n.cleanup(); }
});

test('私密动态：新家人加入、迁移补旧动态都跳过 private', async () => {
  const { n, S } = await setup();
  try {
    const pri = await post(S, '旧私密', { visibility: 'private' });
    const pubp = await post(S, '旧公开');
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    assert.equal(n.store.coedit.syncAuto(), 1);
    assert.deepEqual(n.store.coedit.config(pri.id).participants, []);
    const adm = await login(n, 'sora', 'sora-password');
    const mk = await adm.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'newbie', password: 'newbie-password', displayName: 'N' } });
    assert.equal(mk.status, 201);
    assert.deepEqual(n.store.coedit.config(pri.id).participants, []);
    assert.ok(n.store.coedit.config(pubp.id).participants.includes(mk.body.user.id));
  } finally { n.cleanup(); }
});

test('隔离账号不进名单（发布时、迁移时）', async () => {
  const { n, b, c, S } = await setup();
  try {
    n.store.users.setIsolated(c.id, true);
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const p = await post(S, '一条');
    assert.ok(!parts(p).includes(c.id), JSON.stringify(parts(p)));
    assert.ok(parts(p).includes(b.id));
    const old = await post(S, '另一条');
    n.store.coedit.setParticipants(old.id, []);
    n.store.coedit.syncAuto();
    assert.ok(!n.store.coedit.config(old.id).participants.includes(c.id));
  } finally { n.cleanup(); }
});

test('改角色（成员↔管理员）不把作者手动去掉的人加回；停用恢复仍会补这一人', async () => {
  const { n, b, off, S } = await setup();
  try {
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const p = await post(S, '一条');
    await S.req('DELETE', `/api/posts/${p.id}/participants/${b.id}`);
    const adm = await login(n, 'sora', 'sora-password');
    assert.equal((await adm.req('PATCH', `/api/admin/users/${b.id}`, { json: { role: 'admin' } })).status, 200);
    assert.equal((await adm.req('PATCH', `/api/admin/users/${b.id}`, { json: { role: 'user' } })).status, 200);
    assert.ok(!n.store.coedit.config(p.id).participants.includes(b.id));
    assert.equal((await adm.req('PATCH', `/api/admin/users/${off.id}`, { json: { disabled: false } })).status, 200);
    assert.ok(n.store.coedit.config(p.id).participants.includes(off.id));
  } finally { n.cleanup(); }
});

test('迁移脚本：默认预演不写；--apply 写并记标记；再跑提示已迁移不改；手动去掉的人不会加回；--force 才重来；私密跳过', async () => {
  const { n, sora, b, c, S } = await setup();
  try {
    const p1 = await post(S, '旧 1');
    const pri = await post(S, '旧私密', { visibility: 'private' });
    n.store.nwebInstance.put({ autoParticipantsAuthor: 'sora' });
    const run = (...args) => spawnSync(process.execPath, ['--no-warnings', 'scripts/sync-auto-participants.mjs', '--db', n.config.dbPath, ...args], { encoding: 'utf8' });
    const cfg = (uid) => n.store.coedit.config(uid).participants;
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /预演/);
    assert.match(dry.stdout, /1 条/);
    assert.deepEqual(cfg(p1.id), []);
    assert.equal(n.store.instanceSettings.get('migration.autoParticipants'), null);
    const ap = run('--apply');
    assert.equal(ap.status, 0, ap.stderr);
    assert.deepEqual(cfg(p1.id).sort((x, y) => x - y), [b.id, c.id].sort((x, y) => x - y));
    assert.deepEqual(cfg(pri.id), []);
    const mark = n.store.instanceSettings.get('migration.autoParticipants').value;
    assert.equal(mark.authorId, sora.id);
    assert.ok(mark.at);
    await S.req('DELETE', `/api/posts/${p1.id}/participants/${b.id}`);
    const again = run('--apply');
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /已迁移/);
    assert.ok(!cfg(p1.id).includes(b.id));
    const forced = run('--apply', '--force');
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(cfg(p1.id).includes(b.id));
  } finally { n.cleanup(); }
});
