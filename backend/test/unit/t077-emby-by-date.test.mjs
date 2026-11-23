// T-077：MINI 接 Emby 后照片库「始终没有照片」。真实 Emby 4.10.2 的行为（MINI 的库上实测）写进了替身：
//   列表不在 Fields 里点名 PremiereDate 就不返回；PremiereDate 为空的条目在升降序里都排在最后。
// 要点：listByDate 不能「空页却带游标」；没有拍摄时间的按文件日期（DateCreated）排在合适位置，不丢不重。
// 另：取图 / 取流在慢存储上超时、5xx 要退避重试；同一张图的并发请求合并成一次，缩略图走小并发队列。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { createEmbySource } from '../../src/media/emby.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

let emby, src, cred;
const LIB = 'lib-photos';

before(async () => {
  emby = await startEmbyDouble();
  emby.addUser({ name: 'fam', pw: 'emby-fam-secret-pw' });
  emby.addLib({ id: LIB, name: '照片', type: 'homevideos' });
  src = createEmbySource({ baseUrl: emby.url, guard: createNetGuard({ allowLoopback: true }), retryDelaysMs: [1, 1], sleep: async () => {} });
  cred = await src.authenticate('fam', 'emby-fam-secret-pw', 'dev-t077');
});
after(async () => { await emby.close?.(); });

const at = (day) => new Date(Date.UTC(2024, 0, 1) + day * 86400_000).toISOString().replace('Z', '0000Z');
let seq = 0;
function reset(spec) {
  for (const [id, it] of [...emby.state.items]) if (it.lib === LIB && it.Type !== 'CollectionFolder') emby.state.items.delete(id);
  for (const { n, taken, createdBase } of spec) {
    for (let i = 0; i < n; i++) {
      const id = `p${++seq}`;
      emby.addItem({
        Id: id, Name: `${id}.JPG`, Type: 'Photo', MediaType: 'Photo', ParentId: LIB, Width: 4000, Height: 3000,
        PremiereDate: taken ? at(taken(i)) : null, DateCreated: at(createdBase + i),
      });
    }
  }
}
async function walk(limit, order = 'desc') {
  const ids = []; const takenAt = []; let cursor = null; let pages = 0;
  do {
    const r = await src.listByDate(cred, { parentId: LIB, recursive: true, kinds: ['photo', 'video'], order, limit }, cursor);
    assert.ok(r.items.length > 0 || r.next === null, '空页不能带游标');
    for (const it of r.items) { ids.push(it.id); takenAt.push(it.takenAt); }
    cursor = r.next;
    assert.ok(++pages < 200, '翻页停不下来');
  } while (cursor);
  return { ids, takenAt, pages };
}
const sortedOk = (xs, order) => xs.every((x, i) => i === 0 || (order === 'desc' ? xs[i - 1] >= x : xs[i - 1] <= x));

describe('照片时间线 listByDate', () => {
  test('全部没有拍摄时间：按文件日期倒序全部出现，不丢不重，不空页带游标', async () => {
    reset([{ n: 230, taken: null, createdBase: 10 }]);
    const r = await walk(100);
    assert.equal(r.ids.length, 230);
    assert.equal(new Set(r.ids).size, 230);
    assert.ok(sortedOk(r.takenAt, 'desc'));
    const a = await walk(100, 'asc');
    assert.equal(a.ids.length, 230);
    assert.ok(sortedOk(a.takenAt, 'asc'));
  });

  test('大库：几千条、有拍摄时间的一路读不完一批；不空页带游标，页数合理；第一页之后不再问总数', async () => {
    reset([{ n: 1500, taken: (i) => 1000 + i, createdBase: 5000 }, { n: 700, taken: null, createdBase: 100 }]);
    emby.state.requests.length = 0;
    const r = await walk(100);
    assert.equal(r.ids.length, 2200);
    assert.equal(new Set(r.ids).size, 2200);
    assert.ok(sortedOk(r.takenAt, 'desc'));
    assert.ok(r.pages <= 30, `页数 ${r.pages}`);
    const counts = emby.state.requests.filter((q) => q.path.endsWith('/Items') && q.query.EnableTotalRecordCount === 'true');
    assert.equal(counts.length, 1, '总数只问一次（第一页），之后随游标带着');
  });

  test('混合：有拍摄时间和没有的按 takenAt（拍摄时间，没有就用文件日期）穿插；升序和降序都对；每页 7 条也不重不漏', async () => {
    reset([{ n: 40, taken: (i) => 20 + i * 2, createdBase: 9000 }, { n: 40, taken: null, createdBase: 21 }]);
    const r = await walk(7);
    assert.equal(r.ids.length, 80);
    assert.equal(new Set(r.ids).size, 80);
    assert.ok(sortedOk(r.takenAt, 'desc'));
    const a = await walk(7, 'asc');
    assert.equal(a.ids.length, 80);
    assert.ok(sortedOk(a.takenAt, 'asc'));
  });

  test('一批读得完（小库 / 相册）不问总数；空库返回空页且没有游标', async () => {
    reset([{ n: 5, taken: (i) => i, createdBase: 1 }, { n: 5, taken: null, createdBase: 3 }]);
    emby.state.requests.length = 0;
    const r = await walk(100);
    assert.equal(r.ids.length, 10);
    assert.equal(emby.state.requests.filter((q) => q.query.EnableTotalRecordCount === 'true').length, 0);
    reset([]);
    const e = await src.listByDate(cred, { parentId: LIB, recursive: true, kinds: ['photo'], order: 'desc', limit: 100 }, null);
    assert.deepEqual([e.items.length, e.next], [0, null]);
  });

  test('请求里带着 PremiereDate（Emby 不点名就不返回）', async () => {
    reset([{ n: 3, taken: (i) => i, createdBase: 1 }]);
    emby.state.requests.length = 0;
    await src.listByDate(cred, { parentId: LIB, recursive: true, kinds: ['photo'], order: 'desc', limit: 10 }, null);
    const q = emby.state.requests.find((x) => x.path.endsWith('/Items'));
    assert.ok(String(q.query.Fields).split(',').includes('PremiereDate'));
  });
});

describe('慢存储：取图重试、合并、限并发', () => {
  function srcWith(fetchImpl, extra = {}) {
    return createEmbySource({ baseUrl: emby.url, guard: createNetGuard({ allowLoopback: true }), fetchImpl, retryDelaysMs: [1, 1], sleep: async () => {}, ...extra });
  }
  const png = () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/jpeg' } });

  test('超时和 502 退避重试后拿到图；404 不重试；重试次数有上限', async () => {
    let n = 0;
    const s = srcWith(async () => { n++; if (n <= 2) { if (n === 1) throw new Error('timeout'); return new Response('x', { status: 502 }); } return png(); });
    const res = await s.fetchImage(cred, 'item1', { maxWidth: 640, maxHeight: 640, quality: 85, tag: 't' });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 4);
    assert.equal(n, 3);
    let m = 0;
    const s404 = srcWith(async () => { m++; return new Response('x', { status: 404 }); });
    await assert.rejects(() => s404.fetchImage(cred, 'item2', { maxWidth: 640 }), (e) => e.kind === 'not_found');
    assert.equal(m, 1);
    let k = 0;
    const sDown = srcWith(async () => { k++; return new Response('x', { status: 502 }); });
    await assert.rejects(() => sDown.fetchImage(cred, 'item3', { maxWidth: 640, tag: 't' }), (e) => e.kind === 'upstream');
    assert.equal(k, 3, '1 次 + 2 次重试');
  });

  test('同一张图的并发请求合并成一次；缩略图同时取的张数不超过上限', async () => {
    let calls = 0, open = 0, peak = 0;
    const s = srcWith(async () => { calls++; open++; peak = Math.max(peak, open); await new Promise((r) => setTimeout(r, 20)); open--; return png(); }, {});
    const same = await Promise.all(Array.from({ length: 8 }, () => s.fetchImage(cred, 'same', { maxWidth: 640, maxHeight: 640, quality: 85, tag: 't' })));
    assert.equal(calls, 1);
    assert.ok(same.every((r) => r.status === 200));
    calls = 0; peak = 0;
    await Promise.all(Array.from({ length: 20 }, (_, i) => s.fetchImage(cred, `img${i}`, { maxWidth: 640, maxHeight: 640, quality: 85, tag: 't' })));
    assert.equal(calls, 20);
    assert.ok(peak <= 6, `同时 ${peak} 张`);
  });

  test('浏览器划走的缩略图（请求方全部取消）不再去 Emby，屏幕上的图不用排在它们后面', async () => {
    const hits = [];
    // 和真 fetch 一样：取消信号到了就中止
    const s = srcWith((url, { signal }) => new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('aborted'));
      hits.push(new URL(url).pathname);
      const t = setTimeout(() => resolve(png()), 50);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
    }));
    const opts = { maxWidth: 640, maxHeight: 640, quality: 85, tag: 't' };
    // 60 张划过去的：发出后立刻取消（前 6 张已占满并发、正在取，后 54 张在排队）
    const gone = Array.from({ length: 60 }, (_, i) => {
      const ctl = new AbortController();
      const p = s.fetchImage(cred, `gone${i}`, opts, { signal: ctl.signal }).then(() => 'ok', (e) => e.kind);
      return { ctl, p };
    });
    // 同一张图两个请求方，只取消一个：另一个照样拿到图，只去 Emby 一次
    const a = new AbortController(), b = new AbortController();
    const shared = [s.fetchImage(cred, 'shared', opts, { signal: a.signal }), s.fetchImage(cred, 'shared', opts, { signal: b.signal })];
    for (const g of gone) g.ctl.abort();
    a.abort();
    const t0 = Date.now();
    const vis = await s.fetchImage(cred, 'visible', opts, { signal: new AbortController().signal });
    const waited = Date.now() - t0;
    assert.equal(vis.status, 200);
    assert.equal((await shared[1]).status, 200);
    await shared[0].catch(() => {});
    const kinds = await Promise.all(gone.map((g) => g.p));
    assert.ok(kinds.every((k) => k !== 'ok'));
    const goneHits = hits.filter((h) => h.includes('/gone')).length;
    assert.ok(goneHits <= 6, `取消的打到 Emby ${goneHits} 次（最多是取消前已经在取的 6 张）`);
    assert.equal(hits.filter((h) => h.includes('/shared')).length, 1);
    assert.ok(waited < 400, `屏幕上的图等了 ${waited}ms`);
    // 取消后再来同一张图：重新取，不接到已取消的那次上
    const again = await s.fetchImage(cred, 'gone59', opts, { signal: new AbortController().signal });
    assert.equal(again.status, 200);
  });

  test('取流（视频直通 / HLS 分片）在拿到响应头之前失败也会重试', async () => {
    let n = 0;
    const s = srcWith(async () => { n++; if (n < 3) return new Response('x', { status: 503 }); return new Response('ok', { status: 200 }); });
    const res = await s.fetchHls(cred, 'v1', 'main.m3u8', '');
    assert.equal(res.status, 200);
    assert.equal(n, 3);
  });
});

test('没带 Tag（条目没有这张图）的取图失败不重试', async () => {
  let n = 0;
  const s = createEmbySource({ baseUrl: emby.url, guard: createNetGuard({ allowLoopback: true }), fetchImpl: async () => { n++; return new Response('x', { status: 500 }); }, retryDelaysMs: [1, 1], sleep: async () => {} });
  await assert.rejects(() => s.fetchImage(cred, 'novideo', { maxWidth: 640 }), (e) => e.kind === 'upstream');
  assert.equal(n, 1);
});
