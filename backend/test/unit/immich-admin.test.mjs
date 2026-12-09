// Immich 接入 · 管理员：测试连接、版本门槛、保存 / 断开、照片来源切换、成员绑定情况（13 §3.3）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { IMMICH_MIN_VERSION_TEXT } from '../../src/media/immich.mjs';

let t;
beforeEach(async () => { t = await setupImmich(); });
afterEach(async () => { await t.teardown(); });

describe('Immich：管理员测试连接', () => {
  test('通的：返回版本、功能、警告为空；不保存', async () => {
    const admin = await t.login('boss');
    const r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: `${t.im.url}/` } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, version: '3.4.1', minVersion: IMMICH_MIN_VERSION_TEXT, features: { smartSearch: true, facialRecognition: true, map: true, trash: true, ocr: false, search: true }, passwordLogin: true, warnings: [] });
    assert.equal((await admin.req('GET', '/api/admin/media')).body.immich.configured, false);
    // 探测的三个接口都不带任何凭据
    assert.ok(t.im.state.requests.every((q) => q.auth === 'none'));
    assert.deepEqual(t.im.state.requests.map((q) => q.path), ['/server/ping', '/server/version', '/server/features']);
  });

  test('三种失败：地址不合规则 bad_media_url、连不上 immich_unreachable、不是 Immich not_immich', async () => {
    const admin = await t.login('boss');
    for (const url of ['ftp://10.0.0.1:2283', 'http://169.254.169.254', 'http://user:pw@10.0.0.1:2283', 'http://nweb.test']) {
      const r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url } });
      assert.equal(r.status, 400, url);
      assert.equal(r.body.error.code, 'bad_media_url', url);
    }
    assert.equal((await admin.req('POST', '/api/admin/media/immich/test', { json: {} })).body.error.code, 'bad_media_url');
    t.im.state.down = true;
    let r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: t.im.url } });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'immich_unreachable');
    t.im.state.down = false;
    t.im.state.notImmich = true;
    r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: t.im.url } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'not_immich');
    // 保存走同一套检查
    assert.equal((await admin.req('PUT', '/api/admin/media/immich', { json: { url: t.im.url } })).body.error.code, 'not_immich');
  });

  test('版本门槛：低于适配器对着写的版本一律拒绝（immich_too_old）；主版本更高放行但警告 version_untested', async () => {
    const admin = await t.login('boss');
    for (const v of [{ major: 3, minor: 4, patch: 0 }, { major: 3, minor: 3, patch: 9 }, { major: 2, minor: 9, patch: 9 }, { major: 1, minor: 140, patch: 0 }]) {
      t.im.state.version = v;
      for (const [m, p] of [['POST', '/api/admin/media/immich/test'], ['PUT', '/api/admin/media/immich']]) {
        const r = await admin.req(m, p, { json: { url: t.im.url } });
        assert.equal(r.status, 400, JSON.stringify(v));
        assert.equal(r.body.error.code, 'immich_too_old');
        assert.ok(r.body.error.message.includes(IMMICH_MIN_VERSION_TEXT));
      }
    }
    assert.equal((await admin.req('GET', '/api/admin/media')).body.immich.configured, false);
    for (const v of [{ major: 3, minor: 4, patch: 1 }, { major: 3, minor: 4, patch: 2 }, { major: 3, minor: 5, patch: 0 }]) {
      t.im.state.version = v;
      const r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: t.im.url } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.warnings, []);
    }
    t.im.state.version = { major: 4, minor: 0, patch: 0 };
    assert.deepEqual((await admin.req('POST', '/api/admin/media/immich/test', { json: { url: t.im.url } })).body.warnings, ['version_untested']);
  });

  test('警告：没开机器学习 no_smart_search、关了密码登录 no_password_login', async () => {
    const admin = await t.login('boss');
    t.im.state.features.smartSearch = false;
    t.im.state.features.passwordLogin = false;
    const r = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: t.im.url } });
    assert.deepEqual(r.body.warnings, ['no_smart_search', 'no_password_login']);
    assert.equal(r.body.passwordLogin, false);
  });

  test('只有管理员能调；个人访问令牌之外的普通成员 403', async () => {
    const dad = await t.login('dad');
    for (const [m, p, json] of [['POST', '/api/admin/media/immich/test', { url: t.im.url }], ['PUT', '/api/admin/media/immich', { url: t.im.url }], ['DELETE', '/api/admin/media/immich'],
      ['PUT', '/api/admin/media/photos', { source: 'immich' }], ['DELETE', '/api/admin/media/immich/bindings/2']]) {
      const r = await dad.req(m, p, json ? { json } : {});
      assert.equal(r.status, 403, p);
    }
    assert.equal(t.im.state.requests.length, 0);
  });
});

describe('Immich：保存、来源切换、断开', () => {
  test('保存后 AdminMedia 多一块 immich；库里没有任何密钥；切来源前要先连上', async () => {
    const admin = await t.login('boss');
    let r = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich' } });
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'media_not_configured');
    r = await admin.req('PUT', '/api/admin/media/immich', { json: { url: `${t.im.url}/api` } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.immich.configured, true);
    assert.equal(r.body.immich.connected, true);
    assert.equal(r.body.immich.url, t.im.url);
    assert.equal(r.body.immich.version, '3.4.1');
    assert.equal(r.body.immich.minVersion, IMMICH_MIN_VERSION_TEXT);
    assert.equal(r.body.photos, null);
    assert.deepEqual(r.body.immich.members.map((m) => [m.name, m.bound]), [['boss', false], ['dad', false], ['mom', false], ['kid', false]]);
    const row = JSON.parse(t.nweb.db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'media.immich'").get().value_json);
    assert.deepEqual(Object.keys(row).sort(), ['features', 'passwordLogin', 'serverId', 'url', 'version']);
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.photos, { source: 'immich', withPartners: true, readState: 'local', allowTrash: false, allowPermanentDelete: false, publicAlbums: [] });
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', withPartners: false } });
    assert.equal(r.body.photos.withPartners, false);
    for (const json of [{ source: 'immich', readState: 'emby' }, { source: 'immich', libraryId: 'x' }, { source: 'immich', withPartners: 'yes' }, { source: 'plex' }]) {
      assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json })).status, 400, JSON.stringify(json));
    }
    // source:null = 不用照片服务
    r = await admin.req('PUT', '/api/admin/media/photos', { json: { source: null } });
    assert.equal(r.body.photos, null);
    assert.equal(r.body.immich.configured, true);
  });

  test('成员绑定情况：只有是否绑定和绑的是哪个名字，没有邮箱和密钥；管理员可以强制解绑', async () => {
    const admin = await t.connect();
    await t.bound('dad');
    let r = await admin.req('GET', '/api/admin/media');
    const dadRow = r.body.immich.members.find((m) => m.name === 'dad');
    assert.deepEqual(Object.keys(dadRow).sort(), ['bound', 'boundAt', 'immichUserName', 'name', 'status', 'userId']);
    assert.deepEqual([dadRow.bound, dadRow.status, dadRow.immichUserName], [true, 'ok', 'Owner A']);
    assert.ok(!JSON.stringify(r.body).includes('owner-a@example.invalid'));
    assert.equal(t.im.state.keys.size, 1);
    r = await admin.req('DELETE', `/api/admin/media/immich/bindings/${t.users.dad.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.immich.members.find((m) => m.name === 'dad').bound, false);
    assert.equal(t.im.state.keys.size, 0, 'NWeb 建的那把 Key 在 Immich 里也吊销了');
    assert.equal((await admin.req('DELETE', '/api/admin/media/immich/bindings/9999')).status, 404);
    t.assertNoSecrets();
  });

  test('断开 = 清干净：连接配置、照片来源的选择、所有成员的绑定；已读记录留着', async () => {
    const admin = await t.connect();
    const dad = await t.bound('dad');
    await t.bound('mom');
    assert.equal((await dad.req('PUT', `/api/photos/${t.fam.dadPlain.id}/read`, { json: { read: true } })).status, 200);
    const r = await admin.req('DELETE', '/api/admin/media/immich');
    assert.equal(r.status, 200);
    assert.equal(r.body.immich.configured, false);
    assert.equal(r.body.photos, null);
    assert.equal(t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_immich_binding').get().n, 0);
    assert.equal(t.nweb.db.prepare("SELECT count(*) AS n FROM nweb_media_state WHERE source = 'immich'").get().n, 1);
    const cfg = await dad.req('GET', '/api/media/config');
    assert.equal(cfg.body.photos, null);
    assert.deepEqual(cfg.body.bindings.immich, { configured: false, bound: false, status: null, userName: null, email: null });
    // 重新连同一台：也要重新绑定
    await t.connect();
    assert.equal((await dad.req('GET', '/api/immich/binding')).body.bound, false);
  });

  test('地址换成另一台服务器：清掉所有成员的绑定和照片来源的选择', async () => {
    const admin = await t.connect();
    await t.bound('dad');
    const other = await (await import('./immich-double.mjs')).startImmichDouble();
    try {
      const r = await admin.req('PUT', '/api/admin/media/immich', { json: { url: other.url } });
      assert.equal(r.status, 200);
      assert.equal(r.body.photos, null);
      assert.equal(r.body.immich.members.some((m) => m.bound), false);
      assert.equal(t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_immich_binding').get().n, 0);
    } finally { await other.close(); }
  });

  test('照片来源不是 Immich 时：只有 Immich 才有的新接口回 404 feature_unavailable，/api/media/config 不出现 Immich 的照片', async () => {
    await t.connect({ source: false });
    const dad = await t.bound('dad');
    for (const p of ['/api/photos/timeline', '/api/photos/timeline/2026-11-01', `/api/photos/${t.fam.live.photo.id}/live`]) {
      const r = await dad.req('GET', p);
      assert.equal(r.status, 404, p);
      assert.equal(r.body.error.code, 'feature_unavailable', p);
    }
    const cfg = await dad.req('GET', '/api/media/config');
    assert.equal(cfg.body.photos, null);
    assert.equal(cfg.body.bindings.immich.bound, true);
    // 旧接口落到 Emby 版：没配 Emby → 503
    assert.equal((await dad.req('GET', '/api/photos')).body.error.code, 'media_not_configured');
  });
});
