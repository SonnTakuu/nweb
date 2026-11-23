import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,writeFile,access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { createPhotoEditStore } from '../../src/photoedit/store.mjs';
import { recoverPhotoEdits } from '../../src/photoedit/recovery.mjs';
test('dead-process staging is reclaimed but sent/unknown never replays and expired drafts free quota',async()=>{
 const t=tempDb();try{migrate(t.db);let now=10000000;const s=createPhotoEditStore(t.db,{now:()=>now});const ops=[];for(const [i,state,step] of [[1,'uploading','staging'],[2,'uploading','upload'],[3,'draft',null]]){const id=randomUUID();s.ensure('s','o',String(i));ops.push(s.reserve({id,userId:i,serverId:'s',ownerId:'o',photoId:String(i),state,payload:{step,processId:123}}));}await mkdir(join(t.dir,'photoedit'));for(const o of ops.slice(0,2))await writeFile(join(t.dir,'photoedit',o.id),'synthetic');now+=31*60_000;await recoverPhotoEdits({identities:s,dataDir:t.dir,isAlive:()=>false});assert.equal(s.get(ops[0].id).state,'failed');assert.equal(s.get(ops[1].id).state,'unknown');assert.equal(s.get(ops[2].id).state,'failed');for(const o of ops.slice(0,2))await assert.rejects(access(join(t.dir,'photoedit',o.id)));assert.equal(s.active().length,1);
 }finally{t.cleanup();}
});
