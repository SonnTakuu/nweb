// 第二批：实例设置 MEMO_RELATED（管理员读写）：校验、存储编码（protojson，照 0.26.2）、即时生效；/api/config 的 posts；用户设置新增项。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, post } from './helpers.mjs';
import { decodeProto } from '../../src/store/codec.mjs';

let nweb, A, M, anon;
beforeEach(async () => {
  nweb = makeNweb();
  await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'admin', password: 'admin-password-1', role: 'admin' });
  A = await login(nweb, 'alice', 'alice-password-1');
  M = await login(nweb, 'admin', 'admin-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());

const DEFAULT = ['👍', '👎', '❤️', '🎉', '😄', '😕', '😢', '😡'];
const stored = () => nweb.db.prepare(`SELECT value FROM system_setting WHERE name = 'MEMO_RELATED'`).get().value;

test('读：只有管理员；补了默认值；带 defaults', async () => {
  assert.equal((await anon.req('GET', '/api/admin/instance/memo')).status, 401);
  assert.equal((await A.req('GET', '/api/admin/instance/memo')).status, 403);
  assert.equal((await A.req('PUT', '/api/admin/instance/memo', { json: { reactions: ['x'] } })).status, 403);
  const r = await M.req('GET', '/api/admin/instance/memo');
  // 第二批的形状（memo、defaults 的两项）保留；第三批起多了 group / values / secrets，defaults 是全部五项（超集）
  const memo = { disallowPublicVisibility: false, displayWithUpdateTime: false, contentLengthLimit: 8192, enableDoubleClickEdit: false, reactions: DEFAULT };
  assert.deepEqual(r.body, { group: 'memo', memo, values: memo, secrets: {}, defaults: memo });
  assert.equal(r.body.defaults.contentLengthLimit, 8192);
  assert.deepEqual(r.body.defaults.reactions, DEFAULT);
});

test('校验严格：不认识的键、类型不对、越界、重复、空白一律 400 bad_setting，整体不改', async () => {
  const before = stored();
  const bad = [
    {}, [], null, { nope: true }, { disallowPublicVisibility: 'yes' }, { displayWithUpdateTime: 1 }, { enableDoubleClickEdit: null },
    { contentLengthLimit: 0 }, { contentLengthLimit: 1.5 }, { contentLengthLimit: '8192' }, { contentLengthLimit: 1024 * 1024 + 1 },
    { reactions: '👍' }, { reactions: ['👍', '👍'] }, { reactions: [' 👍'] }, { reactions: [''] }, { reactions: ['a b'] }, { reactions: [1] },
    { reactions: ['x'.repeat(33)] }, { reactions: Array.from({ length: 51 }, (_, i) => `e${i}`) }, { reactions: ['\u0007'] },
    { reactions: ['👍'], contentLengthLimit: -1 },
  ];
  for (const body of bad) {
    const r = await M.req('PUT', '/api/admin/instance/memo', { json: body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(['bad_setting', 'bad_request'].includes(r.body.error.code), JSON.stringify(body));
  }
  assert.equal(stored(), before);
});

test('写：只改给出的键；按 protojson 存（int32 是数字、零值省略）；空 reactions = 恢复默认；改动即时生效（发 / 改动态、/api/config）', async () => {
  let r = await M.req('PUT', '/api/admin/instance/memo', { json: { reactions: ['🔥', '👀'], contentLengthLimit: 20 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.memo.reactions, ['🔥', '👀']);
  assert.equal(stored(), '{"contentLengthLimit":20,"reactions":["🔥","👀"]}');
  const cfg = (await anon.req('GET', '/api/config')).body.posts;
  assert.deepEqual(cfg, { reactions: ['🔥', '👀'], allowComments: true, allowReactions: true, contentLengthLimit: 20, disallowPublicVisibility: false, enableDoubleClickEdit: false, imgProxy: true });
  // 正文上限即时生效（按 UTF-8 字节）
  assert.equal((await post(A, 'x'.repeat(21))).body.error.code, 'content_too_long');
  const ok = await post(A, 'x'.repeat(20));
  assert.equal(ok.status, 201);
  assert.equal((await A.req('PATCH', `/api/posts/${ok.body.post.id}`, { json: { content: '一二三四五六七' } })).body.error.code, 'content_too_long');
  // 禁止公开
  r = await M.req('PUT', '/api/admin/instance/memo', { json: { disallowPublicVisibility: true, enableDoubleClickEdit: true } });
  assert.equal(r.body.memo.contentLengthLimit, 20); // 没给的键保留
  assert.equal((await post(A, 'p', { visibility: 'public' })).body.error.code, 'public_disallowed');
  assert.equal((await A.req('PATCH', `/api/posts/${ok.body.post.id}`, { json: { visibility: 'public' } })).body.error.code, 'public_disallowed');
  assert.equal((await anon.req('GET', '/api/config')).body.posts.disallowPublicVisibility, true);
  const dec = decodeProto('InstanceMemoRelatedSetting', stored());
  assert.deepEqual([dec.disallowPublicVisibility, dec.enableDoubleClickEdit, dec.contentLengthLimit], [true, true, 20]);
  // 关掉 = 零值省略
  await M.req('PUT', '/api/admin/instance/memo', { json: { disallowPublicVisibility: false, enableDoubleClickEdit: false, reactions: [] } });
  assert.equal(stored(), '{"contentLengthLimit":20}');
  assert.deepEqual((await M.req('GET', '/api/admin/instance/memo')).body.memo.reactions, DEFAULT);
  assert.deepEqual((await anon.req('GET', '/api/config')).body.posts.reactions, DEFAULT);
  // 按修改时间显示：即时影响排序和 displayTime
  const p1 = (await post(A, 'one')).body.post;
  const p2 = (await post(A, 'two')).body.post;
  nweb.db.prepare('UPDATE memo SET created_ts = 100, updated_ts = 900 WHERE uid = ?').run(p1.id);
  nweb.db.prepare('UPDATE memo SET created_ts = 200, updated_ts = 300 WHERE uid = ?').run(p2.id);
  await M.req('PUT', '/api/admin/instance/memo', { json: { displayWithUpdateTime: true } });
  const items = (await A.req('GET', '/api/posts')).body.items.filter((x) => [p1.id, p2.id].includes(x.id));
  assert.deepEqual(items.map((x) => x.id), [p1.id, p2.id]);
});

test('用户设置新增 post_layout / post_sort（0.26.2 存在浏览器本地，NWeb 放进用户设置）', async () => {
  const s = (await A.req('GET', '/api/settings')).body.settings;
  assert.equal(s.post_layout, 'list');
  assert.equal(s.post_sort, 'desc');
  assert.equal((await A.req('PUT', '/api/settings', { json: { post_layout: 'masonry', post_sort: 'asc' } })).status, 200);
  assert.equal((await A.req('PUT', '/api/settings', { json: { post_layout: 'grid' } })).body.error.code, 'bad_setting');
  assert.equal((await A.req('PUT', '/api/settings', { json: { post_sort: 'up' } })).body.error.code, 'bad_setting');
  const after = (await A.req('GET', '/api/settings')).body.settings;
  assert.deepEqual([after.post_layout, after.post_sort], ['masonry', 'asc']);
});
