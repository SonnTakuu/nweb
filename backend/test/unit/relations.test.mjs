import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { setupImmich, IM_PW } from './immich-helpers.mjs';
import { browser } from './helpers.mjs';

const base = '/api/people-graph';
async function req(client, method, path = '', json, status = 200) {
  const r = await client.req(method, base + path, json === undefined ? {} : { json });
  assert.equal(r.status, status, `${method} ${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

test('迁移 62 及后续版本可升级 v60、仅运行一次，不重复执行', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(migrate(db, MIGRATIONS.filter(m => m.version <= 60)), 60);
    db.exec("INSERT INTO user (username, role, password_hash) VALUES ('sample','USER','')");
    assert.ok(migrate(db) >= 62);
    assert.equal(db.prepare("SELECT count(*) n FROM nweb_meta WHERE key='migration:62'").get().n, 1);
    const list = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'nweb_person%' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(list, ['nweb_person','nweb_person_edge','nweb_person_face','nweb_person_log']);
    assert.equal(db.prepare('SELECT username FROM user').get().username, 'sample');
    assert.equal(db.prepare('SELECT count(*) n FROM nweb_person').get().n, 0);
    assert.equal(migrate(db), MIGRATIONS.at(-1).version);
  } finally { db.close(); }
});

test('家人共享节点、未入图账户、生日和私有节点权限', async () => {
  const t = await setupImmich();
  try {
    const dad = await t.login('dad'), mom = await t.login('mom'), anon = browser(t.nweb);
    await req(anon, 'GET', '', undefined, 401);
    assert.equal((await req(dad, 'GET')).meId, null);
    assert.equal((await req(dad, 'GET', '/unplaced')).accounts.length, 4);
    const { node: me } = await req(dad, 'POST', '/persons', { userId: t.users.dad.id, birthDate:'1990-02-11' }, 201);
    assert.equal((await req(dad, 'GET')).meId, me.id);
    assert.equal((await req(mom, 'GET', '/unplaced')).accounts.length, 3);
    // T-369：账户节点只有本人或管理员能改。
    await req(mom, 'PATCH', `/persons/${me.id}`, { name: '共享改名' }, 403);
    const { node: renamed } = await req(dad, 'PATCH', `/persons/${me.id}`, { name: '本人改名' });
    assert.equal(renamed.name, '本人改名');
    await req(mom, 'PATCH', `/persons/${me.id}`, { birthDate: null }, 403);
    const { node: manual } = await req(dad, 'POST', '/persons', { name:'Friend' }, 201);
    assert.equal((await req(mom, 'PATCH', `/persons/${manual.id}`, { birthDate:'2000-02-29' })).node.birthDate,'2000-02-29');
    const { node: priv } = await req(dad, 'POST', '/persons', { name:'私有', scope:'private' }, 201);
    assert.ok(!(await req(mom, 'GET')).nodes.some(n => n.id === priv.id));
    await req(mom, 'PATCH', `/persons/${priv.id}`, { name:'不该改到' }, 404);
    assert.equal((await req(mom, 'PATCH', `/persons/${manual.id}`, { userId: t.users.kid.id, birthDate: null }, 403)).error.code,'forbidden');
    await req(mom, 'PATCH', `/persons/${manual.id}`, { birthDate: null });
    await req(await t.login('boss'), 'PATCH', `/persons/${manual.id}`, { userId: t.users.kid.id }); // 绑账户只能本人或管理员
    await req(mom, 'DELETE', `/persons/${manual.id}`, undefined, 403);
    await req(await t.login('boss'), 'DELETE', `/persons/${manual.id}`);
    assert.ok((await req(dad, 'GET', '/unplaced')).accounts.some(a => a.userId === t.users.kid.id));
    assert.ok(t.nweb.db.prepare('SELECT deleted_at FROM nweb_person WHERE id=?').get(manual.id).deleted_at);
    t.nweb.db.prepare("UPDATE user SET row_status='ARCHIVED' WHERE id=?").run(t.users.dad.id);
    await req(dad, 'GET', '', undefined, 401);
    await req(dad, 'GET', '/unplaced', undefined, 401);
    await req(dad, 'POST', '/persons', { name:'no' }, 401);
    assert.ok(!(await req(mom, 'GET')).nodes.some(n => n.id === me.id));
  } finally { await t.teardown(); }
});

test('三种线的 CRUD、日期、共享、去重和原子撤销', async () => {
  const t = await setupImmich();
  try {
    const dad = await t.login('dad'), mom = await t.login('mom');
    const add = async (name,birthDate) => (await req(dad,'POST','/persons',{name,birthDate},201)).node.id;
    const a = await add('A'), b = await add('B','2000-01-01'), c = await add('C'), d = await add('D'), e = await add('E');
    const link = (kind,fromId,toId,status=201,opts={}) => req(dad,'POST','/edges',{kind,fromId,toId,...opts},status);
    const parent = (await link('parent',a,b)).edge;
    assert.equal(parent.date,'2000-01-01');
    assert.equal(parent.dateKind,'birth');
    await req(mom,'PATCH',`/edges/${parent.id}`,{date:null},400);
    await req(mom,'PATCH',`/persons/${b}`,{birthDate:null});
    assert.equal((await req(dad,'GET')).edges[0].date,null);
    assert.equal((await link('parent',c,b,400,{date:null})).error.code,'bad_request');
    assert.equal((await link('friend',b,a,409)).error.code,'edge_exists');
    await link('parent',c,b);
    assert.equal((await link('parent',e,b,409)).error.code,'parent_limit');
    await link('parent',b,d);
    assert.equal((await link('parent',d,a,409)).error.code,'parent_cycle');
    await link('friend',a,a,400);
    const friend = (await link('friend',e,a)).edge;
    assert.equal(friend.dateKind,'known');
    assert.equal(friend.fromId,a);
    assert.equal(friend.date,null);
    assert.ok((await req(mom,'GET')).edges.some(ed => ed.id === friend.id && ed.scope === 'family'));
    assert.equal((await req(dad,'PATCH',`/persons/${e}`,{scope:'private'},409)).error.code,'scope_conflict');
    const partner = (await link('partner',c,e,201,{date:'2010-02-01',dateKind:'met'})).edge;
    await req(mom,'PATCH',`/edges/${partner.id}`,{date:'2021-02-29'},400);
    const {edge:changed} = await req(mom,'PATCH',`/edges/${partner.id}`,{date:null,dateKind:'married',ended:true});
    assert.equal(changed.date,null);
    assert.equal(changed.dateKind,'married');
    assert.equal(changed.ended,true);
    const {undoId} = await req(mom,'DELETE',`/persons/${e}`);
    assert.ok(!(await req(dad,'GET')).edges.some(ed => [friend.id,partner.id].includes(ed.id)));
    await req(dad,'POST',`/undo/${undoId}`,undefined,409);
    assert.ok((await req(mom,'POST',`/undo/${undoId}`)).edges.some(ed => ed.id === friend.id));
    await req(mom,'DELETE',`/edges/${friend.id}`);
    await req(mom,'PATCH',`/edges/${friend.id}`,{date:null},404);
    await link('friend',e,a);
  } finally { await t.teardown(); }
});

test('照片人物按当前库分页、不可替别人指认、可新建或并入节点与回到清单', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), mom = await t.bound('mom');
    const named = t.im.addPerson(t.fam.dad,{name:'Named'});
    const second = t.im.addPerson(t.fam.dad,{name:'Second'});
    const hidden = t.im.addPerson(t.fam.dad,{name:'Hidden',isHidden:true});
    t.im.addPerson(t.fam.dad,{});
    const privateFace = t.im.addPerson(t.fam.mom,{name:'Owner B only'});
    assert.deepEqual((await req(dad,'GET','/unplaced')).people.map(p => p.immichPersonId).sort(),[named.id,second.id].sort());
    await req(dad,'POST','/persons',{immichPersonId:privateFace.id},404);
    await req(dad,'POST','/persons',{immichPersonId:hidden.id},404);
    const {node} = await req(dad,'POST','/persons',{immichPersonId:named.id},201);
    assert.equal(node.name,'Named');
    assert.deepEqual((await req(mom,'GET')).nodes[0].faces,[]);
    await req(dad,'POST','/persons',{immichPersonId:named.id},409);
    assert.equal((await req(dad,'GET')).nodes.length,1);
    assert.equal((await req(dad,'POST',`/persons/${node.id}/faces`,{immichPersonId:second.id},201)).node.faces.length,2);
    await req(mom,'POST',`/persons/${node.id}/faces`,{immichPersonId:privateFace.id},201);
    assert.equal((await req(dad,'GET')).nodes[0].faces.length,2);
    assert.equal((await req(mom,'GET')).nodes[0].faces.length,1);
    assert.deepEqual((await req(dad,'GET','/unplaced')).people,[]);
    await req(mom,'DELETE',`/persons/${node.id}/faces/${named.id}`,undefined,404);
    await req(dad,'DELETE',`/persons/${node.id}/faces/${named.id}`);
    assert.deepEqual((await req(dad,'GET','/unplaced')).people.map(p => p.immichPersonId),[named.id]);
    await req(mom,'DELETE',`/persons/${node.id}`);
    assert.deepEqual((await req(mom,'GET','/unplaced')).people.map(p => p.immichPersonId),[privateFace.id]);
    for (let i=0;i<63;i++) t.im.addPerson(t.fam.dad,{name:`Person ${i}`});
    const p1 = await req(dad,'GET','/unplaced');
    assert.ok(p1.nextCursor);
    await req(mom,'GET',`/unplaced?cursor=${p1.nextCursor}`,undefined,400);
    const p2 = await req(dad,'GET',`/unplaced?cursor=${p1.nextCursor}`);
    assert.equal(p2.nextCursor,null);
    assert.equal(new Set([...p1.people,...p2.people].map(p => p.immichPersonId)).size,65);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('同库共用未入图判定，指认详情和解绑仍只属于操作者', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), same = await t.login('kid'), other = await t.bound('mom');
    const binding = await same.req('PUT','/api/immich/binding',{json:{email:'owner-a@example.invalid',password:IM_PW.dad}});
    assert.equal(binding.status,200);
    const placed = t.im.addPerson(t.fam.dad,{name:'Placed'});
    const pending = t.im.addPerson(t.fam.dad,{name:'Pending'});
    const separate = t.im.addPerson(t.fam.mom,{name:'Other library'});
    const ids = async client => (await req(client,'GET','/unplaced')).people.map(p => p.immichPersonId).sort();
    assert.deepEqual(await ids(same),[placed.id,pending.id].sort());
    const {node} = await req(dad,'POST','/persons',{immichPersonId:placed.id},201);
    assert.deepEqual(await ids(dad),[pending.id]);
    assert.deepEqual(await ids(same),[pending.id]);
    assert.deepEqual(await ids(other),[separate.id]);
    const {faces,avatarUrl} = (await req(same,'GET')).nodes.find(n => n.id === node.id);
    assert.deepEqual(faces,[]);
    assert.equal(avatarUrl,null);
    assert.equal((await req(same,'POST','/persons',{immichPersonId:placed.id},409)).error.code,'face_already_placed');
    const unlink = `/persons/${node.id}/faces/${placed.id}`;
    assert.equal((await req(same,'DELETE',unlink,undefined,404)).error.code,'face_not_found');
    await req(other,'POST','/persons',{immichPersonId:placed.id},404);
    await req(dad,'DELETE',unlink);
    for (const client of [dad,same]) assert.deepEqual(await ids(client),[placed.id,pending.id].sort());
    assert.deepEqual(await ids(other),[separate.id]);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('新建带指认的亲子节点和线只需一次撤销', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const face = t.im.addPerson(t.fam.dad,{name:'Child'});
    const {node: parent,undoId: previous} = await req(dad,'POST','/persons',{name:'Parent'},201);
    const before = await req(dad,'GET');
    const {node,edge,undoId} = await req(dad,'POST','/persons',{
      immichPersonId:face.id,birthDate:'2001-02-03',edge:{kind:'parent',personId:parent.id,newNodeSide:'to'}
    },201);
    assert.equal(undoId,previous+1);
    assert.equal(edge.fromId,parent.id);
    assert.equal(edge.toId,node.id);
    assert.equal(edge.date,'2001-02-03');
    assert.equal(node.faces[0].immichPersonId,face.id);
    assert.deepEqual((await req(dad,'GET')).edges,[edge]);
    assert.deepEqual((await req(dad,'GET','/unplaced')).people,[]);
    assert.deepEqual(await req(dad,'POST',`/undo/${undoId}`),before);
    assert.deepEqual((await req(dad,'GET','/unplaced')).people.map(p => p.immichPersonId),[face.id]);
  } finally { await t.teardown(); }
});

test('新建并连线遇到第三位父母限制时，节点、指认、线和撤销日志均不落库', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const face = t.im.addPerson(t.fam.dad,{name:'Third parent'});
    const add = async name => (await req(dad,'POST','/persons',{name},201)).node.id;
    const child = await add('Child');
    for (const name of ['Parent A','Parent B']) {
      await req(dad,'POST','/edges',{kind:'parent',fromId:await add(name),toId:child},201);
    }
    const before = await req(dad,'GET');
    const counts = () => ['nweb_person','nweb_person_face','nweb_person_edge','nweb_person_log'].map(
      table => t.nweb.db.prepare(`SELECT count(*) n FROM ${table}`).get().n
    );
    const initialCounts = counts();
    const failed = await req(dad,'POST','/persons',{
      immichPersonId:face.id,edge:{kind:'parent',personId:child,newNodeSide:'from'}
    },409);
    assert.equal(failed.error.code,'parent_limit');
    assert.deepEqual(await req(dad,'GET'),before);
    assert.deepEqual(counts(),initialCounts);
    assert.deepEqual((await req(dad,'GET','/unplaced')).people.map(p => p.immichPersonId),[face.id]);
  } finally { await t.teardown(); }
});

test('换绑同一服务器的照片库后，旧游标要求从第一页重取', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const original = Array.from({length:61}, (_, i) => t.im.addPerson(t.fam.dad,{name:`Original ${i}`}).id);
    const newPerson = t.im.addPerson(t.fam.stranger,{name:'New library'});
    const first = await req(dad,'GET','/unplaced');
    assert.equal(first.people.length,60);
    assert.ok(first.nextCursor);
    const next = `/unplaced?cursor=${encodeURIComponent(first.nextCursor)}`;
    const second = await req(dad,'GET',next);
    assert.equal(second.people.length,1);
    assert.equal(second.nextCursor,null);
    assert.deepEqual(new Set([...first.people,...second.people].map(p => p.immichPersonId)),new Set(original));

    const rebound = await dad.req('PUT','/api/immich/binding',{json:{email:'stranger@else.test',password:IM_PW.stranger}});
    assert.equal(rebound.status,200);
    assert.equal((await req(dad,'GET',next,undefined,409)).error.code,'library_changed');
    const restarted = await req(dad,'GET','/unplaced');
    assert.deepEqual(restarted.people.map(p => p.immichPersonId),[newPerson.id]);
    assert.equal(restarted.nextCursor,null);
  } finally { await t.teardown(); }
});
