import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fixture} from './phone-sync-fixture.mjs';

const hash = b => createHash('sha1').update(b).digest('hex');
async function upload(f, bytes, {resource='photo', localId=randomUUID(), sha=hash(bytes), live}={}) {
 const headers={cookie:f.b.cookie,'content-type':resource==='live-video'?'video/quicktime':'image/jpeg','content-length':String(bytes.length),'x-nweb-filename':resource==='live-video'?'test.mov':'test.jpg','x-nweb-created':'2026-01-01T00:00:00Z','x-nweb-modified':'2026-01-01T00:00:00Z','x-nweb-backup-protocol':'2','x-nweb-phone-device':f.deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':localId,'x-nweb-resource':resource,'x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-resource-bytes':String(bytes.length),'x-nweb-sha1':sha,...(live?{'x-nweb-live':live}:{})};
 const r=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes});
 return {status:r.status,body:await r.json()};
}
test('protocol 2 live duplicate is not paired before complete',async()=>{
 const f=await fixture();try{
  const bytes=Buffer.from('existing independent photo');const existing=f.t.im.addAsset(f.t.fam.dad,{originalBytes:bytes,checksum:Buffer.from(hash(bytes),'hex').toString('base64')});const localId=randomUUID();
  const p=await upload(f,bytes,{resource:'live-photo',localId,live:'group'});assert.equal(p.body.assetId,existing.id);
  const v=await upload(f,Buffer.from('new live video'),{resource:'live-video',localId,live:'group'});assert.equal(v.status,201,JSON.stringify(v.body));
  assert.equal(f.t.im.state.assets.get(existing.id).livePhotoVideoId,null);
 }finally{await f.t.teardown();}
});
test('protocol 2 does not write legacy photo mappings',async()=>{
 const f=await fixture();try{let calls=0;const store=f.t.nweb.store;for(const name of ['photoIntel','photoPending']){const obj=store[name];const original=obj.bindAsset;obj.bindAsset=function(...args){calls++;return original.apply(this,args);};}
  const r=await upload(f,Buffer.from('mapping photo'),{localId:'sensitive-local-id'});assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(calls,0);
 }finally{await f.t.teardown();}
});
test('direct upload cannot issue a trusted receipt from a mismatched duplicate header',async()=>{
 const f=await fixture();try{const claimed=Buffer.alloc(3145728,1);const actual=Buffer.alloc(3145728,2);assert.equal(claimed.length,actual.length);const sha=hash(claimed);f.t.im.addAsset(f.t.fam.dad,{originalBytes:claimed,checksum:Buffer.from(sha,'hex').toString('base64')});
  await upload(f,actual,{sha});assert.equal(f.t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_phone_receipt').get().n,0);
 }finally{await f.t.teardown();}
});
for(const protocol of [undefined,'2'])test(`legacy unfinished upload is invalidated on append protocol ${protocol}`,async()=>{
 const f=await fixture();try{
  f.t.nweb.config.phoneSync=false;
  const r=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers:{cookie:f.b.cookie,'content-type':'image/jpeg','content-length':'1','upload-complete':'?0'},body:Buffer.from('x')});assert.equal(r.status,201);
  const path=new URL(r.headers.get('location')).pathname,id=path.split('/').at(-1),file=join(f.t.nweb.app.backup.tmpDir,`${id}.part`);assert.ok(existsSync(file));
  f.t.nweb.config.phoneSync=true;
  const patch=await f.t.nweb.app.request(path,{method:'PATCH',headers:{cookie:f.b.cookie,'content-length':'1','upload-offset':'1','upload-complete':'?1',...(protocol?{'x-nweb-backup-protocol':protocol}:{})},body:Buffer.from('y')});assert.equal(patch.status,426);
  assert.equal(existsSync(file),false);assert.equal(f.t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_backup_upload WHERE id=?').get(id).n,0);
 }finally{await f.t.teardown();}
});
test('protocol 2 ordinary original upload defaults to timeline before complete',async()=>{
 const f=await fixture();try{const r=await upload(f,Buffer.from('visible-photo'));assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(f.t.im.state.assets.get(r.body.assetId).visibility,'timeline');}finally{await f.t.teardown();}
});
