// 第三批 A：上传响应带拍摄位置（A3）、套图 / 照片详情的 path 只给目录（A5，纯函数部分）、推送端到端（A7）、DATABASE 存储（B7 storage 生效）。
// A1（图片代理对访客关闭）在 img-proxy.test.mjs，A2（区名顺序）在 geo-providers.test.mjs，A4（stocking / ETag）在 sets.test.mjs，
// A6（Agent 通道）在 batch3-agent.test.mjs。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeNweb, login, post, SHARP } from './helpers.mjs';
import { family, upload, say, fakeSender, fakeSub, PUSH_CONFIG } from './chat-helpers.mjs';
import { gpsFromExif } from '../../src/exif-gps.mjs';
import { relDir } from '../../src/media/util.mjs';

let nweb;
let fam;
afterEach(() => {
  if (nweb) { nweb.cleanup(); nweb = null; }
  if (fam) { fam.nweb.app.hub.stop(); fam.nweb.cleanup(); fam = null; }
});

const GPS = { IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '34/1 41/1 30/1', GPSLongitudeRef: 'E', GPSLongitude: '135/1 30/1 0/1' } };
const GPS_SW = { IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '33/1 52/1 4/1', GPSLongitudeRef: 'W', GPSLongitude: '70/1 39/1 0/1' } };
const WANT = { lat: 34.691667, lng: 135.5 };
const photo = (fmt, exif) => {
  let s = SHARP({ create: { width: 64, height: 48, channels: 3, background: '#777' } });
  if (exif) s = s.withExif(exif);
  return fmt === 'heif' ? s.heif({ compression: 'av1' }).toBuffer() : s[fmt]().toBuffer();
};

describe('A3 上传响应带照片的拍摄位置（只读，不改文件）', () => {
  test('exif-gps：南纬西经为负；没有 GPS、坏数据、0,0 → null', async () => {
    const m = await SHARP(await photo('jpeg', GPS_SW)).metadata();
    assert.deepEqual(gpsFromExif(m.exif), { lat: -33.867778, lng: -70.65 });
    assert.equal(gpsFromExif((await SHARP(await photo('jpeg', { IFD0: { Copyright: 'x' } })).metadata()).exif), null);
    assert.equal(gpsFromExif(Buffer.from('Exif\0\0garbage-garbage')), null);
    assert.equal(gpsFromExif(null), null);
    const zero = await SHARP(await photo('jpeg', { IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '0/1 0/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '0/1 0/1 0/1' } })).metadata();
    assert.equal(gpsFromExif(zero.exif), null);
  });

  test('动态：POST /api/attachments 与 POST /api/posts 的响应带 gps（JPEG / PNG eXIf / WebP / AVIF / HEIF）；没 GPS 的不带这个键；原文件一字节不改；动态列表里不出现 gps', async () => {
    nweb = makeNweb();
    await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
    const A = await login(nweb, 'alice', 'alice-password-1');
    for (const [fmt, type, name] of [['jpeg', 'image/jpeg', 'a.jpg'], ['png', 'image/png', 'a.png'], ['webp', 'image/webp', 'a.webp'], ['avif', 'image/avif', 'a.avif'], ['heif', 'image/heif', 'a.heif']]) {
      const bytes = await photo(fmt, GPS);
      const form = new FormData();
      form.set('file', new File([bytes], name, { type }));
      const r = await A.req('POST', '/api/attachments', { form });
      assert.equal(r.status, 201, `${fmt} ${JSON.stringify(r.body)}`);
      assert.deepEqual(r.body.attachment.gps, WANT, fmt);
      const back = await A.req('GET', r.body.attachment.url);
      assert.equal(createHash('sha256').update(back.bytes).digest('hex'), createHash('sha256').update(bytes).digest('hex'), `${fmt} 原文件不改`);
    }
    const plain = new FormData();
    plain.set('file', new File([await photo('jpeg')], 'n.jpg', { type: 'image/jpeg' }));
    const r0 = await A.req('POST', '/api/attachments', { form: plain });
    assert.equal(Object.hasOwn(r0.body.attachment, 'gps'), false);
    // 发动态时直接带文件：响应里那张有 gps，没 GPS 的那张没有
    const p = await post(A, '带图', { files: [{ bytes: await photo('jpeg', GPS), name: 'g.jpg', type: 'image/jpeg' }, { bytes: await photo('png'), name: 'n.png', type: 'image/png' }] });
    assert.equal(p.status, 201);
    const withGps = p.body.post.attachments.filter((a) => a.gps);
    assert.deepEqual(withGps.map((a) => a.gps), [WANT]);
    // 之后读（列表、详情）都没有 gps：只在上传响应里给上传者本人
    const list = await A.req('GET', '/api/posts');
    assert.ok(list.body.items.every((x) => x.attachments.every((a) => !('gps' in a))));
    // 不落库：附件表、附表都没有坐标
    const dump = JSON.stringify(nweb.db.prepare('SELECT * FROM attachment').all().map(({ blob, ...r }) => r)) + JSON.stringify(nweb.db.prepare('SELECT * FROM nweb_attachment_meta').all());
    assert.ok(!dump.includes('34.691667') && !dump.includes('135.5,'));
  });

  test('聊天：图片上传的响应带 gps；当文件发的照片也带；没 GPS 的不带', async () => {
    fam = await family();
    const d = (await fam.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: fam.users.bob.id } })).body.conversation;
    const img = await upload(fam.b.alice, d.id, { bytes: await photo('jpeg', GPS), name: 'g.jpg', type: 'image/jpeg', kind: 'image' });
    assert.deepEqual([img.status, img.body.file.gps], [201, WANT]);
    const asFile = await upload(fam.b.alice, d.id, { bytes: await photo('webp', GPS), name: 'g.webp', type: 'image/webp', kind: 'file' });
    assert.deepEqual(asFile.body.file.gps, WANT);
    const none = await upload(fam.b.alice, d.id, { bytes: await photo('png'), name: 'n.png', type: 'image/png', kind: 'image' });
    assert.equal(Object.hasOwn(none.body.file, 'gps'), false);
  });
});

describe('A5 path 只给目录（套图详情、照片详情共用 relDir）', () => {
  test('库根下的文件 → ""；子目录 → 相对目录（/ 分隔，Windows 路径也一样）；不在库里：登录版完整目录、匿名版 null', () => {
    const lib = { locations: ['/mnt/photos', 'D:\\Pics\\'] };
    assert.equal(relDir(lib, '/mnt/photos/IMG_1.JPG'), '');
    assert.equal(relDir(lib, '/mnt/photos/2024/旅行/T0.JPG'), '2024/旅行');
    assert.equal(relDir(lib, 'D:\\Pics\\a\\b\\c.jpg'), 'a/b');
    assert.equal(relDir(lib, '/other/x/y.jpg'), '/other/x');
    assert.equal(relDir(lib, '/other/x/y.jpg', { outside: 'null' }), null);
    assert.equal(relDir(lib, null), null);
  });
});

describe('A7 推送端到端：触发点 → 订阅 + 开关 → 发送函数被调用、地址正确', () => {
  test('评论 → 动态作者收到 posts.comment，地址定位到这条评论；关掉开关就不发；回应评论 → 评论者收到，地址定位到评论；聊天 → 对方收到 chat.member，地址是会话', async () => {
    const sender = fakeSender();
    fam = await family({ push: PUSH_CONFIG, pushSend: sender.send });
    const { b, users } = fam;
    for (const who of [b.alice, b.bob]) assert.ok([200, 201].includes((await who.req('POST', '/api/push/subscribe', { json: fakeSub() })).status));
    const subOf = (uid) => fam.nweb.db.prepare('SELECT endpoint FROM nweb_push_sub WHERE user_id = ?').get(uid).endpoint;
    const settle = async () => { await fam.nweb.app.push.idle(); return sender.calls.splice(0); };
    const p = (await post(b.alice, '一条动态', { visibility: 'workspace' })).body.post;
    await settle();
    // 评论
    const form = new FormData();
    form.set('content', '评论内容');
    const cm = (await b.bob.req('POST', `/api/posts/${p.id}/comments`, { form })).body.comment;
    let out = await settle();
    const toAlice = out.filter((x) => x.endpoint === subOf(users.alice.id));
    assert.equal(toAlice.length, 1);
    assert.equal(toAlice[0].payload.kind, 'posts.comment');
    assert.match(toAlice[0].payload.url, new RegExp(`/~p/${cm.id}$`), '地址定位到这条评论');
    assert.equal(toAlice[0].payload.tag, `post:${p.id}`);
    assert.equal(out.filter((x) => x.endpoint === subOf(users.bob.id)).length, 0, '不推给评论者自己');
    // 开关关掉：不发
    await b.alice.req('PUT', '/api/settings', { json: { 'push.posts.comment': false } });
    const form2 = new FormData();
    form2.set('content', '第二条');
    await b.bob.req('POST', `/api/posts/${p.id}/comments`, { form: form2 });
    assert.equal((await settle()).filter((x) => x.endpoint === subOf(users.alice.id)).length, 0);
    // 回应评论
    await b.alice.req('PUT', `/api/posts/${cm.id}/reactions`, { json: { type: '👍', reacted: true } });
    out = await settle();
    const toBob = out.filter((x) => x.endpoint === subOf(users.bob.id));
    assert.deepEqual(toBob.map((x) => x.payload.kind), ['posts.reaction']);
    assert.match(toBob[0].payload.url, new RegExp(`/~p/${cm.id}$`));
    // 聊天
    const d = (await b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: users.bob.id } })).body.conversation;
    await say(b.alice, d.id, '在吗');
    out = await settle();
    const chat = out.filter((x) => x.endpoint === subOf(users.bob.id));
    assert.deepEqual(chat.map((x) => x.payload.kind), ['chat.member']);
    assert.match(chat[0].payload.url, new RegExp(`/~c/${d.id}$`));
    // 聊天开关关掉：不发
    await b.bob.req('PUT', '/api/settings', { json: { 'push.chat.member': false } });
    await say(b.alice, d.id, '还在吗');
    assert.equal((await settle()).filter((x) => x.endpoint === subOf(users.bob.id)).length, 0);
  });
});

describe('STORAGE.storageType 生效（第三批）', () => {
  test('DATABASE：新附件存进 attachment.blob，不写文件，读和缩略图照常；LOCAL：写文件；S3（没实现）：按 LOCAL 存', async () => {
    nweb = makeNweb();
    const boss = await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
    void boss;
    const M = await login(nweb, 'boss', 'boss-password-1');
    const jpg = await photo('jpeg');
    const up = async () => {
      const form = new FormData();
      form.set('file', new File([jpg], 'x.jpg', { type: 'image/jpeg' }));
      return (await M.req('POST', '/api/attachments', { form })).body.attachment;
    };
    const row = (id) => nweb.db.prepare('SELECT storage_type, reference, length(blob) AS n FROM attachment WHERE uid = ?').get(id);
    assert.equal((await M.req('PUT', '/api/admin/instance/storage', { json: { storageType: 'DATABASE' } })).status, 200);
    const a = await up();
    assert.deepEqual({ ...row(a.id) }, { storage_type: '', reference: '', n: jpg.length });
    const got = await M.req('GET', a.url);
    assert.equal(createHash('sha256').update(got.bytes).digest('hex'), createHash('sha256').update(jpg).digest('hex'));
    assert.equal((await M.req('GET', `${a.url}?thumbnail=true`)).status, 200);
    await M.req('PUT', '/api/admin/instance/storage', { json: { storageType: 'LOCAL' } });
    assert.equal(row((await up()).id).storage_type, 'LOCAL');
    await M.req('PUT', '/api/admin/instance/storage', { json: { storageType: 'S3' } });
    assert.equal(row((await up()).id).storage_type, 'LOCAL', 'S3 还没实现：按 LOCAL 存');
  });
});
