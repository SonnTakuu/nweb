import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { createPhotoEditStore } from '../../src/photoedit/store.mjs';
import { recoverPhotoEdits } from '../../src/photoedit/recovery.mjs';
function fixture(t){const d=tempDb();migrate(d.db);t.after(()=>d.cleanup());let clock=Date.now();const s=createPhotoEditStore(d.db,{now:()=>clock});s.ensure('server','owner','photo');const reserve=(state='draft')=>s.reserve({id:randomUUID(),userId:1,serverId:'server',ownerId:'owner',photoId:'photo',state,payload:{bootId:'old',processId:process.pid}});return{d,s,reserve,tick:n=>clock+=n};}
test('abandoned uploaded operation releases uniqueness and user quota',t=>{const {s,reserve}=fixture(t);const op=reserve('uploaded');op.state='abandoned';s.save(op);assert.equal(reserve().state,'draft');});
test('uploaded and unknown expire without changing current or baseline',t=>{const {s,reserve,tick}=fixture(t);const op=reserve('uploaded');const before=s.find('server','photo');tick(24*60*60_000+1);s.expireDrafts();assert.equal(s.get(op.id).state,'abandoned');assert.deepEqual(s.find('server','photo'),before);assert.equal(reserve().state,'draft');});
test('abandoned uncertain retirement still releases photo and quota',t=>{const {s,reserve}=fixture(t);const op=reserve('cleanup_needed');op.payload.retireSent=true;s.save(op);op.state='abandoned';s.save(op);assert.equal(reserve().state,'draft');});
test('restart settles cleaning by boot identifier instead of permanently keeping lock',async t=>{const {s,reserve,d}=fixture(t);const op=reserve('cleaning');await recoverPhotoEdits({identities:s,dataDir:d.dir,bootId:'new'});assert.equal(s.get(op.id).state,'cleanup_needed');});
test('container restart with same pid but different boot id settles interrupted work',async t=>{const {s,reserve,d}=fixture(t);const op=reserve('preparing');await recoverPhotoEdits({identities:s,dataDir:d.dir,bootId:'new'});assert.equal(s.get(op.id).state,'unknown');assert.equal(s.find('server','photo').currentAssetId,'photo');});
