// T-369：设为头像的附件，同实例家人可读缩略图；没设为头像的、换掉后的旧图、原图都照旧只有上传者。
// 不可见一律回 404（files.mjs「没有和看不到都回 404」），任务书里的「403」指的就是这个拒绝。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, SHARP } from './helpers.mjs';

test('头像图：B 读 A 的头像缩略图 200；未设为头像的 404；换掉头像后旧图 404；原图 404', async () => {
  const nweb = makeNweb();
  try {
    const alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
    await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
    const A = await login(nweb, 'alice', 'alice-password-1');
    const B = await login(nweb, 'bob', 'bob-password-1');
    const png = () => SHARP({ create: { width: 700, height: 700, channels: 3, background: { r: 10, g: 120, b: 200 } } }).png().toBuffer();
    const mk = async (name) => nweb.store.attachments.create({ creatorId: alice.id, filename: name, type: 'image/png', bytes: new Uint8Array(await png()) });
    const old = await mk('old.png'), fresh = await mk('new.png'), other = await mk('other.png');
    const url = (a, thumb = true) => `/api/posts/att/${a.uid}${thumb ? '?thumbnail=true' : ''}`;
    const status = async (b, a, thumb) => (await b.req('GET', url(a, thumb))).status;
    const setAvatar = (a) => A.req('PATCH', '/api/people-graph/profile/me', { json: { avatar: a ? { imageId: a.uid } : null } });

    assert.equal(await status(B, old, true), 404); // 还没设头像
    let r = await setAvatar(old); assert.equal(r.status, 200, JSON.stringify(r.body));
    const t = await B.req('GET', url(old)); assert.equal(t.status, 200); assert.match(t.headers.get('content-type'), /image\//);
    assert.equal(await status(B, old, false), 404);   // 原图不开
    assert.equal(await status(B, other, true), 404);  // 别的附件不变
    assert.equal(await status(A, other, true), 200);  // 上传者本人照旧
    assert.equal(await status(browser(nweb), old, true), 401); // 未登录照旧

    r = await setAvatar(fresh); assert.equal(r.status, 200);
    assert.equal(await status(B, fresh, true), 200);
    assert.equal(await status(B, old, true), 404);    // 换掉后旧图读回拒绝
  } finally { nweb.cleanup(); }
});
