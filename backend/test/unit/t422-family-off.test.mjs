// T-422 家庭系总开关（features.family，缺省关）：关着时建号不要求动物、今日装扮返回无装扮、家庭固定形象接口 404；已有资料不动。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';

const PW = 'admin-pass-12345';

async function setup(features) {
  const n = makeNweb(features ? { features } : {});
  await n.addUser({ username: 'admin', password: PW, role: 'admin' });
  const a = await login(n, 'admin', PW);
  return { n, a };
}

test('关（缺省）：建号不带 animal 也成功，不写资料；today-skin 无装扮；mascot 404', async () => {
  const { n, a } = await setup({ chat: true, family: false });
  try {
    const r = await a.req('POST', '/api/admin/users', { json: { username: 'mini1', displayName: 'Mini', password: 'mini-pass-12345' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.animal, null);
    const bad = await a.req('POST', '/api/admin/users', { json: { username: 'mini2', displayName: 'Mini2', password: 'mini-pass-12345', animal: 'not-an-animal' } });
    assert.equal(bad.status, 201);
    assert.equal(n.db.prepare('SELECT COUNT(*) c FROM nweb_member_profile').get().c, 0);
    const s = await a.req('GET', '/api/family/today-skin?at=2026-12-25');
    assert.equal(s.status, 200);
    assert.equal(s.body.skin, null);
    assert.deepEqual(s.body.members, []);
    assert.equal((await a.req('PUT', '/api/admin/family/mascot', { json: { name: 'x', animal: 'animal.cat' } })).status, 404);
  } finally { n.cleanup(); }
});

test('关：库里已有的动物资料不删不改（建号、改资料都不碰）', async () => {
  const { n, a } = await setup({ chat: true, family: false });
  try {
    const u = await n.addUser({ username: 'old', password: 'old-pass-12345' });
    n.db.prepare("INSERT INTO nweb_member_profile (user_id, animal, updated_by, updated_ts) VALUES (?, 'animal.bear', NULL, 1)").run(u.id);
    const p = await a.req('PATCH', `/api/admin/users/${u.id}`, { json: { displayName: 'Old2', animal: 'animal.cat' } });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(n.db.prepare('SELECT animal FROM nweb_member_profile WHERE user_id = ?').get(u.id).animal, 'animal.bear');
  } finally { n.cleanup(); }
});

test('开：照旧要求动物（bad_animal）', async () => {
  const { n, a } = await setup({ family: true });
  try {
    const r = await a.req('POST', '/api/admin/users', { json: { username: 'fam1', displayName: 'F', password: 'fam-pass-12345' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_animal');
  } finally { n.cleanup(); }
});
