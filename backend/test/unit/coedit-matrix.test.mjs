import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, browser, post, PNG } from './helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

const createAttachment = (n, id) => n.store.attachments.create({ creatorId: id, filename: 'p.png', type: 'image/png', bytes: PNG, template: 'assets/{uuid}_{filename}', storageType: 'DATABASE' }).uid;

test('权限矩阵逐格：作者/显式参与者/管理员/非参与者/匿名 × 可见范围 × 归档', async () => {
  const n = makeNweb();
  try {
    const users = {};
    const clients = {};
    for (const [name, role] of [['owner', 'user'], ['family', 'user'], ['manager', 'admin'], ['guest', 'user']]) {
      users[name] = await n.addUser({ username: name, password: `${name}-password`, role });
      clients[name] = await login(n, name, `${name}-password`);
    }
    n.setUser(users.guest.id, { role: 'GUEST' });
    clients.anon = browser(n);
    let cells = 0;
    for (const visibility of ['private', 'workspace', 'public']) {
      for (const archived of [false, true]) {
        for (const participation of [false, true]) {
            for (const name of ['owner', 'family', 'manager', 'guest', 'anon']) {
              const x = createAttachment(n, users.owner.id);
              const p = (await post(clients.owner, '初版', { visibility, attachmentIds: [x] })).body.post;
              if (participation) authorizeParticipants(n, p.id, users.family, users.manager);
              if (archived) await clients.owner.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
              const client = clients[name];
              const owner = name === 'owner', manager = name === 'manager', anon = name === 'anon';
              const participant = participation && ['family', 'manager'].includes(name);
              const canContribute = participant && !archived;
              const visible = owner || canContribute || (visibility !== 'private' && (!archived || manager));
              const denial = anon ? 401 : visible ? 403 : 404;
              const label = JSON.stringify({ name, visibility, archived, participation });
              const detail = await client.req('GET', `/api/posts/${p.id}`);
              assert.equal(detail.status, anon ? 401 : visible ? 200 : 404, label);
              if (!anon && visible) {
                assert.equal(detail.body.post.can.edit, owner, label);
                assert.equal(detail.body.post.can.contribute, canContribute, label);
                assert.equal(detail.body.post.can.pin, owner || (manager && visibility !== 'private'), label);
                assert.equal(detail.body.post.can.archive, owner || (manager && visibility !== 'private'), label);
                assert.equal(detail.body.post.can.delete, owner || manager, label);
              }
              const rev = n.store.coedit.info(p.id).rev;
              const edited = await client.req('PATCH', `/api/posts/${p.id}`, { json: { content: '正文', baseRev: rev } });
              assert.equal(edited.status, owner || canContribute ? 200 : denial, label);
              const addedId = createAttachment(n, anon ? users.family.id : users[name].id);
              const added = await client.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id: addedId }], confirmPublic: true, baseRev: rev } });
              assert.equal(added.status, owner || canContribute ? 200 : denial, label);
              if (owner || canContribute) {
                assert.equal((await client.req('DELETE', `/api/posts/${p.id}/media/${addedId}`)).status, 200, label);
              }
              const removeOther = await client.req('DELETE', `/api/posts/${p.id}/media/${x}`);
              assert.equal(removeOther.status, owner || canContribute ? 200 : denial, label);
              const changeVisibility = await client.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'workspace', baseRev: n.store.coedit.info(p.id).rev } });
              assert.equal(changeVisibility.status, owner ? 200 : denial, label);
              const restore = await client.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: n.store.coedit.info(p.id).rev } });
              assert.equal(restore.status, owner ? 200 : denial, label);
              const pin = await client.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: true } });
              assert.equal(pin.status, !anon && visible && (owner || (manager && visibility !== 'private')) ? 200 : denial, label);
              const remove = await client.req('DELETE', `/api/posts/${p.id}`);
              const deleteDenial = anon ? 401 : (owner || manager ? 200 : (visible && !archived && visibility !== 'private' ? denial : 404));
              assert.equal(remove.status, deleteDenial, label);
              if (!owner && !manager) await clients.owner.req('DELETE', `/api/posts/${p.id}`);
              cells++;
            }
          }
        }
      }
    assert.equal(cells, 60);
  } finally { n.cleanup(); }
});

test('媒体20项、版本页50项、贡献者100人上限及事务失败无副作用', async () => {
  const n = makeNweb();
  try {
    const a = await n.addUser({ username: 'owner', password: 'owner-password' });
    const b = await n.addUser({ username: 'family', password: 'family-password' });
    const A = await login(n, a.username, 'owner-password'), B = await login(n, b.username, 'family-password');
    const p = (await post(A, '版本')).body.post;
    authorizeParticipants(n, p.id, b);
    const twenty = Array.from({ length: 20 }, () => ({ source: 'attachment', id: createAttachment(n, b.id) }));
    assert.equal((await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [...twenty, twenty[0]] } })).status, 400);
    assert.equal((await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: twenty } })).status, 200);
    const extra = createAttachment(n, b.id);
    assert.equal((await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id: extra }] } })).body.error.code, 'too_many_files');
    assert.equal(n.store.attachments.get(extra).memo_id, null);
    for (let i = 0; i < 55; i++) n.store.memos.update(p.id, { content: `版本${i}` });
    const first = await A.req('GET', `/api/posts/${p.id}/revisions?limit=50`);
    assert.equal(first.body.items.length, 50);
    const second = await A.req('GET', `/api/posts/${p.id}/revisions?limit=50&cursor=${first.body.nextCursor}`);
    assert.equal(new Set([...first.body.items, ...second.body.items].map((r) => r.rev)).size, 57);
    assert.equal(second.body.nextCursor, null);
    for (const q of ['limit=51', 'limit=0', 'cursor=bad', 'cursor=-1']) assert.equal((await A.req('GET', `/api/posts/${p.id}/revisions?${q}`)).status, 400);
    const prior = n.store.coedit.rev(p.id);
    n.db.prepare('UPDATE nweb_post_coedit SET contributors_json = ? WHERE post_uid = ?').run(JSON.stringify(Array.from({ length: 100 }, (_, i) => 1000 + i)), p.id);
    const rejected = await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '不得写入', baseRev: prior } });
    assert.equal(rejected.body.error.code, 'coedit_limit');
    assert.equal(n.store.coedit.rev(p.id), prior);
    assert.equal(n.store.memos.get(p.id).content, '版本54');
  } finally { n.cleanup(); }
});

test('站内通知窗口边界600秒及重启合并，私密变更隐藏已有通知', async () => {
  let clock = Date.now();
  const n = makeNweb({ now: () => clock });
  try {
    const a = await n.addUser({ username: 'owner', password: 'owner-password' });
    const b = await n.addUser({ username: 'family', password: 'family-password' });
    const A = await login(n, a.username, 'owner-password'), B = await login(n, b.username, 'family-password');
    const p = (await post(A, '初版')).body.post;
    authorizeParticipants(n, p.id, b);
    await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '1', baseRev: 1 } });
    clock += 599000;
    n.reopen();
    await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '2', baseRev: 2 } });
    assert.equal((await A.req('GET', '/api/inbox')).body.items.length, 1);
    clock += 1000;
    await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '3', baseRev: 3 } });
    assert.equal((await A.req('GET', '/api/inbox')).body.items.length, 2);
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '作者', baseRev: 4 } });
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'private', baseRev: 5 } });
    const hidden = (await B.req('GET', '/api/inbox')).body.items;
    assert.equal(hidden[0].available, false);
    assert.equal(hidden[0].snippet, null);
  } finally { n.cleanup(); }
});
