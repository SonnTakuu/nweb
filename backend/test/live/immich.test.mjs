// 对着真 Immich（最新版，现在是 3.4.1）跑的照片来源测试。由运维在测试箱里一次性起的 Immich 上执行（卡 T1：两个互为家庭共享的测试用户）：
//
//   NWEB_TEST_IMMICH_URL=http://<测试箱>:2283 \
//   NWEB_TEST_IMMICH_A_EMAIL=... NWEB_TEST_IMMICH_A_PASS=... \   测试用户 A（凭据从 Shared 保险库取，不写进命令历史以外的地方）
//   NWEB_TEST_IMMICH_B_EMAIL=... NWEB_TEST_IMMICH_B_PASS=... \   测试用户 B，和 A 互为伙伴并「显示在时间线」
//   [NWEB_TEST_IMMICH_WRITE=1]                                  打开写回实验（对 A 的一张照片收藏再取消、评分写 5 再改回）
//   [NWEB_TEST_IMMICH_ALLOW_LOOPBACK=1]                         Immich 和测试跑在同一台机器、地址是 127.0.0.1 / localhost 时才设（生产守卫默认禁回环）
//   node --test --test-concurrency=1 test/live/immich.test.mjs
//
// 缺一个变量整组跳过。默认只读。用来核对 13 里标【未确认】的点（POST /api-keys 的返回体、/timeline/* 的形状、伙伴照片能不能写评分、
// filter.rating 对没评分的照片怎么算、回收站里的条目用 Key 还取不取得到），结果打印出来抄进 docs/15。不打印 Key 和密码。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser } from '../unit/helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const E = process.env;
const URL_ = E.NWEB_TEST_IMMICH_URL;
const skip = !(URL_ && E.NWEB_TEST_IMMICH_A_EMAIL && E.NWEB_TEST_IMMICH_A_PASS && E.NWEB_TEST_IMMICH_B_EMAIL && E.NWEB_TEST_IMMICH_B_PASS);
if (skip) console.log('需要真 Immich：请设置 NWEB_TEST_IMMICH_URL、NWEB_TEST_IMMICH_A_EMAIL/PASS、NWEB_TEST_IMMICH_B_EMAIL/PASS（本组已跳过）');
const WRITE = E.NWEB_TEST_IMMICH_WRITE === '1';
const opts = { skip, concurrency: 1 };

let nweb, admin, a, b;

async function login(username, password) {
  const br = browser(nweb);
  assert.equal((await br.req('POST', '/api/auth/signin', { json: { username, password } })).status, 200);
  return br;
}

before(async () => {
  if (skip) return;
  // 测试箱在内网：守卫照常（内网、Tailscale 段放行，回环和云元数据禁止）。
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'local' }, mediaGuard: createNetGuard({ selfHosts: ['nweb.test'], allowLoopback: E.NWEB_TEST_IMMICH_ALLOW_LOOPBACK === '1' }) });
  await nweb.addUser({ username: 'boss', password: 'boss-live-pw-1', role: 'admin' });
  await nweb.addUser({ username: 'ua', password: 'ua-live-pw-1' });
  await nweb.addUser({ username: 'ub', password: 'ub-live-pw-1' });
  admin = await login('boss', 'boss-live-pw-1');
});
after(async () => {
  if (skip) return;
  for (const br of [a, b]) if (br) await br.req('DELETE', '/api/immich/binding'); // 吊销测试时建的 NWEB Key
  nweb.cleanup();
});

test('管理员测试连接、保存、切到 Immich', opts, async () => {
  const t1 = await admin.req('POST', '/api/admin/media/immich/test', { json: { url: URL_ } });
  console.log('测试连接：', JSON.stringify({ status: t1.status, version: t1.body.version, warnings: t1.body.warnings, features: t1.body.features }));
  assert.equal(t1.status, 200, JSON.stringify(t1.body));
  assert.equal((await admin.req('PUT', '/api/admin/media/immich', { json: { url: URL_ } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich' } })).status, 200);
});

test('两个成员各自用邮箱密码绑定（真 POST /api-keys 的返回体）', opts, async () => {
  a = await login('ua', 'ua-live-pw-1');
  b = await login('ub', 'ub-live-pw-1');
  const ra = await a.req('PUT', '/api/immich/binding', { json: { email: E.NWEB_TEST_IMMICH_A_EMAIL, password: E.NWEB_TEST_IMMICH_A_PASS } });
  console.log('A 绑定：', ra.status, JSON.stringify({ ...ra.body, email: undefined }));
  assert.equal(ra.status, 200);
  assert.equal((await b.req('PUT', '/api/immich/binding', { json: { email: E.NWEB_TEST_IMMICH_B_EMAIL, password: E.NWEB_TEST_IMMICH_B_PASS } })).status, 200);
});

test('时间线：A 看到自己的加 B 的（合并、不带归属）；取一桶；取一张缩略图', opts, async () => {
  const tl = await a.req('GET', '/api/photos/timeline');
  assert.equal(tl.status, 200);
  console.log('时间线：', tl.body.buckets.length, '个月，共', tl.body.total, '项');
  const own = await a.req('GET', '/api/photos/timeline?partners=0');
  console.log('只看自己的：', own.body.total, '项（应少于合并的', tl.body.total, '项）');
  if (!tl.body.buckets.length) return;
  const one = await a.req('GET', `/api/photos/timeline/${tl.body.buckets[0].key}`);
  assert.equal(one.status, 200);
  const it = one.body.items[0];
  console.log('一项的键：', Object.keys(it).sort().join(','));
  assert.ok(!('owner' in it) && !('ownerId' in it), '网格条目里不该有归属字段');
  const img = await nweb.app.request(it.thumb, { headers: { cookie: a.cookie } });
  console.log('缩略图：', img.status, img.headers.get('content-type'), img.headers.get('cache-control'));
  assert.equal(img.status, 200);
  const partnerItem = one.body.items.find((x) => x.mine === false);
  if (partnerItem) {
    const d = await a.req('GET', `/api/photos/${partnerItem.id}`);
    console.log('伙伴的照片详情：owner =', JSON.stringify(d.body.owner), 'can =', JSON.stringify(d.body.can));
  } else console.log('第一个月里没有伙伴的照片，跳过伙伴详情');
});

test('写回实验（NWEB_TEST_IMMICH_WRITE=1）：自己的收藏来回、评分 5 再改回；伙伴的照片写评分会怎样', { ...opts, skip: skip || !WRITE }, async () => {
  const tl = (await a.req('GET', '/api/photos/timeline')).body;
  const items = (await a.req('GET', `/api/photos/timeline/${tl.buckets[0].key}`)).body.items;
  const mine = items.find((x) => x.mine && x.kind === 'photo');
  if (mine) {
    const before = (await a.req('GET', `/api/photos/${mine.id}`)).body;
    assert.equal((await a.req('PUT', `/api/photos/${mine.id}/fav`, { json: { fav: !before.fav } })).body.fav, !before.fav);
    assert.equal((await a.req('PUT', `/api/photos/${mine.id}/fav`, { json: { fav: before.fav } })).body.fav, before.fav);
    const s = await nweb.app.media.photoRefs.onPostReferences('live-test', a.userId ?? nweb.app.store.users.list().find((u) => u.username === 'ua').id, { added: [{ source: 'library', id: mine.id, type: 'photo' }] });
    console.log('评分写 5：', JSON.stringify(s), '原评分', before.rating);
    // 改回：直接经适配器写原值（-1..5 或 null）
    const im = nweb.app.media.immich; const v = im.viewer(nweb.app.store.users.list().find((u) => u.username === 'ua').id);
    await im.call(() => v.src.updateAsset(v.cred, mine.id, { rating: before.rating ?? null }), { viewer: v });
  }
  const partner = items.find((x) => !x.mine && x.kind === 'photo');
  if (partner) {
    const s = await nweb.app.media.photoRefs.onPostReferences('live-test-2', nweb.app.store.users.list().find((u) => u.username === 'ua').id, { added: [{ source: 'library', id: partner.id, type: 'photo' }] });
    console.log('伙伴的照片写评分（应写不上、只进名单）：', JSON.stringify(s));
  }
});
