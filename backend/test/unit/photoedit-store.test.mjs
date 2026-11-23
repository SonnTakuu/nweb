import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from './helpers.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { createPhotoEditStore } from '../../src/photoedit/store.mjs';
test('v68 identity and direct aliases survive reopen, reserve serializes one photo', () => {
 const t=tempDb(); try { migrate(t.db); const s=createPhotoEditStore(t.db);
 const p=s.ensure('server','owner','O'); assert.equal(p.revision,0);
 s.reserve({id:'op',userId:1,serverId:'server',ownerId:'owner',photoId:'O',state:'draft',payload:{}});
 assert.throws(()=>s.reserve({id:'other',userId:1,serverId:'server',ownerId:'owner',photoId:'O',state:'draft',payload:{}}));
 s.switchCurrent('op',0,'A'); assert.equal(s.find('server','A').id,'O'); assert.equal(s.find('server','O').currentAssetId,'A');
 assert.equal(s.find('other','A'),null); assert.equal(createPhotoEditStore(t.db).find('server','O').baselineAssetId,'O');
 } finally {t.cleanup();}
});
test('v68 migration changes no old table and runs once; user and alias quotas fail explicitly',()=>{
 const t=tempDb();try{const prior=MIGRATIONS.filter(m=>m.version<68);migrate(t.db,prior);const schema=()=>JSON.stringify(t.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'nweb_photo_edit_%' ORDER BY name").all());const old=schema();const v68=MIGRATIONS.filter(m=>m.version<=68);migrate(t.db,v68);assert.equal(schema(),old);migrate(t.db,v68);assert.equal(schema(),old);
 const s=createPhotoEditStore(t.db);for(const id of ['one','two','three'])s.ensure('s','owner',id);for(const id of ['one','two'])s.reserve({id,userId:1,serverId:'s',ownerId:'owner',photoId:id,state:'draft',payload:{}});assert.throws(()=>s.reserve({id:'three',userId:1,serverId:'s',ownerId:'owner',photoId:'three',state:'draft',payload:{}}),{code:'edit_limit'});
 for(let i=0;i<99;i++)t.db.prepare('INSERT INTO nweb_photo_edit_alias VALUES(?,?,?,?)').run('s',`v${i}`,'three','owner');assert.throws(()=>s.reserve({id:'three',userId:2,serverId:'s',ownerId:'owner',photoId:'three',state:'draft',payload:{}}),{code:'edit_limit'});
 }finally{t.cleanup();}
});
