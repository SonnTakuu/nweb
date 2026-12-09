import {randomUUID} from 'node:crypto';
import {validateManifest} from './manifest.mjs';
import {fail,integer,local,digest,canonical} from './service.mjs';
export function resourceMethods(ctx){
 const {scope,get,put,list,hash,device,locked,photoKeys,receipts,media,now}=ctx;
 async function upstream(uid,path,{method='GET',body,missing=false}={}){
  const s=scope(uid),v=media.immich.viewer(uid),cfg=media.immich.immichConfig();
  try{await media.net.guard.check(cfg.url);if(scope(uid)!==s)fail(409,'account_changed');const url=String(cfg.url).replace(/\/+$/,'').replace(/\/api$/,'')+'/api'+path;
   const r=await (media.net.fetchImpl??fetch)(url,{method,headers:{'x-api-key':v.cred.apiKey,accept:'application/json',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'manual',signal:AbortSignal.timeout(15000)});
   if(scope(uid)!==s)fail(409,'account_changed');if(r.status===404&&missing)return null;if(!r.ok)fail(502,'immich_unavailable');if(r.status===204)return null;return await r.json();
  }catch(e){if(e?.status)throw e;fail(502,'immich_unavailable');}
 }
 const binding=(s,d,e,l)=>list(s,'binding').find(b=>b.deviceId===d&&b.epoch===e&&b.localHash===hash(s,d,e,l));
 const ids=p=>[...new Set(p.resources.map(r=>r.assetId))];
 const managedElsewhere=(s,p)=>p.resources.some(r=>!r.createdByPhone)||ctx.db.prepare("SELECT data FROM nweb_phone_record WHERE kind='photo' AND json_extract(data,'$.serverId')=? AND json_extract(data,'$.ownerId')=?").all(p.serverId,p.ownerId).map(r=>JSON.parse(r.data)).some(other=>other.photoKey!==p.photoKey&&other.resources.some(r=>ids(p).includes(r.assetId)));
 async function assets(uid,p){const v=media.immich.viewer(uid);const result=[];for(const id of ids(p)){const a=await upstream(uid,`/assets/${encodeURIComponent(id)}`,{missing:true});if(a&&a.ownerId!==v.me)fail(404,'not_found');if(a&&typeof a.isTrashed!=='boolean')fail(502,'immich_unavailable');result.push(a);}return result;}
 const editManaged=(uid,p)=>{const edit=media.photoEdit;return Boolean(p.editLogicalPhotoId||edit&&(!edit.identities?.find||ids(p).some(id=>edit.identities.find(media.immich.viewer(uid).serverId,id))));};
 const groupReady=(uid,p)=>{if(editManaged(uid,p))fail(409,'version_group_not_ready');};
 async function checkResources(uid,p){
  // Per photo (docs/34 §3.1): an editor-managed photo is held back without failing the rest of the batch.
  if(editManaged(uid,p))return ['version_group_not_ready'];const reasons=[];const aa=await assets(uid,p);
  for(let i=0;i<aa.length;i++){const a=aa[i];if(!a){reasons.push('missing');continue;}if(a.isTrashed){reasons.push('trashed');continue;}for(const r of p.resources.filter(r=>r.assetId===a.id)){
   const checksum=typeof a.checksum==='string'&&/^[A-Za-z0-9+/]{27}=$/.test(a.checksum)?Buffer.from(a.checksum,'base64').toString('hex'):a.checksum;
   if(checksum!==r.sha1||a.exifInfo?.fileSizeInByte!==r.bytes||a.isOffline===true)reasons.push(`${r.version}_mismatch`);
  }}
  if(p.manifest.kind==='live')for(const version of ['original','current']){const role=r=>{const current=p.resources.filter(x=>x.version===version&&x.role===r);return current.length?current:p.resources.filter(x=>x.version==='original'&&x.role===r);};const photos=role('photo'),videos=role('video'),videoIds=new Set(videos.map(r=>r.assetId)),paired=new Set();if(!photos.length||!videos.length)reasons.push('live_incomplete');for(const photo of photos){const id=aa.find(a=>a?.id===photo.assetId)?.livePhotoVideoId;if(!videoIds.has(id)||paired.has(id))reasons.push('live_unpaired');else paired.add(id);}if(paired.size!==videoIds.size)reasons.push('live_unpaired');}
  return [...new Set(reasons)];
 }
 function requestItems(b){if(!b||!Array.isArray(b.items)||!integer(b.items.length,1,200)||new Set(b.items.map(i=>i?.localId)).size!==b.items.length||b.items.some(i=>!local(i?.localId)||!integer(i.manifestRevision)))fail(400,'bad_request');}
 // Lock the photos this request can touch: its own local ids, their bindings, and cloud-id matches.
 const completeKeys=(s,b)=>{const all=list(s,'binding'),keys=[];for(const it of b.items){const h=hash(s,b.deviceId,b.epoch,it.localId);keys.push('local:'+h,...photoKeys(s,all.filter(x=>x.deviceId===b.deviceId&&x.epoch===b.epoch&&x.localHash===h).map(x=>x.photoKey)));if(local(it.cloudId)){const c=digest(['nweb-phone-cloud-v1',s,it.cloudId]);keys.push('cloud:'+c,...photoKeys(s,all.filter(x=>x.cloudHash===c).map(x=>x.photoKey)));}}return keys;};
 async function complete(uid,b){return locked(uid,s=>completeKeys(s,b),async s=>{requestItems(b);device(uid,b.deviceId,b.epoch);const results=[];
  for(const it of b.items){if(it.cloudId!==undefined&&!local(it.cloudId)||Object.hasOwn(it,'assetId'))fail(400,'bad_request');let reasons=validateManifest(it.manifest);if(reasons.length){results.push({localId:it.localId,state:'incomplete',manifestRevision:it.manifestRevision,reasons});continue;}
   const prior=binding(s,b.deviceId,b.epoch,it.localId);if(prior)ctx.assertIdle(s,prior.photoKey);if(prior&&it.manifestRevision<prior.revision)fail(409,'manifest_conflict');if(prior&&it.manifestRevision===prior.revision&&canonical(it.manifest)!==canonical(prior.manifest))fail(409,'manifest_conflict');
   const verified=await receipts.resolve(uid,b.deviceId,b.epoch,it.localId,it.manifestRevision,it.manifest);reasons.push(...verified.reasons);
   const cloudHash=it.cloudId===undefined?prior?.cloudHash:digest(['nweb-phone-cloud-v1',s,it.cloudId]);
   if(prior?.cloudHash&&cloudHash!==prior.cloudHash)fail(409,'manifest_conflict');
   const originals=m=>canonical(m.resources.filter(r=>r.version==='original').sort((a,b)=>a.role.localeCompare(b.role)));
   const match=cloudHash&&list(s,'binding').find(x=>x.cloudHash===cloudHash&&originals(x.manifest)===originals(it.manifest));
   if(prior&&match&&prior.photoKey!==match.photoKey)fail(409,'manifest_conflict');
   const existing=prior||match;const p=existing?get(s,'photo',existing.photoKey):{photoKey:randomUUID(),generation:1,keptAt:null};
   if(existing)ctx.assertIdle(s,p.photoKey);
   // Never roll a shared photo back to a different device's manifest.
   const shared=Boolean(match&&!prior||prior&&list(s,'binding').some(x=>x.photoKey===p.photoKey&&x.id!==prior.id));
   if(prior?.stale||p.stale&&(shared||prior&&canonical(prior.manifest)===canonical(it.manifest))){results.push({localId:it.localId,state:'incomplete',manifestRevision:it.manifestRevision,reasons:['manifest_conflict']});continue;}
   if(shared&&canonical(p.manifest)!==canonical(it.manifest)){if(prior&&!reasons.length){prior.stale=true;put(s,'binding',prior.id,prior);}results.push({localId:it.localId,state:'incomplete',manifestRevision:it.manifestRevision,reasons:['manifest_conflict']});continue;}
   if(existing&&canonical(p.manifest)!==canonical(it.manifest)&&new Set(p.resources.map(r=>`${r.version}:${r.role}`)).size!==p.resources.length){if(prior&&canonical(prior.manifest)!==canonical(it.manifest)){p.stale=true;put(s,'photo',p.photoKey,p);}results.push({localId:it.localId,state:'incomplete',manifestRevision:it.manifestRevision,reasons:['manifest_conflict']});continue;}
   const v=media.immich.viewer(uid);
   const preserve=existing&&canonical(p.manifest)===canonical(it.manifest);
   const merged=preserve?[...p.resources]:[];
   for(const r of verified.resources)if(!merged.some(x=>x.assetId===r.assetId&&x.version===r.version&&x.role===r.role))merged.push(r);
   const expanded=preserve&&merged.length!==p.resources.length;
   const proposed=preserve?{...p,resources:merged,generation:p.generation+(expanded?1:0)}:{...p,serverId:v.serverId,ownerId:v.me,manifest:it.manifest,resources:verified.resources,revision:it.manifestRevision};
   if(prior&&canonical(prior.manifest)!==canonical(it.manifest)){
    if(canonical(prior.manifest.resources.filter(r=>r.version==='original'))!==canonical(it.manifest.resources.filter(r=>r.version==='original')))fail(409,'manifest_conflict');
    p.stale=true;put(s,'photo',p.photoKey,p);
    // Following later edits is deferred; do not accept a new manifest merely
    // because retaining the original no longer needs a visibility change.
    reasons.push('manifest_conflict');
   }
   if(!reasons.length&&it.manifest.kind==='live'){
    const aa=await assets(uid,proposed);
    for(const version of ['original','current']){
     const photo=verified.resources.find(r=>r.version===version&&r.role==='photo')??verified.resources.find(r=>r.version==='original'&&r.role==='photo');
     const video=verified.resources.find(r=>r.version===version&&r.role==='video')??verified.resources.find(r=>r.version==='original'&&r.role==='video');
     const a=aa.find(a=>a?.id===photo?.assetId);
     if(!photo||!video){reasons.push('live_incomplete');break;}
     if(a?.livePhotoVideoId===video.assetId)continue;
     if(!photo.createdByPhone||!video.createdByPhone||managedElsewhere(s,proposed)||preserve&&p.resources.some(r=>r.assetId===photo.assetId||r.assetId===video.assetId)){reasons.push('duplicate_role_conflict');break;}
     const key=digest([b.deviceId,b.epoch,it.localId,it.manifestRevision,version]);
     if(get(s,'pair',key)){reasons.push('verification_unavailable');break;}
     put(s,'pair',key,{photo:photo.assetId,video:video.assetId,state:'started'});
     await upstream(uid,`/assets/${photo.assetId}`,{method:'PUT',body:{livePhotoVideoId:video.assetId}});
     if((await upstream(uid,`/assets/${photo.assetId}`)).livePhotoVideoId!==video.assetId){reasons.push('live_unpaired');break;}
     put(s,'pair',key,{photo:photo.assetId,video:video.assetId,state:'completed'});
    }
   }
   if(!reasons.length)reasons.push(...await checkResources(uid,proposed));
   // Uploads are already visible; complete never changes visibility. A duplicate that is not where this
   // photo needs it (hidden photo, visible standalone video as a Live motion half) is not taken over.
   if(!reasons.length)for(const r of verified.resources){const want=it.manifest.kind==='live'&&r.role==='video'?'hidden':'timeline';if((await upstream(uid,`/assets/${r.assetId}`)).visibility!==want&&(r.status!=='created'||want==='hidden')){reasons.push('duplicate_role_conflict');break;}}
   if(scope(uid)!==s)fail(409,'account_changed');device(uid,b.deviceId,b.epoch);
   if(reasons.length){results.push({localId:it.localId,state:'incomplete',manifestRevision:it.manifestRevision,reasons:[...new Set(reasons)]});continue;}
   ctx.atomic(()=>{proposed.stale=false;put(s,'photo',p.photoKey,proposed);
   if(expanded){const pending=ctx.pending(s,p.photoKey);if(pending){pending.version++;put(s,'item',pending.id,pending);}}
   const row={id:prior?.id??randomUUID(),deviceId:b.deviceId,epoch:b.epoch,localHash:hash(s,b.deviceId,b.epoch,it.localId),...(cloudHash?{cloudHash}:{}),photoKey:p.photoKey,revision:it.manifestRevision,manifest:it.manifest,acceptedGeneration:prior?.acceptedGeneration??proposed.generation};put(s,'binding',row.id,row);
   results.push({localId:it.localId,state:'complete',manifestRevision:row.revision,bindingId:row.id,photoGeneration:proposed.generation});});
  }return {results};});}
 async function safeOne(uid,s,b,it,makeCheck=true){const bind=binding(s,b.deviceId,b.epoch,it.localId);if(!bind)return {safe:false,reasons:['not_bound']};const p=get(s,'photo',bind.photoKey);let reasons=validateManifest(it.manifest);if(bind.revision!==it.manifestRevision||canonical(bind.manifest)!==canonical(it.manifest)||p.stale||bind.stale)reasons.push('local_changed');if(!reasons.length)reasons=await checkResources(uid,p);if(!reasons.length){const r=await receipts.resolve(uid,b.deviceId,b.epoch,it.localId,it.manifestRevision,it.manifest);reasons.push(...r.reasons);}
  if(reasons.length)return {safe:false,reasons:[...new Set(reasons)]};
  const checkId=randomUUID(),expiresAt=new Date(now()+120000).toISOString();if(makeCheck)put(s,'check',checkId,{id:checkId,deviceId:b.deviceId,epoch:b.epoch,localHash:bind.localHash,photoKey:p.photoKey,revision:bind.revision,generation:p.generation,fingerprint:digest(p),expiresAt});
  return {safe:true,reasons:[],manifestRevision:bind.revision,...(makeCheck?{checkId,expiresAt}:{}),estimatedBytes:bind.manifest.resources.reduce((n,r)=>n+r.bytes,0)};
 }
 async function safe(uid,b){const s=scope(uid);{requestItems(b);device(uid,b.deviceId,b.epoch,true);const results=[];for(const it of b.items)results.push({localId:it.localId,...await safeOne(uid,s,b,it)});return {results};}}
 return {upstream,binding,ids,assets,checkResources,requestItems,safeOne,managedElsewhere,groupReady,complete,safe};
}
