// T-369：资料（动物／头像／生日）、改资料权限与 updatedBy、族谱三代、「我」节点一步建好并挂脸。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const base = '/api/people-graph';
async function req(client, method, path = '', json, status = 200) {
  const r = await client.req(method, base + path, json === undefined ? {} : { json });
  assert.equal(r.status, status, `${method} ${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

test('家族三代：父系、母系各一对祖父母，配偶一侧同理，缺人为 null', async () => {
  const t = await setupImmich();
  try {
    const boss = await t.login('boss'), dad = await t.login('dad');
    const add = async (body) => (await req(boss, 'POST', '/persons', body, 201)).node.id;
    const me = (await req(dad, 'PATCH', `/profile/me`, { name: '爸爸', animal: 'animal.bear' })).profile.personId;
    const father = await add({ name: '我的父亲' }), mother = await add({ name: '我的母亲' });
    const pgf = await add({ name: '爷爷' }), pgm = await add({ name: '奶奶' }), mgf = await add({ name: '外公' }), mgm = await add({ name: '外婆' });
    const parent = (from, to, role) => req(boss, 'POST', '/edges', { kind: 'parent', fromId: from, toId: to, role }, 201);
    await parent(father, me, 'father'); await parent(mother, me, 'mother');
    await parent(pgf, father, 'father'); await parent(pgm, father, 'mother');
    await parent(mgf, mother, 'father'); await parent(mgm, mother, 'mother');
    const wife = (await req(boss, 'PATCH', `/profile/${t.users.mom.id}`, { name: '妈妈', animal: 'animal.rabbit' })).profile.personId;
    await req(boss, 'POST', '/edges', { kind: 'partner', fromId: me, toId: wife }, 201);
    const wifeFather = await add({ name: '岳父' });
    await parent(wifeFather, wife, 'father');
    assert.equal((await req(boss, 'POST', '/edges', { kind: 'parent', fromId: pgm, toId: father, role: 'mother' }, 409)).error.code, 'role_taken');

    const tree = await req(dad, 'GET', '/family-tree');
    assert.equal(tree.me.name, '爸爸');
    assert.equal(tree.me.animal, 'animal.bear');
    assert.equal(tree.me.registered, true);
    assert.equal(tree.spouse.userId, t.users.mom.id);
    const m = tree.sides.mine;
    assert.deepEqual([m.father.name, m.mother.name], ['我的父亲', '我的母亲']);
    assert.equal(m.father.registered, false);
    assert.deepEqual([m.paternal.grandfather.name, m.paternal.grandmother.name], ['爷爷', '奶奶']);
    assert.deepEqual([m.maternal.grandfather.name, m.maternal.grandmother.name], ['外公', '外婆']);
    const s = tree.sides.spouse;
    assert.equal(s.father.name, '岳父');
    assert.equal(s.mother, null);
    assert.deepEqual(s.paternal, { grandfather: null, grandmother: null });
    // 没有「我」节点的人：全是 null
    const empty = await req(await t.login('kid'), 'GET', '/family-tree');
    assert.equal(empty.me, null);
    assert.equal(empty.sides.mine.father, null);
  } finally { await t.teardown(); }
});

test('改资料权限：普通成员改别人 403；管理员代填后 updatedBy 是管理员，本人改回后是本人', async () => {
  const t = await setupImmich();
  try {
    const boss = await t.login('boss'), dad = await t.login('dad'), mom = await t.login('mom');
    await req(dad, 'PATCH', `/profile/${t.users.mom.id}`, { name: '偷改' }, 403);
    await req(dad, 'PATCH', `/profile/${t.users.mom.id}`, { animal: 'animal.cat' }, 403);
    const filled = (await req(boss, 'PATCH', `/profile/${t.users.mom.id}`,
      { name: '妈妈', animal: 'animal.rabbit', birthDate: '--02-29', avatar: { imageId: 'img-1', crop: { x: 0.1, y: 0.2, scale: 1.5 } } })).profile;
    assert.equal(filled.updatedBy.userId, t.users.boss.id);
    assert.equal(filled.birthDate, '--02-29');
    assert.equal(filled.animal, 'animal.rabbit');
    assert.deepEqual(filled.avatar, { imageId: 'img-1', crop: { x: 0.1, y: 0.2, scale: 1.5 } });
    const seen = (await req(mom, 'GET', '/profile/me')).profile;
    assert.equal(seen.updatedBy.userId, t.users.boss.id);
    assert.equal(seen.canEdit, true);
    assert.equal((await req(dad, 'GET', `/profile/${t.users.mom.id}`)).profile.canEdit, false);
    const mine = (await req(mom, 'PATCH', '/profile/me', { animal: 'animal.fox', avatar: null })).profile;
    assert.equal(mine.updatedBy.userId, t.users.mom.id);
    assert.equal(mine.avatar, null);
    assert.equal(mine.name, '妈妈');
    await req(mom, 'PATCH', '/profile/me', { animal: 'animal.unicorn' }, 400);
    await req(mom, 'PATCH', '/profile/me', { birthDate: '--02-30' }, 400);
    // 关系：普通成员不能改别人账户的亲子线
    const momNode = mine.personId, dadNode = (await req(dad, 'PATCH', '/profile/me', { name: '爸爸' })).profile.personId;
    const manual = (await req(dad, 'POST', '/persons', { name: '爷爷' }, 201)).node.id;
    await req(boss, 'POST', '/edges', { kind: 'partner', fromId: momNode, toId: dadNode }, 201);
    const edge = (await req(dad, 'POST', '/edges', { kind: 'parent', fromId: manual, toId: dadNode, role: 'father' }, 201)).edge;
    assert.equal(edge.role, 'father');
    await req(mom, 'DELETE', `/edges/${edge.id}`, undefined, 403);
    await req(boss, 'DELETE', `/edges/${edge.id}`);
  } finally { await t.teardown(); }
});

test('「我」节点一步建好并挂脸；没绑 Immich 返回 immich_not_bound', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), kid = await t.login('kid');
    const face = t.im.addPerson(t.fam.dad, { name: '爸爸在照片库里的名字' });
    assert.equal((await req(dad, 'GET')).meId, null);
    const { node } = await req(dad, 'POST', '/persons', { userId: t.users.dad.id, immichPersonId: face.id }, 201);
    assert.equal(node.userId, t.users.dad.id);
    assert.equal(node.faces[0].immichPersonId, face.id);
    assert.equal((await req(dad, 'GET')).meId, node.id);
    assert.deepEqual((await req(dad, 'GET', '/unplaced')).people, []);
    assert.equal((await req(dad, 'GET', `/profile/me`)).profile.personId, node.id);
    const denied = await req(kid, 'POST', '/persons', { userId: t.users.kid.id, immichPersonId: face.id }, 403);
    assert.equal(denied.error.code, 'immich_not_bound');
  } finally { await t.teardown(); }
});

test('普通成员不能替别人新建或绑定账户节点（403），管理员可以；本人可以', async () => {
  const t = await setupImmich();
  try {
    const boss = await t.login('boss'), dad = await t.login('dad');
    await req(dad, 'POST', '/persons', { userId: t.users.mom.id, name: '偷改' }, 403);
    const loose = (await req(dad, 'POST', '/persons', { name: '路人' }, 201)).node.id;
    await req(dad, 'PATCH', `/persons/${loose}`, { userId: t.users.mom.id }, 403);
    const own = (await req(dad, 'POST', '/persons', { userId: t.users.dad.id, name: '爸爸' }, 201)).node;
    assert.equal(own.userId, t.users.dad.id);
    const byAdmin = (await req(boss, 'POST', '/persons', { userId: t.users.mom.id, name: '妈妈' }, 201)).node;
    assert.equal(byAdmin.userId, t.users.mom.id);
    assert.equal((await req(boss, 'GET', `/profile/${t.users.mom.id}`)).profile.updatedBy.userId, t.users.boss.id);
  } finally { await t.teardown(); }
});

test('生日只有 person.birth_date 一个来源：admin 路由和资料接口互相读得到，today-skin 按它算，updatedBy 记管理员', async () => {
  const t = await setupImmich();
  try {
    const boss = await t.login('boss'), mom = await t.login('mom');
    const momId = t.users.mom.id;
    const set = await boss.req('PATCH', `/api/admin/users/${momId}`, { json: { animal: 'animal.rabbit', birthday: '05-04' } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.user.birthday, '05-04');
    const seen = (await req(mom, 'GET', '/profile/me')).profile;
    assert.equal(seen.birthDate, '--05-04');
    assert.equal(seen.updatedBy.userId, t.users.boss.id);
    assert.equal(t.nweb.store.db.prepare('SELECT birthday FROM nweb_member_profile WHERE user_id=?').get(momId).birthday, null, '旧生日列不再写入');
    const skin = (await mom.req('GET', '/api/family/today-skin?at=2026-05-04')).body.skin;
    assert.equal(skin.id, 'birthday:rabbit');
    // 反方向：资料接口改的生日，admin 路由和 today-skin 也读到
    await req(mom, 'PATCH', '/profile/me', { birthDate: '1990-06-07' });
    assert.equal((await boss.req('GET', '/api/admin/users')).body.items.find(u => u.id === momId).birthday, '1990-06-07');
    assert.equal((await mom.req('GET', '/api/family/today-skin?at=2026-06-07')).body.skin.id, 'birthday:rabbit');
  } finally { await t.teardown(); }
});
