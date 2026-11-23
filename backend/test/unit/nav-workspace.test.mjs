import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { family, openEvents } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';

let f;
afterEach(() => { if (f) { f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const put = (g, json, b = f.b.boss) => b.req('PUT', `/api/admin/instance/${g}`, { json });
const cfg = async () => (await browser(f.nweb).req('GET', '/api/config')).body;
const emptyNames = { en: '', zh: '', ja: '' };
const defaultOrder = ['posts', 'photos', 'videos', 'chat'];

test('权限：两组匿名不能读写恢复，普通用户不能读写恢复；公开配置仍可读', async () => {
  f = await family();
  for (const [g, json, key] of [['workspace', { 'name.en': 'Teams' }, 'name.en'], ['nav', { order: defaultOrder }, 'order']]) {
    for (const [method, path, body] of [['GET', `/api/admin/instance/${g}`], ['PUT', `/api/admin/instance/${g}`, json], ['DELETE', `/api/admin/instance/${g}/${key}`]]) {
      for (const [b, status] of [[browser(f.nweb), 401], [f.b.alice, 403]]) assert.equal((await b.req(method, path, { json: body })).status, status);
    }
  }
  assert.deepEqual((await cfg()).workspace, { name: emptyNames });
  assert.deepEqual((await cfg()).nav, { order: defaultOrder });
});

test('workspace：非法名字/未知键整组拒绝；部分更新不回填其它语言', async () => {
  f = await family();
  assert.equal((await put('workspace', { 'name.en': 'Teams' })).status, 200);
  assert.deepEqual((await cfg()).workspace.name, { en: 'Teams', zh: '', ja: '' });
  for (const bad of [null, 1, true, [], {}, 'x'.repeat(41), 'a|b', 'a{b}', 'bad\u0001name']) {
    const r = await put('workspace', { 'name.en': 'Changed', 'name.zh': bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.body.error.code, 'bad_setting');
    assert.deepEqual((await cfg()).workspace.name, { en: 'Teams', zh: '', ja: '' });
  }
  assert.equal((await put('workspace', { 'name.fr': 'Equipe' })).status, 400);
});

test('nav：全部 24 种合法排列接受，服务名和 slug 不影响键与顺序', async () => {
  f = await family();
  const permutations = (xs) => xs.length ? xs.flatMap((x, i) => permutations(xs.filter((_, n) => n !== i)).map((rest) => [x, ...rest])) : [[]];
  const orders = permutations(defaultOrder);
  assert.equal(orders.length, 24);
  assert.equal((await put('services', { 'photos.name.en': 'Gallery', 'posts.slug': 'notes' })).status, 200);
  for (const order of orders) {
    assert.equal((await put('nav', { order })).status, 200);
    const c = await cfg();
    assert.deepEqual(c.nav.order, order);
    assert.equal(c.services.photos.slug, 'gallery');
    assert.equal(c.services.posts.slug, 'notes');
  }
});

test('SSE：两组写入与恢复仅广播组名；非法和越权请求不广播', async () => {
  f = await family();
  const ev = await openEvents(f.nweb, f.b.alice); await ev.next('ready');
  assert.equal((await put('nav', { order: [] })).status, 400);
  assert.equal((await put('workspace', { 'name.en': 'Teams' }, f.b.alice)).status, 403);
  for (const [g, json, key] of [['workspace', { 'name.en': 'Teams' }, 'name.en'], ['nav', { order: [...defaultOrder].reverse() }, 'order']]) {
    assert.equal((await put(g, json)).status, 200);
    assert.deepEqual((await ev.next('config.changed')).data, { groups: [g] });
    const c = await cfg();
    assert.deepEqual(g === 'workspace' ? c.workspace.name.en : c.nav.order, g === 'workspace' ? 'Teams' : json.order);
    assert.equal((await f.b.boss.req('DELETE', `/api/admin/instance/${g}/${key}`)).status, 200);
    assert.deepEqual((await ev.next('config.changed')).data, { groups: [g] });
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ev.ofType('config.changed').map((e) => e.data), ['workspace', 'workspace', 'nav', 'nav'].map((g) => ({ groups: [g] })));
});

test('schema：workspace 三语输入与 nav 拖动排序的完整形状；所有字典键有三语', async () => {
  f = await family();
  const groups = (await f.b.boss.req('GET', '/api/admin/instance/schema')).body.groups;
  for (const g of ['workspace', 'nav']) {
    const group = groups.find((x) => x.group === g);
    assert.equal(group.storedAs, `nweb_instance_setting:instance.${g}`);
    assert.equal(group.read, 'admin');
    assert.equal(group.write, 'admin');
  }
  const nav = groups.find((g) => g.group === 'nav');
  assert.deepEqual(nav.items, [{
    key: 'order', group: 'nav', type: 'stringList', kind: 'order',
    options: ['photos', 'videos', 'posts', 'chat'].map((value) => ({ value, labelKey: `settings.instance.nav.order.option.${value}`, effective: true })),
    maxItems: 4, maxLength: 6, default: defaultOrder, secret: false, effective: true, scope: 'frontend',
    labelKey: 'settings.instance.nav.order.label', helpKey: 'settings.instance.nav.order.help', resettable: true, env: 'NWEB_NAV_ORDER',
  }]);
  const workspace = groups.find((g) => g.group === 'workspace');
  assert.deepEqual(workspace.items, ['en', 'zh', 'ja'].map((l) => ({
    key: `name.${l}`, group: 'workspace', type: 'string', maxLength: 40, default: '', secret: false, effective: true, scope: 'frontend',
    labelKey: `settings.instance.workspace.name.${l}.label`, helpKey: `settings.instance.workspace.name.${l}.help`, resettable: true,
    hint: '1–40 个字，不含 | { } 和控制字符；留空 = 用该语言前端字典里的默认叫法', hintKey: `settings.instance.workspace.name.${l}.hint`,
  })));
  const dict = JSON.parse(readFileSync(new URL('../fixtures/i18n/i18n-settings-nav-workspace.json', import.meta.url), 'utf8'));
  for (const l of ['en', 'zh', 'ja']) {
    assert.deepEqual(Object.keys(dict[l]).sort(), Object.keys(dict.en).sort());
    for (const g of [workspace, nav]) {
      assert.ok(dict[l][g.titleKey]);
      for (const it of g.items) {
        for (const key of [it.labelKey, it.helpKey, ...(it.hintKey ? [it.hintKey] : []), ...(it.options ?? []).map((o) => o.labelKey)]) assert.ok(dict[l][key], `${l} ${key}`);
        if (it.hint) assert.equal(dict.zh[it.hintKey], it.hint);
      }
    }
  }
});

test('nav：不是恰好四个服务键的全排列就 400 bad_setting，失败不改变值', async () => {
  f = await family();
  for (const order of [[], ['posts'], ['posts', 'photos', 'videos'], ['posts', 'photos', 'videos', 'chat', 'extra'],
    ['posts', 'photos', 'chat', 'chat'], ['posts', 'photos', 'videos', 'nope'], ['POSTS', 'photos', 'videos', 'chat'],
    [' posts', 'photos', 'videos', 'chat'], ['posts', 'photos', 'videos', null], ['posts', 'photos', 'videos', {}],
    'posts,photos,videos,chat', null, true, 4, { 0: 'posts' }]) {
    const r = await put('nav', { order });
    assert.equal(r.status, 400, JSON.stringify(order));
    assert.equal(r.body.error.code, 'bad_setting');
    assert.deepEqual((await cfg()).nav.order, defaultOrder);
  }
});

test('nav：默认动态排首位；全排列写入、读回、持久化与恢复来源', async () => {
  f = await family();
  assert.deepEqual((await cfg()).nav, { order: defaultOrder });
  const view = (await f.b.boss.req('GET', '/api/admin/instance/nav')).body;
  assert.deepEqual(view.values, { order: defaultOrder });
  assert.deepEqual(view.defaults, view.values);
  assert.deepEqual(view.sources, { order: 'default' });
  const order = ['chat', 'videos', 'photos', 'posts'];
  const r = await put('nav', { order });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.values, { order });
  assert.deepEqual(r.body.sources, { order: 'settings' });
  f.nweb.reopen();
  assert.deepEqual((await cfg()).nav, { order });
  const reset = await f.b.boss.req('DELETE', '/api/admin/instance/nav/order');
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.body.sources, { order: 'default' });
  assert.deepEqual((await cfg()).nav, { order: defaultOrder });
});

test('nav：NWEB_NAV_ORDER 提供部署默认值，管理员设置覆盖后恢复到部署值', async () => {
  const miniOrder = ['photos', 'videos', 'posts', 'chat'];
  f = await family({ nav: { order: miniOrder } });
  assert.deepEqual((await cfg()).nav, { order: miniOrder });
  const view = (await f.b.boss.req('GET', '/api/admin/instance/nav')).body;
  assert.deepEqual(view.values, { order: miniOrder });
  assert.deepEqual(view.defaults, { order: defaultOrder });
  assert.deepEqual(view.sources, { order: 'env' });

  const custom = ['chat', 'posts', 'videos', 'photos'];
  assert.equal((await put('nav', { order: custom })).status, 200);
  assert.deepEqual((await cfg()).nav, { order: custom });
  assert.equal((await f.b.boss.req('DELETE', '/api/admin/instance/nav/order')).status, 200);
  assert.deepEqual((await cfg()).nav, { order: miniOrder });
  assert.equal((await f.b.boss.req('GET', '/api/admin/instance/nav')).body.sources.order, 'env');
});

test('workspace：公开默认空串；三语独立读写、清空与恢复来源，重开保留', async () => {
  f = await family();
  assert.deepEqual((await cfg()).workspace, { name: emptyNames });
  const view = (await f.b.boss.req('GET', '/api/admin/instance/workspace')).body;
  assert.deepEqual(view.values, { 'name.en': '', 'name.zh': '', 'name.ja': '' });
  assert.deepEqual(view.defaults, view.values);
  assert.deepEqual(view.sources, { 'name.en': 'default', 'name.zh': 'default', 'name.ja': 'default' });
  const names = { en: 'Teams', zh: '家族内', ja: '家族内' };
  const r = await put('workspace', Object.fromEntries(Object.entries(names).map(([l, v]) => [`name.${l}`, v])));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sources, { 'name.en': 'settings', 'name.zh': 'settings', 'name.ja': 'settings' });
  assert.deepEqual((await cfg()).workspace, { name: names });
  f.nweb.reopen();
  assert.deepEqual((await cfg()).workspace.name, names);
  for (const l of ['en', 'zh', 'ja']) {
    const cleared = await put('workspace', { [`name.${l}`]: '' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.sources[`name.${l}`], 'settings');
    names[l] = '';
    assert.deepEqual((await cfg()).workspace.name, names);
    const reset = await f.b.boss.req('DELETE', `/api/admin/instance/workspace/name.${l}`);
    assert.equal(reset.status, 200);
    assert.equal(reset.body.sources[`name.${l}`], 'default');
  }
});
