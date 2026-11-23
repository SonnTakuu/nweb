import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from '../../src/collab/schema.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';

test('owner idea actions are transactional, idempotent, audited and secret-redacted in inbox', () => {
  const db = new DatabaseSync(':memory:');
  for (const sql of [...COLLAB_MIGRATION.statements, ...COLLAB_MIGRATION_2.statements]) db.exec(sql);
  const events = [];
  const store = createCollabStore({db,now:()=>1000});
  const service = createCollabService({store,config:{collab:{ownerId:1}},hub:{publish:(...args)=>events.push(args)}});
  const body = {clientId:'idea-12345678',text:'密码: abcd1234'};
  const a = service.createIdea(body);
  assert.equal(a.idea.state,'raw');
  assert.equal(a.idea.id,'I-001');
  assert.deepEqual(service.createIdea(body),a);
  assert.equal(db.prepare('SELECT count(*) n FROM nweb_collab_idea').get().n,1);
  assert.ok(!db.prepare('SELECT payload FROM nweb_collab_inbox').get().payload.includes('abcd1234'));
  const result = service.ideaAction(a.idea.id,{clientId:'action-12345678',action:'make_ticket'});
  assert.equal(result.idea.state,'asked');
  assert.equal(events.length,2);
  assert.ok(!JSON.stringify(events).includes('abcd1234'));
  assert.throws(()=>service.ideaAction(a.idea.id,{clientId:'action-23456789',action:'restore'}),e=>e.code==='bad_transition');
  db.close();
});
