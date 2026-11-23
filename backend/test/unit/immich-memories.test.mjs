import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startImmichDouble } from './immich-double.mjs';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { setupImmich } from './immich-helpers.mjs';

const base = '/api/photos/memories';

test('回忆入口只对拥有读取和统计权限的绑定开放，all同样有效', async () => {
  const { t, dad } = await setup();
  try {
    for (const [permissions, expected] of [
      [[], false], [['memory.read'], false], [['memory.statistics'], false],
      [['memory.read', 'memory.statistics'], true], [['all'], true],
    ]) {
      t.nweb.db.prepare('UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?')
        .run(JSON.stringify(permissions), t.users.dad.id);
      const response = await dad.req('GET', '/api/media/config');
      assert.equal(response.body.photos.features.memories, expected, JSON.stringify(permissions));
    }
    assert.equal(t.nweb.app.media.immich.features(t.users.kid.id).memories, false);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('回忆列表和统计同时请求，封面最多四条并行且顺序不变', async () => {
  const { t, dad } = await setup();
  try {
    const im = t.nweb.app.media.immich;
    const v = im.viewer(t.users.dad.id);
    for (let i = 0; i < 100; i++) {
      t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    }
    const rows = await v.src.searchMemories(v.cred, { page: 1, size: 100 });
    let started = 0;
    let release;
    const together = new Promise((resolve) => { release = resolve; });
    const timer = setTimeout(release, 200);
    async function upstream(value) {
      started++;
      if (started === 2) release();
      await together;
      assert.equal(started, 2, '列表与统计应在任一完成前同时启动');
      return value;
    }
    v.src.searchMemories = () => upstream(rows);
    v.src.memoryStatistics = () => upstream(rows.length);
    let running = 0;
    let peak = 0;
    let calls = 0;
    im.gridItems = async () => {
      running++;
      calls++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return [];
    };
    try {
      const response = await dad.req('GET', `${base}?limit=100`);
      assert.equal(response.status, 200);
      assert.equal(calls, 100);
      assert.equal(peak, 4);
      assert.deepEqual(response.body.items.map((item) => item.id), rows.map((item) => item.id));
    } finally {
      clearTimeout(timer);
    }
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('坏回忆跳过仍返回好条目，并通过服务日志记录且不泄露内容', async () => {
  const { t, dad } = await setup();
  try {
    const good = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const broken = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    broken.data = { year: 'private-invalid-year' };
    const response = await dad.req('GET', base);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.items.map((item) => item.id), [good.id]);
    assert.ok(t.nweb.logs.some((line) => line.includes('跳过格式错误的回忆')));
    assert.ok(!t.nweb.logs.join('\n').includes('private-invalid-year'));
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('rating网格复用有界索引，150页停止且缓存复用', async () => {
  const t = await setupImmich();
  try {
    await t.connect({ readState: 'rating' });
    const dad = await t.bound('dad');
    const memory = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const v = t.nweb.app.media.immich.viewer(t.users.dad.id);
    let calls = 0;
    v.src.searchPage = async (cred, opts) => {
      calls++;
      assert.equal(opts.size, 1000);
      assert.ok(opts.page <= 50);
      return { items: [], nextPage: opts.page + 1 };
    };
    assert.equal((await dad.req('GET', base)).status, 200);
    assert.equal(calls, 150);
    assert.equal((await dad.req('GET', `${base}/${memory.id}/items`)).status, 200);
    assert.equal(calls, 150);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('合法大写UUID读取和修改同一回忆', async () => {
  const { t, dad } = await setup();
  try {
    const memory = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const path = `${base}/${memory.id.toUpperCase()}`;
    assert.equal((await dad.req('GET', path)).body.id, memory.id);
    assert.equal((await dad.req('PATCH', path, { json: { isSaved: true } })).body.isSaved, true);
    assert.equal((await dad.req('DELETE', path)).status, 200);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

async function setup() {
  const t = await setupImmich();
  await t.connect();
  const dad = await t.bound('dad');
  return { t, dad };
}

test('替身按主人、有效日期筛选，分页后过滤空回忆而统计包含空回忆', async () => {
  const im = await startImmichDouble();
  try {
    const owner = im.addUser({ email: 'a@test', password: 'password' });
    const other = im.addUser({ email: 'b@test', password: 'password' });
    const asset = im.addAsset(owner);
    const key = im.issueKey(owner);
    const first = im.addMemory(owner, { assets: [], memoryAt: '2024-11-17T00:00:00.000Z' });
    const second = im.addMemory(owner, { assets: [asset], memoryAt: '2023-11-17T00:00:00.000Z' });
    im.addMemory(other, { assets: [asset] });
    const get = async (path) => {
      const res = await fetch(`${im.url}/api${path}`, { headers: { 'x-api-key': key.secret } });
      assert.equal(res.status, 200);
      return res.json();
    };
    assert.deepEqual(await get('/memories?for=2026-11-17&page=1&size=1&order=desc'), []);
    assert.equal((await get('/memories?for=2026-11-17&page=2&size=1&order=desc'))[0].id, second.id);
    assert.equal((await get('/memories/statistics?for=2026-11-17')).total, 2);
    assert.ok(im.state.memories.has(first.id));
  } finally {
    await im.close();
  }
});

test('列表支持多年、生日和筛选；空页仍按统计翻页', async () => {
  const { t, dad } = await setup();
  try {
    const { im, fam } = t;
    im.addMemory(fam.dad, { assets: [], memoryAt: '2025-11-17T00:00:00.000Z' });
    const old = im.addMemory(fam.dad, {
      assets: [fam.dadPlain], data: { year: 2023 }, memoryAt: '2023-11-17T00:00:00.000Z',
    });
    const birthday = im.addMemory(fam.dad, {
      assets: [fam.dadGps], type: 'birthday', isSaved: true,
      data: { year: 1990, personId: randomUUID(), personName: 'Alex' },
      memoryAt: '2022-11-17T00:00:00.000Z',
    });
    im.resetRequests();
    const first = await dad.req('GET', `${base}?for=2026-11-17&page=1&limit=1`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.items, []);
    assert.equal(first.body.nextPage, 2);
    assert.equal(im.count('/memories', 'GET'), 2);
    const second = await dad.req('GET', `${base}?for=2026-11-17&page=2&limit=1`);
    assert.equal(second.body.items[0].id, old.id);
    assert.equal(second.body.items[0].year, 2023);
    const filtered = await dad.req('GET', `${base}?type=birthday&isSaved=true`);
    assert.equal(filtered.body.items[0].id, birthday.id);
    assert.equal(filtered.body.items[0].personName, 'Alex');
    assert.equal(filtered.body.items[0].year, 1990);
    const query = im.state.requests.find((r) => r.path === '/memories').query;
    assert.equal(query.order, 'desc');
    assert.equal(query.size, '1');
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('参数严格校验及第1000页截断标记', async () => {
  const { t, dad } = await setup();
  try {
    for (const query of ['for=2023-02-29', 'for=2024-02-30', 'for=2026-1-01',
      'page=0', 'page=1001', 'limit=0', 'limit=101', 'page=1&page=2',
      'unknown=x', 'isSaved=yes', 'type=other']) {
      const response = await dad.req('GET', `${base}?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(response.body.error.code, 'bad_request');
    }
    assert.equal((await dad.req('GET', `${base}?for=2024-02-29`)).status, 200);
    for (let i = 0; i < 1001; i += 1) {
      t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    }
    const end = await dad.req('GET', `${base}?page=1000&limit=1`);
    assert.equal(end.status, 200, JSON.stringify(end.body));
    assert.equal(end.body.nextPage, null);
    assert.equal(end.body.partial, true);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('照片切页、安全投影和不可见资产过滤', async () => {
  const { t, dad } = await setup();
  try {
    const { im, fam } = t;
    const hidden = im.addAsset(fam.dad, { hiddenPerson: true });
    const memory = im.addMemory(fam.dad, {
      assets: [fam.dadPlain, fam.dadGps, fam.dadArchived, fam.dadTrashed, fam.dadLocked, hidden],
    });
    const card = await dad.req('GET', `${base}/${memory.id}`);
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.count, 2);
    assert.ok(card.body.covers.length <= 3);
    const first = await dad.req('GET', `${base}/${memory.id}/items?limit=1`);
    const second = await dad.req('GET', `${base}/${memory.id}/items?limit=1&page=2`);
    assert.equal(first.status, 200);
    assert.equal(first.body.nextPage, 2);
    assert.equal(second.body.nextPage, null);
    assert.deepEqual(new Set([...first.body.items, ...second.body.items].map((item) => item.id)),
      new Set([fam.dadPlain.id, fam.dadGps.id]));
    const serialized = JSON.stringify([card.body, first.body, second.body]);
    for (const secret of ['ownerId', '/usr/src/app/upload', im.url]) {
      assert.ok(!serialized.includes(secret));
    }
    for (const query of ['limit=0', 'limit=251', 'page=1001', 'limit=1&limit=2', 'bad=1']) {
      assert.equal((await dad.req('GET', `${base}/${memory.id}/items?${query}`)).status, 400, query);
    }
    const lookup = im.state.requests.findLast((r) => r.path === '/memories');
    assert.equal(lookup.query.id, memory.id);
    assert.equal(lookup.query.size, '1');
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('标记已看、保存及删除记录不删除照片；不支持隐藏', async () => {
  const { t, dad } = await setup();
  try {
    const memory = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const path = `${base}/${memory.id}`;
    for (const json of [{}, { hidden: true }, { hideAt: '2027-01-01T00:00:00Z' },
      { seenAt: null }, { seenAt: '2026-02-30T00:00:00Z' }, { isSaved: 'true' }]) {
      assert.equal((await dad.req('PATCH', path, { json })).status, 400, JSON.stringify(json));
    }
    const patch = await dad.req('PATCH', path, {
      json: { seenAt: '2026-11-17T01:30:00.000Z', isSaved: true },
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal(patch.body.seenAt, '2026-11-17T01:30:00.000Z');
    assert.equal(patch.body.isSaved, true);
    const deleted = await dad.req('DELETE', path);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { id: memory.id, deleted: true });
    assert.ok(t.im.state.assets.has(t.fam.dadPlain.id));
    assert.equal((await dad.req('GET', path)).body.error.code, 'memory_not_found');
    const features = (await dad.req('GET', '/api/media/config')).body.photos.features;
    assert.equal(features.memories, true);
    assert.equal(features.memoryHide, false);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('未登录、未绑定、伙伴和陌生人隔离', async () => {
  const { t, dad } = await setup();
  try {
    const mom = await t.bound('mom');
    const kid = await t.login('kid');
    const own = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const partner = t.im.addMemory(t.fam.mom, { assets: [t.fam.momA] });
    const stranger = t.im.addMemory(t.fam.stranger, { assets: [t.fam.strangerPhoto] });
    assert.equal((await t.nweb.app.request(base)).status, 401);
    assert.equal((await kid.req('GET', base)).body.error.code, 'immich_not_bound');
    assert.deepEqual((await dad.req('GET', base)).body.items.map((m) => m.id), [own.id]);
    for (const memory of [partner, stranger]) {
      for (const method of ['GET', 'DELETE']) {
        const response = await dad.req(method, `${base}/${memory.id}`);
        assert.equal(response.status, 404);
        assert.equal(response.body.error.code, 'memory_not_found');
      }
    }
    assert.equal((await mom.req('GET', `${base}/${own.id}`)).status, 404);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('Emby 来源回忆不可用', async () => {
  const t = await setupImmich();
  const emby = await startEmbyDouble();
  try {
    seedLibrary(emby);
    emby.addUser({ name: 'admin', pw: 'emby-test-password', admin: true });
    const admin = await t.login('boss');
    const connected = await admin.req('PUT', '/api/admin/media/emby', {
      json: { url: emby.url, username: 'admin', password: 'emby-test-password' },
    });
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    assert.equal((await admin.req('PUT', '/api/admin/media/photos', {
      json: { libraryId: 'lib-photos' },
    })).status, 200);
    const dad = await t.login('dad');
    const features = (await dad.req('GET', '/api/media/config')).body.photos.features;
    assert.equal(features.memories, false);
    assert.equal(features.memoryHide, false);
    const response = await dad.req('GET', base);
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, 'feature_unavailable');
  } finally {
    t.assertNoSecrets();
    await t.teardown();
    await emby.close();
  }
});

test('权限不足不使绑定失效；坏响应、超限和上游失败安全映射', async () => {
  const { t, dad } = await setup();
  try {
    const memory = t.im.addMemory(t.fam.dad, { assets: [t.fam.dadPlain] });
    const key = [...t.im.state.keys.values()].find((entry) => entry.userId === t.fam.dad.id);
    const original = [...key.permissions];
    key.permissions = original.filter((permission) => permission !== 'memory.statistics');
    const forbidden = await dad.req('GET', base);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, 'media_forbidden');
    key.permissions = original;
    assert.equal((await dad.req('GET', base)).status, 200);
    t.im.state.memoryResponses.list = { status: 200, body: { invalid: true } };
    assert.equal((await dad.req('GET', base)).body.error.code, 'immich_error');
    t.im.state.memoryResponses.list = { status: 500, body: { message: 'private upstream detail' } };
    const failed = await dad.req('GET', base);
    assert.equal(failed.status, 502);
    assert.equal(failed.body.error.code, 'immich_error');
    assert.ok(!JSON.stringify(failed.body).includes('private upstream detail'));
    delete t.im.state.memoryResponses.list;
    memory.assetIds = Array(5001).fill(t.fam.dadPlain.id);
    // 资产超限的单条回忆现在作为坏条目跳过，单项读取因此返回不存在。
    assert.equal((await dad.req('GET', `${base}/${memory.id}`)).body.error.code, 'memory_not_found');
    t.im.state.keys.delete(key.secret);
    const invalid = await dad.req('GET', base);
    assert.equal(invalid.status, 403);
    assert.equal(invalid.body.error.code, 'immich_not_bound');
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});
