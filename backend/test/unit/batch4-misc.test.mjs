// 第四批：第三批遗留（F09 自定义显示时间、F25 外链附件、附件改名、S3 密钥加密存）与其他小项（保留路径名、版本）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, post, PNG } from './helpers.mjs';
import { parseSlugs, ConfigError, parseCorsOrigins } from '../../src/config.mjs';
import { open as openSecret } from '../../src/secret-box.mjs';
import { S3_SECRET_AAD } from '../../src/instance-schema.mjs';
import { VERSION } from '../../src/server.mjs';
import { readFileSync } from 'node:fs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; // 跟 package.json 走，发版改号不再改测试

const PW = 'alice-password-1';
let nweb, alice, A, B, M;
beforeEach(async () => {
  nweb = makeNweb();
  alice = await nweb.addUser({ username: 'alice', password: PW });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', PW);
  B = await login(nweb, 'bob', 'bob-password-1');
  M = await login(nweb, 'boss', 'boss-password-1');
});
afterEach(() => nweb.cleanup());

describe('F09 自定义显示时间', () => {
  test('发的时候指定（ISO 或 Unix 秒）：写进 created_ts（displayWithUpdateTime 关）或 updated_ts（开）；改的时候也行；只有作者；范围校验', async () => {
    const form = new FormData();
    form.set('content', '去年的照片');
    form.set('displayTime', '2025-05-01T09:30:00+09:00');
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    assert.equal(p.displayTime, '2025-05-01T00:30:00.000Z');
    assert.equal(p.createdAt, '2025-05-01T00:30:00.000Z');
    assert.notEqual(p.updatedAt, p.createdAt);
    // 列表按显示时间排：比现在发的那条靠后
    await post(A, '今天的');
    const list = (await A.req('GET', '/api/posts')).body.items.map((x) => x.content);
    assert.deepEqual(list, ['今天的', '去年的照片']);
    // 改显示时间：不动 updated_ts
    const before = p.updatedAt;
    let r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { displayTime: 1700000000 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.post.displayTime, new Date(1700000000 * 1000).toISOString());
    assert.equal(r.body.post.updatedAt, before);
    // 别人不能改（PATCH 只给作者）
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { displayTime: 1600000000 } })).status, 403);
    assert.equal((await M.req('PATCH', `/api/posts/${p.id}`, { json: { displayTime: 1600000000 } })).status, 403, '管理员也不行');
    // 范围：负数、明天之后、乱写 → 400
    for (const v of [-1, Math.floor(Date.now() / 1000) + 3 * 86400, 'yesterday', '', 1.5]) {
      const x = await A.req('PATCH', `/api/posts/${p.id}`, { json: { displayTime: v } });
      assert.equal(x.body.error?.code, 'bad_display_time', String(v));
    }
    // displayWithUpdateTime 打开：显示时间写进 updated_ts
    await M.req('PUT', '/api/admin/instance/memo', { json: { displayWithUpdateTime: true } });
    const f2 = new FormData();
    f2.set('content', 'u');
    f2.set('displayTime', '1600000000');
    const q = (await A.req('POST', '/api/posts', { form: f2 })).body.post;
    assert.equal(q.updatedAt, new Date(1600000000 * 1000).toISOString());
    assert.equal(q.displayTime, q.updatedAt);
    assert.notEqual(q.createdAt, q.updatedAt);
    r = await A.req('PATCH', `/api/posts/${q.id}`, { json: { content: 'u2', displayTime: 1650000000 } });
    assert.equal(r.body.post.updatedAt, new Date(1650000000 * 1000).toISOString(), '同时改正文时以指定的显示时间为准');
  });
});

describe('F25 外链附件', () => {
  test('JSON {externalUrl} 建外链附件（不出网）；只收公网 https；登录看图片经图片代理、匿名只给链接；附件内容接口 404', async () => {
    const r = await A.req('POST', '/api/attachments', { json: { externalUrl: 'https://img.example.com/photos/%E5%A4%A7.jpg?w=800' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const att = r.body.attachment;
    assert.deepEqual([att.type, att.filename, att.size, att.thumbnailUrl], ['image/jpeg', '大.jpg', 0, null]);
    assert.deepEqual(att.external, { url: 'https://img.example.com/photos/%E5%A4%A7.jpg?w=800' });
    assert.equal(att.url, `/api/posts/img?u=${encodeURIComponent('https://img.example.com/photos/%E5%A4%A7.jpg?w=800')}`);
    const row = nweb.db.prepare('SELECT storage_type, reference, blob, size, payload FROM attachment WHERE uid = ?').get(att.id);
    assert.deepEqual({ ...row }, { storage_type: 'EXTERNAL', reference: 'https://img.example.com/photos/%E5%A4%A7.jpg?w=800', blob: null, size: 0, payload: '{}' });
    for (const u of ['http://img.example.com/a.jpg', 'https://127.0.0.1/a.jpg', 'https://10.0.0.1/a.jpg', 'https://localhost/a.jpg', 'https://metadata.google.internal/x',
      'https://intranet/a.jpg', 'https://img.example.com:8443/a.jpg', 'javascript:alert(1)', 'https://nweb.test/api/x']) {
      const x = await A.req('POST', '/api/attachments', { json: { externalUrl: u } });
      assert.equal(x.body.error?.code, 'bad_external_url', u);
    }
    const doc = (await A.req('POST', '/api/attachments', { json: { externalUrl: 'https://files.example.com/report', filename: '报告.pdf' } })).body.attachment;
    assert.deepEqual([doc.type, doc.url, doc.filename], ['application/octet-stream', null, '报告.pdf'], '非图片只给链接');
    const p = (await post(A, '带外链', { visibility: 'public', attachmentIds: [att.id, doc.id] })).body.post;
    assert.equal(p.attachments[0].external.url, att.external.url);
    const pub = (await browser(nweb).req('GET', `/api/public/posts/${p.id}`)).body.post;
    assert.deepEqual([pub.attachments[0].url, pub.attachments[0].external.url], [null, att.external.url], '匿名不经代理');
    assert.equal((await A.req('GET', `/api/posts/att/${att.id}`)).status, 404, 'NWeb 不替人取外链内容');
    assert.equal((await browser(nweb).req('GET', `/api/public/att/${att.id}`)).status, 404);
  });
});

describe('附件改名', () => {
  test('只有上传者；照 0.26.2 的文件名规则；不改顺序、不改文件；挂在动态上的同步全文索引', async () => {
    const form = new FormData();
    form.set('content', '两张图');
    form.append('files', new File([PNG], 'a.png', { type: 'image/png' }));
    form.append('files', new File([PNG], 'b.png', { type: 'image/png' }));
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    const [a1, a2] = p.attachments;
    const ref = nweb.db.prepare('SELECT reference, updated_ts FROM attachment WHERE uid = ?').get(a2.id);
    const r = await A.req('PATCH', `/api/attachments/${a2.id}`, { json: { filename: '  海边的落日.png ' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.attachment.filename, '海边的落日.png');
    assert.deepEqual({ ...nweb.db.prepare('SELECT reference, updated_ts FROM attachment WHERE uid = ?').get(a2.id) }, { ...ref });
    const after = (await A.req('GET', `/api/posts/${p.id}`)).body.post.attachments.map((x) => x.id);
    assert.deepEqual(after, [a1.id, a2.id]);
    const s = (await A.req('GET', `/api/posts/search?q=${encodeURIComponent('落日')}`)).body;
    assert.equal(s.items[0].id, p.id);
    assert.equal(s.items[0].match.find((m) => m.in === 'attachment').filename, '海边的落日.png');
    assert.equal((await B.req('PATCH', `/api/attachments/${a2.id}`, { json: { filename: 'x.png' } })).status, 404);
    assert.equal((await M.req('PATCH', `/api/attachments/${a2.id}`, { json: { filename: 'x.png' } })).status, 404, '管理员也不行（附件只归上传者）');
    for (const bad of ['', '.hidden', 'a/b.png', 'a\\b.png', 'end.', 'x'.repeat(201), 'a\u0001b']) {
      assert.equal((await A.req('PATCH', `/api/attachments/${a2.id}`, { json: { filename: bad } })).body.error?.code, 'bad_filename', JSON.stringify(bad));
    }
  });
});

describe('S3 密钥加密存', () => {
  test('0.26.2 的明文旧值照常认作「已设置」；保存 storage 组时（哪怕没改密钥）转成密文', async () => {
    nweb.db.prepare(`UPDATE system_setting SET value = ? WHERE name = 'STORAGE'`).run('{"storageType":"LOCAL","s3Config":{"accessKeyId":"AK","accessKeySecret":"legacy-plain-secret","bucket":"b"}}');
    assert.deepEqual((await M.req('GET', '/api/admin/instance/storage')).body.secrets, { 's3Config.accessKeySecret': { set: true } });
    await M.req('PUT', '/api/admin/instance/storage', { json: { 's3Config.bucket': 'b2' } });
    const v = JSON.parse(nweb.db.prepare(`SELECT value FROM system_setting WHERE name = 'STORAGE'`).get().value);
    assert.ok(v.s3Config.accessKeySecret.startsWith('nweb:v1.'));
    assert.equal(openSecret(nweb.config.secretKey, v.s3Config.accessKeySecret, S3_SECRET_AAD), 'legacy-plain-secret');
    assert.equal(v.s3Config.bucket, 'b2');
  });
});

test('保留路径名多了 explore、u、memos、nview（0.6.3）、m（0.6.4）；NWEB_CORS_ORIGINS 的写法；版本 0.6.18', () => {
  for (const name of ['explore', 'u', 'memos', 'nview', 'm']) assert.throws(() => parseSlugs({ NWEB_SVC_POSTS_SLUG: name }, {}), ConfigError, name);
  assert.deepEqual(parseCorsOrigins('https://a.example.com, http://b.example.com:8080'), ['https://a.example.com', 'http://b.example.com:8080']);
  for (const bad of ['*', 'https://a.example.com/path', 'ftp://x.example.com', 'nope']) assert.throws(() => parseCorsOrigins(bad), ConfigError, bad);
  assert.equal(VERSION, PKG_VERSION);
});

test('收件箱的系统通知：自己能看、标已读、删；别人看不到', async () => {
  nweb.store.inbox.insertSystem({ receiverId: alice.id, kind: 'webhook_disabled', ref: 'abc', title: 'x' });
  const items = (await A.req('GET', '/api/inbox')).body.items;
  assert.deepEqual(items.map((n) => [n.type, n.available, n.postId]), [['system', true, null]]);
  assert.equal((await B.req('GET', '/api/inbox')).body.items.length, 0);
  assert.equal((await A.req('PUT', `/api/inbox/${items[0].id}`, { json: { read: true } })).body.notification.read, true);
  assert.equal((await A.req('DELETE', `/api/inbox/${items[0].id}`)).status, 200);
});

test('三语文案（i18n-settings-batch4.json）覆盖身份提供方表单、令牌范围、webhook 事件与状态、收件箱系统通知', async () => {
  const { readFileSync } = await import('node:fs');
  const { IDP_SCHEMA } = await import('../../src/routes/sso.mjs');
  const { PAT_SCOPES } = await import('../../src/pat.mjs');
  const { WEBHOOK_EVENTS, TEST_EVENT } = await import('../../src/webhooks.mjs');
  const dict = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-batch4.json', import.meta.url), 'utf8'));
  const need = ['settings.idp.title', 'settings.instance.nweb.title', 'inbox.system.webhook_disabled', 'settings.user.ssoBindings.label',
    ...IDP_SCHEMA.flatMap((f) => [f.labelKey, f.helpKey, ...(f.options ?? []).map((o) => o.labelKey)]),
    ...PAT_SCOPES.map((s) => `settings.token.scope.${s}`), ...[...WEBHOOK_EVENTS, TEST_EVENT].map((e) => `settings.webhook.event.${e}`),
    ...['pending', 'success', 'failed', 'cancelled'].map((s) => `settings.webhook.state.${s}`)];
  for (const lang of ['en', 'zh', 'ja']) assert.deepEqual(need.filter((k) => !dict[lang]?.[k]), [], lang);
  assert.equal(IDP_SCHEMA.filter((f) => f.origin === 'memos').length, 13, '0.26.2 每个提供方 13 项');
});
