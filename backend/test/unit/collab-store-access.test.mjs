import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from '../../src/collab/schema.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabAccess } from '../../src/collab/access.mjs';

function setup() {
  const db = new DatabaseSync(':memory:');
  for (const sql of [...COLLAB_MIGRATION.statements, ...COLLAB_MIGRATION_2.statements]) db.exec(sql);
  let t = 1000;
  const store = createCollabStore({db, now: () => t});
  return {db, store, setTime: n => {t = n;}};
}

test('inbox immediately enqueues entries in sequence, deduplicates and rolls back', () => {
  const {db, store} = setup();
  const a = store.enqueue({kind:'card_reply',dedupe:'r1',ctx:{kind:'card',id:'C-001'},payload:{}});
  const b = store.enqueue({kind:'say',dedupe:'s1',ctx:{kind:'none'},payload:{text:'hello'}});
  assert.equal(b.deliverAt, 1000);
  assert.ok(a.seq < b.seq);
  assert.equal(store.enqueue({kind:'say',dedupe:'s1',ctx:{},payload:{}}).seq,b.seq);
  assert.throws(() => store.tx(() => {store.enqueue({kind:'say',dedupe:'s2',ctx:{},payload:{}}); throw new Error('rollback');}));
  assert.equal(db.prepare('SELECT count(*) AS n FROM nweb_collab_inbox').get().n,2);
  db.close();
});

test('access fails closed, isolates tokens and stores minted digest only', () => {
  const {db,store} = setup();
  let permitted = false;
  const access = createCollabAccess({config:{collab:{enabled:true,ownerId:1,tokens:[]}},store,workAccess:{allowed:id => id===1 && permitted}});
  assert.equal(access.enabled(),false);
  permitted = true;
  assert.equal(access.allowed(2),false);
  assert.equal(access.allowed(1),true);
  const minted = access.mint('test',1);
  assert.match(minted.token,/^nwcp_/);
  assert.equal(access.matchToken(`Bearer ${minted.token}`).ok,true);
  assert.equal(access.matchToken('Bearer nwpm_invalid').ok,false);
  assert.equal(JSON.stringify(access.listTokens()).includes(minted.token),false);
  access.revoke(minted.id,1);
  assert.equal(access.matchToken(`Bearer ${minted.token}`).ok,false);
  db.close();
});
