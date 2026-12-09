// 第三批 B7：实例设置的全部分组（读写、校验、默认值、生效、密钥不回显、protojson 存法）、设置元数据接口、本人资料、已登录设备。

import { open as openSecret } from '../../src/secret-box.mjs';
import { S3_SECRET_AAD } from '../../src/instance-schema.mjs';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, PNG, leaves } from './helpers.mjs';
import { INSTANCE_FIELDS, REASONS } from '../../src/instance-schema.mjs';
import { parseUserAgent } from '../../src/session.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

let nweb, alice, A, M, anon;
beforeEach(async () => {
  nweb = makeNweb();
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1', nickname: 'Alice' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', 'alice-password-1');
  M = await login(nweb, 'boss', 'boss-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());
const stored = (name) => JSON.parse(nweb.db.prepare('SELECT value FROM system_setting WHERE name = ?').get(name)?.value ?? '{}');

describe('实例设置：general / storage / memo', () => {
  test('权限：只有管理员；不认识的组 404；读出来补了默认值', async () => {
    for (const g of ['general', 'storage', 'memo', 'schema']) {
      assert.equal((await anon.req('GET', `/api/admin/instance/${g}`)).status, 401);
      assert.equal((await A.req('GET', `/api/admin/instance/${g}`)).status, 403);
    }
    assert.equal((await A.req('PUT', '/api/admin/instance/general', { json: { weekStartDayOffset: 1 } })).status, 403);
    assert.equal((await M.req('GET', '/api/admin/instance/basic')).status, 404, 'BASIC 不对外');
    const g = (await M.req('GET', '/api/admin/instance/general')).body;
    assert.deepEqual(g.values, {
      disallowUserRegistration: true, disallowPasswordAuth: false, additionalScript: '', additionalStyle: '',
      'customProfile.title': '', 'customProfile.description': '', 'customProfile.logoUrl': '', weekStartDayOffset: 0,
      disallowChangeUsername: false, disallowChangeNickname: false,
    });
    const s = (await M.req('GET', '/api/admin/instance/storage')).body;
    assert.deepEqual(s.values, {
      storageType: 'LOCAL', filepathTemplate: 'assets/{timestamp}_{filename}', uploadSizeLimitMb: 30,
      's3Config.accessKeyId': '', 's3Config.endpoint': '', 's3Config.region': '', 's3Config.bucket': '', 's3Config.usePathStyle': false,
    });
    assert.deepEqual(s.secrets, { 's3Config.accessKeySecret': { set: false } });
  });

  test('写：只改给出的键；protojson 存法照 0.26.2（嵌套消息、int64 写字符串、零值省略）；校验严格、整体不改', async () => {
    let r = await M.req('PUT', '/api/admin/instance/general', { json: { 'customProfile.description': '我们家', weekStartDayOffset: 1, disallowChangeNickname: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(stored('GENERAL'), { disallowUserRegistration: true, customProfile: { description: '我们家' }, weekStartDayOffset: 1, disallowChangeNickname: true });
    r = await M.req('PUT', '/api/admin/instance/storage', { json: { uploadSizeLimitMb: 12, 's3Config.bucket': 'b1', 's3Config.accessKeySecret': 'super-secret-value-123' } });
    assert.equal(r.status, 200);
    // 第四批起 S3 密钥加密存（nweb:v1.…，aad = instance:STORAGE:s3Config.accessKeySecret）；其余照 0.26.2
    const st = stored('STORAGE');
    assert.ok(st.s3Config.accessKeySecret.startsWith('nweb:v1.') && !st.s3Config.accessKeySecret.includes('super-secret'));
    assert.equal(openSecret(nweb.config.secretKey, st.s3Config.accessKeySecret, S3_SECRET_AAD), 'super-secret-value-123');
    assert.deepEqual({ ...st, s3Config: { ...st.s3Config, accessKeySecret: '…' } }, { storageType: 'LOCAL', filepathTemplate: 'assets/{timestamp}_{filename}', uploadSizeLimitMb: '12', s3Config: { accessKeySecret: '…', bucket: 'b1' } });
    const before = JSON.stringify([stored('GENERAL'), stored('STORAGE'), stored('MEMO_RELATED')]);
    const bad = [
      ['general', { weekStartDayOffset: 7 }], ['general', { weekStartDayOffset: '1' }], ['general', { nope: true }], ['general', { disallowChangeUsername: 'yes' }],
      ['general', { 'customProfile.logoUrl': 'http://insecure.example.com/x.png' }], ['general', { 'customProfile.logoUrl': 'javascript:alert(1)' }],
      ['general', { 'customProfile.description': 'x'.repeat(501) }], ['general', {}],
      ['storage', { storageType: 'FTP' }], ['storage', { uploadSizeLimitMb: 0 }], ['storage', { uploadSizeLimitMb: 101 }],
      ['storage', { filepathTemplate: '/etc/{filename}' }], ['storage', { filepathTemplate: '../{filename}' }], ['storage', { filepathTemplate: 'a/{oops}' }],
      ['storage', { 's3Config.usePathStyle': 1 }], ['storage', { 's3Config.accessKeySecret': 5 }],
      ['memo', { contentLengthLimit: 0 }], ['memo', { reactions: ['a', 'a'] }], ['memo', { nope: 1 }],
    ];
    for (const [g, body] of bad) {
      const res = await M.req('PUT', `/api/admin/instance/${g}`, { json: body });
      assert.equal(res.status, 400, `${g} ${JSON.stringify(body).slice(0, 60)}`);
      assert.ok(['bad_setting', 'bad_request'].includes(res.body.error.code));
    }
    assert.equal(JSON.stringify([stored('GENERAL'), stored('STORAGE'), stored('MEMO_RELATED')]), before, '不合格的一律不改');
  });

  test('密钥只写不回显：读的时候只有 set；写空串清除；响应与 schema 里都没有明文', async () => {
    await M.req('PUT', '/api/admin/instance/storage', { json: { 's3Config.accessKeySecret': 'super-secret-value-123' } });
    const r = await M.req('GET', '/api/admin/instance/storage');
    assert.deepEqual(r.body.secrets, { 's3Config.accessKeySecret': { set: true } });
    assert.ok(!leaves(r.body).strings.some((x) => x.includes('super-secret')));
    assert.ok(!leaves(r.body).keys.includes('s3Config.accessKeySecret') || !('s3Config.accessKeySecret' in r.body.values));
    const sch = (await M.req('GET', '/api/admin/instance/schema')).body;
    assert.ok(!leaves(sch).strings.some((x) => x.includes('super-secret')));
    await M.req('PUT', '/api/admin/instance/storage', { json: { 's3Config.accessKeySecret': '' } });
    assert.deepEqual((await M.req('GET', '/api/admin/instance/storage')).body.secrets, { 's3Config.accessKeySecret': { set: false } });
    assert.equal(stored('STORAGE').s3Config?.accessKeySecret, undefined);
    assert.ok(!nweb.logs.some((l) => l.includes('super-secret')));
  });

  test('生效：uploadSizeLimitMb、filepathTemplate 立即影响上传；description / logoUrl / weekStartDayOffset 出现在 /api/config；disallowChange* 管资料接口', async () => {
    await M.req('PUT', '/api/admin/instance/storage', { json: { uploadSizeLimitMb: 1, filepathTemplate: 'files/{year}/{filename}' } });
    const big = new FormData();
    big.set('file', new File([new Uint8Array(1024 * 1024 + 10)], 'big.txt', { type: 'text/plain' }));
    assert.equal((await A.req('POST', '/api/attachments', { form: big })).body.error.code, 'file_too_large');
    const small = new FormData();
    small.set('file', new File([PNG], 'p.png', { type: 'image/png' }));
    const a = (await A.req('POST', '/api/attachments', { form: small })).body.attachment;
    const ref = nweb.db.prepare('SELECT reference FROM attachment WHERE uid = ?').get(a.id).reference;
    assert.match(ref, new RegExp(`^files/${new Date().getFullYear()}/p\\.png$`));
    const logo = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    await M.req('PUT', '/api/admin/instance/general', { json: { 'customProfile.description': '家', 'customProfile.logoUrl': logo, weekStartDayOffset: 1, disallowChangeUsername: true } });
    const cfg = (await anon.req('GET', '/api/config')).body.instance;
    assert.deepEqual(cfg, { description: '家', logoUrl: logo, weekStartDayOffset: 1, disallowChangeUsername: true, disallowChangeNickname: false });
    // disallowChangeUsername：普通用户 403，管理员不受限（02 §2a：NWeb 让管理员不受限）
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { username: 'alice2' } })).body.error.code, 'username_change_disabled');
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { displayName: '爱丽丝' } })).status, 200);
    assert.equal((await M.req('PATCH', '/api/auth/profile', { json: { username: 'boss2' } })).status, 200);
    await M.req('PUT', '/api/admin/instance/general', { json: { disallowChangeNickname: true } });
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { displayName: 'x' } })).body.error.code, 'nickname_change_disabled');
    assert.deepEqual((await A.req('GET', '/api/auth/profile')).body.can, { changeUsername: false, changeDisplayName: false });
  });

  test('元数据：每一项都有类型、默认值、是否密钥、是否生效（不生效的有原因）、字典键；三语文案清单覆盖全部字典键', async () => {
    const sch = (await M.req('GET', '/api/admin/instance/schema')).body;
    assert.deepEqual(sch.groups.map((g) => g.group), ['general', 'storage', 'memo', 'nweb', 'services', 'workspace', 'nav', 'assistant', 'geo', 'stt', 'push', 'security', 'appearance', 'video', 'reco', 'photoai', 'defaults']); // Mac 照片兜底新增 photoai；R1 加 reco；0.6.11 加 video；0.6.10 加 workspace、nav
    const items = sch.groups.flatMap((g) => g.items);
    assert.equal(items.length, INSTANCE_FIELDS.length);
    assert.equal(items.filter((x) => ['general', 'storage', 'memo', 'nweb'].includes(x.group)).length, 32, 'GENERAL 10 + STORAGE 9 + MEMO_RELATED 5 + nweb 8（含手机同步大批次阈值、默认全员参与的作者、T-119 播放小组）');
    for (const it of items) {
      assert.ok(['bool', 'string', 'int', 'enum', 'stringList'].includes(it.type), it.key);
      assert.equal(it.labelKey, `settings.instance.${it.group}.${it.key}.label`);
      assert.equal(it.helpKey, `settings.instance.${it.group}.${it.key}.help`);
      assert.equal(typeof it.effective, 'boolean');
      if (!it.effective) assert.ok(REASONS[it.reason] && it.reasonKey === `settings.reason.${it.reason}`, it.key);
      if (it.secret) assert.equal(it.default, null);
    }
    const off = items.filter((x) => !x.effective).map((x) => x.key);
    // 第四批：disallowPasswordAuth 生效了（有可用的 SSO 时）
    assert.deepEqual(off, ['disallowUserRegistration', 'additionalScript', 'additionalStyle', 'customProfile.title',
      's3Config.accessKeyId', 's3Config.accessKeySecret', 's3Config.endpoint', 's3Config.region', 's3Config.bucket', 's3Config.usePathStyle']);
    const st = items.find((x) => x.key === 'storageType');
    assert.deepEqual(st.options.map((o) => [o.value, o.effective]), [['DATABASE', true], ['LOCAL', true], ['S3', false]]);
    // 用户级
    const us = (await A.req('GET', '/api/settings/schema')).body;
    assert.equal((await anon.req('GET', '/api/settings/schema')).status, 401);
    const keys = us.items.map((x) => x.key);
    for (const k of ['post_visibility', 'lang', 'theme', 'profile.username', 'profile.avatarUrl', 'password', 'sessions', 'shortcuts', 'webhooks', 'accessTokens']) assert.ok(keys.includes(k), k);
    assert.deepEqual(us.items.filter((x) => !x.effective).map((x) => x.key), []); // 第四批：webhooks、accessTokens 都生效了
    assert.ok(us.items.every((x) => x.labelKey === `settings.user.${x.key}.label`));
    // 三语清单（test/fixtures/i18n/i18n-settings-batch3.json）覆盖所有字典键
    // 第四批新增的键在 i18n-settings-batch4.json（同格式），两份合起来要覆盖全部
    const load = (f) => JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'i18n', f), 'utf8'));
    const d3 = load('i18n-settings-batch3.json');
    const d4 = load('i18n-settings-batch4.json');
    const d5 = load('i18n-chat-effects.json'); // 0.6.5：chat.effects 的文案
    const d7 = load('i18n-settings-batch5.json'); // 0.6.6：全局变量八组的文案；0.6.7 起并入了 chatLiveLocation 文案与每项的 .hint
    const d10 = load('i18n-settings-nav-workspace.json');
    const d11 = load('i18n-settings-video.json'); // 0.6.11：video 组
    const d12 = load('i18n-settings-reco.json'); // R1：reco 组
    const coedit = JSON.parse(readFileSync(new URL('../../i18n-settings-coedit.json', import.meta.url), 'utf8'));
    const collab = JSON.parse(readFileSync(new URL('../../i18n-settings-collab.json', import.meta.url), 'utf8'));
    const episodes = JSON.parse(readFileSync(new URL('../../i18n-settings-episodes.json', import.meta.url), 'utf8'));
    const sora = JSON.parse(readFileSync(new URL('../../i18n-settings-sora.json', import.meta.url), 'utf8'));
    const glass = JSON.parse(readFileSync(new URL('../../i18n-settings-glass.json', import.meta.url), 'utf8'));
    const phoneSync = JSON.parse(readFileSync(new URL('../../i18n-settings-phonesync.json', import.meta.url), 'utf8'));
    const dict = Object.fromEntries(['en', 'zh', 'ja'].map((l) => [l, { ...d3[l], ...d4[l], ...d5[l], ...d7[l], ...d10[l], ...d11[l], ...d12[l], ...coedit[l], ...collab[l], ...phoneSync[l], ...episodes[l], ...sora[l], ...glass[l] }]));
    // Photo-AI labels are owned by the frontend dictionary; use the checked-in
    // OSS frontend when available, or an explicitly supplied kit in CI.
    const kit = process.env.NWEB_KIT || fileURLToPath(new URL('../../../frontend/', import.meta.url));
    if (existsSync(join(kit, 'dict'))) {
      for (const l of ['en', 'zh', 'ja']) Object.assign(dict[l], JSON.parse(readFileSync(join(kit, 'dict', `${l}.json`), 'utf8')));
    }
    const need = new Set();
    for (const it of items) {
      need.add(it.labelKey); need.add(it.helpKey);
      if (it.reasonKey) need.add(it.reasonKey);
      for (const o of it.options ?? []) { need.add(o.labelKey); if (o.reasonKey) need.add(o.reasonKey); }
      if (it.dangerKey) need.add(it.dangerKey);
      for (const st of it.stops ?? []) need.add(st.labelKey);
      if (it.hint) { assert.equal(it.hintKey, `settings.instance.${it.group}.${it.key}.hint`); need.add(it.hintKey); } else assert.equal(it.hintKey, undefined, it.key);
      if (it.group === 'nweb' && it.key === 'chatLiveLocation') need.add('chat.live.menu');
    }
    for (const g of sch.groups) need.add(g.titleKey);
    for (const it of us.items) {
      need.add(it.labelKey); need.add(it.helpKey);
      if (it.reasonKey) need.add(it.reasonKey);
      for (const o of it.options ?? []) need.add(o.labelKey);
    }
    for (const g of us.groups) need.add(g.titleKey);
    for (const lang of ['en', 'zh', 'ja']) {
      const missing = [...need].filter((k) => typeof dict[lang]?.[k] !== 'string' || !dict[lang][k]);
      assert.deepEqual(missing, [], `${lang} 缺词条`);
    }
  });
});

describe('本人资料', () => {
  test('改用户名（不区分大小写查重）、显示名、邮箱、头像（只收 png/jpeg/gif/webp 的 data URI 且文件头对得上）、简介；未知键 400', async () => {
    let r = await A.req('PATCH', '/api/auth/profile', { json: { username: 'Alice-2', email: 'a@example.com', description: '你好\r\n世界' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.profile, { id: alice.id, username: 'Alice-2', displayName: 'Alice', email: 'a@example.com', avatarUrl: '', description: '你好\n世界' });
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { username: 'BOSS' } })).body.error.code, 'username_taken');
    const avatar = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { avatarUrl: avatar } })).status, 200);
    assert.equal((await A.req('GET', '/api/auth/me')).body.user.avatarUrl, avatar);
    for (const [k, v, code] of [
      ['avatarUrl', 'data:image/svg+xml;base64,PHN2Zz4=', 'bad_avatar'], ['avatarUrl', `data:image/jpeg;base64,${Buffer.from(PNG).toString('base64')}`, 'bad_avatar'],
      ['avatarUrl', 'https://x.com/a.png', 'bad_avatar'], ['email', 'nope', 'bad_email'], ['username', '-bad', 'bad_username'], ['displayName', '  ', 'bad_display_name'],
      ['description', 'x'.repeat(1001), 'bad_description'], ['role', 'admin', 'bad_request'],
    ]) assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { [k]: v } })).body.error.code, code, k);
    assert.equal((await A.req('PATCH', '/api/auth/profile', { json: { avatarUrl: '' } })).body.profile.avatarUrl, '');
    // 改了用户名后能用新名字登录
    assert.ok(await login(nweb, 'Alice-2', 'alice-password-1'));
  });
});

describe('已登录设备', () => {
  test('列出（当前设备标记、最近活动、设备信息、地址前缀）；退出单个；退出其他全部；别人的 id 404', async () => {
    const ua = (s) => ({ 'user-agent': s });
    const phone = browser(nweb, { headers: ua('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1') });
    await phone.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'alice-password-1' } });
    const pc = browser(nweb, { headers: ua('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36') });
    await pc.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'alice-password-1' } });
    let r = await pc.req('GET', '/api/auth/sessions');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 3);
    const cur = r.body.items.filter((x) => x.current);
    assert.equal(cur.length, 1);
    assert.deepEqual(cur[0].device, { browser: 'Chrome', os: 'Windows', type: 'desktop' });
    const ph = r.body.items.find((x) => x.device.os === 'iOS');
    assert.deepEqual(ph.device, { browser: 'Safari', os: 'iOS', type: 'mobile' });
    for (const it of r.body.items) {
      assert.match(it.id, /^[A-Za-z0-9_-]{22}$/);
      assert.ok(!Number.isNaN(Date.parse(it.lastSeenAt)) && !Number.isNaN(Date.parse(it.createdAt)));
    }
    // 不泄露会话 ID（Cookie）和库里的哈希
    const hashes = nweb.db.prepare('SELECT id_hash FROM nweb_session').all().map((x) => x.id_hash);
    const strings = leaves(r.body).strings;
    for (const s of [...nweb.secrets, ...hashes]) assert.ok(!strings.some((x) => x.includes(s)));
    // 别人看不到、删不了
    assert.equal((await M.req('DELETE', `/api/auth/sessions/${ph.id}`)).status, 404);
    assert.equal((await M.req('GET', '/api/auth/sessions')).body.items.length, 1);
    // 退出手机
    assert.deepEqual((await pc.req('DELETE', `/api/auth/sessions/${ph.id}`)).body, { ok: true, current: false });
    assert.equal((await phone.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await pc.req('DELETE', `/api/auth/sessions/${ph.id}`)).status, 404);
    // 退出其他全部（A 那台）
    assert.deepEqual((await pc.req('POST', '/api/auth/sessions/revoke-others')).body, { removed: 1 });
    assert.equal((await A.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await pc.req('GET', '/api/auth/me')).status, 200);
    // 退出当前这台：Cookie 也清掉
    const me = (await pc.req('GET', '/api/auth/sessions')).body.items[0];
    const del = await pc.req('DELETE', `/api/auth/sessions/${me.id}`);
    assert.deepEqual(del.body, { ok: true, current: true });
    assert.ok(del.setCookie.some((x) => x.startsWith('nweb_sid=;') || /nweb_sid=;|Max-Age=0/.test(x)));
    assert.equal((await pc.req('GET', '/api/auth/me')).status, 401);
  });

  test('最近活动：超过 60 秒才写一次；UA 解析', () => {
    assert.deepEqual(parseUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'), { browser: 'Chrome', os: 'Android', type: 'mobile' });
    assert.deepEqual(parseUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) Version/17.0 Safari/605.1'), { browser: 'Safari', os: 'iOS', type: 'tablet' });
    assert.deepEqual(parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0; rv:132.0) Gecko/20100101 Firefox/132.0'), { browser: 'Firefox', os: 'macOS', type: 'desktop' });
    assert.deepEqual(parseUserAgent(''), { browser: null, os: null, type: 'unknown' });
    const s = nweb.store.sessions;
    const row = nweb.db.prepare('SELECT id_hash, last_seen_at FROM nweb_session LIMIT 1').get();
    s.find(row.id_hash, row.last_seen_at + 30);
    assert.equal(nweb.db.prepare('SELECT last_seen_at FROM nweb_session WHERE id_hash = ?').get(row.id_hash).last_seen_at, row.last_seen_at);
    s.find(row.id_hash, row.last_seen_at + 61);
    assert.equal(nweb.db.prepare('SELECT last_seen_at FROM nweb_session WHERE id_hash = ?').get(row.id_hash).last_seen_at, row.last_seen_at + 61);
  });
});
