// T-368：成员动物形象、生日与今日装扮 GET /api/family/today-skin（契约 vendor/digitaq-core/src/festive/README.md）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, browser } from './helpers.mjs';
import { createOidcClient } from '#digitaq-core/oidc/client.mjs';
import { fetchTodaySkin } from '#digitaq-core/festive/index.mjs';

async function family() {
  const n = makeNweb({ features: { family: true } });
  await n.addUser({ username: 'owner', password: 'owner-password', role: 'admin' });
  const A = await login(n, 'owner', 'owner-password');
  return { n, A };
}

test('新成员注册：缺 animal 或不认识 → 400 bad_animal；birthday 格式错 → 400 bad_birthday', async () => {
  const { n, A } = await family();
  try {
    const base = { username: 'wife', displayName: '妻子', password: 'wife-password-1' };
    let r = await A.req('POST', '/api/admin/users', { json: base });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_animal');
    r = await A.req('POST', '/api/admin/users', { json: { ...base, animal: 'bear' } });
    assert.equal(r.body.error.code, 'bad_animal');
    r = await A.req('POST', '/api/admin/users', { json: { ...base, animal: 'animal.rabbit', birthday: '2-30' } });
    assert.equal(r.body.error.code, 'bad_birthday');
    assert.equal(n.store.users.list().length, 1, '报错时不建号');
    r = await A.req('POST', '/api/admin/users', { json: { ...base, animal: 'animal.rabbit' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.animal, 'animal.rabbit');
    assert.equal(r.body.user.birthday, null);
  } finally { n.cleanup(); }
});

test('三位家庭成员的形象读回；生日全空也能跑；?at=2026-12-25 → xmas', async () => {
  const { n, A } = await family();
  try {
    const me = n.store.users.list()[0];
    assert.equal((await A.req('PATCH', `/api/admin/users/${me.id}`, { json: { animal: 'animal.bear' } })).body.user.animal, 'animal.bear');
    await A.req('POST', '/api/admin/users', { json: { username: 'wife', displayName: '妻子', password: 'wife-password-1', animal: 'animal.rabbit' } });
    assert.deepEqual((await A.req('PUT', '/api/admin/family/mascot', { json: { name: 'Sora', animal: 'animal.cat' } })).body, { mascot: { name: 'Sora', animal: 'animal.cat' } });

    const r = await A.req('GET', '/api/family/today-skin?at=2026-12-25');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.skin, { kind: 'holiday', id: 'xmas' });
    assert.equal(r.body.date, '2026-12-25');
    assert.equal(r.body.tz, 'Asia/Tokyo');
    assert.deepEqual(r.body.members.map((m) => [m.displayName, m.animal, m.birthday]), [['owner', 'animal.bear', null], ['妻子', 'animal.rabbit', null]]);
    assert.deepEqual(r.body.mascot, { name: 'Sora', animal: 'animal.cat' });
    assert.equal((await A.req('GET', '/api/family/today-skin?at=2026-06-10')).body.skin.id, 'none');
    assert.equal((await A.req('GET', '/api/family/today-skin?at=2027-01-11')).body.skin.id, 'jp-holiday');
    assert.equal((await A.req('GET', '/api/family/today-skin')).status, 200, '不带 at 用当前时刻');
  } finally { n.cleanup(); }
});

test('生日覆盖节日；同日多人：看的人排第一；birthday: null 清空', async () => {
  const { n, A } = await family();
  try {
    const me = n.store.users.list()[0];
    await A.req('PATCH', `/api/admin/users/${me.id}`, { json: { animal: 'animal.bear', birthday: '12-25' } });
    const w = (await A.req('POST', '/api/admin/users', { json: { username: 'wife', displayName: '妻子', password: 'wife-password-1', animal: 'animal.rabbit', birthday: '1990-12-25' } })).body.user;
    let s = (await A.req('GET', '/api/family/today-skin?at=2026-12-25')).body.skin;
    assert.equal(s.id, 'birthday:bear');
    assert.deepEqual(s.members.map((m) => m.memberId), [me.id, w.id]);
    const W = await login(n, 'wife', 'wife-password-1');
    s = (await W.req('GET', '/api/family/today-skin?at=2026-12-25')).body.skin;
    assert.equal(s.id, 'birthday:rabbit', '妻子看：她自己排第一');
    await A.req('PATCH', `/api/admin/users/${w.id}`, { json: { birthday: null } });
    await A.req('PATCH', `/api/admin/users/${me.id}`, { json: { birthday: null } });
    assert.equal((await W.req('GET', '/api/family/today-skin?at=2026-12-25')).body.skin.id, 'xmas');
  } finally { n.cleanup(); }
});

test('错误：未登录 401；?at= 不对 400 bad_date', async () => {
  const { n, A } = await family();
  try {
    const anon = browser(n);
    assert.equal((await anon.req('GET', '/api/family/today-skin')).body.error.code, 'unauthenticated');
    const r = await A.req('GET', '/api/family/today-skin?at=2026-02-30');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_date');
  } finally { n.cleanup(); }
});

test('SDGs 经 Home 读：TYDD 访问令牌 + fetchTodaySkin 拿到 xmas；Home 不在退回 none', async () => {
  const CB = 'https://sora.test/api/auth/sso/callback';
  const n = makeNweb({ features: { family: true }, oidcProvider: { enabled: true, brand: 'TYDD', clients: [{ clientId: 'sora', name: 'Sora', redirectUris: [CB], secret: 'sora-secret-for-tests-0001', firstParty: true }] } });
  try {
    await n.addUser({ username: 'alice', password: 'alice-password-1' });
    const fetchImpl = (url, init = {}) => { const u = new URL(url); return n.app.request(u.pathname + u.search, { ...init, signal: undefined }); };
    const c = createOidcClient({ issuer: 'https://nweb.test', clientId: 'sora', clientSecret: 'sora-secret-for-tests-0001', redirectUri: CB, scopes: ['openid', 'family:read'], fetchImpl });
    const b = await login(n, 'alice', 'alice-password-1');
    const s = await c.start();
    const u = new URL(s.url);
    const r = await b.req('GET', u.pathname + u.search);
    assert.equal(r.status, 302);
    const back = new URL(r.headers.get('location'));
    const { tokens } = await c.callback({ state: back.searchParams.get('state'), cookieState: s.state, code: back.searchParams.get('code') });
    const got = await fetchTodaySkin({ homeUrl: 'https://nweb.test', token: tokens.accessToken, at: '2026-12-25', fetchImpl });
    assert.deepEqual(got.skin, { kind: 'holiday', id: 'xmas' });
    const off = await fetchTodaySkin({ homeUrl: 'https://nweb.test', token: tokens.accessToken, fetchImpl: async () => { throw new Error('down'); } });
    assert.equal(off.skin.id, 'none');
  } finally { n.cleanup(); }
});
