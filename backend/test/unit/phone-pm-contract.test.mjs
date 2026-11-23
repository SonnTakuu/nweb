import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture } from './phone-sync-fixture.mjs';

test('disabled flag keeps legacy check response and never touches receipts', async () => {
 const f=await fixture();
 try {
  f.t.nweb.config.phoneSync=false;
  Object.defineProperty(f.t.nweb.app.media.phoneSync,'receipts',{get(){throw new Error('receipt accessed while disabled');}});
  const sha1=createHash('sha1').update('synthetic-disabled').digest('hex'), items=[{id:'legacy',sha1,role:'bogus'}];
  const a=await f.b.req('POST','/api/photos/backup/check',{json:{items}});
  const b=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items}});
  assert.equal(a.status,200); assert.equal(b.status,200); assert.deepEqual(b.body,a.body);
 } finally {await f.t.teardown();}
});

test('old extension revision is recorded without changing main complete', async () => {
 const f=await fixture();
 try {
  const localId='revision-test', main=await f.upload(localId,'original','photo',{revision:2});
  const manifest={kind:'photo',hasAdjustments:false,resources:[main.resource],currentUsesOriginalRoles:['photo']};
  const req={deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:2,manifest}]};
  const complete=await f.call('POST','/backups/complete',req);
  assert.equal(complete.body.results[0].state,'complete',JSON.stringify(complete.body));
  const bytes=Buffer.from([255,216,255,224,...Buffer.from('old revision')]), sha1=createHash('sha1').update(bytes).digest('hex');
  const headers={cookie:f.b.cookie,'content-type':'image/jpeg','content-length':String(bytes.length),'x-nweb-filename':'synthetic.jpg','x-nweb-backup-protocol':'2','x-nweb-driver':'ext','x-nweb-phone-device':f.deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':localId,'x-nweb-resource':'photo','x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-sha1':sha1};
  const r=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes}); assert.equal(r.status,201,await r.text());
  const found=await f.t.nweb.app.media.phoneSync.receipts.resolve(f.t.users.dad.id,f.deviceId,1,localId,1,{resources:[{version:'original',role:'photo',sha1,bytes:bytes.length}]});
  assert.equal(found.resources.length,1);
  const safe=await f.call('POST','/safe-backup/check',req); assert.equal(safe.body.results[0].safe,true,JSON.stringify(safe.body)); assert.equal(safe.body.results[0].manifestRevision,2);
 } finally {await f.t.teardown();}
});

test('extension resumable upload seals missing size and records actual final bytes', async () => {
 const f=await fixture();
 try {
  const bytes=Buffer.from([255,216,255,224,...Buffer.from('ext-resume')]), sha1=createHash('sha1').update(bytes).digest('hex');
  const headers={cookie:f.b.cookie,'content-type':'image/jpeg','content-length':'4','upload-complete':'?0','x-nweb-filename':'synthetic.jpg','x-nweb-backup-protocol':'2','x-nweb-driver':'ext','x-nweb-phone-device':f.deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':'ext-resume','x-nweb-resource':'photo','x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-sha1':sha1};
  const start=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes.subarray(0,4)});
  assert.equal(start.status,201,await start.text());
  const path=new URL(start.headers.get('location')).pathname;
  const changed=await f.t.nweb.app.request(path,{method:'PATCH',headers:{cookie:f.b.cookie,'x-nweb-backup-protocol':'2','x-nweb-resource-bytes':'null','upload-offset':'4','upload-complete':'?1','content-length':String(bytes.length-4)},body:bytes.subarray(4)});
  assert.equal(changed.status,400);
  const end=await f.t.nweb.app.request(path,{method:'PATCH',headers:{cookie:f.b.cookie,'x-nweb-backup-protocol':'2','x-nweb-local-id':'ext-resume','upload-offset':'4','upload-complete':'?1','content-length':String(bytes.length-4)},body:bytes.subarray(4)});
  assert.equal(end.status,201,await end.text());
  const found=await f.t.nweb.app.media.phoneSync.receipts.resolve(f.t.users.dad.id,f.deviceId,1,'ext-resume',1,{resources:[{version:'original',role:'photo',sha1,bytes:bytes.length}]});
  assert.equal(found.resources.length,1);
 } finally {await f.t.teardown();}
});

test('extension direct upload may omit resource bytes and records received length', async () => {
 const f=await fixture();
 try {
  const bytes=Buffer.from([255,216,255,224,...Buffer.from('ext-direct')]), sha1=createHash('sha1').update(bytes).digest('hex');
  const headers={cookie:f.b.cookie,'content-type':'image/jpeg','content-length':String(bytes.length),'x-nweb-filename':'synthetic.jpg','x-nweb-backup-protocol':'2','x-nweb-driver':'ext','x-nweb-phone-device':f.deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':'ext-direct','x-nweb-resource':'photo','x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-sha1':sha1};
  const r=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes});
  assert.equal(r.status,201,await r.text());
  const found=await f.t.nweb.app.media.phoneSync.receipts.resolve(f.t.users.dad.id,f.deviceId,1,'ext-direct',1,{resources:[{version:'original',role:'photo',sha1,bytes:bytes.length}]});
  assert.equal(found.resources.length,1);
 } finally {await f.t.teardown();}
});

test('check accepts live resource roles and records normalized manifest roles', async () => {
 const f = await fixture();
 try {
  const bytes=Buffer.alloc(3145728, 8), sha1=createHash('sha1').update(bytes).digest('hex');
  f.t.im.addAsset(f.t.fam.dad,{originalBytes:bytes,checksum:Buffer.from(sha1,'hex').toString('base64')});
  for (const [role,normal] of [['photo','photo'],['video','video'],['live-photo','photo'],['live-video','video']]) {
   const item={id:role,deviceId:f.deviceId,epoch:1,localId:role,manifestRevision:1,version:'original',role,sha1,bytes:bytes.length};
   const r=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[item]}});
   assert.equal(r.status,200,JSON.stringify(r.body)); assert.equal(r.body.results[0].verified,true);
   const found=await f.t.nweb.app.media.phoneSync.receipts.resolve(f.t.users.dad.id,f.deviceId,1,item.localId,1,{resources:[{version:'original',role:normal,sha1,bytes:bytes.length}]});
   assert.equal(found.resources.length,1);
  }
  const invalid=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:'x',sha1,role:'bogus'}]}});
  assert.equal(invalid.status,400);
 } finally {await f.t.teardown();}
});
