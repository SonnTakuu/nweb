// T-077 视频半：慢盘下起播不重复打 Emby。
// 同一人同一条目的并发起播（master）合并成一次（再来一次会结束上一个转码）、并发子播放列表合并；
// 全部请求方都取消后上游才取消；排队中的取消直接出队，不再去 Emby。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescer, createLimiter, BusyError } from '../../src/media/util.mjs';
import { startEmbyDouble } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

describe('createCoalescer', () => {
  test('同键并发只跑一次，结果共用', async () => {
    const run = createCoalescer(); let n = 0;
    const fn = async () => { n++; await new Promise((r) => setTimeout(r, 20)); return 'x'; };
    assert.deepEqual(await Promise.all([run('k', undefined, fn), run('k', undefined, fn), run('k', undefined, fn)]), ['x', 'x', 'x']);
    assert.equal(n, 1);
    await run('k', undefined, fn); assert.equal(n, 2, '完成后下一次重新取');
  });
  test('错误一起拿到；之后可以重试', async () => {
    const run = createCoalescer(); let n = 0;
    const fn = async () => { n++; await new Promise((r) => setTimeout(r, 10)); if (n === 1) throw new Error('boom'); return 'ok'; };
    const rs = await Promise.allSettled([run('k', undefined, fn), run('k', undefined, fn)]);
    assert.deepEqual(rs.map((r) => r.status), ['rejected', 'rejected']);
    assert.equal(await run('k', undefined, fn), 'ok');
  });
  test('全部请求方取消才中止上游；还有人等就取完', async () => {
    const run = createCoalescer(); let upstream;
    const fn = (signal) => { upstream = signal; return new Promise((res, rej) => { signal.addEventListener('abort', () => rej(new Error('up-aborted'))); setTimeout(() => res('done'), 60); }); };
    const a = new AbortController(), b = new AbortController();
    const pa = run('k', a.signal, fn), pb = run('k', b.signal, fn);
    a.abort();
    await assert.rejects(pa, { name: 'AbortError' });
    assert.equal(upstream.aborted, false);
    assert.equal(await pb, 'done');
    const c = new AbortController(), d = new AbortController();
    const pc = run('k2', c.signal, fn), pd = run('k2', d.signal, fn);
    c.abort(); d.abort();
    await assert.rejects(pc); await assert.rejects(pd);
    assert.equal(upstream.aborted, true);
  });
  test('有一个请求方没带取消信号就一直取完', async () => {
    const run = createCoalescer(); let up;
    const fn = (s) => { up = s; return new Promise((r) => setTimeout(() => r('v'), 30)); };
    const a = new AbortController();
    const p1 = run('k', a.signal, fn), p2 = run('k', undefined, fn);
    a.abort(); await assert.rejects(p1);
    assert.equal(up.aborted, false); assert.equal(await p2, 'v');
  });
});

describe('limiter 排队中取消出队', () => {
  test('取消的等待者不占名额', async () => {
    const lim = createLimiter({ max: 1, waitMs: 5000 });
    await lim.acquire();
    const ctl = new AbortController();
    const w = lim.acquire(ctl.signal);
    ctl.abort();
    await assert.rejects(w, BusyError);
    lim.release();
    await lim.acquire(); // 名额还在
    assert.equal(lim.running, 1);
  });
});

let emby, nweb, alice;
afterEach(async () => { nweb?.app.hub.stop(); nweb?.cleanup(); await emby?.close(); });
async function setup() {
  emby = await startEmbyDouble();
  emby.addLib({ id: 'lib-home', name: '家里', type: 'homevideos' });
  emby.addItem({ Id: 'v1', Name: 'v1.MOV', Type: 'Video', MediaType: 'Video', ParentId: 'lib-home', DateCreated: '2024-06-01T10:00:00.0000000Z', RunTimeTicks: 600_000_000, Container: 'mov', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, Index: 0 }] });
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'alice', pw: 'emby-alice-secret-pw' });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }) });
  await nweb.addUser({ username: 'boss', password: 'admin-nweb-password', role: 'admin' });
  await nweb.addUser({ username: 'alice', password: 'alice-nweb-password' });
  const boss = browser(nweb); await boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'admin-nweb-password' } });
  alice = browser(nweb); await alice.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'alice-nweb-password' } });
  assert.equal((await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home' } })).status, 200);
  assert.equal((await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'emby-alice-secret-pw' } })).status, 200);
}
const count = (re) => emby.state.requests.filter((r) => re.test(r.path)).length;

describe('HLS 起播并发合并', () => {
  test('慢盘下同时重发 3 次 master：只开一个转码会话（PlaybackInfo 1 次、master 1 次），3 个都拿到同样的列表', async () => {
    await setup();
    const d = (await alice.req('GET', '/api/photos/v1')).body;
    emby.state.delayMs = 150;
    const before = count(/PlaybackInfo$/);
    const rs = await Promise.all([1, 2, 3].map(() => alice.req('GET', `${d.video.playback.hls}?quality=orig`)));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    assert.equal(new Set(rs.map((r) => r.bytes.toString('utf8'))).size, 1);
    assert.ok(rs[0].bytes.toString('utf8').startsWith('#EXTM3U'));
    assert.equal(count(/PlaybackInfo$/) - before, 1, 'PlaybackInfo 只发一次');
    assert.equal(count(/master\.m3u8$/), 1, 'master 只取一次');
    emby.state.delayMs = 0;
    const again = await alice.req('GET', `${d.video.playback.hls}?quality=orig`);
    assert.equal(again.status, 200);
    assert.equal(count(/PlaybackInfo$/) - before, 2, '完成后的新一次起播照常重新开始');
  });
});
