// 0.6.29 videofix 第三轮：照片（Emby 来源、库里全是视频）浏览时 NWEB 对 Emby 的压力。
// 照 产品决定 前后的操作写脚本：在查看器里从第 1 个视频起每秒翻一个、翻 15 个（每个都起播），再回网格滚两屏。
// 两种客户端：
//   iOS 式：HEVC .mov 走直通；先探 bytes=0-1，再开一条不带终点的 Range 一直读（播放中），翻走时断开；
//          「不守规矩」版翻走时不断开（WebKit 没及时取消、或页面里的 <video> 没拆掉）。
//   桌面式：走 HLS（master → main → 3 个分片），翻走时什么都不说（现在的前端就是这样）。
// Emby 替身数每类请求、同时开着的直通流、同时在跑的转码（ffmpeg）。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { serve } from '@hono/node-server';
import { startEmbyDouble } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const N = 40;
let emby, nweb, server;
const users = [];

function seed(e) {
  e.addLib({ id: 'lib-home', name: '家里', type: 'homevideos' });
  for (let i = 1; i <= N; i++) {
    e.addItem({
      Id: `v${i}`, Name: `IMG_${1000 + i}.MOV`, Type: 'Video', MediaType: 'Video', ParentId: 'lib-home', PremiereDate: new Date(Date.UTC(2025, 0, 1) - i * 3600_000).toISOString(),
      RunTimeTicks: 300_000_000, Container: 'mov', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 }],
    });
  }
}

async function setup(nUsers = 1) {
  emby = await startEmbyDouble();
  seed(emby);
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }) });
  await nweb.addUser({ username: 'boss', password: 'admin-nweb-password', role: 'admin' });
  const boss = browser(nweb);
  await boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'admin-nweb-password' } });
  assert.equal((await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home' } })).status, 200);
  users.length = 0;
  for (let i = 0; i < nUsers; i++) {
    const name = `fam${i}`;
    emby.addUser({ name, pw: `emby-${name}-secret-pw` });
    await nweb.addUser({ username: name, password: `${name}-nweb-password` });
    const b = browser(nweb);
    assert.equal((await b.req('POST', '/api/auth/signin', { json: { username: name, password: `${name}-nweb-password` } })).status, 200);
    assert.equal((await b.req('PUT', '/api/emby/binding', { json: { username: name, password: `emby-${name}-secret-pw` } })).status, 200);
    users.push(b);
  }
  emby.state.requests.length = 0;
}

afterEach(async () => {
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  server = null;
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
});

// Emby 收到的请求按类别数
function tally() {
  const t = {};
  for (const r of emby.state.requests) {
    const p = r.path;
    const k = /\/Videos\/[^/]+\/stream$/.test(p) ? 'direct-stream'
      : /master\.m3u8$/.test(p) ? 'hls-master' : /main\.m3u8$/.test(p) ? 'hls-variant' : /\.ts$/.test(p) ? 'hls-segment'
        : /\/PlaybackInfo$/.test(p) ? 'playback-info' : /\/Images\//.test(p) ? 'image'
          : p === '/Videos/ActiveEncodings' ? 'stop-transcode' : /^\/Sessions\/Playing/.test(p) ? 'session-report' : 'metadata';
    t[k] = (t[k] ?? 0) + 1;
  }
  return t;
}
const active = () => [...emby.state.transcodes.values()].filter((x) => x.active).length;
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return fn(); };

// 一个「流」：在进程内发请求，读到第一块就停，返回一个断开的办法（cancel = 浏览器取消这个请求）
async function openStream(b, path, range) {
  const res = await b.req0('GET', path, { range });
  const reader = res.body?.getReader();
  if (reader) await reader.read();
  return { status: res.status, close: () => reader?.cancel().catch(() => {}) };
}

// browser() 的 req 会把响应读完；这里要能只读一块，所以直接走 app.request 并带上同一个 Cookie
function streamClient(b) {
  b.req0 = (method, path, { range } = {}) => nweb.app.request(path, { method, headers: { cookie: b.cookie, ...(range ? { range } : {}) } });
  return b;
}

async function iosViewer(b, { leaky = false, swipe = 15 } = {}) {
  let open = [];
  for (let i = 1; i <= swipe; i++) {
    const d = (await b.req('GET', `/api/photos/v${i}`)).body;
    for (const s of open) if (!leaky) await s.close();
    if (!leaky) open = [];
    const probe = await openStream(b, d.video.playback.direct, 'bytes=0-1');
    await probe.close();
    open.push(await openStream(b, d.video.playback.direct, 'bytes=0-'));
  }
  return open;
}
async function hlsViewer(b, { swipe = 15, leave = false } = {}) {
  let prev = null;
  for (let i = 1; i <= swipe; i++) {
    if (prev && leave) await b.req('DELETE', `${prev}`); // 翻走时告诉后端（前端要加的调用）
    const d = (await b.req('GET', `/api/photos/v${i}`)).body;
    const master = await b.req('GET', `${d.video.playback.hls}?quality=orig`);
    const variant = master.bytes.toString().split('\n').find((l) => l && !l.startsWith('#'));
    const main = await b.req('GET', `/api/photos/v${i}/hls/${variant}`);
    for (const seg of main.bytes.toString().split('\n').filter((l) => /\.ts/.test(l) && !l.startsWith('http'))) await b.req('GET', `/api/photos/v${i}/hls/${seg}`);
    prev = `/api/photos/v${i}/hls`; // DELETE 这个地址 = 离开
  }
  return prev;
}
async function gridScroll(b) {
  const p1 = (await b.req('GET', '/api/photos?limit=15')).body;
  const p2 = (await b.req('GET', `/api/photos?limit=15&cursor=${p1.nextCursor}`)).body;
  const p3 = (await b.req('GET', `/api/photos?limit=15&cursor=${p2.nextCursor}`)).body;
  for (const it of [...p1.items, ...p2.items, ...p3.items]) await b.req('GET', it.thumb);
}

describe('3a. 照着 Owner 的操作测：每个动作 NWEB 让 Emby 做了什么', () => {
  test('网格和缩略条只取图，不碰视频流', async () => {
    await setup();
    const b = streamClient(users[0]);
    await gridScroll(b);
    const t = tally();
    console.log('[load] grid 3 screens x 15 video tiles:', JSON.stringify(t));
    assert.equal((t['direct-stream'] ?? 0) + (t['hls-master'] ?? 0) + (t['hls-segment'] ?? 0) + (t['playback-info'] ?? 0), 0);
    assert.equal(t.image, 40); // 库里一共 40 个视频，三屏取完
  });

  test('iOS 式、守规矩（翻走就断开）：每个视频 2 次直通请求，同时开着的不超过 1 条', async () => {
    await setup();
    emby.state.streamHold = true;
    const b = streamClient(users[0]);
    const open = await iosViewer(b);
    await until(() => emby.state.openStreams <= 1);
    console.log('[load] ios viewer x15, polite:', JSON.stringify(tally()), 'peakStreams', emby.state.peakStreams);
    assert.equal(tally()['direct-stream'], 30);
    for (const s of open) await s.close();
  });

  test('iOS 式、不守规矩（翻走不断开）：同一个人同时开着的上游直通流最多 4 条，多的从最早的断开', async () => {
    await setup();
    emby.state.streamHold = true;
    const b = streamClient(users[0]);
    const open = await iosViewer(b, { leaky: true });
    await until(() => emby.state.openStreams <= 4);
    console.log('[load] ios viewer x15, leaky:', JSON.stringify(tally()), 'open', emby.state.openStreams, 'peak', emby.state.peakStreams);
    assert.ok(emby.state.openStreams <= 4, `还开着 ${emby.state.openStreams} 条`);
    for (const s of open) await s.close();
  });

  test('桌面式 HLS，翻走不说：新的一个起播就停掉这个人上一个转码；同时在跑的转码最多 1 个；被停掉的会话再来要分片，NWEB 自己回 404、不让 Emby 重起转码', async () => {
    await setup();
    const b = streamClient(users[0]);
    await hlsViewer(b);
    const t = tally();
    console.log('[load] hls viewer x15, silent:', JSON.stringify(t), 'active', active(), 'peak', emby.state.peakTranscodes);
    assert.equal(active(), 1, '只剩眼前这一个');
    assert.ok(emby.state.peakTranscodes <= 1, `峰值 ${emby.state.peakTranscodes}`);
    assert.equal(t['stop-transcode'], 14);
    // 第 1 个视频的旧分片又被要了一次（页面里没拆掉的 <video>、或系统播放器的预读）
    const before = emby.state.requests.length;
    const stale = await b.req('GET', '/api/photos/v1/hls/hls1/main/1.ts?PlaySessionId=ps-1');
    assert.equal(stale.status, 404);
    assert.equal(emby.state.requests.length, before, '没有去问 Emby');
    assert.equal(emby.state.restartedTranscodes, 0);
  });

  test('翻走时前端告诉后端（DELETE …/hls）：这个人的转码当场停掉，最后一个也不留', async () => {
    await setup();
    const b = streamClient(users[0]);
    const last = await hlsViewer(b, { leave: true });
    assert.equal((await b.req('DELETE', last)).status, 200);
    assert.equal(active(), 0);
    assert.equal((await b.req('DELETE', last)).status, 200, '重复说也没关系');
  });
});

describe('3b. 浏览器断开时，上游 Emby 的请求也断开', () => {
  test('真的起一个 NWEB 服务（127.0.0.1），客户端读一块就断：Emby 那边的连接在 2 秒内关掉', async () => {
    await setup();
    emby.state.streamHold = true;
    const port = 9711;
    server = serve({ fetch: nweb.app.fetch, hostname: '127.0.0.1', port });
    await new Promise((r) => server.once('listening', r));
    const cookie = users[0].cookie;
    await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/photos/v1/stream?mode=direct', headers: { cookie, range: 'bytes=0-' } }, (res) => {
        assert.equal(res.statusCode, 206);
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => {});
      req.end();
      setTimeout(() => reject(new Error('no data')), 3000);
    });
    assert.ok(await until(() => emby.state.closedStreams >= 1 && emby.state.openStreams === 0), `上游还开着：open=${emby.state.openStreams}`);
  });
});
