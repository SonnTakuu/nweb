// 刷图（套图）：NWeb（真代码）↔ Emby 替身。设计见 03-媒体来源.md「刷图（套图）」。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { makeNweb, browser, leaves } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';
import { STOCK, KEEP_DONE, SET_SIZE, FAV_MAX } from '../../src/media/photo-sets.mjs';

const ADMIN_PW = 'admin-nweb-password';
const ALICE_PW = 'alice-nweb-password';
const BOB_PW = 'bob-nweb-password';
const EMBY_ADMIN_PW = 'emby-admin-secret-pw';
const EMBY_ALICE_PW = 'emby-alice-secret-pw';

let emby, nweb;

// photos：照片库里额外加多少张照片（放在 bulk 文件夹下，另加 5 段视频）。
async function setup({ readState = 'emby', photos = 120 } = {}) {
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addItem({ Id: 'f-bulk', Name: 'bulk', Type: 'Folder', IsFolder: true, ParentId: 'lib-photos', ImageTags: {} });
  for (let i = 0; i < photos; i++) {
    emby.addItem({ Id: `b${i}`, Name: `B${i}.JPG`, Type: 'Photo', MediaType: 'Photo', ParentId: 'f-bulk', Width: i % 3 ? 4000 : 3000, Height: i % 3 ? 3000 : 4000 });
  }
  for (let i = 0; i < 5; i++) emby.addItem({ Id: `bv${i}`, Name: `V${i}.MP4`, Type: 'Video', MediaType: 'Video', ParentId: 'f-bulk', RunTimeTicks: 10_000_000 });
  emby.addUser({ name: 'embyadmin', pw: EMBY_ADMIN_PW, admin: true });
  emby.addUser({ name: 'alice', pw: EMBY_ALICE_PW, libs: ['lib-photos', 'lib-home2'] });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }) });
  await nweb.addUser({ username: 'boss', password: ADMIN_PW, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: ALICE_PW });
  await nweb.addUser({ username: 'bob', password: BOB_PW });
}

afterEach(async () => {
  await nweb?.app.photoSets.idle();
  nweb?.cleanup();
  await emby?.close();
  nweb = null; emby = null;
});

async function login(username, password) {
  const b = browser(nweb);
  const r = await b.req('POST', '/api/auth/signin', { json: { username, password } });
  assert.equal(r.status, 200);
  return b;
}

async function configured(photos = 'lib-photos') {
  const admin = await login('boss', ADMIN_PW);
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: EMBY_ADMIN_PW } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: photos } })).status, 200);
  return admin;
}

async function alice() {
  const b = await login('alice', ALICE_PW);
  assert.equal((await b.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: EMBY_ALICE_PW } })).status, 200);
  return b;
}

const aliceId = () => 'eu-alice';
const ud = (id) => emby.ud(aliceId(), id);
const isPhoto = (id) => emby.state.items.get(id)?.Type === 'Photo';
const rowOf = (body, mode) => body.modes.find((m) => m.mode === mode);
const itemsOf = async (b, id) => (await b.req('GET', `/api/sets/${id}`)).body;
const dbSets = (where = '1=1') => nweb.db.prepare(`SELECT * FROM nweb_set WHERE ${where}`).all();
const dbItems = (setId) => nweb.db.prepare('SELECT item_id FROM nweb_set_item WHERE set_id = ? ORDER BY seq').all(setId).map((r) => r.item_id);

// 对替身的 /Users/*/Items 调用：每次都必须带 Limit（≤ 上限）且不计数。
function assertNoFullScan(fromIndex = 0, max = 100) {
  const list = emby.state.requests.slice(fromIndex).filter((r) => /^\/Users\/[^/]+\/Items$/.test(r.path));
  for (const r of list) {
    assert.ok(r.query.Limit !== undefined, `有不带 Limit 的列表调用：${JSON.stringify(r.query)}`);
    assert.ok(Number(r.query.Limit) <= max, `Limit 超过 ${max}：${r.query.Limit}`);
    assert.equal(r.query.EnableTotalRecordCount, 'false');
  }
  assert.equal(emby.state.countedQueries ?? 0, 0, '出现了计数的查询');
  return list;
}

describe('刷图：访问者', () => {
  test('未登录 401；未绑定 403 emby_not_bound；没有匿名入口', async () => {
    await setup();
    await configured();
    const anon = browser(nweb);
    assert.equal((await anon.req('GET', '/api/sets')).status, 401);
    assert.equal((await anon.req('GET', '/api/public/sets')).status, 404);
    const bob = await login('bob', BOB_PW);
    for (const [m, p, json] of [['GET', '/api/sets'], ['POST', '/api/sets', { mode: 'random' }], ['GET', '/api/sets/1'], ['PUT', '/api/sets/1', { pos: 1 }], ['DELETE', '/api/sets/1']]) {
      const r = await bob.req(m, p, json ? { json } : {});
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.body.error.code, 'emby_not_bound');
    }
  });

  test('照片库没设 → 404 photos_unavailable；别人的套图 404 set_not_found', async () => {
    await setup();
    const admin = await configured();
    const a = await alice();
    const shelf = await a.req('GET', '/api/sets');
    const id = rowOf(shelf.body, 'random').sets[0].id;
    // boss 自己绑定 embyadmin 后也看不到 alice 的套图
    assert.equal((await admin.req('PUT', '/api/emby/binding', { json: { username: 'embyadmin', password: EMBY_ADMIN_PW } })).status, 200);
    assert.equal((await admin.req('GET', `/api/sets/${id}`)).body.error.code, 'set_not_found');
    assert.equal((await admin.req('DELETE', `/api/sets/${id}`)).status, 404);
    await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: null } });
    const r = await a.req('GET', '/api/sets');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'photos_unavailable');
  });
});

describe('刷图：书架与组成', () => {
  test('书架形状：四个模式一行一个；智能无 AI 时明示随机降级；打开书架同步给每行 1 套，后台补到 K 套；不返回计数', async () => {
    await setup({ photos: 400 });
    await configured();
    const a = await alice();
    const r = await a.req('GET', '/api/sets');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.modes.map((m) => m.mode), ['surprise', 'random', 'mixed', 'smart']);
    assert.equal(rowOf(r.body, 'smart').available, true);
    assert.equal(rowOf(r.body, 'smart').degraded, true);
    for (const mode of ['surprise', 'random', 'mixed', 'smart']) {
      const row = rowOf(r.body, mode);
      assert.equal(row.available, true);
      assert.ok(row.sets.length >= 1, mode);
      const s = row.sets[0];
      assert.equal(s.state, 'new');
      assert.equal(s.pos, 0);
      assert.equal(s.total, SET_SIZE);
      assert.equal(s.short, false);
      assert.match(s.cover.thumb, /^\/api\/photos\/[^/]+\/image\?size=thumb&v=/);
      assert.ok(s.peek.length <= 3 && s.peek.length > 0);
      assert.ok(!s.peek.some((p) => p.id === s.cover.id));
      assert.ok(s.cover.h > s.cover.w, '封面优先竖图');
      assert.ok(typeof s.createdAt === 'string');
    }
    assert.deepEqual(leaves(r.body).keys.filter((k) => /count/i.test(k)), [], '书架里出现了计数字段'); // 查键名，不在含随机 id 的整段文本里搜
    await nweb.app.photoSets.idle();
    const r2 = await a.req('GET', '/api/sets');
    for (const mode of ['surprise', 'random', 'mixed', 'smart']) assert.equal(rowOf(r2.body, mode).sets.filter((s) => s.state === 'new').length, STOCK, mode);
    // 0.5.0：stocking —— 第一次打开时后台还在补（每行只有 1 套未开始），补满后为 false
    for (const mode of ['surprise', 'random', 'mixed', 'smart']) {
      assert.equal(rowOf(r.body, mode).stocking, true, `${mode} 第一次应在补货`);
      assert.equal(rowOf(r2.body, mode).stocking, false, `${mode} 补满后不再补货`);
    }
    // 0.5.0：ETag / If-None-Match —— 内容没变 304（没有正文），变了 200 新 ETag
    await nweb.app.photoSets.idle();
    const e1 = await a.req('GET', '/api/sets');
    const tag = e1.headers.get('etag');
    assert.match(tag, /^W\/"[A-Za-z0-9_-]{22}"$/);
    const same = await a.req('GET', '/api/sets', { headers: { 'if-none-match': tag } });
    assert.deepEqual([same.status, same.bytes.length, same.headers.get('etag')], [304, 0, tag]);
    assert.equal((await a.req('GET', '/api/sets', { headers: { 'if-none-match': `"other", ${tag.slice(2)}` } })).status, 304, '多个 ETag、强弱比较都认');
    assert.equal((await a.req('GET', '/api/sets', { headers: { 'if-none-match': '"nope"' } })).status, 200);
    const sid = rowOf(e1.body, 'random').sets[0].id;
    assert.equal((await a.req('PUT', `/api/sets/${sid}`, { json: { pos: 3 } })).status, 200);
    const changed = await a.req('GET', '/api/sets', { headers: { 'if-none-match': tag } });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get('etag'), tag);
    await nweb.app.photoSets.idle(); // 改了阅读位置会触发后台补货，等它做完再数 Emby 请求
    // 封面图片能取到（套图成员已记进越权缓存，不再多问 Emby）
    const before = emby.state.requests.length;
    const img = await nweb.app.request(rowOf(r2.body, 'random').sets[0].cover.thumb, { headers: { cookie: a.cookie } });
    assert.equal(img.status, 200);
    assert.ok(!emby.state.requests.slice(before).some((q) => q.path.endsWith('/Items')));
    assertNoFullScan();
  });

  test('惊喜：收藏 ≤ 10、未读 ≥ 30、共 40 张、只有照片、不重复；随机：40 张全是未读；混合：40 张照片（不论已读）', async () => {
    await setup({ photos: 200 });
    await configured();
    for (let i = 0; i < 25; i++) ud(`b${i}`).IsFavorite = true;         // 25 张收藏
    for (let i = 25; i < 100; i++) ud(`b${i}`).Played = true;           // 75 张已读
    for (const v of ['bv0', 'bv1']) ud(v).IsFavorite = true;            // 收藏的视频不能进套图
    const a = await alice();
    const shelf = (await a.req('GET', '/api/sets')).body;
    const check = async (mode) => {
      const d = await itemsOf(a, rowOf(shelf, mode).sets[0].id);
      const ids = d.items.map((x) => x.id);
      assert.equal(ids.length, SET_SIZE, mode);
      assert.equal(new Set(ids).size, ids.length, `${mode} 有重复`);
      assert.ok(ids.every(isPhoto), `${mode} 混进了非照片`);
      assert.ok(d.items.every((x) => x.kind === 'photo'));
      return d;
    };
    const s = await check('surprise');
    const favs = s.items.filter((x) => x.fav).length;
    const unread = s.items.filter((x) => !x.fav && !x.read).length;
    assert.equal(favs, FAV_MAX);
    assert.equal(unread, SET_SIZE - FAV_MAX);
    assert.ok(unread >= 30);
    const r = await check('random');
    assert.ok(r.items.every((x) => !x.read && !x.fav), '随机里混进了已读或收藏');
    const m = await check('mixed');
    assert.ok(m.items.every((x) => typeof x.read === 'boolean'));
    // 成员带路径、文件名、宽高、三种尺寸
    const it = r.items[0];
    // 替身的库里除了 bulk/ 还有别的目录，随机抽到哪张都可能：只断言路径是「相对库根的目录/文件名」且与 fileName 对得上
    assert.match(it.fileName, /^[^/]+\.JPG$/);
    assert.ok(!it.path.endsWith(it.fileName) && !it.path.startsWith('/') && !it.path.includes('\\'), it.path); // 0.5.0：path 只给相对库根的目录
    assert.ok(it.w > 0 && it.h > 0 && it.preview.includes('size=preview') && it.original.includes('size=original'));
    assertNoFullScan();
  });

  test('同一用户未完成的各套之间不重复（库够大时）；抽样请求带 SortBy=Random 和过滤、Limit 有上限', async () => {
    await setup({ photos: 600 });
    await configured();
    const a = await alice();
    const mark = emby.state.requests.length;
    await a.req('GET', '/api/sets');
    await nweb.app.photoSets.idle();
    const all = dbSets("state != 'done'");
    assert.equal(all.length, STOCK * 4);
    const seen = new Set();
    for (const s of all) for (const id of dbItems(s.id)) { assert.ok(!seen.has(id), `跨套重复：${id}`); seen.add(id); }
    const calls = assertNoFullScan(mark);
    const samples = calls.filter((q) => q.query.SortBy === 'Random');
    assert.ok(samples.length >= all.length);
    assert.ok(samples.some((q) => q.query.IsPlayed === 'false' && q.query.IsFavorite === 'false'), '未读抽样要交给 Emby 过滤');
    assert.ok(samples.some((q) => q.query.IsFavorite === 'true'), '惊喜要抽收藏');
    assert.ok(samples.every((q) => q.query.Recursive === 'true' && q.query.IncludeItemTypes === 'Photo' && q.query.ParentId === 'lib-photos'));
    // 每生成一套的请求数：随机 1 次、混合 1 次；惊喜 2 次（收藏 + 未读），没有收藏、且已有别的未完成套时多 1 次（收藏的宽松抽样）
    assert.ok(samples.length <= 8 * STOCK, `抽样请求 ${samples.length} 次`);
  });

  test('未读不够：先放宽为「非收藏的任意照片」；仍不够就少于 40 张成套（short）', async () => {
    await setup({ photos: 50 });
    await configured();
    // 50 + 种子数据里的 9 张 = 59 张照片；全部标已读，只留 15 张未读，2 张收藏
    for (const [id, it] of emby.state.items) if (it.Type === 'Photo') ud(id).Played = true;
    for (let i = 0; i < 15; i++) ud(`b${i}`).Played = false;
    ud('b20').IsFavorite = true; ud('b21').IsFavorite = true;
    const a = await alice();
    const r = await a.req('POST', '/api/sets', { json: { mode: 'random' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.total, SET_SIZE);
    assert.equal(r.body.short, false);
    const d = await itemsOf(a, r.body.id);
    assert.equal(d.items.filter((x) => !x.read && !x.fav).length, 15, '未读的 15 张都要用上');
    assert.ok(d.items.every((x) => !x.fav), '放宽后也不含收藏');
    // 再要一套：未读的 15 张都在上一套里——先抽不和别的套重复的，不够再允许跨套重复（尽量不重复），所以还是满 40 张
    const r2 = await a.req('POST', '/api/sets', { json: { mode: 'random' } });
    assert.equal(r2.status, 201);
    assert.equal(r2.body.short, false);
    const d2 = await itemsOf(a, r2.body.id);
    assert.equal(d2.items.filter((x) => !x.read && !x.fav).length, 15, '未读优先于已读，即使跨套重复');
    assert.equal(new Set(d2.items.map((x) => x.id)).size, SET_SIZE);
  });

  test('库里照片不到 40 张：少于 40 张也成套（short），不含视频；一张照片都没有：409 sets_empty、书架行为空', async () => {
    await setup({ photos: 0 }); // 种子数据里照片库有 9 张照片和 2 段视频
    const admin = await configured();
    const a = await alice();
    for (const mode of ['surprise', 'random', 'mixed', 'smart']) {
      const r = await a.req('POST', '/api/sets', { json: { mode } });
      assert.equal(r.status, 201, mode);
      assert.equal(r.body.total, 9);
      assert.equal(r.body.short, true);
      const d = await itemsOf(a, r.body.id);
      assert.ok(d.items.every((x) => isPhoto(x.id)));
    }
    emby.removeItem('h-photo');
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home2' } })).status, 200);
    const r = await a.req('POST', '/api/sets', { json: { mode: 'random' } });
    assert.equal(r.body.error.code, 'sets_empty');
    const shelf = await a.req('GET', '/api/sets');
    assert.equal(shelf.status, 200);
    assert.ok(shelf.body.modes.every((m) => m.sets.length === 0));
    // 抽空之后自动补货暂停（不在每次打开书架时都问 Emby）
    const before = emby.state.requests.length;
    await a.req('GET', '/api/sets');
    await nweb.app.photoSets.idle();
    assert.ok(!emby.state.requests.slice(before).some((q) => q.query.SortBy === 'Random'));
  });

  test('NWEB_READ_STATE=local：未读在 NWeb 侧过滤（不交给 Emby 的 IsPlayed），本地已读的不进随机', async () => {
    await setup({ readState: 'local', photos: 80 });
    await configured();
    const a = await alice();
    for (let i = 0; i < 60; i++) assert.equal((await a.req('PUT', `/api/photos/b${i}/read`, { json: { read: true } })).status, 200);
    ud('b70').Played = true; // Emby 的已读在 local 模式下不算
    const mark = emby.state.requests.length;
    const r = await a.req('POST', '/api/sets', { json: { mode: 'random' } });
    assert.equal(r.status, 201);
    const d = await itemsOf(a, r.body.id);
    const ids = d.items.map((x) => x.id);
    // 照片共 89 张（80 + 种子 9），本地已读 60 → 未读 29，全部进套（b70 在 Emby 里已读，local 模式下不算）；不够 40 → 放宽补 11 张（非收藏任意）
    assert.equal(ids.length, SET_SIZE);
    assert.equal(d.items.filter((x) => !x.read).length, 29);
    assert.ok(ids.includes('b70'));
    const calls = assertNoFullScan(mark).filter((q) => q.query.SortBy === 'Random');
    assert.ok(calls.every((q) => q.query.IsPlayed === undefined), 'local 模式不能把未读交给 Emby');
    assert.ok(calls.length <= 4 + 3, `轮数有上限，实际 ${calls.length}`);
    // 标记为已读完：写本地状态表，不写 Emby
    const before = emby.state.requests.filter((q) => q.path.includes('/PlayedItems/')).length;
    const done = await a.req('PUT', `/api/sets/${r.body.id}`, { json: { state: 'done' } });
    assert.equal(done.status, 200);
    assert.equal(done.body.markedRead, 29);
    assert.equal(emby.state.requests.filter((q) => q.path.includes('/PlayedItems/')).length, before);
    const d2 = await itemsOf(a, r.body.id);
    assert.ok(d2.items.every((x) => x.read));
  });
});

describe('刷图：并发、备货、状态', () => {
  test('并发打开书架和手动要套：不超额、不重复', async () => {
    await setup({ photos: 600 });
    await configured();
    const a = await alice();
    await Promise.all([
      ...Array.from({ length: 5 }, () => a.req('GET', '/api/sets')),
      ...Array.from({ length: 5 }, () => a.req('POST', '/api/sets', { json: { mode: 'random' } })),
      ...Array.from({ length: 3 }, () => a.req('POST', '/api/sets', { json: { mode: 'surprise' } })),
    ]);
    await nweb.app.photoSets.idle();
    for (const mode of ['surprise', 'random', 'mixed', 'smart']) {
      assert.equal(dbSets(`mode = '${mode}' AND state = 'new'`).length, STOCK, mode);
    }
    const seen = new Set();
    for (const s of dbSets()) for (const id of dbItems(s.id)) { assert.ok(!seen.has(id), `重复 ${id}`); seen.add(id); }
    // 满了再要 → 409 sets_stock_full；未知模式 400
    assert.equal((await a.req('POST', '/api/sets', { json: { mode: 'mixed' } })).body.error.code, 'sets_stock_full');
    assert.equal((await a.req('POST', '/api/sets', { json: { mode: 'smart' } })).body.error.code, 'sets_stock_full');
    assert.equal((await a.req('POST', '/api/sets', { json: { mode: 'nope' } })).body.error.code, 'bad_mode');
    assert.equal((await a.req('POST', '/api/sets', { json: { mode: 'random', x: 1 } })).status, 400);
  });

  test('状态流转：PUT pos → 阅读中；pos 只增不减、封顶 total-1；GET 详情没有副作用', async () => {
    await setup();
    await configured();
    const a = await alice();
    const id = rowOf((await a.req('GET', '/api/sets')).body, 'mixed').sets[0].id;
    await itemsOf(a, id);
    assert.equal(dbSets(`id = ${id}`)[0].state, 'new', '取详情（离线缓存会自动取）不改状态');
    let r = await a.req('PUT', `/api/sets/${id}`, { json: { pos: 0 } });
    assert.equal(r.body.state, 'reading');
    assert.ok(r.body.startedAt);
    r = await a.req('PUT', `/api/sets/${id}`, { json: { pos: 20 } });
    assert.equal(r.body.pos, 20);
    r = await a.req('PUT', `/api/sets/${id}`, { json: { pos: 5 } });
    assert.equal(r.body.pos, 20, 'pos 不回退');
    r = await a.req('PUT', `/api/sets/${id}`, { json: { pos: 999 } });
    assert.equal(r.body.pos, SET_SIZE - 1);
    for (const bad of [{ pos: -1 }, { pos: 1.5 }, { state: 'new' }, {}, { pos: 1, other: true }]) {
      assert.equal((await a.req('PUT', `/api/sets/${id}`, { json: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await a.req('PUT', '/api/sets/abc', { json: { pos: 1 } })).status, 404);
    // 另一套：直接 state:reading（首次打开）
    const id2 = rowOf((await a.req('GET', '/api/sets')).body, 'random').sets[0].id;
    assert.equal((await a.req('PUT', `/api/sets/${id2}`, { json: { state: 'reading' } })).body.state, 'reading');
  });

  test('标记为已读完：剩下的未读全部标已读（收藏不动）；部分失败 → 502 且不置完成，重试只写剩下的；完成后补货', async () => {
    await setup({ photos: 600 });
    await configured();
    const a = await alice();
    const shelf = (await a.req('GET', '/api/sets')).body;
    await nweb.app.photoSets.idle();
    const id = rowOf(shelf, 'mixed').sets[0].id;
    const members = dbItems(id);
    ud(members[0]).Played = true;      // 读过的不再写
    ud(members[1]).IsFavorite = true;  // 收藏的不标已读
    emby.state.failPlayed = new Set([members[2], members[3]]);
    const writes = () => emby.state.requests.filter((q) => q.method === 'POST' && q.path.includes('/PlayedItems/')).map((q) => q.path.split('/').pop());
    const w0 = writes().length;
    let r = await a.req('PUT', `/api/sets/${id}`, { json: { pos: 39, state: 'done' } });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'set_done_partial');
    assert.equal(dbSets(`id = ${id}`)[0].state, 'new', '部分失败不置完成');
    assert.equal(writes().length - w0, SET_SIZE - 2);
    assert.ok(!writes().slice(w0).includes(members[0]) && !writes().slice(w0).includes(members[1]));
    emby.state.failPlayed = new Set();
    const w1 = writes().length;
    r = await a.req('PUT', `/api/sets/${id}`, { json: { state: 'done' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'done');
    assert.equal(r.body.markedRead, 2);
    assert.deepEqual(writes().slice(w1).sort(), [members[2], members[3]].sort());
    assert.ok(members.every((m, i) => i === 1 || ud(m).Played));
    assert.equal(ud(members[1]).Played, false);
    // 再标一次：幂等，不再写
    const w2 = writes().length;
    assert.equal((await a.req('PUT', `/api/sets/${id}`, { json: { state: 'done' } })).status, 200);
    assert.equal(writes().length, w2);
    // 完成后后台补货：mixed 又有 K 套未开始；完成的那套留在行尾
    await nweb.app.photoSets.idle();
    const row = rowOf((await a.req('GET', '/api/sets')).body, 'mixed');
    assert.equal(row.sets.filter((s) => s.state === 'new').length, STOCK);
    assert.equal(row.sets.at(-1).id, id);
    assert.equal(row.sets.at(-1).state, 'done');
  });

  test('放弃一套：删除、不改已读，补货；已完成的每模式只留最近 N 套', async () => {
    await setup({ photos: 400 });
    await configured();
    const a = await alice();
    await a.req('GET', '/api/sets');
    await nweb.app.photoSets.idle();
    const id = dbSets("mode = 'random'")[0].id;
    const members = dbItems(id);
    ud(members[0]).Played = true;
    const r = await a.req('DELETE', `/api/sets/${id}`);
    assert.deepEqual(r.body, { id, deleted: true });
    assert.equal(dbItems(id).length, 0);
    assert.equal(ud(members[0]).Played, true);
    assert.ok(members.slice(1).every((m) => !ud(m).Played));
    await nweb.app.photoSets.idle();
    assert.equal(dbSets("mode = 'random' AND state = 'new'").length, STOCK);
    // 连着完成 N+1 套 mixed
    for (let i = 0; i <= KEEP_DONE; i++) {
      const s = dbSets("mode = 'mixed' AND state = 'new' ORDER BY created_at, id")[0];
      assert.equal((await a.req('PUT', `/api/sets/${s.id}`, { json: { state: 'done' } })).status, 200);
      await nweb.app.photoSets.idle();
    }
    assert.equal(dbSets("mode = 'mixed' AND state = 'done'").length, KEEP_DONE);
  });

  test('管理员换了照片库：旧套图不再出现并被删除，书架按新库重新生成', async () => {
    await setup();
    const admin = await configured();
    const a = await alice();
    const old = rowOf((await a.req('GET', '/api/sets')).body, 'mixed').sets[0].id;
    await nweb.app.photoSets.idle();
    // 换成 VLOG 库（homevideos，里面只有 1 张照片）
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home2' } })).status, 200);
    assert.equal((await a.req('GET', `/api/sets/${old}`)).body.error.code, 'set_not_found');
    const shelf = (await a.req('GET', '/api/sets')).body;
    assert.equal(dbSets("library_id = 'lib-photos'").length, 0, '旧库的套图要删掉');
    // 新库只有 1 张照片：每行一套、每套 1 张（short；跨套重复是允许的）
    const s = rowOf(shelf, 'mixed').sets[0];
    assert.equal(s.total, 1);
    assert.equal(s.short, true);
    assert.equal(s.cover.id, 'h-photo');
  });

  test('成员照片被删除：详情里滤掉并修正 total 和 pos，不整套报错；全部没了则清掉这一套', async () => {
    await setup();
    await configured();
    const a = await alice();
    const id = rowOf((await a.req('GET', '/api/sets')).body, 'mixed').sets[0].id;
    const members = dbItems(id);
    await a.req('PUT', `/api/sets/${id}`, { json: { pos: 10 } });
    const atPos = members[10];
    emby.removeItem(members[3]);
    emby.removeItem(members[30]);
    const d = await itemsOf(a, id);
    assert.equal(d.total, SET_SIZE - 2);
    assert.equal(d.items.length, SET_SIZE - 2);
    assert.equal(d.items[d.pos].id, atPos, 'pos 仍指向原来那张');
    const row = rowOf((await a.req('GET', '/api/sets')).body, 'mixed').sets.find((s) => s.id === id);
    assert.equal(row.total, SET_SIZE - 2);
    // 全部删光
    for (const m of members) emby.removeItem(m);
    const d2 = await itemsOf(a, id);
    assert.equal(d2.total, 0);
    assert.deepEqual(d2.items, []);
    assert.equal(dbSets(`id = ${id}`).length, 0);
  });

  test('Emby 暂时连不上：书架照常返回已有的套图（生成失败不让整个书架失败）', async () => {
    await setup();
    await configured();
    const a = await alice();
    await a.req('GET', '/api/sets');
    await nweb.app.photoSets.idle();
    // 放弃 mixed 的全部未开始，然后让下一次抽样失败
    for (const s of dbSets("mode = 'mixed'")) await a.req('DELETE', `/api/sets/${s.id}`);
    await nweb.app.photoSets.idle();
    for (const s of dbSets("mode = 'mixed'")) nweb.db.prepare('DELETE FROM nweb_set WHERE id = ?').run(s.id);
    // 下一次抽样请求断开连接（photoLibrary 有缓存，不会先用掉 failNext）
    emby.state.failNext = 'down';
    const r = await a.req('GET', '/api/sets');
    assert.equal(r.status, 200);
    assert.ok(rowOf(r.body, 'random').sets.length >= 1);
  });
});
