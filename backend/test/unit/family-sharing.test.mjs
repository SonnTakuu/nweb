import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db.mjs';
import { createFamilySharing } from '../../src/store/family-sharing.mjs';
import { makeNweb, login } from './helpers.mjs';

function graphUser(db, userId, name) {
  const now = 1_700_000_000;
  return Number(db.prepare(`INSERT INTO nweb_person (name,birth_date,user_id,scope,created_by,created_at,updated_at)
    VALUES (?,NULL,?,'family',?,?,?)`).run(name, userId, userId, now, now).lastInsertRowid);
}

function edge(db, kind, fromId, toId, date = null) {
  const now = 1_700_000_000;
  const [from, to] = kind === 'parent' || fromId < toId ? [fromId, toId] : [toId, fromId];
  return Number(db.prepare(`INSERT INTO nweb_person_edge
    (kind,from_id,to_id,date,date_kind,ended,scope,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,0,'family',?,?,?)`).run(kind, from, to, date, kind === 'parent' ? 'birth' : kind === 'partner' ? 'met' : 'known', 1, now, now).lastInsertRowid);
}

test('family-sharing settings are symmetric and default to posts', async () => {
  const nweb = makeNweb();
  try {
    const dad = await nweb.addUser({ username: 'dad', password: 'dad' });
    const mom = await nweb.addUser({ username: 'mom', password: 'mom' });
    const dadClient = await login(nweb, 'dad', 'dad');
    const momClient = await login(nweb, 'mom', 'mom');
    assert.deepEqual((await dadClient.req('GET', '/api/settings/family-sharing')).body.items, [{ userId: mom.id, displayName: 'mom', level: 'posts' }]);
    assert.deepEqual((await dadClient.req('PUT', `/api/settings/family-sharing/${mom.id}`, { json: { level: 'library' } })).body.item,
      { userId: mom.id, displayName: 'mom', level: 'library' });
    assert.equal((await momClient.req('GET', '/api/settings/family-sharing')).body.items[0].level, 'library');
    assert.equal(nweb.db.prepare('SELECT user_a,user_b,level FROM nweb_family_share').get().level, 'library');
    assert.equal((await dadClient.req('PUT', `/api/settings/family-sharing/${mom.id}`, { json: { level: 'bad' } })).status, 400);
  } finally {
    nweb.cleanup();
  }
});

test('library access uses direct edge first and min-max path dates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const a = Number(db.prepare("INSERT INTO user (username,role,password_hash) VALUES ('a','USER','')").run().lastInsertRowid);
    const b = Number(db.prepare("INSERT INTO user (username,role,password_hash) VALUES ('b','USER','')").run().lastInsertRowid);
    const c = Number(db.prepare("INSERT INTO user (username,role,password_hash) VALUES ('c','USER','')").run().lastInsertRowid);
    const d = Number(db.prepare("INSERT INTO user (username,role,password_hash) VALUES ('d','USER','')").run().lastInsertRowid);
    const na = graphUser(db, a, 'a'), nb = graphUser(db, b, 'b'), nc = graphUser(db, c, 'c'), nd = graphUser(db, d, 'd');
    edge(db, 'partner', na, nc, '2020-01-01');
    edge(db, 'partner', nc, nb, '2024-01-01');
    edge(db, 'partner', na, nd, '2022-01-01');
    edge(db, 'partner', nd, nb, '2023-01-01');
    const sharing = createFamilySharing({ db });
    sharing.setLevel(a, b, 'library');
    sharing.setLevel(a, d, 'library');
    assert.equal(sharing.access(a, b, '2022-12-31').allowed, false);
    assert.equal(sharing.access(a, b, '2023-01-01').allowed, true);
    assert.equal(sharing.access(a, d, '2022-01-01').allowed, true);
    // 已经读过这对家人，仍须立即排除刚停用的中转账户。
    db.prepare("UPDATE user SET row_status='ARCHIVED' WHERE id=?").run(d);
    assert.equal(sharing.access(a, b, '2023-01-01').allowed, false);
    db.prepare("UPDATE user SET row_status='NORMAL' WHERE id=?").run(d);
    assert.equal(sharing.access(a, b, '2023-01-01').allowed, true);
    // 亲子线沿用孩子生日；没有日期时先不共享早年照片。
    db.prepare('DELETE FROM nweb_person_edge WHERE from_id=? AND to_id=?').run(nb, nc);
    edge(db, 'parent', nb, nc);
    sharing.setLevel(b, c, 'library');
    assert.equal(sharing.access(b, c, '2026-01-01').allowed, false);
    db.prepare('UPDATE nweb_person SET birth_date=? WHERE id=?').run('2021-09-16', nc);
    assert.equal(sharing.access(b, c, '2021-09-15').allowed, false);
    assert.equal(sharing.access(b, c, '2021-09-16').allowed, true);
    // A direct friend edge overrides the earlier indirect path.
    db.prepare(`INSERT INTO nweb_person_edge (kind,from_id,to_id,date,date_kind,ended,scope,created_by,created_at,updated_at)
      VALUES ('friend',?,?,?,'known',0,'family',?,1700000000,1700000000)`).run(Math.min(na,nb), Math.max(na,nb), '2025-05-01', a);
    sharing.invalidate();
    assert.equal(sharing.access(a, b, '2025-04-30').allowed, false);
    assert.equal(sharing.access(a, b, '2025-05-01').allowed, true);
    assert.equal(sharing.access(b, d, '2030-01-01').allowed, false);
  } finally {
    db.close();
  }
});
