import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrate} from '../../src/db.mjs';
import {createPhotoIntel} from '../../src/store/photo-intel.mjs';
import {createStore} from '../../src/store/index.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  let clock = 1_800_000_000_000;
  return {db, intel:createPhotoIntel(db,{now:()=>clock}), advance:(ms)=>{clock+=ms;}};
}
const card = (id, version=1) => ({id,kind:'cull',eventId:id,start:1,end:2,localIds:['a'],status:'new',version});

test('completed card cannot be revived by sync or process', () => {
  const {db,intel} = fixture();
  try {
    intel.syncCards(1,'d',[card('a')]);
    intel.processCard(1,'a',{action:'complete'});
    assert.equal(intel.processCard(1,'a',{action:'partial',localIds:['a']}),null);
    intel.syncCards(1,'d',[card('a',100)]);
    assert.deepEqual(intel.listCards(1),[]);
  } finally {db.close();}
});

test('published hidden cards do not consume visible pagination', () => {
  const {db,intel} = fixture();
  try {
    intel.syncCards(1,'d',[card('a'), {...card('m'),kind:'memory'}]);
    intel.processCard(1,'m',{action:'publish'});
    assert.deepEqual(intel.listCards(1,{limit:1}).map(c=>c.id),['a']);
    assert.throws(()=>intel.listCards(1,{offset:10001}));
  } finally {db.close();}
});

test('matching iOS rev skips analysis; pending original holds only fifteen minutes', () => {
  const {db,intel,advance} = fixture();
  try {
    intel.bindAsset({userId:1,deviceId:'__backup__',localId:'a',assetId:'asset',intelState:'pending'});
    assert.equal(intel.shouldAnalyze(1,'asset',{aes:1}),false);
    advance(900001);
    assert.equal(intel.shouldAnalyze(1,'asset',{aes:1}),true);
    intel.putIntel(1,'phone',[{localId:'a',rev:{aes:1,fp:2}}]);
    assert.equal(intel.shouldAnalyze(1,'asset',{fp:2,aes:1}),false);
    assert.equal(intel.shouldAnalyze(1,'asset',{aes:2,fp:2}),true);
    assert.equal(intel.shouldAnalyze(2,'asset',{aes:1,fp:2}),true);
  } finally {db.close();}
});

test('iOS sent and ready upload headers permanently protect the asset from Mac fallback', () => {
  const {db, intel, advance} = fixture();
  try {
    for (const state of ['sent', 'ready']) {
      intel.bindAsset({userId: 1, deviceId: '__backup__', localId: state, assetId: `asset-${state}`, intelState: state});
      assert.equal(intel.shouldAnalyze(1, `asset-${state}`, null), false, state);
    }
    intel.bindAsset({userId: 1, deviceId: '__backup__', localId: 'pending', assetId: 'asset-pending', intelState: 'pending'});
    assert.equal(intel.shouldAnalyze(1, 'asset-pending', null), false);
    advance(900001);
    assert.equal(intel.shouldAnalyze(1, 'asset-pending', null), true);
  } finally {db.close();}
});

test('intel batch bounds and native numeric/face/label validation are atomic', () => {
  const {db,intel} = fixture();
  try {
    assert.equal(intel.putIntel(1,'d',Array.from({length:200},(_,i)=>({localId:String(i)}))).accepted,200);
    for (const item of [{aes:2},{labels:[['label',0.1]]},{humans:-1},{burstPick:true},{faces:Array(9).fill({})},{ph:'bad'}]) {
      assert.deepEqual(intel.putIntel(1,'d',[{localId:'bad',...item}]).rejected,['bad']);
    }
    assert.equal(intel.getIntel(1,'d','bad'),null);
    assert.throws(()=>intel.putIntel(1,'d',Array(201).fill({localId:'a'})));
  } finally {db.close();}
});


test('pending binding hard cap and durable protection before provider callback', async () => {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const store = createStore({db,dataDir:'.'});
  const user = store.users;
  // 受控 SQLite 样本：不上传文件、不触网；一千个引用恰好达到上限。
  db.exec("INSERT INTO memo (id,uid,creator_id,created_ts,updated_ts,row_status,content,visibility,payload) VALUES (1,'post',1,1,1,'NORMAL','x','PRIVATE','{}')");
  const {createPhotoPending,MAX_PENDING_BIND} = await import('../../src/store/photo-pending.mjs');
  const pending = createPhotoPending({db,attachments:{get:()=>({creator_id:1,type:'image/jpeg',memo_id:null,size:1})}});
  let callback = 0;
  pending.hooks.onPostReferences = async () => { callback++; };
  pending.hooks.protectInTx = store.photoPending.hooks.protectInTx;
  try {
    for (let i=0;i<MAX_PENDING_BIND;i++) {
      db.prepare("INSERT INTO nweb_post_media_ref(id,memo_id,position,provider,item_id,type,created_ts) VALUES (?,1,?,'pending','local','photo',1)").run('r'+i,i);
      pending.insertInTx({refId:'r'+i,userId:1,deviceId:'phone',localId:'local',previewAttachmentId:'preview'});
    }
    assert.throws(()=>pending.insertInTx({refId:'extra',userId:1,deviceId:'phone',localId:'local',previewAttachmentId:'preview'}));
    const result = await pending.bindAsset({userId:1,deviceId:'__backup__',localId:'local',assetId:'asset',serverId:'server'});
    assert.equal(result.bound,MAX_PENDING_BIND);
    assert.equal(callback,MAX_PENDING_BIND);
    const protection = db.prepare('SELECT rating_written,rating_user_id FROM nweb_photo_protect WHERE asset_id=?').get('asset');
    assert.equal(protection.rating_written,0);
    assert.equal(protection.rating_user_id,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_post_ref').get().n,1);
  } finally {db.close();}
});


test('native snoozed summary preserves the three-day deferral', () => {
  const {db,intel} = fixture();
  try {
    intel.syncCards(1,'phone',[{...card('s'),status:'snoozed'}]);
    assert.equal(intel.listCards(1)[0].snoozedUntil,1_800_000_000+3*86400);
  } finally {db.close();}
});
