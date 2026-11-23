import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('地图严格验证带时区的真实日期并指出字段', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    for (const date of ['2026-02-30T00:00:00Z', '2026-01-01T00:00:00', '2026-01-01T25:00:00Z']) {
      const r = await dad.req('GET', `/api/photos/map/markers?takenAfter=${encodeURIComponent(date)}`);
      assert.equal(r.status, 400, date);
      assert.equal(r.body.error.field, 'takenAfter');
    }
    const good = await dad.req('GET', `/api/photos/map/markers?takenAfter=${encodeURIComponent('2024-02-29T00:00:00+14:00')}`);
    assert.equal(good.status, 200);
  } finally {
    await t.teardown();
  }
});


test('新参数错误指明字段，旧网格拒绝人物和地图筛选', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    for (const [path, field] of [
        ['/api/photos/people?hidden=bad', 'hidden'],
        ['/api/photos/people?limit=0', 'limit'],
        ['/api/photos/map/markers?fav=bad', 'fav'],
        ['/api/photos/timeline?order=bad', 'order'],
        ['/api/photos?personId=example', 'personId'],
        ['/api/photos?bbox=0,0,1,1', 'bbox']
      ]) {
      const r = await dad.req('GET', path);
      assert.equal(r.status, 400, path);
      assert.equal(r.body.error.field, field, path);
    }
  } finally {
    await t.teardown();
  }
});


test('头像不将本地条件验证器透传上游', async () => {
  let headers;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        if (String(url).includes('/thumbnail') && String(url).includes('/people/')) {
          headers = opts.headers;
          if (headers['if-none-match'] || headers['if-modified-since']) return new Response(null, { status: 304 });
        }
        return fetch(url, opts);
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, {});
    const r = await t.raw(dad, `/api/photos/people/${p.id}/thumb?v=local`, {
      'if-none-match': '"upstream"',
      'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT'
    });
    assert.equal(r.res.status, 200);
    assert.equal(headers['if-none-match'], undefined);
    assert.equal(headers['if-modified-since'], undefined);
  } finally {
    await t.teardown();
  }
});


test('人物修改后新详情不能加入旧在途请求', async () => {
  let release, started;
  const gate = new Promise(r => release = r),
    begun = new Promise(r => started = r);
  let hold = false;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        const res = await fetch(url, opts);
        if (hold && String(url).includes('/assets/')) {
          hold = false;
          started();
          await gate;
        }
        return res;
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { name: 'old', assets: [t.fam.dadFav] });
    hold = true;
    const old = dad.req('GET', `/api/photos/${t.fam.dadFav.id}`);
    await begun;
    assert.equal((await dad.req('PATCH', `/api/photos/people/${p.id}`, {
      json: { name: 'new' }
    })).status, 200);
    const freshPromise = dad.req('GET', `/api/photos/${t.fam.dadFav.id}`);
    release();
    await old;
    const fresh = await freshPromise;
    assert.equal(fresh.body.people[0].name, 'new');
    const again = await dad.req('GET', `/api/photos/${t.fam.dadFav.id}`);
    assert.equal(again.body.people[0].name, 'new');
  } finally {
    release();
    await t.teardown();
  }
});


test('人物统计 401 保留空数量但标记绑定失效', async () => {
  let fail = false;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => fail && String(url).endsWith('/statistics') ? new Response('{}', {
        status: 401
      }) : fetch(url, opts)
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPerson(t.fam.dad, {});
    fail = true;
    const r = await dad.req('GET', '/api/photos/people');
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].count, null);
    const next = await dad.req('GET', '/api/photos/people');
    assert.equal(next.status, 403);
    assert.equal(next.body.error.code, 'immich_not_bound');
  } finally {
    await t.teardown();
  }
});


test('更新人物遇到上游删除竞争返回 person_not_found', async () => {
  let target = '',
    gone = false,
    code = 404;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        if (target && String(url).endsWith('/people/' + target)) {
          if (opts.method === 'PUT') {
            gone = true;
            return new Response('{}', { status: code });
          }
          if (gone) return new Response('{}', { status: 404 });
        }
        return fetch(url, opts);
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    for (const [status, patch] of [
        [404, { name: 'x' }],
        [400, { birthDate: '2000-01-01' }],
        [400, { name: 'x' }]
      ]) {
      gone = false;
      code = status;
      const p = t.im.addPerson(t.fam.dad, {});
      target = p.id;
      const r = await dad.req('PATCH', `/api/photos/people/${p.id}`, { json: patch });
      assert.equal(r.status, 404);
      assert.equal(r.body.error.code, 'person_not_found');
    }
  } finally {
    await t.teardown();
  }
});


test('人物时间线后路认证失败不伪装为功能不可用', async () => {
  let fail = false;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => fail && String(url).endsWith('/search/metadata') ? new Response('{}', {
        status: 401
      }) : fetch(url, opts)
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, {});
    t.im.state.timelineGone = true;
    fail = true;
    const r = await dad.req('GET', `/api/photos/timeline?personId=${p.id}`);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    assert.equal((await dad.req('GET', '/api/photos/people')).status, 403);
  } finally {
    await t.teardown();
  }
});


test('运行时 403 按请求完成时保存的权限映射', async () => {
  let t, fail = false;
  t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        if (fail && String(url).includes('/map/markers')) {
          t.nweb.db.prepare("UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?").run(JSON.stringify([]), t.users.dad.id);
          return new Response('{}', { status: 403 });
        }
        return fetch(url, opts);
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    fail = true;
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_key_insufficient');
    assert.deepEqual(r.body.error.missing, ['map.read']);
  } finally {
    await t.teardown();
  }
});


test('上游人物列表超页时只处理 limit 个原始人物', async () => {
  let enabled = false;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        const r = await fetch(url, opts);
        if (enabled && new URL(url).pathname.endsWith('/people')) {
          const data = await r.json();
          data.people = [...data.people, ...data.people];
          return Response.json(data);
        }
        return r;
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPerson(t.fam.dad, {});
    enabled = true;
    const r = await dad.req('GET', '/api/photos/people?limit=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 1);
  } finally {
    await t.teardown();
  }
});


test('人物游标页数上限为 10000，未取全时显式拒绝', async () => {
  const { createHmac } = await import('node:crypto');
  let overflow = false;
  const t = await setupImmich({ nwebOpts: { mediaFetch: async (url, opts) => {
    if (overflow && new URL(url).pathname === '/api/people') {
      return Response.json({ people: [], total: 10001, hidden: 0, hasNextPage: true });
    }
    return fetch(url, opts);
  } } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPerson(t.fam.dad, {});
    t.im.addPerson(t.fam.dad, {});
    const first = await dad.req('GET', '/api/photos/people?limit=1');
    const payload = JSON.parse(Buffer.from(first.body.nextCursor.split('.')[0], 'base64url'));
    const make = (page) => {
      const text = Buffer.from(JSON.stringify({ ...payload, page })).toString('base64url');
      return text + '.' + createHmac('sha256', t.nweb.config.secretKey).update('people:').update(text).digest('base64url');
    };
    const invalid = await dad.req('GET', `/api/photos/people?limit=1&cursor=${make(10001)}`);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, 'bad_cursor');
    const last = await dad.req('GET', `/api/photos/people?limit=1&cursor=${make(10000)}`);
    assert.equal(last.status, 200);
    assert.equal(last.body.nextCursor, null);
    overflow = true;
    const exhausted = await dad.req('GET', `/api/photos/people?limit=1&cursor=${make(10000)}`);
    assert.equal(exhausted.status, 400);
    assert.equal(exhausted.body.error.code, 'bad_cursor');
  } finally {
    await t.teardown();
  }
});


test('人物时间线按类型逐桶计数有 200 桶上限', async () => {
  let enabled = false,
    bucketCalls = 0;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        const path = new URL(url).pathname;
        if (enabled && path.endsWith('/timeline/buckets')) return Response.json(Array.from({ length: 201 }, (_, i) => ({
          timeBucket: `${2000+Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}-01T00:00:00Z`,
          count: 1
        })));
        if (enabled && path.endsWith('/timeline/bucket')) bucketCalls++;
        return fetch(url, opts);
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, {});
    enabled = true;
    const r = await dad.req('GET', `/api/photos/timeline?personId=${p.id}&kind=photo`);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'feature_unavailable');
    assert.ok(bucketCalls <= 200);
  } finally {
    await t.teardown();
  }
});


test('隐藏人物后旧在途人脸不能复活缓存', async () => {
  let release, started;
  const gate = new Promise(r => release = r),
    begun = new Promise(r => started = r);
  let hold = false;
  const t = await setupImmich({
    nwebOpts: {
      mediaFetch: async (url, opts) => {
        const res = await fetch(url, opts);
        if (hold && new URL(url).pathname.endsWith('/faces')) {
          hold = false;
          started();
          await gate;
        }
        return res;
      }
    }
  });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { name: 'old' });
    t.im.addFace(t.fam.dadFav, { person: p });
    hold = true;
    const old = dad.req('GET', `/api/photos/${t.fam.dadFav.id}/faces`);
    await begun;
    assert.equal((await dad.req('PATCH', `/api/photos/people/${p.id}`, {
      json: { hidden: true }
    })).status, 200);
    const fresh = dad.req('GET', `/api/photos/${t.fam.dadFav.id}/faces`);
    release();
    await old;
    assert.deepEqual((await fresh).body.faces, []);
    assert.deepEqual((await dad.req('GET', `/api/photos/${t.fam.dadFav.id}/faces`)).body.faces, []);
  } finally {
    release();
    await t.teardown();
  }
});
