import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from '../../src/collab/schema.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabLines } from '../../src/collab/lines.mjs';

test('owner chat line is redacted, deduplicated and edited with inbox audit',()=>{
 const db=new DatabaseSync(':memory:'); for(const sql of [...COLLAB_MIGRATION.statements, ...COLLAB_MIGRATION_2.statements]) db.exec(sql);
 const store=createCollabStore({db,now:()=>1000});
 const lines=createCollabLines({store,config:{collab:{intake:'inbox'}}});
 const input={msgUid:'m_1',convUid:'c_1',ctx:{kind:'none'},input:'text',text:'密码: abcdef12'};
 lines.created(input); lines.created(input);
 assert.equal(db.prepare('SELECT count(*) n FROM nweb_collab_line').get().n,1);
 assert.equal(db.prepare('SELECT count(*) n FROM nweb_collab_inbox').get().n,1);
 assert.ok(!db.prepare('SELECT text FROM nweb_collab_line').get().text.includes('abcdef12'));
 lines.edited('m_1','修改文字','edit-1');
 lines.recalled('m_1','recall-1');
 assert.deepEqual(db.prepare('SELECT kind FROM nweb_collab_inbox ORDER BY seq').all().map(x=>x.kind),['say','say_edit','say_recall']);
 assert.equal(lines.list({kind:'none',id:null}).lines[0].recalled,true);
 db.close();
});
