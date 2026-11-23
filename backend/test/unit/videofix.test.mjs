// 0.6.29 videofix：产品决定 报的两件事。
// A. 「推荐」里出现当前 Emby 账号无权播放的视频：推荐的候选目录和结果按 NWEB 用户缓存（30 分钟 / 10 分钟），
//    换绑 Emby 账号、管理员改启用的视频库、Emby 里改了这个人的库权限后，旧身份算出来的条目还在。
//    不变式：列出来的每个视频条目，当前这个人自己的 Emby 身份都能打开；换绑或改库后，旧身份的东西一条都不出现。
// B. 混合内容库只能按文件夹一层层看：加 view=all（整理后的影片 + 剧集，带元数据），和家庭视频的 view=all 一样。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { seedRecoLibrary } from './reco-fixtures.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const PW = { boss: 'admin-nweb-password', alice: 'alice-nweb-password' };
let emby, nweb, clock, b;

async function setup({ seed = 'reco', enabled = ['lib-movies', 'lib-tv', 'lib-secret'] } = {}) {
  clock = Date.now();
  emby = await startEmbyDouble();
  if (seed === 'reco') seedRecoLibrary(emby, { now: clock }); else seedLibrary(emby);
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  // 同一个家人先后绑定的两个 Emby 账号：旧的什么库都能看，新的只能看电影库
  emby.addUser({ name: 'old', pw: 'emby-old-secret-pw', libs: ['lib-movies', 'lib-tv', 'lib-secret', 'lib-mixed'] });
  emby.addUser({ name: 'kid', pw: 'emby-kid-secret-pw', libs: ['lib-movies'] });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock });
  await nweb.addUser({ username: 'boss', password: PW.boss, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: PW.alice });
  b = {};
  for (const u of ['boss', 'alice']) {
    b[u] = browser(nweb);
    assert.equal((await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: PW[u] } })).status, 200);
  }
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: enabled.map((id) => ({ id })) } })).status, 200);
}

afterEach(async () => {
  try { await nweb?.app.reco.flush(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
});

const bind = async (name) => assert.equal((await b.alice.req('PUT', '/api/emby/binding', { json: { username: name, password: `emby-${name}-secret-pw` } })).status, 200);
const ids = async (surface) => {
  const r = await b.alice.req('GET', `/api/videos/reco?surface=${surface}&limit=50`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.rows ? r.body.rows.flatMap((x) => x.items) : r.body.items).map((x) => x.id);
};
const libOf = (id) => emby.state.items.get(id)?.lib;
// 每一条都要能用当前身份打开详情（打不开 = 用户点了放不了）
async function allPlayable(list) {
  for (const id of list) assert.equal((await b.alice.req('GET', `/api/videos/item/${id}`)).status, 200, `推荐了打不开的 ${id}`);
}

describe('A. 推荐只出当前 Emby 身份能播的条目', () => {
  test('换绑到权限更小的 Emby 账号：为你推荐、猜你现在想看里旧账号的条目立刻消失（不等缓存过期）', async () => {
    await setup();
    await bind('old');
    const before = await ids('home');
    assert.ok(before.some((id) => libOf(id) === 'lib-tv' || libOf(id) === 'lib-secret'), '前提：旧账号的推荐里有剧集或私密库的条目');
    await bind('kid');
    for (const surface of ['home']) {
      const after = await ids(surface);
      assert.ok(after.length > 0);
      assert.deepEqual(after.filter((id) => libOf(id) !== 'lib-movies'), [], `${surface}：换绑后还推荐了新账号看不到的条目`);
      await allPlayable(after);
    }
  });

  test('换绑后：更多类似、离线片单也只用新账号', async () => {
    await setup();
    await bind('old');
    await b.alice.req('GET', '/api/videos/reco/similar/rm-01');
    const off0 = (await b.alice.req('GET', '/api/videos/reco/offline?budgetMb=60000')).body.entries.map((x) => x.id);
    assert.ok(off0.some((id) => libOf(id) !== 'lib-movies'), '前提：旧账号的离线片单里有别的库');
    await bind('kid');
    const sim = (await b.alice.req('GET', '/api/videos/reco/similar/rm-01')).body.items.map((x) => x.id);
    assert.deepEqual(sim.filter((id) => libOf(id) !== 'lib-movies'), []);
    const off = await b.alice.req('GET', '/api/videos/reco/offline?budgetMb=60000');
    assert.equal(off.status, 200);
    assert.deepEqual(off.body.entries.map((x) => x.id).filter((id) => libOf(id) !== 'lib-movies'), []);
  });

  test('管理员停用一个视频库：那个库的条目马上从推荐里消失', async () => {
    await setup();
    await bind('old');
    assert.ok((await ids('home')).some((id) => libOf(id) === 'lib-secret'));
    assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }, { id: 'lib-tv' }] } })).status, 200);
    const after = await ids('home');
    assert.deepEqual(after.filter((id) => libOf(id) === 'lib-secret'), []);
    await allPlayable(after);
  });

  test('Emby 里收回了这个账号的库权限（绑定没变）：库可见性一刷新，推荐就跟着变', async () => {
    await setup();
    await bind('old');
    assert.ok((await ids('home')).some((id) => libOf(id) === 'lib-secret'));
    emby.state.users.find((u) => u.Name === 'old').libs = ['lib-movies'];
    nweb.app.media.clearCaches(); // 等同于 60 秒的库可见性缓存到期
    const after = await ids('home');
    assert.deepEqual(after.filter((id) => libOf(id) !== 'lib-movies'), []);
    await allPlayable(after);
  });

  test('同一个 Emby 账号里某部片看不到了（家长分级 / 标签限制等，不改库）：重新出推荐时按当前身份逐条核对，不推它', async () => {
    await setup();
    await bind('old');
    assert.ok((await ids('home')).includes('rm-07'));
    // 替身里「看不到」= 不在这个账号的可见库里：把这部片挪进一个他看不到的库，模拟 Emby 按分级把它藏起来
    emby.addLib({ id: 'lib-hidden', name: 'hidden', type: 'movies' });
    emby.state.items.get('rm-07').lib = 'lib-hidden';
    nweb.app.media.clearCaches();
    clock += 11 * 60_000; // 结果缓存（10 分钟）到期，目录缓存（30 分钟）还在
    const after = await ids('home');
    assert.ok(!after.includes('rm-07'), '目录缓存里还有这部片，但当前身份已经打不开');
    await allPlayable(after);
  });
});

describe('B. 混合内容库：除了按文件夹，也能按整理后的影片和剧集看', () => {
  test('view=all：递归列出库里的影片、剧集和没归类的视频，不出现文件夹；view=folders 是文件夹', async () => {
    await setup({ seed: 'basic', enabled: ['lib-movies', 'lib-mixed'] });
    await bind('old');
    const all = await b.alice.req('GET', '/api/videos/library/lib-mixed?view=all');
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(all.body.items.map((x) => [x.id, x.kind]).sort(), [['x-movie', 'movie'], ['x-series', 'series'], ['x-video', 'video']]);
    assert.equal(all.body.parentId, null);
    const folders = await b.alice.req('GET', '/api/videos/library/lib-mixed?view=folders');
    assert.ok(folders.body.items.some((x) => x.kind === 'folder'));
    assert.equal((await b.alice.req('GET', '/api/videos/library/lib-movies?view=all')).status, 200, '影片库带 view=all 也不报错');
  });
});
