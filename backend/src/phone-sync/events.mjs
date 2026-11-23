import {randomUUID} from 'node:crypto';
import {fail,uuid,integer,local,iso,digest,canonical} from './service.mjs';
export function eventMethods(ctx){
 const {get,put,list,scope,device,hash,saveDevice,locked,photoKeys,assets,now,store}=ctx;
 const pending=(s,p)=>list(s,'item').find(i=>i.photoKey===p&&i.state==='pending');
 function bumpList(s){const v=get(s,'meta','list')??{version:0};v.version++;put(s,'meta','list',v);}
 function resolveItem(s,i,state,reason){i.state=state;i.reason=reason;i.version++;i.resolvedAt=new Date(now()).toISOString();put(s,'item',i.id,i);bumpList(s);}
 function activeAction(s,key){return list(s,'action').flatMap(a=>a.items.map(it=>({a,it}))).find(({it})=>it.photoKey===key&&['prepared','unknown','deleted'].includes(it.outcome??'prepared'));}
 const changeKeys=(s,b)=>{const hashes=new Set(b.events.map(e=>hash(s,b.deviceId,b.epoch,e.localId)));return ['device:'+b.deviceId,...photoKeys(s,list(s,'binding').filter(x=>x.deviceId===b.deviceId&&x.epoch===b.epoch&&hashes.has(x.localHash)).map(x=>x.photoKey))];};
 async function changes(uid,b){return locked(uid,s=>changeKeys(s,b),async s=>{
  if(!b||!uuid(b.deviceId)||!integer(b.epoch)||!uuid(b.roundId)||!uuid(b.batchId)||!integer(b.batchCount,1,100)||!integer(b.batchIndex,0,b.batchCount-1)||!integer(b.partCount,1,50)||!integer(b.partIndex,0,b.partCount-1)||typeof b.overflowRound!=='boolean'||!iso(b.observedAt)||!Array.isArray(b.events)||!integer(b.events.length,1,200))fail(400,'bad_request');
  const d=device(uid,b.deviceId,b.epoch,true),partDigest=digest(b);
  const events=b.events.map(e=>{if(!e||Object.keys(e).some(k=>!['eventId','seq','kind','localId','photoGeneration','restoredFromActionId','absenceSeq'].includes(k))||!uuid(e.eventId)||!integer(e.seq)||!['deleted','present'].includes(e.kind)||!local(e.localId)||!integer(e.photoGeneration)||(e.restoredFromActionId!==undefined&&!uuid(e.restoredFromActionId))||(e.absenceSeq!==undefined&&!integer(e.absenceSeq,0)))fail(400,'bad_request');const {localId,...rest}=e;return {...rest,localHash:hash(s,b.deviceId,b.epoch,localId)};});
  const meta={deviceId:b.deviceId,epoch:b.epoch,roundId:b.roundId,batchId:b.batchId,batchIndex:b.batchIndex,batchCount:b.batchCount,partCount:b.partCount,overflowRound:b.overflowRound,observedAt:b.observedAt};
  const rkey=digest([b.deviceId,b.epoch,b.roundId]),round=get(s,'round',rkey)??{id:rkey,batchCount:b.batchCount,batches:{}};if(round.batchCount!==b.batchCount||(round.batches[b.batchIndex]&&round.batches[b.batchIndex]!==b.batchId))fail(409,'idempotency_conflict');
  const batch=get(s,'batch',b.batchId)??{...meta,parts:{},digests:{},receipt:null};
  for(const k of Object.keys(meta))if(batch[k]!==meta[k])fail(409,'idempotency_conflict');
  if(batch.digests[b.partIndex]){if(batch.digests[b.partIndex]!==partDigest)fail(409,'idempotency_conflict');if(batch.receipt)return batch.receipt;}
  else{batch.parts[b.partIndex]=events;batch.digests[b.partIndex]=partDigest;}
  round.batches[b.batchIndex]=b.batchId;
  const all=Object.values(batch.parts).flat().sort((a,b)=>a.seq-b.seq);if(new Set(all.map(e=>e.seq)).size!==all.length||new Set(all.map(e=>e.eventId)).size!==all.length)fail(400,'bad_request');
  const other=list(s,'batch').find(x=>x.batchId!==b.batchId&&x.deviceId===b.deviceId&&x.epoch===b.epoch&&!x.receipt);if(other)fail(409,'sequence_gap',{expectedSeq:d.lastAckSeq+1});
  if(Object.keys(batch.parts).length<b.partCount){put(s,'batch',b.batchId,batch);put(s,'round',rkey,round);return {batchId:b.batchId,state:'receiving',receivedParts:Object.keys(batch.parts).map(Number).sort((a,b)=>a-b),lastAckSeq:d.lastAckSeq};}
  if(all[0].seq!==d.lastAckSeq+1||all.some((e,i)=>e.seq!==d.lastAckSeq+1+i))fail(409,'sequence_gap',{expectedSeq:d.lastAckSeq+1});
  const bindings=list(s,'binding').filter(x=>x.deviceId===b.deviceId&&x.epoch===b.epoch);const server=new Map();for(const e of all){const bind=bindings.find(x=>x.localHash===e.localHash);if(bind&&!server.has(bind.photoKey))server.set(bind.photoKey,await assets(uid,get(s,'photo',bind.photoKey)));}
  device(uid,b.deviceId,b.epoch,true);if(scope(uid)!==s)fail(409,'account_changed');
  return ctx.atomic(()=>{
  const ignored=[],created=[],withdrawn=[],eligible=new Set();
  for(const e of all){const bind=bindings.find(x=>x.localHash===e.localHash);let reason='not_bound';
   if(bind){const p=get(s,'photo',bind.photoKey),item=pending(s,p.photoKey),action=activeAction(s,p.photoKey);const aa=server.get(p.photoKey);
    if(e.kind==='present'){
     if(aa.every(a=>a&&!a.isTrashed)){
      if(item){resolveItem(s,item,'auto_withdrawn','present');withdrawn.push(item.id);}
      if(action&&action.it.outcome==='deleted'&&e.restoredFromActionId===action.a.id){const absence=action.it.absences?.[b.deviceId];if(absence&&e.absenceSeq===absence.seq&&e.seq>absence.seq&&e.photoGeneration>=action.it.confirmedGeneration){action.it.outcome='restored';put(s,'action',action.a.id,action.a);}}
      p.generation++;put(s,'photo',p.photoKey,p);reason='present_conflict';
     }else reason='server_removed';
    }else if(action){action.it.absences??={};action.it.absences[b.deviceId]={seq:e.seq,epoch:b.epoch};put(s,'action',action.a.id,action.a);reason='local_action';}
    else if(e.photoGeneration!==p.generation||bind.acceptedGeneration!==p.generation)reason='stale_generation';
    else if(p.keptAt)reason='kept';
    else if(aa.some(a=>!a||a.isTrashed)){if(item)resolveItem(s,item,'auto_withdrawn','server_removed');reason='server_removed';}
    else if(list(s,'item').some(i=>i.photoKey===p.photoKey&&i.state==='deleted'))reason='already_resolved';
    else if(item){eligible.add(p.photoKey);item.lastReportedAt=new Date(now()).toISOString();if(!item.reportedBy.some(x=>x.deviceId===b.deviceId))item.reportedBy.push({deviceId:b.deviceId,deviceName:d.deviceName});put(s,'item',item.id,item);reason='already_resolved';}
    else{eligible.add(p.photoKey);const at=new Date(now()).toISOString();const i={id:randomUUID(),photoKey:p.photoKey,firstReportedAt:at,lastReportedAt:at,batchId:b.batchId,groupId:b.batchId,largeGroup:false,state:'pending',version:1,reportedBy:[{deviceId:b.deviceId,deviceName:d.deviceName}],assetId:p.resources.find(r=>r.version==='current'&&r.role==='photo')?.assetId??p.resources[0].assetId};put(s,'item',i.id,i);created.push(i);reason=null;}
   }
   if(reason)ignored.push({seq:e.seq,reason});put(s,'event',digest([b.deviceId,b.epoch,e.seq]),{...e,deviceId:b.deviceId,epoch:b.epoch,batchId:b.batchId,reason});
  }
  const threshold=store.nwebInstance.raw('nweb')?.photos?.phoneSync?.largeBatchThreshold??100;
  const eligibleCount=[...eligible].filter(key=>pending(s,key)).length;const large=eligibleCount>=threshold||b.batchCount>1||b.overflowRound;
  for(const original of created){const item=get(s,'item',original.id);if(item.state!=='pending')continue;item.largeGroup=large;if(!large)item.groupId='date:'+item.firstReportedAt.slice(0,10);put(s,'item',item.id,item);}if(created.length)bumpList(s);
  d.lastAckSeq=all.at(-1).seq;d.lastSyncedAt=new Date(now()).toISOString();saveDevice(s,d);
  batch.receipt={batchId:b.batchId,state:'applied',lastAckSeq:d.lastAckSeq,created:created.length,withdrawn:withdrawn.length,ignored,group:{id:b.batchId,large,count:created.length}};put(s,'batch',b.batchId,batch);put(s,'round',rkey,round);return batch.receipt;
  });
 });}
 function getBatch(uid,id,q){const s=scope(uid);device(uid,q.deviceId,Number(q.epoch));const b=get(s,'batch',id);if(!b||b.deviceId!==q.deviceId||b.epoch!==Number(q.epoch))fail(404,'not_found');return b.receipt??{batchId:id,state:'receiving',receivedParts:Object.keys(b.parts).map(Number),lastAckSeq:device(uid,q.deviceId).lastAckSeq};}
 async function refresh(uid,s){const items=list(s,'item').filter(i=>i.state==='pending'),gone=[];for(const i of items){const aa=await assets(uid,get(s,'photo',i.photoKey));if(aa.some(a=>!a||a.isTrashed))gone.push(i);}for(const i of gone){const cur=get(s,'item',i.id);if(cur?.state==='pending'&&cur.version===i.version)resolveItem(s,cur,'auto_withdrawn','server_removed');}return list(s,'item').filter(i=>i.state==='pending');}
 // Reads take no lock; refresh only withdraws an item that nobody changed meanwhile.
 async function summary(uid){const s=scope(uid);const items=await refresh(uid,s);return {count:items.length,largeCount:items.filter(i=>i.largeGroup).length,listVersion:get(s,'meta','list')?.version??0};}
 const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
 const decode=x=>{try{return JSON.parse(Buffer.from(x,'base64url').toString());}catch{fail(400,'bad_cursor');}};
 function snapshot(s,id){const snap=get(s,'snapshot',id);if(!snap)fail(404,'not_found');if(snap.expires<now())fail(409,'snapshot_expired');return snap;}
 async function pendingPage(uid,q){const s=scope(uid);{
  const limit=Number(q.limit??50),timeZone=q.timeZone??'UTC';if(!integer(limit,1,200))fail(400,'bad_request');try{new Intl.DateTimeFormat('en',{timeZone}).format();}catch{fail(400,'bad_request');}
  const signature=digest({limit,timeZone,beforeReportedAt:q.beforeReportedAt??null,afterReportedAt:q.afterReportedAt??null,beforeKey:q.beforeKey??null,afterKey:q.afterKey??null});
  let snap,offset=0;
  if(q.cursor){const c=decode(q.cursor);snap=snapshot(s,c.id);if(snap.signature!==signature||!integer(c.offset,0,snap.items.length))fail(400,'bad_cursor');offset=c.offset;}
  else{let items=await refresh(uid,s);for(const key of ['beforeReportedAt','afterReportedAt'])if(q[key]!==undefined&&!iso(q[key]))fail(400,'bad_request');
   const boundary=k=>{if(!q[k])return null;const v=get(s,'boundary',q[k]);if(!v)fail(400,'bad_cursor');return v;};const before=boundary('beforeKey'),after=boundary('afterKey');const order=i=>[i.firstReportedAt,i.id].join('|');
   items=items.filter(i=>(!q.beforeReportedAt||i.firstReportedAt<q.beforeReportedAt)&&(!q.afterReportedAt||i.firstReportedAt>=q.afterReportedAt)&&(!before||order(i)<before.value)&&(!after||order(i)>=after.value)).sort((a,b)=>order(b).localeCompare(order(a)));
   if(items.length>10000){const suggestedEndKey=randomUUID();put(s,'boundary',suggestedEndKey,{value:order(items[9999])});fail(413,'snapshot_limit',{suggestedEndKey});}
   snap={id:randomUUID(),signature,items:items.map(i=>({id:i.id,version:i.version})),expires:now()+900000,listVersion:get(s,'meta','list')?.version??0};put(s,'snapshot',snap.id,snap);
  }
  const groups=new Map();for(const entry of snap.items.slice(offset,offset+limit)){const i=get(s,'item',entry.id);if(!i||i.state!=='pending')continue;const p=get(s,'photo',i.photoKey),aa=await assets(uid,p),a=aa.find(a=>a?.id===i.assetId);const date=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(i.firstReportedAt));const groupId=i.largeGroup?i.batchId:'date:'+date;
   if(!groups.has(groupId))groups.set(groupId,{groupId,date,dateKind:'firstReportedAt',large:i.largeGroup,defaultSelected:!i.largeGroup,notice:i.largeGroup?'这一批照片一次性从手机上消失，可能与相册设置变化有关；确定是你删的再勾选。':null,items:[]});
   groups.get(groupId).items.push({id:i.id,photoKey:p.photoKey,assetId:i.assetId,version:i.version,state:i.state,firstReportedAt:i.firstReportedAt,reportedBy:i.reportedBy,thumb:`/api/photos/${i.assetId}/image?size=thumb&v=${i.version}`,takenAt:a?.fileCreatedAt??null,kind:p.manifest.kind,live:p.manifest.kind==='live',protection:ctx.protection?ctx.protection(uid,p,aa):{byPost:false,favorite:aa.some(a=>a?.isFavorite),rating5:aa.some(a=>a?.exifInfo?.rating===5)}});
  }
  return {snapshotId:snap.id,listVersion:snap.listVersion,total:snap.items.length,nextCursor:offset+limit<snap.items.length?encode({id:snap.id,offset:offset+limit}):null,groups:[...groups.values()]};
 }}
 return {changes,getBatch,summary,pendingPage,pending,resolveItem,bumpList,activeAction,refresh,snapshot};
}
