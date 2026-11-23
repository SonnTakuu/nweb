import test from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, post } from './helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

test('共编只允许动态显式参与者；停用、访客和归档成员都不能编辑', async () => {
  const n = makeNweb();
  try {
    const owner = await n.addUser({ username: 'owner', password: 'owner-password' });
    const member = await n.addUser({ username: 'member', password: 'member-password' });
    const manager = await n.addUser({ username: 'manager', password: 'manager-password', role: 'admin' });
    const guest = await n.addUser({ username: 'guest', password: 'guest-password' });
    n.setUser(guest.id, { role: 'GUEST' });
    const A = await login(n, owner.username, 'owner-password');
    const p = (await post(A, '正文', { visibility: 'public' })).body.post;
    const row = n.store.memos.get(p.id)._row;

    assert.equal(n.store.coedit.allowed(row, { userId: member.id }), false);
    authorizeParticipants(n, p.id, member, manager);
    assert.equal(n.store.coedit.allowed(row, { userId: member.id }), true);
    assert.equal(n.store.coedit.allowed(row, { userId: manager.id, isAdmin: true }), true);
    assert.equal(n.store.coedit.allowed(row, { userId: guest.id }), false);

    n.setUser(member.id, { rowStatus: 'ARCHIVED' });
    assert.equal(n.store.coedit.allowed(row, { userId: member.id }), false);
    n.setUser(manager.id, { rowStatus: 'ARCHIVED' });
    assert.equal(n.store.coedit.allowed(row, { userId: manager.id, isAdmin: true }), false);

    n.setUser(member.id, { rowStatus: 'NORMAL' });
    n.store.memos.setArchived(p.id, true);
    assert.equal(n.store.coedit.allowed(n.store.memos.get(p.id)._row, { userId: member.id }), false);
  } finally { n.cleanup(); }
});
