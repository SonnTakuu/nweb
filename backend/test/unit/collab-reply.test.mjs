import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from '../../src/collab/schema.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';

test('reply takes effect immediately and replay is idempotent', () => {
  const db = new DatabaseSync(':memory:'); for (const sql of [...COLLAB_MIGRATION.statements, ...COLLAB_MIGRATION_2.statements]) db.exec(sql);
  let time=1000; const store=createCollabStore({db,now:()=>time});
  const service=createCollabService({store,config:{collab:{ownerId:1}},hub:{publish(){}}});
  db.prepare(`INSERT INTO nweb_collab_ticket (id,num,project_id,type,flow,title,said,understanding,added,state,step_key,step_since_ms,waiting,depends,reach,lanes,rev,created_ms,updated_ms) VALUES ('T-001',1,'test','feature','full','test','[]','','[]','run','plan',1000,'{"who":"owner"}','[]','{}','[]',1,1000,1000)`).run();
  const put=db.prepare('INSERT INTO nweb_collab_step (ticket_id,pos,key,name,owners,state) VALUES (?,?,?,?,?,?)');
  put.run('T-001',0,'research','调查','["pm"]','done'); put.run('T-001',1,'plan','方案','["owner"]','cur'); put.run('T-001',2,'proto','原型','["pm"]','todo');
  db.prepare(`INSERT INTO nweb_collab_card (id,num,ticket_id,project_id,kind,body,state,rev,notify,issued_ms) VALUES ('C-001',1,'T-001','test','plan',?,'pending',1,'default',1000)`).run(JSON.stringify({reply:{mode:'pass'}}));
  const a=service.replyCard('C-001',{clientId:'reply-123456',rev:1,ok:true});
  assert.equal(a.card.state,'answered'); assert.equal(a.ticket.step,'proto');
  assert.equal(db.prepare('SELECT deliver_ms FROM nweb_collab_inbox').get().deliver_ms,1000);
  assert.deepEqual(service.replyCard('C-001',{clientId:'reply-123456',rev:1,ok:true}),a);
  assert.equal(db.prepare("SELECT count(*) n FROM nweb_collab_inbox").get().n,1);
  db.close();
});
