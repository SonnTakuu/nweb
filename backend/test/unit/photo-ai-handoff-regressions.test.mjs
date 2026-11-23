import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPhotoPending } from '../../src/store/photo-pending.mjs';
import { statements, PHOTO_PENDING_COEDIT_MIGRATION } from '../../src/store/photo-pending-schema.mjs';
// 0.6.24：手写的最小表结构补上 v54（共编）加的两列和 v56 的对照表。
const V54_V56 = `ALTER TABLE nweb_post_media_ref ADD COLUMN added_by INTEGER; ALTER TABLE nweb_post_media_ref ADD COLUMN binding_user_id TEXT; ${PHOTO_PENDING_COEDIT_MIGRATION.statements.join(';')}`;
import { createPhotoRefs } from '../../src/media/photo-refs.mjs';
import { createEmbeds } from '../../src/video/embed.mjs';
import { createBackupService } from '../../src/media/backup-service.mjs';
import { MediaError } from '../../src/media/service.mjs';
import { migrate } from '../../src/db.mjs';
import { createStore } from '../../src/store/index.mjs';

const missing = () => new MediaError(404, 'media_not_found', 'gone');

test('a deleted bound original falls back to its validated preview', async () => {
  const im = { active: () => true, immichConfig: () => ({serverId:'s'}), viewer: () => ({}), visibleItem: async () => { throw missing(); } };
  const media = { photosSource: () => 'immich', immich: im };
  media.photoRefs = createPhotoRefs({store:{photoProtect:{}}, media});
  const store = { attachments:{get:()=>({creator_id:1,memo_id:null,type:'image/jpeg'})}, photoIntel:{getAsset:()=>({serverId:'s',assetId:'a'})}, photoPending:{bindAsset:async()=>{ throw new Error('deleted original must not bind'); }}, mediaRefs:{}, photoProtect:{syncPostRefs(){}} };
  const embeds = createEmbeds({store,config:{},media,video:{}});
  const ref = {pending:{deviceId:'d',localId:'l'},previewAttachmentId:'preview'};
  assert.deepEqual(await embeds.checkLibraryRefs(1,[ref]),[ref]);
  await embeds.assetsUsedInPost([ref],{memoUid:'post',userId:1});
  await assert.rejects(media.photoRefs.resolveReferences(1,[{id:'a'}]), e => e.code === 'bad_reference');
});

test('pending lookup happens under the same write transaction', async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE memo (id INTEGER PRIMARY KEY, uid TEXT, creator_id INTEGER); CREATE TABLE nweb_post_media_ref (id TEXT PRIMARY KEY, memo_id INTEGER, provider TEXT, item_id TEXT, server_id TEXT, type TEXT)');
  for (const s of statements) raw.exec(s);
  raw.exec(V54_V56);
  let inside = false, lookupInside = false;
  const db = { exec(sql) { if (sql.startsWith('BEGIN')) inside = true; raw.exec(sql); if (/^(COMMIT|ROLLBACK)/.test(sql)) inside = false; }, prepare(sql) { if (sql.includes('SELECT p.ref_id,m.uid')) lookupInside = inside; return raw.prepare(sql); } };
  try {
    const p = createPhotoPending({db,attachments:{}});
    await p.bindAsset({userId:1,deviceId:'d',localId:'l',assetId:'a',serverId:'s'});
    assert.equal(lookupInside,true);
  } finally { raw.close(); }
});

test('duplicate upload succeeds even when local association fails', async () => {
  const logs=[];
  const viewer={userId:1,serverId:'s',me:'m',cred:{apiKey:'test'},src:{me:async()=>({quota:null})}};
  const fetchImpl=async url => new Response(JSON.stringify(url.includes('bulk-upload-check') ? {results:[{id:'x',action:'reject',reason:'duplicate',assetId:'asset'}]} : {}));
  const service=createBackupService({store:{users:{getById:()=>({id:1,disabled:false})},backup:{},photoIntel:{bindAsset(){throw new Error('database');}}},config:{dataDir:'.'},media:{immich:{active:()=>true,immichConfig:()=>({url:'http://invalid',serverId:'s'}),viewer:()=>viewer},net:{guard:{check:async()=>{}},fetchImpl}},log:x=>logs.push(x)});
  const headers={'x-nweb-local-id':'local','x-nweb-sha1':'a'.repeat(40)};
  const result=await service.uploadDirect({userId:1},{get:k=>headers[k],body:null,length:1});
  assert.equal(result.status,200); assert.equal(result.body.assetId,'asset'); assert.ok(logs.length);
});

test('deferred rating is durable and handled by existing retry', async () => {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  try {
    const store = createStore({db,dataDir:'.'});
    db.exec("INSERT INTO memo (id,uid,creator_id,created_ts,updated_ts,row_status,content,visibility,payload) VALUES (1,'post',1,1,1,'NORMAL','x','PRIVATE','{}'); INSERT INTO nweb_post_media_ref(id,memo_id,position,provider,item_id,type,created_ts) VALUES ('r',1,0,'pending','local','photo',1); INSERT INTO nweb_photo_pending_refs(ref_id,user_id,device_id,local_id,preview_attachment_id,created_at) VALUES ('r',1,'d','l','preview',1)");
    await store.photoPending.bindAsset({userId:1,deviceId:'__backup__',localId:'l',assetId:'a',serverId:'s'},{deferNotifications:true});
    assert.equal(store.photoProtect.pendingRatings('immich','s').length,1);
    const writes=[];
    const v={serverId:'s',cred:{},src:{updateAssets:async (_cred,ids,fields)=>writes.push({ids,fields})}};
    const im={active:()=>true,immichConfig:()=>({serverId:'s'}),viewer:()=>v,call:fn=>fn(),dropItem:()=>{}};
    const refs=createPhotoRefs({store,media:{photosSource:()=> 'immich',immich:im}});
    assert.deepEqual(await refs.retryPendingRatings(),{written:1,failed:0});
    assert.equal(writes[0].fields.rating,5);
    assert.equal(store.photoProtect.pendingRatings('immich','s').length,0);
  } finally { db.close(); }
});

test('backup association does not wait for rating callback', async () => {
  const raw=new DatabaseSync(':memory:');
  raw.exec("CREATE TABLE memo (id INTEGER PRIMARY KEY, uid TEXT, creator_id INTEGER); CREATE TABLE nweb_post_media_ref (id TEXT PRIMARY KEY, memo_id INTEGER, provider TEXT, item_id TEXT, server_id TEXT, type TEXT); INSERT INTO memo VALUES (1,'post',1); INSERT INTO nweb_post_media_ref VALUES ('r',1,'pending','preview',NULL,'photo')");
  for (const s of statements) raw.exec(s);
  raw.exec(V54_V56);
  const pending=createPhotoPending({db:raw,attachments:{get:()=>({creator_id:1,memo_id:null,type:'image/jpeg',size:1})},onPostReferences:()=>new Promise(()=>{})});
  pending.insertInTx({refId:'r',userId:1,deviceId:'d',localId:'l',previewAttachmentId:'preview'});
  try {
    const result=await Promise.race([pending.bindAsset({userId:1,deviceId:'__backup__',localId:'l',assetId:'a',serverId:'s'},{deferNotifications:true}),new Promise(r=>setTimeout(()=>r('timeout'),50))]);
    assert.notEqual(result,'timeout');
    assert.equal(raw.prepare('SELECT provider FROM nweb_post_media_ref').get().provider,'immich');
  } finally { raw.close(); }
});
