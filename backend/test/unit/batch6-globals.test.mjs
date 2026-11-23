// 0.6.6：项目级全局变量（实例设置 services / assistant / geo / stt / push / security / appearance / defaults 八组）：
// 库里的值 > 环境变量 > 默认值；改了不重启就生效；密钥加密存、只写不读；恢复为环境变量值；非管理员改不了；/api/config 的 theme；
// 助手显示名；Markdown → 纯文本摘要（动态与聊天共用）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_ICONS, ICON_COLORS } from '../../src/chat/session-meta.mjs';
import { makeNweb, browser, login, PNG } from './helpers.mjs';
import { family, dm, say, fakeSender, fakeSub, PUSH_CONFIG } from './chat-helpers.mjs';
import { plainText } from '../../src/render-html.mjs';
import { assistantName, assistantNames } from '../../src/chat/config.mjs';
import { createAssistantBridge } from '../../src/chat/bridges.mjs';
import { INSTANCE_FIELDS } from '../../src/instance-schema.mjs';
import { GLOBAL_FIELDS, THEMES } from '../../src/global-fields.mjs';

const TOKEN = 'agent-token-abcdefghijklmnop';
const KEYS = { cors: 'https://tools.example.com' };

let nweb, A, M, anon;
beforeEach(async () => {
  nweb = makeNweb({ services: { photos: null, videos: null, posts: { en: 'Memo', zh: '备忘', ja: 'メモ' }, chat: null } });
  await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', 'alice-password-1');
  M = await login(nweb, 'boss', 'boss-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());
const put = (g, json, b = M) => b.req('PUT', `/api/admin/instance/${g}`, { json });
const cfg = async () => (await anon.req('GET', '/api/config')).body;

describe('0.6.6 全局变量：生效方式、来源、恢复', () => {
  test('权限：匿名 401、普通用户 403（读、改、恢复都不行）', async () => {
    for (const [m, p, j] of [['GET', '/api/admin/instance/services'], ['PUT', '/api/admin/instance/appearance', { theme: 'pink' }], ['DELETE', '/api/admin/instance/appearance/theme'],
      ['POST', '/api/admin/instance/push/generate-vapid', { confirm: true }]]) {
      assert.equal((await anon.req(m, p, { json: j })).status, 401, p);
      assert.equal((await A.req(m, p, { json: j })).status, 403, p);
    }
    assert.equal((await cfg()).theme.name, 'default');
  });

  test('服务名称与路径名：环境变量给的值标 env；管理员改了不重启就生效（/api/config 的 names 与 slug）；恢复为环境变量值', async () => {
    let v = (await M.req('GET', '/api/admin/instance/services')).body;
    assert.equal(v.values['posts.name.en'], 'Memo');
    assert.equal(v.sources['posts.name.en'], 'env');
    assert.equal(v.sources['videos.name.en'], 'default');
    assert.equal((await cfg()).services.posts.slug, 'memo');
    // 改英文名：路径名跟着变（没有单独指定路径名时）
    const r = await put('services', { 'posts.name.en': 'Notes', 'posts.name.zh': '笔记' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.sources['posts.name.en'], 'settings');
    let c = await cfg();
    assert.deepEqual(c.services.posts, { slug: 'notes', names: { en: 'Notes', zh: '笔记', ja: 'メモ' } });
    // 保留字、重复的路径名拒绝，整体不改
    for (const bad of [{ 'videos.slug': 'admin' }, { 'videos.slug': 'notes' }, { 'videos.slug': 'Bad Slug' }, { 'videos.name.en': 'a|b' }]) {
      const x = await put('services', bad);
      assert.equal(x.status, 400, JSON.stringify(bad));
      assert.equal(x.body.error.code, 'bad_setting');
      assert.ok(!/NWEB_/.test(x.body.error.message), '报错里不出现环境变量名');
    }
    assert.equal((await cfg()).services.videos.slug, 'videos');
    // 路径名单独指定
    await put('services', { 'videos.slug': 'cinema' });
    assert.equal((await cfg()).services.videos.slug, 'cinema');
    // 重启后仍在（库里）
    nweb.reopen();
    assert.equal((await cfg()).services.videos.slug, 'cinema');
    // 恢复为环境变量值 / 默认值
    const d1 = await M.req('DELETE', '/api/admin/instance/services/posts.name.en');
    assert.equal(d1.status, 200);
    assert.equal(d1.body.values['posts.name.en'], 'Memo');
    assert.equal(d1.body.sources['posts.name.en'], 'env');
    await M.req('DELETE', '/api/admin/instance/services/posts.name.zh');
    await M.req('DELETE', '/api/admin/instance/services/videos.slug');
    c = await cfg();
    assert.deepEqual(c.services.posts, { slug: 'memo', names: { en: 'Memo', zh: '备忘', ja: 'メモ' } });
    assert.equal(c.services.videos.slug, 'videos');
  });

  test('恢复的边界：没有这一项 404；general / storage / memo 没有环境变量值 → not_resettable', async () => {
    assert.equal((await M.req('DELETE', '/api/admin/instance/services/nope')).status, 404);
    const r = await M.req('DELETE', '/api/admin/instance/general/weekStartDayOffset');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'not_resettable');
  });

  test('密钥只写不读：加密存库，任何响应都不回显，只给 set / source；设了通道令牌后 /api/agent 立即可用（不重启），清除后立即 404', async () => {
    const before = await anon.req('GET', '/api/agent/me', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(before.status, 404);
    // 选 channel 必须同时有 agent 和令牌：缺了整体拒绝
    const bad = await put('assistant', { assistantBridge: 'channel' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /assistantAgent|agentToken/);
    const ok = await put('assistant', { assistantBridge: 'channel', assistantAgent: 'sora', agentToken: TOKEN });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.secrets.agentToken, { set: true, source: 'settings' });
    assert.ok(!('agentToken' in ok.body.values));
    const me = await anon.req('GET', '/api/agent/me', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal((await anon.req('GET', '/api/agent/me', { headers: { authorization: 'Bearer wrong-wrong-wrong-wrong' } })).status, 401);
    // 库里是密文
    const row = nweb.db.prepare(`SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.assistant'`).get().value_json;
    assert.ok(!row.includes(TOKEN));
    assert.match(JSON.parse(row).agentToken, /^nweb:/);
    // 读出来、元数据、/api/config、日志里都没有明文
    await M.req('GET', '/api/admin/instance/assistant');
    await M.req('GET', '/api/admin/instance/schema');
    await cfg();
    for (const t of nweb.transcript) assert.ok(!t.includes(TOKEN), '响应里出现了令牌');
    for (const l of nweb.logs) assert.ok(!l.includes(TOKEN), '日志里出现了令牌');
    // 清除（写 ''）= 有意设成「没有」，立即生效；通道开着却没有令牌 → 拒绝，先关通道
    assert.equal((await put('assistant', { agentToken: '' })).status, 400);
    assert.equal((await put('assistant', { assistantBridge: 'off', agentToken: '' })).status, 200);
    assert.equal((await anon.req('GET', '/api/agent/me', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
    // 令牌太短 / 带空格 → 400
    assert.equal((await put('assistant', { notifyToken: 'short' })).status, 400);
  });

  test('定位：改提供方 / 联系方式不重启就生效；Geoapify 没有 key 拒绝；恢复为默认', async () => {
    assert.equal((await cfg()).geo.enabled, true);
    assert.equal((await put('geo', { geoProvider: 'off' })).status, 200);
    assert.equal((await cfg()).geo.enabled, false);
    assert.equal((await put('geo', { geoProvider: 'geoapify' })).status, 400);
    const g = await put('geo', { geoProvider: 'geoapify', geoapifyKey: 'abcdefgh12345678', geoContact: 'ops@example.com' });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.deepEqual(g.body.secrets.geoapifyKey, { set: true, source: 'settings' });
    assert.equal(nweb.config.geo.provider, 'geoapify');
    for (const t of nweb.transcript) assert.ok(!t.includes('abcdefgh12345678'));
    await M.req('DELETE', '/api/admin/instance/geo/geoProvider');
    await M.req('DELETE', '/api/admin/instance/geo/geoapifyKey');
    assert.equal(nweb.config.geo.provider, 'osm');
    assert.equal((await M.req('GET', '/api/admin/instance/geo')).body.sources.geoProvider, 'default');
  });

  test('语音转写：地址和令牌要一起设（报错说设置项名）；设了之后 /api/config 的 transcription 立即为 true', async () => {
    assert.equal((await cfg()).chat.transcription, false);
    const bad = await put('stt', { sttUrl: 'http://whisper.example.test:8000/v1' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /sttToken/);
    assert.ok(!/NWEB_/.test(bad.body.error.message));
    assert.equal((await put('stt', { sttUrl: 'http://whisper.example.test:8000/v1', sttToken: 'stt-token-abcdefghijkl', sttTimeoutMs: 600000, sttMaxSeconds: 120 })).status, 200);
    assert.equal((await cfg()).chat.transcription, true);
    assert.equal(nweb.config.chat.stt.timeoutMs, 600000);
    assert.equal(nweb.config.chat.stt.maxSeconds, 120);
    assert.equal((await put('stt', { sttUrl: '' })).status, 200);
    assert.equal((await cfg()).chat.transcription, false);
  });

  test('推送：VAPID 三项要一起；私钥只写；生成新密钥对只回公钥；/api/config 立即带公钥', async () => {
    assert.equal((await put('push', { vapidSubject: 'mailto:ops@example.com' })).status, 400);
    const noConfirm = await M.req('POST', '/api/admin/instance/push/generate-vapid', { json: {} });
    assert.equal(noConfirm.status, 400);
    const r = await M.req('POST', '/api/admin/instance/push/generate-vapid', { json: { confirm: true, subject: 'mailto:ops@example.com' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.secrets.vapidPrivate, { set: true, source: 'settings' });
    const pub = r.body.values.vapidPublic;
    assert.match(pub, /^[A-Za-z0-9_-]{80,100}$/);
    assert.deepEqual((await cfg()).push, { enabled: true, vapidPublicKey: pub });
    assert.equal(nweb.app.push.enabled, true);
    const priv = nweb.config.push.privateKey;
    for (const t of nweb.transcript) assert.ok(!t.includes(priv), '响应里出现了私钥');
    // 恢复公钥而私钥还在 → 不是一对 → 拒绝
    assert.equal((await M.req('DELETE', '/api/admin/instance/push/vapidPublic')).status, 400);
  });

  test('安全与网络：CORS 来源、管理员令牌范围、出站 http、图片代理开关都不重启生效', async () => {
    const pre = (origin) => anon.req('OPTIONS', '/api/config', { headers: { origin, 'access-control-request-method': 'GET' } });
    assert.equal((await pre(KEYS.cors)).status, 404); // 没开 CORS：预检落到普通路由（OPTIONS 没有路由，也没有 CORS 头）
    assert.equal((await pre(KEYS.cors)).headers.get('access-control-allow-origin'), null);
    assert.equal((await put('security', { corsOrigins: [KEYS.cors] })).status, 200);
    const ok = await pre(KEYS.cors);
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), KEYS.cors);
    assert.equal((await pre('https://evil.example.com')).headers.get('access-control-allow-origin'), null);
    assert.equal((await put('security', { corsOrigins: ['*'] })).status, 400);
    // 出站 http
    assert.equal(nweb.app.outbound.allowHttp, false);
    await put('security', { outboundHttp: true });
    assert.equal(nweb.app.outbound.allowHttp, true);
    // 管理员令牌范围
    assert.ok(!(await M.req('GET', '/api/tokens')).body.limits.scopes.includes('admin'));
    await put('security', { patAdminScope: true });
    assert.ok((await M.req('GET', '/api/tokens')).body.limits.scopes.includes('admin'));
    assert.ok(!(await A.req('GET', '/api/tokens')).body.limits.scopes.includes('admin'));
    // 图片代理
    assert.equal((await cfg()).posts.imgProxy, true);
    await put('security', { imgProxy: false });
    assert.equal((await cfg()).posts.imgProxy, false);
    assert.equal((await A.req('GET', '/api/posts/img?u=https%3A%2F%2Fexample.com%2Fa.png')).status, 404);
    await M.req('DELETE', '/api/admin/instance/security/imgProxy');
    assert.equal((await cfg()).posts.imgProxy, true);
  });

  test('默认值：默认语言、默认可见范围、已读来源改了立即生效', async () => {
    await put('defaults', { defaultLang: 'zh', postVisibility: 'public', readState: 'off' });
    assert.equal((await cfg()).defaultLang, 'zh');
    assert.equal(nweb.app.media.readState, 'off');
    assert.equal((await A.req('GET', '/api/settings')).body.settings.lang, 'zh');
    assert.equal((await A.req('GET', '/api/settings')).body.settings.post_visibility, 'public');
  });

  test('外观：theme 九个取值（default 与八种配色），默认 default；/api/config 未登录就带 theme:{name}（没有纹路开关）；用户不能设主题色', async () => {
    assert.deepEqual(THEMES, ['default', 'pink', 'sky', 'lavender', 'bluepurple', 'mint', 'peach', 'cream', 'pinkblue']);
    const v = (await M.req('GET', '/api/admin/instance/appearance')).body;
    assert.deepEqual(v.values, { theme: 'default', glass: 15 });
    assert.ok(!('themePattern' in v.values));
    for (const t of THEMES.slice(1)) {
      assert.equal((await put('appearance', { theme: t })).status, 200);
      assert.deepEqual((await cfg()).theme, { name: t, glass: 15 });
    }
    assert.equal((await put('appearance', { theme: 'red' })).status, 400);
    assert.equal((await put('appearance', { themePattern: true })).status, 400);
    assert.deepEqual((await cfg()).theme, { name: 'pinkblue', glass: 15 });
    // 登录用户的 /api/config 也一样；普通用户改不了
    assert.deepEqual((await A.req('GET', '/api/config')).body.theme, { name: 'pinkblue', glass: 15 });
    assert.equal((await put('appearance', { theme: 'sky' }, A)).status, 403);
    // 用户级设置的 theme 只是深浅色（auto / light / dark），不接受配色名
    assert.equal((await A.req('PUT', '/api/settings', { json: { theme: 'pink' } })).status, 400);
    assert.equal((await A.req('PUT', '/api/settings', { json: { theme: 'dark' } })).status, 200);
    await M.req('DELETE', '/api/admin/instance/appearance/theme');
    assert.deepEqual((await cfg()).theme, { name: 'default', glass: 15 });
  });

  test('fx2 液态玻璃 glass：整数 0–100、默认 15；设置 / 读取 / 越界与非整数 400 / 恢复默认；/api/config 的 theme.glass（未登录也有）；用户不能改；schema 是 range', async () => {
    assert.equal((await M.req('GET', '/api/admin/instance/appearance')).body.values.glass, 15);
    assert.equal((await M.req('GET', '/api/admin/instance/appearance')).body.defaults.glass, 15);
    for (const g of [0, 1, 15, 50, 99, 100]) {
      assert.equal((await put('appearance', { glass: g })).status, 200);
      assert.equal((await M.req('GET', '/api/admin/instance/appearance')).body.values.glass, g);
      assert.deepEqual((await cfg()).theme, { name: 'default', glass: g });
    }
    for (const bad of [101, -1, 1.5, '15', true, null]) {
      const r = await put('appearance', { glass: bad });
      assert.equal(r.status, 400, String(bad));
      assert.equal(r.body.error.code, 'bad_setting');
    }
    assert.equal((await cfg()).theme.glass, 100); // 失败不改
    assert.equal((await A.req('GET', '/api/config')).body.theme.glass, 100);
    assert.equal((await put('appearance', { glass: 0 }, A)).status, 403);
    assert.equal((await M.req('DELETE', '/api/admin/instance/appearance/glass')).status, 200);
    assert.deepEqual((await cfg()).theme, { name: 'default', glass: 15 });
    // theme 与 glass 一起改
    assert.equal((await put('appearance', { theme: 'mint', glass: 50 })).status, 200);
    assert.deepEqual((await cfg()).theme, { name: 'mint', glass: 50 });
    await M.req('DELETE', '/api/admin/instance/appearance/theme'); await M.req('DELETE', '/api/admin/instance/appearance/glass');
    const sch = (await M.req('GET', '/api/admin/instance/schema')).body;
    const it = sch.groups.find((g) => g.group === 'appearance').items.find((i) => i.key === 'glass');
    assert.deepEqual(it, {
      key: 'glass', group: 'appearance', type: 'int', kind: 'range', min: 0, max: 100, step: 1,
      stops: [
        { value: 0, labelKey: 'settings.instance.appearance.glass.stop.0' },
        { value: 100, labelKey: 'settings.instance.appearance.glass.stop.100' },
      ],
      default: 15, secret: false, effective: true, scope: 'frontend',
      labelKey: 'settings.instance.appearance.glass.label', helpKey: 'settings.instance.appearance.glass.help', resettable: true,
      hint: '0–100 的整数百分比：默认 15%；开启“降低透明度”时使用 100%。', hintKey: 'settings.instance.appearance.glass.hint',
    });
  });

  test('元数据：新八组、每项有环境变量名（没有环境变量的除外）、危险项带 dangerKey、密钥项 default 为 null 且可生成；用户级设置里的 theme 只是深浅色', async () => {
    const sch = (await M.req('GET', '/api/admin/instance/schema')).body;
    const byGroup = Object.fromEntries(sch.groups.map((g) => [g.group, g]));
    for (const g of ['services', 'assistant', 'geo', 'stt', 'push', 'security', 'appearance', 'defaults']) {
      assert.ok(byGroup[g], g);
      assert.equal(byGroup[g].read, 'admin');
      for (const it of byGroup[g].items) assert.equal(it.resettable, true, it.key);
    }
    assert.equal(sch.groups.flatMap((g) => g.items).length, INSTANCE_FIELDS.length);
    assert.equal(GLOBAL_FIELDS.filter((f) => f.env).length + GLOBAL_FIELDS.filter((f) => !f.env).length, GLOBAL_FIELDS.length);
    const item = (g, k) => byGroup[g].items.find((i) => i.key === k);
    assert.equal(item('services', 'posts.slug').danger, true);
    assert.equal(item('services', 'posts.slug').dangerKey, 'settings.instance.services.posts.slug.danger');
    assert.equal(item('push', 'vapidPrivate').secret, true);
    assert.equal(item('push', 'vapidPrivate').default, null);
    assert.equal(item('assistant', 'agentToken').generatable, true);
    assert.equal(item('appearance', 'theme').env, undefined);
    assert.equal(item('geo', 'geoProvider').env, 'NWEB_GEO_PROVIDER');
    assert.deepEqual(item('appearance', 'theme').options.map((o) => o.value), THEMES);
    const us = (await A.req('GET', '/api/settings/schema')).body.items.find((i) => i.key === 'theme');
    assert.deepEqual(us.options.map((o) => o.value), ['auto', 'light', 'dark']);
  });
});

describe('0.6.6 助手的显示名、头像、简介', () => {
  test('助手组的显示名 / 头像 / 简介进 /api/config 的 chat.assistant；默认用通用叫法；头像只收合格的 data URI', async () => {
    assert.deepEqual((await cfg()).chat.assistant, { icons: SESSION_ICONS, iconColors: ICON_COLORS, enabled: false, available: false, name: { en: 'Home Assistant', zh: '家庭助手', ja: 'ホームアシスタント' }, avatarUrl: '', intro: { en: '', zh: '', ja: '' }, mode: 'off' });
    const avatar = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    const r = await put('assistant', { 'assistantName.en': 'Sora', 'assistantName.zh': '小空', 'assistantIntro.zh': '家里的小助手', assistantAvatarUrl: avatar, assistantBridge: 'echo' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const a = (await cfg()).chat.assistant;
    assert.deepEqual([a.enabled, a.available, a.name, a.avatarUrl, a.intro.zh, a.mode], [true, true, { en: 'Sora', zh: '小空', ja: 'Sora' }, avatar, '家里的小助手', 'echo']);
    for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://x.com/a.png', `data:image/jpeg;base64,${Buffer.from(PNG).toString('base64')}`]) {
      assert.equal((await put('assistant', { assistantAvatarUrl: bad })).status, 400, bad.slice(0, 30));
    }
    assert.equal((await put('assistant', { 'assistantName.en': 'a{b}' })).status, 400);
  });

  test('服务端自己生成的文案提到助手时用显示名（错误提示）；默认名不变', async () => {
    assert.equal(assistantName(null, 'zh'), '家庭助手');
    assert.deepEqual(assistantNames({ en: 'Sora', zh: null, ja: null }), { en: 'Sora', zh: '家庭助手', ja: 'ホームアシスタント' });
    const off = createAssistantBridge({ assistant: { bridge: 'off', names: { en: 'Sora', zh: 'Sora', ja: 'Sora' } } });
    await assert.rejects(() => off.send({}, () => {}), /Sora没有开启/);
    const dflt = createAssistantBridge({ assistant: { bridge: 'off', names: null } });
    await assert.rejects(() => dflt.send({}, () => {}), /家庭助手没有开启/);
  });
});

describe('0.6.6 Markdown → 纯文本摘要（动态与聊天共用 render-html.mjs 的 plainText）', () => {
  test('标题井号、列表符号、强调、代码围栏、链接只留文字、表格转成空格分隔、图片留 alt', () => {
    assert.equal(plainText('## 标题\n\n**粗** 和 _斜_ 与 ~~删~~', { max: 120 }), '标题 粗 和 斜 与 删');
    assert.equal(plainText('- 一\n- 二\n1. 三', { max: 120 }), '一 二 三');
    assert.equal(plainText('```js\nconst a = 1;\n```\n后文', { max: 120 }), 'const a = 1; 后文');
    assert.equal(plainText('[链接文字](https://x.com/a?b=1) 之后', { max: 120 }), '链接文字 之后');
    assert.equal(plainText('| a | b |\n|---|---|\n| 1 | 2 |', { max: 120 }), 'a b 1 2');
    assert.equal(plainText('> 引用\n\n![图](http://i/x.png)', { max: 120 }), '引用 图');
    assert.equal(plainText('先 `行内码` 再 <b>标签</b>', { max: 120 }), '先 行内码 再 <b>标签</b>'); // 原始 HTML 不渲染，原样当文字
  });

  test('先去记号再截断（不会在记号中间截）；超长输入只解析开头一段', () => {
    const s = plainText(`## ${'字'.repeat(300)}`, { max: 120 });
    assert.equal([...s].length, 120);
    assert.ok(s.endsWith('…') && !s.includes('#'));
    const big = `**粗体**${'x'.repeat(2_000_000)}`;
    const t0 = Date.now();
    assert.equal([...plainText(big, { max: 50 })].length, 50);
    assert.ok(Date.now() - t0 < 1000);
  });
});

describe('0.6.6 聊天摘要与推送正文去掉 Markdown 记号', () => {
  test('会话列表的 lastMessage、引用摘要是纯文本；消息正文本身原样（前端渲染 Markdown）；推送正文不带记号', async () => {
    const sender = fakeSender();
    const f = await family({ push: PUSH_CONFIG, pushSend: sender.send });
    try {
      assert.equal((await f.b.bob.req('POST', '/api/push/subscribe', { json: fakeSub() })).status, 201);
      const d = await dm(f.b.alice, f.users.bob.id);
      const md = '## 标题\n\n**粗** 和 [链接](https://x.com)\n\n- 一\n- 二';
      const sent = await say(f.b.alice, d.id, md);
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      assert.equal(sent.body.message.text, md, '消息对象的正文原样保存');
      const list = (await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === d.id);
      assert.equal(list.lastMessage.snippet, '标题 粗 和 链接 一 二');
      const reply = await say(f.b.bob, d.id, '收到', { replyTo: sent.body.message.id });
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      assert.equal(reply.body.message.replyTo.snippet, '标题 粗 和 链接 一 二');
      await f.nweb.app.push.idle();
      const p = sender.calls[0].payload;
      assert.equal(p.body, '标题 粗 和 链接 一 二');
      assert.ok(!/[#*\[\]]/.test(p.body));
    } finally { f.nweb.cleanup(); }
  });
});
