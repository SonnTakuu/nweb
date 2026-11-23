// 0.6.7：实例设置 SSE 广播（config.changed，只带组名）、聊天搜索按 Markdown 纯文本命中并给高亮位置、每项 hint 的三语键。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { family, dm, say, openEvents } from './chat-helpers.mjs';
import { findAll, makeSnippet, SEARCH_MAX_PASSES } from '../../src/chat/service.mjs';

let f;
afterEach(() => { if (f) { f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const put = (g, json, b = f.b.boss) => b.req('PUT', `/api/admin/instance/${g}`, { json });
const search = async (b, q, cursor) => (await b.req('GET', `/api/chat/search?q=${encodeURIComponent(q)}${cursor ? `&cursor=${cursor}` : ''}`)).body;

describe('0.6.7 实例设置变更：SSE config.changed', () => {
  test('改成功才广播；只带组名；所有已登录用户（含改的人自己）都收到；密钥、键、值都不出现', async () => {
    f = await family();
    const TOKEN = 'zzTOP-secret-token-0123456789';
    const evs = {};
    for (const n of ['alice', 'bob', 'boss']) { evs[n] = await openEvents(f.nweb, f.b[n]); await evs[n].next('ready'); }
    assert.equal((await put('appearance', { theme: 'pink' })).status, 200);
    for (const n of ['alice', 'bob', 'boss']) {
      const e = await evs[n].next('config.changed');
      assert.deepEqual(e.data, { groups: ['appearance'] }, n);
      assert.match(e.id, /^[0-9a-f]{8}\.\d+$/, '可续传（带 id）');
    }
    // 密钥组：事件里只有组名
    assert.equal((await put('assistant', { assistantToken: TOKEN })).status, 200);
    assert.deepEqual((await evs.alice.next('config.changed')).data, { groups: ['assistant'] });
    // 恢复（DELETE）与一键生成 VAPID 也广播
    assert.equal((await f.b.boss.req('DELETE', '/api/admin/instance/appearance/theme')).status, 200);
    assert.deepEqual((await evs.bob.next('config.changed')).data, { groups: ['assistant'] }); // bob 的第 2 条（第 1 条 appearance 在上面已读过）
    assert.deepEqual((await evs.bob.next('config.changed')).data, { groups: ['appearance'] });
    assert.equal((await f.b.boss.req('POST', '/api/admin/instance/push/generate-vapid', { json: { confirm: true, subject: 'mailto:ops@example.com' } })).status, 200);
    assert.deepEqual((await evs.bob.next('config.changed')).data, { groups: ['push'] });
  });

  test('fx2 glass：改、恢复默认都广播 groups ["appearance"]；越界 400 不广播；收到后重拉 /api/config 是新值', async () => {
    f = await family();
    const ev = await openEvents(f.nweb, f.b.alice); await ev.next('ready');
    assert.equal((await put('appearance', { glass: 100 })).status, 200);
    assert.deepEqual((await ev.next('config.changed')).data, { groups: ['appearance'] });
    assert.equal((await f.b.alice.req('GET', '/api/config')).body.theme.glass, 100);
    assert.equal((await put('appearance', { glass: 101 })).status, 400);
    assert.equal((await f.b.boss.req('DELETE', '/api/admin/instance/appearance/glass')).status, 200);
    assert.deepEqual((await ev.next('config.changed')).data, { groups: ['appearance'] }); // 下一条就是恢复的这条：400 那次没有广播
    assert.equal((await f.b.alice.req('GET', '/api/config')).body.theme.glass, 15);
  });

  test('失败的请求（400 / 403 / 404 / 401）不广播；一个请求一条；其它组（general、memo）也广播；密钥值不出现在任何事件里', async () => {
    f = await family();
    const TOKEN = 'zzTOP-secret-token-0123456789';
    const ev = await openEvents(f.nweb, f.b.alice); await ev.next('ready');
    assert.equal((await put('appearance', { theme: 'nope' })).status, 400);
    assert.equal((await put('appearance', { theme: 'pink' }, f.b.alice)).status, 403);
    assert.equal((await put('nosuch', { x: 1 })).status, 404);
    assert.equal((await f.b.boss.req('DELETE', '/api/admin/instance/general/customProfile.description')).status, 400);
    assert.equal((await f.b.boss.req('POST', '/api/admin/instance/push/generate-vapid', { json: {} })).status, 400); // 没带 confirm
    assert.equal((await put('assistant', { assistantToken: TOKEN })).status, 200);
    assert.equal((await put('general', { 'customProfile.description': 'hi' })).status, 200);
    assert.equal((await put('memo', { contentLengthLimit: 5000 })).status, 200);
    assert.equal((await f.b.boss.req('POST', '/api/admin/instance/push/generate-vapid', { json: { confirm: true, subject: 'mailto:ops@example.com' } })).status, 200);
    assert.equal((await f.b.boss.req('DELETE', '/api/admin/instance/assistant/assistantToken')).status, 200);
    await ev.next('config.changed'); await ev.next('config.changed'); await ev.next('config.changed'); await ev.next('config.changed'); await ev.next('config.changed');
    await new Promise((r) => setTimeout(r, 50));
    const got = ev.ofType('config.changed');
    assert.deepEqual(got.map((e) => e.data), [{ groups: ['assistant'] }, { groups: ['general'] }, { groups: ['memo'] }, { groups: ['push'] }, { groups: ['assistant'] }]);
    for (const e of got) assert.deepEqual(Object.keys(e.data), ['groups']);
    const raw = JSON.stringify(ev.events);
    for (const s of [TOKEN, 'vapid', 'mailto:', 'ops@example.com', 'contentLengthLimit', 'assistantToken']) assert.ok(!raw.includes(s), s);
  });

  test('停用的用户收不到；收到后重新拉 /api/config 能看到新值（事件发出时设置已生效）', async () => {
    f = await family();
    const ev = await openEvents(f.nweb, f.b.bob); await ev.next('ready');
    assert.equal((await put('appearance', { theme: 'mint' })).status, 200);
    await ev.next('config.changed');
    assert.equal((await f.b.bob.req('GET', '/api/config')).body.theme.name, 'mint');
    assert.equal((await f.b.boss.req('PATCH', `/api/admin/users/${f.users.carol.id}`, { json: { disabled: true } })).status, 200);
    const c = await openEvents(f.nweb, f.b.carol);
    assert.equal(c.status, 401);
  });

  test('hint：带格式校验的项给 hintKey（原来的 hint 中文原文保留），三语字典都有', async () => {
    f = await family();
    const sch = (await f.b.boss.req('GET', '/api/admin/instance/schema')).body;
    const items = sch.groups.flatMap((g) => g.items);
    const withHint = items.filter((x) => x.hint);
    assert.equal(withHint.length, 46); // Mac 照片兜底地址加一项；R1：reco.recoTimeZone 加一项
    const d = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-batch5.json', import.meta.url), 'utf8'));
    const navWorkspace = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-nav-workspace.json', import.meta.url), 'utf8'));
    const reco = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-reco.json', import.meta.url), 'utf8')); // R1
    for (const l of ['en', 'zh', 'ja']) Object.assign(d[l], navWorkspace[l], reco[l]);
    // The UI merges the historical batches and current labels when it builds.
    const kit = process.env.NWEB_KIT || fileURLToPath(new URL('../../../frontend/', import.meta.url));
    const hints = Object.fromEntries(['en','zh','ja'].map(lang => [lang,
      JSON.parse(readFileSync(join(kit, 'dict', lang + '.json'), 'utf8'))]));
    for (const it of items) {
      if (!it.hint) { assert.equal(it.hintKey, undefined, it.key); continue; }
      assert.equal(it.hintKey, `settings.instance.${it.group}.${it.key}.hint`);
      for (const l of ['en', 'zh', 'ja']) assert.ok(hints[l][it.hintKey], `${l} ${it.hintKey}`);
      assert.equal(hints.zh[it.hintKey], it.hint, `${it.hintKey} 中文与后端原文一致`);
    }
    // 并入的实时定位文案
    const live = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-chat-live-location.json', import.meta.url), 'utf8'));
    for (const l of ['en', 'zh', 'ja']) for (const [k, v] of Object.entries(live[l])) assert.equal(d[l][k], v, `${l} ${k}`);
    for (const k of Object.keys(d.en)) { assert.ok(k in d.zh && k in d.ja, k); }
  });
});

describe('0.6.7 聊天搜索：按 Markdown 纯文本命中，高亮位置对应纯文本', () => {
  test('只在记号里出现的词（链接地址、强调符号、代码围栏语言名）不命中；正文里的词命中并给 snippet 与 ranges', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const md = '请看 [官网](https://example.com/secret-path) 和 **加粗词语**\n\n```js\nconst answer = 42;\n```';
    const sent = (await say(f.b.alice, d.id, md)).body.message;
    for (const q of ['secret-path', 'example.com', '**', '](', 'js\n']) assert.equal((await search(f.b.bob, q)).messages.items.length, 0, q);
    let r = await search(f.b.bob, '加粗词');
    assert.equal(r.messages.items.length, 1);
    const it = r.messages.items[0];
    assert.equal(it.id, sent.id);
    assert.equal(it.text, md, '消息正文原样（前端渲染 Markdown）');
    assert.equal(it.hit.snippet, '请看 官网 和 加粗词语 js const answer = 42;'.replace('js ', '') );
    assert.deepEqual(it.hit.ranges.map(([a, b]) => it.hit.snippet.slice(a, b)), ['加粗词']);
    // 跨记号的词（官网 + 空格 + 和）：纯文本里是连着的
    r = await search(f.b.bob, '官网 和');
    assert.equal(r.messages.items.length, 0, '库里按原文粗筛：跨记号的词在原文里不连续，不命中（已知限制，见 05 §27）');
    r = await search(f.b.bob, 'answer');
    assert.equal(r.messages.items.length, 1);
    assert.deepEqual(r.messages.items[0].hit.ranges.map(([a, b]) => r.messages.items[0].hit.snippet.slice(a, b)), ['answer']);
  });

  test('高亮位置：大小写不敏感、多处命中、长文本截成 120 码元带「…」且偏移含前缀；表情符号不被切开', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const long = `${'前面的话'.repeat(20)}**Hello** 😀 world, hello again. ${'后面的话'.repeat(30)}`;
    await say(f.b.alice, d.id, long);
    const r = await search(f.b.bob, 'hello');
    const { snippet, ranges } = r.messages.items[0].hit;
    assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
    assert.ok(snippet.length <= 120 + 2);
    assert.deepEqual(ranges.map(([a, b]) => snippet.slice(a, b)), ['Hello', 'hello']);
    assert.ok(!/[\ud800-\udbff]$|^[\udc00-\udfff]/.test(snippet.slice(1, -1)), '不切开代理对');
    assert.ok(snippet.includes('😀'));
    // 纯函数：İ 这类小写后变长的字符不让位置错开
    const t = 'İİ abc İİ ABC';
    assert.deepEqual(findAll(t, 'abc').map(([a, b]) => t.slice(a, b)), ['abc', 'ABC']);
    assert.deepEqual(makeSnippet('短文本 abc', [[4, 7]]), { snippet: '短文本 abc', ranges: [[4, 7]] });
  });

  test('短词（LIKE）与长词（FTS5）同样按纯文本复核；复核丢掉的行不占页，翻页接着扫；一页没扫够时 nextCursor 仍给', async () => {
    let T = Date.now();
    f = await family({ now: () => T });
    const send = async (text) => { T += 2000; return say(f.b.alice, d.id, text); }; // 发送限速每分钟 60 条：推进假时钟
    const d = await dm(f.b.alice, f.users.bob.id);
    for (let i = 0; i < 3; i++) await send(`link-token 真的第 ${i} 条`);
    for (let i = 0; i < 45; i++) await send(`[点这里](http://x.example/link-token/${i})`);
    for (const q of ['link-token', 'ex']) {
      const r = await search(f.b.bob, q);
      assert.equal(r.engine, q === 'ex' ? 'like' : 'fts5');
      if (q === 'ex') { assert.equal(r.messages.items.length, 0); continue; }
      assert.equal(r.messages.items.length, 3, '45 条只在链接地址里命中的被丢掉，仍扫到更早的 3 条');
      assert.equal(r.messages.nextCursor, null);
      assert.deepEqual(r.messages.items.map((x) => x.text), ['link-token 真的第 2 条', 'link-token 真的第 1 条', 'link-token 真的第 0 条']);
    }
    // 扫了 SEARCH_MAX_PASSES 轮仍一条都没有：items 为空但 nextCursor 给，顺着取下去能取到
    for (let i = 0; i < SEARCH_MAX_PASSES * 20; i++) await send(`[点这里](http://y.example/ghost-word/${i})`);
    await send('ghost-word 在这里');
    for (let i = 0; i < SEARCH_MAX_PASSES * 20; i++) await send(`[点这里](http://y.example/ghost-word/b${i})`);
    let r = await search(f.b.bob, 'ghost-word');
    assert.equal(r.messages.items.length, 0);
    assert.ok(r.messages.nextCursor);
    r = await search(f.b.bob, 'ghost-word', r.messages.nextCursor);
    assert.deepEqual(r.messages.items.map((x) => x.text), ['ghost-word 在这里']);
  });

  test('隐形墨水的消息：命中但不给 snippet（hit 为 null），不泄露原文；撤回的、别人的会话照旧搜不到', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ink = (await say(f.b.alice, d.id, '**悄悄话** 暗号', { effect: { kind: 'bubble', name: 'invisible' } })).body.message;
    const r = await search(f.b.bob, '暗号');
    assert.equal(r.messages.items.length, 1);
    assert.equal(r.messages.items[0].hit, null);
    assert.equal((await search(f.b.carol, '暗号')).messages.items.length, 0);
    await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${ink.id}?for=all`);
    assert.equal((await search(f.b.bob, '暗号')).messages.items.length, 0);
  });
});
