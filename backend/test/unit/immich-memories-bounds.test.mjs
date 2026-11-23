import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createImmichSource } from '../../src/media/immich.mjs';

const cred = { apiKey: 'test-double-only-key' };
const source = (fetchImpl) => createImmichSource({
  baseUrl: 'http://unit.invalid', guard: { check: async () => {} }, fetchImpl,
});

test('列表跳过坏回忆并安全记录，更新仍严格拒绝', async () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  const good = {
    id, ownerId: id, type: 'on_this_day', isSaved: false, data: { year: 2020 }, assets: [],
    memoryAt: '2020-01-01', createdAt: '2020-01-01', updatedAt: '2020-01-01',
  };
  const logs = [];
  const src = createImmichSource({
    baseUrl: 'http://unit.invalid', guard: { check: async () => {} },
    fetchImpl: async (_url, opts) => Response.json(opts.method === 'PUT' ? { ...good, id: 'private-marker' } : [good, { ...good, id: 'private-marker' }]),
    log: (...args) => logs.push(args),
  });
  assert.deepEqual((await src.searchMemories(cred, { size: 2 })).map((m) => m.id), [id]);
  assert.equal(logs.length, 1);
  assert.ok(!JSON.stringify(logs).includes('private-marker'));
  await assert.rejects(src.updateMemory(cred, id, {}), (e) => e.kind === 'upstream');
});

test('回忆资产的异常EXIF不会阻断同页合法条目', async () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  const good = {
    id, ownerId: id, type: 'on_this_day', isSaved: false, data: { year: 2020 }, assets: [],
    memoryAt: '2020-01-01', createdAt: '2020-01-01', updatedAt: '2020-01-01',
  };
  const broken = { ...good, assets: [{
    id, type: 'IMAGE', exifInfo: {
      exifImageWidth: 10, exifImageHeight: 20,
      orientation: { toString: null, valueOf: null },
    },
  }] };
  const logs = [];
  const src = createImmichSource({
    baseUrl: 'http://unit.invalid', guard: { check: async () => {} },
    fetchImpl: async () => Response.json([broken, good]), log: (line) => logs.push(line),
  });
  assert.deepEqual((await src.searchMemories(cred, { size: 2 })).map((memory) => memory.id), [id]);
  assert.deepEqual(logs, ['Immich：跳过格式错误的回忆']);
});

test('错误状态先映射并取消响应体，绝不读取大响应', async () => {
  for (const [status, kind] of [[400, 'bad_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [302, 'unavailable'], [500, 'upstream']]) {
    let reads = 0;
    let cancelled = false;
    const src = source(async () => new Response(new ReadableStream({
      pull(controller) { reads++; controller.enqueue(new Uint8Array(4097)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status }));
    await assert.rejects(src.memoryStatistics(cred, {}), (e) => e.kind === kind && e.status === status);
    assert.equal(reads, 0);
    assert.equal(cancelled, true);
  }
});

test('回忆响应体字节上限在解析前拒绝，取消读取', async () => {
  for (const [method, max] of [['searchMemories', 32 * 1024 * 1024], ['memoryStatistics', 4096]]) {
    let cancelled = false;
    const src = source(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(max + 1)); },
      cancel() { cancelled = true; },
    })));
    await assert.rejects(src[method](cred, { size: 1 }), (e) => e.kind === 'upstream');
    assert.equal(cancelled, true);
  }
});

test('回忆空分块流也在32768块后停止', async () => {
  let pulls = 0;
  let cancelled = false;
  const src = source(async () => new Response(new ReadableStream({
    pull(controller) { pulls++; controller.enqueue(new Uint8Array(0)); },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(src.searchMemories(cred, { size: 1 }), (e) => e.kind === 'upstream');
  assert.ok(pulls <= 32770); // ReadableStream最多预取一块。
  assert.equal(cancelled, true);
});

test('恰好32768个数据块允许，32769个拒绝', async () => {
  for (const count of [32768, 32769]) {
    let sent = 0;
    const src = source(async () => new Response(new ReadableStream({
      pull(controller) {
        if (sent === count) { controller.close(); return; }
        controller.enqueue(new TextEncoder().encode(sent++ === 0 ? '[]' : ' '));
      },
    })));
    if (count === 32768) assert.deepEqual(await src.searchMemories(cred, { size: 1 }), []);
    else await assert.rejects(src.searchMemories(cred, { size: 1 }), (e) => e.kind === 'upstream');
  }
});

test('回忆统计坏形状/列表超条数拒绝', async () => {
  for (const body of [{ total: -1 }, { total: '1' }, null]) {
    await assert.rejects(source(async () => Response.json(body)).memoryStatistics(cred, {}), (e) => e.kind === 'upstream');
  }
  for (const body of [null, {}, 'bad']) {
    await assert.rejects(source(async () => Response.json(body)).searchMemories(cred, { size: 1 }), (e) => e.kind === 'upstream');
  }
  await assert.rejects(source(async () => Response.json([{}, {}])).searchMemories(cred, { size: 1 }), (e) => e.kind === 'upstream');
});

test('真实本地HTTP响应头后卡住，15秒超时仍释放调用', { timeout: 20000 }, async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    res.write('[');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const src = createImmichSource({
      baseUrl: `http://127.0.0.1:${server.address().port}`, guard: { check: async () => {} },
    });
    await assert.rejects(src.searchMemories(cred, { size: 1 }), (e) => e.kind === 'unavailable');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
