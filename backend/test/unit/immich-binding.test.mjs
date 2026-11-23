// Immich 接入 · 成员绑定（13 §1.2–1.5、§6.1）：邮箱密码式、粘贴 Key 式、轮换、解绑、Key 失效、加密存库、不泄露。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich, IM_PW, PW } from './immich-helpers.mjs';
import { browser } from './helpers.mjs';
import { decrypt } from '../../src/crypto.mjs';
import { KEY_PERMISSIONS_REQUIRED, KEY_PERMISSIONS_OPTIONAL, KEY_PERMISSIONS_LATER, IMMICH_MIN_VERSION_TEXT } from '../../src/media/immich.mjs';

let t;
beforeEach(async () => { t = await setupImmich(); });
afterEach(async () => { await t.teardown(); });

const bindingRow = (id) => t.nweb.db.prepare('SELECT * FROM nweb_immich_binding WHERE user_id = ?').get(id);

describe('Immich：邮箱密码式绑定', () => {
  test('登录 → 建一把叫 NWEB 的 Key → 登出临时会话 → 只存 Key 的密文；密码和临时令牌不落地、不外泄', async () => {
    await t.connect();
    const dad = await t.login('dad');
    let r = await dad.req('GET', '/api/immich/binding');
    assert.deepEqual(r.body, { configured: true, bound: false, status: null, userName: null, email: null, source: null, passwordLogin: true, boundAt: null, quota: null });
    t.im.resetRequests();
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual({ ...r.body, boundAt: null }, { configured: true, bound: true, status: 'ok', userName: 'Owner A', email: 'owner-a@example.invalid', source: 'login', passwordLogin: true, boundAt: null, quota: { used: 1024, total: null } });
    assert.match(r.body.boundAt, /^\d{4}-\d\d-\d\dT/);
    // Immich 那边：一把名叫 NWEB 的 Key，权限含第一期必需的和轮换 / 吊销；临时会话已登出
    assert.equal(t.im.state.keys.size, 1);
    const key = [...t.im.state.keys.values()][0];
    assert.equal(key.name, 'NWEB');
    assert.equal(key.userId, t.fam.dad.id);
    for (const p of [...KEY_PERMISSIONS_REQUIRED, ...KEY_PERMISSIONS_OPTIONAL, ...KEY_PERMISSIONS_LATER]) assert.ok(key.permissions.includes(p), p);
    assert.ok(!key.permissions.includes('all'));
    assert.equal(t.im.state.sessions.size, 0, '临时登录会话没有留尾巴');
    assert.deepEqual(t.im.state.requests.filter((q) => q.path.startsWith('/auth') || q.path === '/api-keys').map((q) => `${q.method} ${q.path}`), ['POST /auth/login', 'POST /api-keys', 'POST /auth/logout']);
    // 库里：密文（v1.…），用这个人的 aad 解得开，换成别人的 aad 解不开
    const row = bindingRow(t.users.dad.id);
    assert.match(row.key_enc, /^v1\./);
    assert.equal(decrypt(t.nweb.config.secretKey, row.key_enc, `immich:${t.users.dad.id}`), key.secret);
    assert.throws(() => decrypt(t.nweb.config.secretKey, row.key_enc, `immich:${t.users.mom.id}`));
    assert.throws(() => decrypt(t.nweb.config.secretKey, row.key_enc, `emby:${t.users.dad.id}`));
    assert.equal(row.key_id, key.id);
    assert.equal(row.immich_user_id, t.fam.dad.id);
    // /api/media/config：bindings.immich、me、photos
    const cfg = await dad.req('GET', '/api/media/config');
    assert.deepEqual(cfg.body.bindings.immich, { configured: true, bound: true, status: 'ok', userName: 'Owner A', email: 'owner-a@example.invalid' });
    assert.deepEqual(cfg.body.me, { immichUserId: t.fam.dad.id });
    assert.equal(cfg.body.photos.enabled, true);
    assert.equal(cfg.body.photos.source, 'immich');
    assert.equal(cfg.body.photos.libraryName, 'Immich');
    assert.equal(cfg.body.bound, false, 'bound 仍指 Emby');
    t.assertNoSecrets();
  });

  test('绑定跟着 NWeb 账号走：换一台设备（新的登录会话）不用重绑；别人看不到我的绑定', async () => {
    await t.connect();
    await t.bound('dad');
    const otherDevice = await t.login('dad');
    assert.equal((await otherDevice.req('GET', '/api/immich/binding')).body.bound, true);
    assert.equal((await otherDevice.req('GET', '/api/photos/timeline')).status, 200);
    const mom = await t.login('mom');
    assert.equal((await mom.req('GET', '/api/immich/binding')).body.bound, false);
    const r = await mom.req('GET', '/api/photos/timeline');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    const cfg = await mom.req('GET', '/api/media/config');
    assert.equal(cfg.body.photos.enabled, false, '没绑定：照片入口显示「解锁该服务」');
    assert.equal(cfg.body.photos.source, 'immich');
    // 重启（同一个库上重新组装）后绑定还在
    t.nweb.reopen();
    const again = browser(t.nweb);
    assert.equal((await again.req('POST', '/api/auth/signin', { json: { username: 'dad', password: PW.dad } })).status, 200);
    assert.equal((await again.req('GET', '/api/photos/timeline')).status, 200);
  });

  test('错误：邮箱或密码不对、没填、管理员还没连 Immich、连不上、服务器太旧、关了密码登录', async () => {
    const dad = await t.login('dad');
    let r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'media_not_configured');
    await t.connect();
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: 'wrong-password-123' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'immich_bad_credentials');
    for (const json of [{}, { email: 'owner-a@example.invalid' }, { password: 'x' }, { email: '', password: 'x' }, { apiKey: 'short' }, { apiKey: 'a'.repeat(40), email: 'x@y.z' }, []]) {
      assert.equal((await dad.req('PUT', '/api/immich/binding', { json })).body.error.code, 'bad_request', JSON.stringify(json));
    }
    t.im.state.version = { major: 3, minor: 3, patch: 0 };
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.body.error.code, 'immich_too_old');
    assert.ok(r.body.error.message.includes(IMMICH_MIN_VERSION_TEXT));
    t.im.state.version = { major: 3, minor: 4, patch: 1 };
    t.im.state.features.passwordLogin = false;
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'immich_password_login_disabled');
    t.im.state.features.passwordLogin = true;
    t.im.state.down = true;
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'immich_unreachable');
    t.im.state.down = false;
    assert.equal(t.im.state.keys.size, 0);
    assert.equal(bindingRow(t.users.dad.id), undefined);
    t.assertNoSecrets();
  });

  test('服务器不认识第二、三期的某个权限名：退回只要当下用得到的，绑定照样成功', async () => {
    await t.connect();
    t.im.state.unknownPermissions.add('session.lock');
    await t.bound('dad');
    const key = [...t.im.state.keys.values()][0];
    assert.deepEqual([...key.permissions].sort(), [...KEY_PERMISSIONS_REQUIRED, ...KEY_PERMISSIONS_OPTIONAL, 'userProfileImage.update'].sort());
    assert.equal(t.im.state.sessions.size, 0);
  });

  test('旧服务器连头像权限也不认识时，兼容回退仍只请求基础权限', async () => {
    await t.connect();
    t.im.state.unknownPermissions.add('userProfileImage.update');
    await t.bound('dad');
    const key = [...t.im.state.keys.values()][0];
    assert.deepEqual([...key.permissions].sort(), [...KEY_PERMISSIONS_REQUIRED, ...KEY_PERMISSIONS_OPTIONAL].sort());
    assert.equal(t.im.state.sessions.size, 0);
  });

  test('重新绑定（换成另一个 Immich 账号）：旧的那把 Key 被吊销，时间线跟着换人', async () => {
    await t.connect();
    const dad = await t.bound('dad');
    const first = [...t.im.state.keys.values()][0];
    const r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'stranger@else.test', password: IM_PW.stranger } });
    assert.equal(r.status, 200);
    assert.equal(r.body.userName, 'Stranger');
    assert.equal(t.im.state.keys.size, 1);
    assert.notEqual([...t.im.state.keys.values()][0].id, first.id);
    const tl = await dad.req('GET', '/api/photos/timeline');
    assert.deepEqual(tl.body, { buckets: [{ key: '2026-11-01', count: 1 }], total: 1 });
  });

  test('个人访问令牌不能调 /api/immich/binding；未登录 401', async () => {
    await t.connect();
    assert.equal((await browser(t.nweb).req('GET', '/api/immich/binding')).status, 401);
    const dad = await t.login('dad');
    const tok = await dad.req('POST', '/api/tokens', { json: { name: 'x', expiresInDays: null, scopes: ['read', 'write'] } });
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    for (const [method, path] of [['GET', '/api/immich/binding'], ['PUT', '/api/immich/binding'], ['POST', '/api/immich/binding/rotate'], ['DELETE', '/api/immich/binding']]) {
      const res = await t.nweb.app.request(path, { method, headers: { authorization: `Bearer ${tok.body.secret}` } });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal((await res.json()).error.code, 'token_not_allowed');
    }
  });
});

describe('Immich：粘贴 Key 式绑定（只开了第三方登录的服务器）', () => {
  test('权限够：绑定成功，存下来的是同一种东西；解绑时不去删成员自己建的 Key', async () => {
    await t.connect();
    t.im.state.features.passwordLogin = false;
    const k = t.im.issueKey(t.fam.dad, { permissions: [...KEY_PERMISSIONS_REQUIRED] });
    const dad = await t.login('dad');
    let r = await dad.req('PUT', '/api/immich/binding', { json: { apiKey: ` ${k.secret} ` } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.bound, r.body.status, r.body.userName, r.body.email, r.body.source, r.body.passwordLogin], [true, 'ok', 'Owner A', 'owner-a@example.invalid', 'pasted', false]);
    assert.equal(decrypt(t.nweb.config.secretKey, bindingRow(t.users.dad.id).key_enc, `immich:${t.users.dad.id}`), k.secret);
    assert.equal((await dad.req('GET', '/api/photos/timeline')).status, 200);
    r = await dad.req('DELETE', '/api/immich/binding');
    assert.deepEqual([r.status, r.body.bound], [200, false]);
    assert.equal(t.im.state.keys.size, 1, '成员自己的 Key 还在 Immich 里');
    t.assertNoSecrets();
  });

  test('权限不够：拒绝并列出缺哪些（error.missing）；无效的 Key：immich_bad_credentials', async () => {
    await t.connect();
    const dad = await t.login('dad');
    const weak = t.im.issueKey(t.fam.dad, { permissions: KEY_PERMISSIONS_REQUIRED.filter((p) => p !== 'asset.update' && p !== 'album.create') });
    let r = await dad.req('PUT', '/api/immich/binding', { json: { apiKey: weak.secret } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'immich_key_insufficient');
    assert.deepEqual(r.body.error.missing, ['asset.update', 'album.create']);
    const blind = t.im.issueKey(t.fam.dad, { permissions: ['asset.read'] });
    r = await dad.req('PUT', '/api/immich/binding', { json: { apiKey: blind.secret } });
    assert.equal(r.body.error.code, 'immich_key_insufficient');
    assert.ok(r.body.error.missing.includes('apiKey.read'));
    r = await dad.req('PUT', '/api/immich/binding', { json: { apiKey: 'imk_this-key-does-not-exist-000000' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'immich_bad_credentials');
    assert.equal(bindingRow(t.users.dad.id), undefined);
    // 权限是 all 的 Key 直接够
    const all = t.im.issueKey(t.fam.dad);
    assert.equal((await dad.req('PUT', '/api/immich/binding', { json: { apiKey: all.secret } })).status, 200);
    t.assertNoSecrets();
  });
});

describe('Immich：轮换、解绑、失效', () => {
  test('更新密钥：旧的立刻作废、新的可用；库里换成新密文', async () => {
    await t.connect();
    const dad = await t.bound('dad');
    const before = [...t.im.state.keys.keys()][0];
    const encBefore = bindingRow(t.users.dad.id).key_enc;
    const r = await dad.req('POST', '/api/immich/binding/rotate');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'ok');
    const after = [...t.im.state.keys.keys()][0];
    assert.notEqual(after, before);
    assert.notEqual(bindingRow(t.users.dad.id).key_enc, encBefore);
    assert.equal(decrypt(t.nweb.config.secretKey, bindingRow(t.users.dad.id).key_enc, `immich:${t.users.dad.id}`), after);
    assert.equal((await dad.req('GET', '/api/photos/timeline')).status, 200);
    t.assertNoSecrets();
  });

  test('轮换做不了（接口不在 / 这把 Key 没有轮换权限）：409，请重新绑定；绑定不受影响', async () => {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.state.rotateGone = true;
    let r = await dad.req('POST', '/api/immich/binding/rotate');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'feature_unavailable');
    assert.equal((await dad.req('GET', '/api/immich/binding')).body.status, 'ok');
    t.im.state.rotateGone = false;
    const mom = await t.login('mom');
    assert.equal((await mom.req('POST', '/api/immich/binding/rotate')).body.error.code, 'immich_not_bound');
    const k = t.im.issueKey(t.fam.mom, { permissions: [...KEY_PERMISSIONS_REQUIRED] });
    assert.equal((await mom.req('PUT', '/api/immich/binding', { json: { apiKey: k.secret } })).status, 200);
    r = await mom.req('POST', '/api/immich/binding/rotate');
    assert.equal(r.status, 409);
  });

  test('解绑：Immich 里的 Key 被吊销；Immich 连不上也照样清本地；已读记录不删', async () => {
    await t.connect();
    const dad = await t.bound('dad');
    await dad.req('PUT', `/api/photos/${t.fam.dadPlain.id}/read`, { json: { read: true } });
    let r = await dad.req('DELETE', '/api/immich/binding');
    assert.deepEqual([r.status, r.body.bound], [200, false]);
    assert.equal(t.im.state.keys.size, 0);
    assert.equal(bindingRow(t.users.dad.id), undefined);
    assert.equal(t.nweb.db.prepare("SELECT count(*) AS n FROM nweb_media_state WHERE source = 'immich'").get().n, 1);
    const mom = await t.bound('mom');
    t.im.state.down = true;
    r = await mom.req('DELETE', '/api/immich/binding');
    assert.deepEqual([r.status, r.body.bound], [200, false]);
    t.im.state.down = false;
    assert.equal(bindingRow(t.users.mom.id), undefined);
  });

  test('成员在 Immich 里删了这把 Key：下一次请求 403 immich_not_bound，绑定标成「已失效」，照片页显示重新绑定；重新绑定后恢复', async () => {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.state.keys.clear();
    let r = await dad.req('GET', '/api/photos/timeline');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    const st = await dad.req('GET', '/api/immich/binding');
    assert.deepEqual([st.body.bound, st.body.status, st.body.userName], [true, 'invalid', 'Owner A']);
    const cfg = await dad.req('GET', '/api/media/config');
    assert.equal(cfg.body.photos.enabled, false);
    assert.equal(cfg.body.bindings.immich.status, 'invalid');
    // 失效之后不再拿那把 Key 去问 Immich
    t.im.resetRequests();
    assert.equal((await dad.req('GET', '/api/photos/timeline')).status, 403);
    assert.equal(t.im.state.requests.length, 0);
    r = await dad.req('PUT', '/api/immich/binding', { json: { email: 'owner-a@example.invalid', password: IM_PW.dad } });
    assert.equal(r.body.status, 'ok');
    assert.equal((await dad.req('GET', '/api/photos/timeline')).status, 200);
    t.assertNoSecrets();
  });
});
