import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {setupImmich} from './immich-helpers.mjs';
export const P='/api/photos/phone-sync';
export async function fixture(){
 const t=await setupImmich();const admin=await t.connect();await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});const b=await t.bound('dad'); t.nweb.config.phoneSync=true;t.nweb.reopen();
 const r=await b.req('POST',P+'/devices',{json:{installationId:randomUUID(),deviceName:'Synthetic',epoch:1,permission:'full',syncState:'baselining'}});assert.equal(r.status,201);const deviceId=r.body.deviceId;
 await b.req('PUT',P+`/devices/${deviceId}/state`,{json:{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()}});
 const call=(method,path,json)=>b.req(method,P+path,json===undefined?{}:{json});
 async function upload(localId,version='original',role='photo',options={}){
  const bytes=options.bytes??Buffer.concat([Buffer.from(role==='photo'?[255,216,255,224]:[0,0,0,20,102,116,121,112]),Buffer.from(String(options.tag??randomUUID()))]),sha1=createHash('sha1').update(bytes).digest('hex');
  const resource=options.live?(role==='photo'?'live-photo':'live-video'):role;
  const headers={cookie:b.cookie,'content-type':role==='photo'?'image/jpeg':'video/quicktime','content-length':String(bytes.length),'x-nweb-filename':role==='photo'?'synthetic.jpg':'synthetic.mov','x-nweb-backup-protocol':'2','x-nweb-phone-device':deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':localId,'x-nweb-resource':resource,'x-nweb-version':version,'x-nweb-manifest-revision':String(options.revision??1),'x-nweb-resource-bytes':String(bytes.length),'x-nweb-sha1':sha1,...(options.live?{'x-nweb-live':localId}:{}),...(options.isFavorite?{'x-nweb-favorite':'1'}:{})};
  const res=await t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes});const body=await res.json();assert.ok([200,201].includes(res.status),JSON.stringify(body));
  return {resource:{version,role,sha1,bytes:bytes.length},asset:t.im.state.assets.get(body.assetId),status:body.status};
 }
 async function bind(localId=randomUUID(),options={}){
  let a,resource;
  if(options.asset){a=options.asset;resource={version:'original',role:'photo',sha1:Buffer.from(a.checksum,'base64').toString('hex'),bytes:a.originalBytes.length};const checked=await b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId,epoch:1,localId,manifestRevision:1,...resource}]}});assert.equal(checked.status,200,JSON.stringify(checked.body));}
  else{const result=await upload(localId,'original','photo',options);a=result.asset;resource=result.resource;}
  const manifest={kind:'photo',hasAdjustments:false,resources:[resource],currentUsesOriginalRoles:['photo']};
  const complete=await call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest}]});return {localId,manifest,asset:a,complete};
 }
 const batch=(events,extra={})=>({deviceId,epoch:1,roundId:randomUUID(),batchId:randomUUID(),batchIndex:0,batchCount:1,partIndex:0,partCount:1,overflowRound:false,observedAt:new Date().toISOString(),events:events.map((e,i)=>({eventId:randomUUID(),seq:i+1,photoGeneration:1,...e})),...extra});
 return {t,b,call,deviceId,bind,batch,upload};
}
