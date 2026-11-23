import {fail,uuid,integer,local,digest} from './service.mjs';
export function actionMethods(ctx){
 const {scope,get,put,list,device,locked,photoKeys,binding,activeAction,checkResources,pending,resolveItem,now}=ctx;
 const find=(s,id)=>{const a=get(s,'action',id);if(!a)fail(404,'not_found');return a;};
 const readAction=(uid,id)=>{const a=find(scope(uid),id);return {actionId:id,state:a.state,version:a.version,items:a.items.map(i=>({bindingId:i.bindingId,outcome:i.outcome}))};};
 async function prepare(uid,b){return locked(uid,s=>['action:'+b.actionId,'device:'+b.deviceId,...photoKeys(s,b.items.map(i=>binding(s,b.deviceId,b.epoch,i.localId)?.photoKey))],async s=>{
  if(!uuid(b?.actionId)||!uuid(b.deviceId)||!integer(b.epoch)||!['release','cull'].includes(b.reason)||!Array.isArray(b.items)||!integer(b.items.length,1,200)||new Set(b.items.map(i=>i?.localId)).size!==b.items.length||b.items.some(i=>!local(i?.localId)||!integer(i.manifestRevision)))fail(400,'bad_request');
  const old=get(s,'action',b.actionId),sig=digest(b);if(old){if(old.digest!==sig)fail(409,'idempotency_conflict');return {actionId:old.id,state:old.state,items:b.items.map(i=>({localId:i.localId,prepared:true}))};}
  device(uid,b.deviceId,b.epoch,true);const prepared=[];
  for(const i of b.items){const bind=binding(s,b.deviceId,b.epoch,i.localId);if(!bind){if(b.reason==='cull'){prepared.push({localHash:ctx.hash(s,b.deviceId,b.epoch,i.localId),bindingId:null,photoKey:null,revision:i.manifestRevision,outcome:null});continue;}fail(409,'backup_changed');}
   const p=get(s,'photo',bind.photoKey);ctx.assertIdle(s,p.photoKey);if(p.stale||bind.stale||bind.revision!==i.manifestRevision)fail(409,'backup_changed');if(activeAction(s,p.photoKey))fail(409,'local_action_conflict');
   if(b.reason==='release'){const check=get(s,'check',i.checkId);if(!check||Date.parse(check.expiresAt)<now())fail(409,'check_expired');if(check.deviceId!==b.deviceId||check.epoch!==b.epoch||check.localHash!==bind.localHash||check.photoKey!==p.photoKey||check.revision!==bind.revision||check.generation!==p.generation||check.fingerprint!==digest(p))fail(409,'backup_changed');if((await checkResources(uid,p)).length)fail(409,'backup_changed');const verified=await ctx.receipts.resolve(uid,b.deviceId,b.epoch,i.localId,bind.revision,bind.manifest);if(verified.reasons.length)fail(409,'backup_changed');}
   prepared.push({localHash:bind.localHash,bindingId:bind.id,photoKey:p.photoKey,revision:bind.revision,outcome:null,absences:{}});
  }
  device(uid,b.deviceId,b.epoch,true);if(scope(uid)!==s)fail(409,'account_changed');
  return ctx.atomic(()=>{
  for(const it of prepared.filter(i=>i.photoKey)){const p=get(s,'photo',it.photoKey);p.generation++;it.preparedGeneration=p.generation;put(s,'photo',p.photoKey,p);const i=pending(s,p.photoKey);if(i)resolveItem(s,i,'auto_withdrawn','local_action');}
  const action={id:b.actionId,digest:sig,deviceId:b.deviceId,epoch:b.epoch,reason:b.reason,state:'prepared',version:1,createdAt:new Date(now()).toISOString(),items:prepared,resultReceipts:{}};put(s,'action',action.id,action);
  return {actionId:action.id,state:'prepared',items:b.items.map(i=>({localId:i.localId,prepared:true}))};
  });
 });}
 async function actionResult(uid,id,b){return locked(uid,s=>{const a=get(s,'action',id);return ['action:'+id,'device:'+a?.deviceId,...photoKeys(s,(a?.items??[]).map(i=>i.photoKey))];},async s=>{
  const a=find(s,id);if(!uuid(b?.resultId)||!integer(b.expectedVersion)||!Array.isArray(b.results)||b.results.length!==a.items.length||new Set(b.results.map(i=>i?.localId)).size!==a.items.length||b.results.some(i=>!local(i?.localId)||!['deleted','cancelled','failed','unknown'].includes(i.outcome)))fail(400,'bad_request');
  if(a.resultReceipts[b.resultId]){if(a.resultReceipts[b.resultId].digest!==digest(b))fail(409,'idempotency_conflict');return a.resultReceipts[b.resultId].response;}
  device(uid,a.deviceId,a.epoch);
  if(a.version!==b.expectedVersion)fail(409,'result_conflict');
  const targets=b.results.map(r=>{const hash=ctx.hash(s,a.deviceId,a.epoch,r.localId),it=a.items.find(i=>i.localHash===hash);if(!it)fail(400,'bad_request');if(it.outcome&&it.outcome!=='unknown'&&it.outcome!==r.outcome)fail(409,'result_conflict');if(['cancelled','failed'].includes(r.outcome)&&r.present!==true)fail(409,'result_conflict');return {it,r};});
  return ctx.atomic(()=>{
  for(const {it,r}of targets){const changing=it.outcome!==r.outcome;it.outcome=r.outcome;
   if(it.photoKey&&changing){const p=get(s,'photo',it.photoKey);p.generation++;it.confirmedGeneration=p.generation;put(s,'photo',p.photoKey,p);if(r.outcome==='deleted'){it.absences??={};it.absences[a.deviceId]={seq:device(uid,a.deviceId).lastAckSeq,epoch:a.epoch};}}
  }
  a.version++;const outcomes=a.items.map(i=>i.outcome);a.state=outcomes.every(x=>x==='deleted')?'confirmed':outcomes.every(x=>x==='cancelled'||x==='failed')?'cancelled':outcomes.some(x=>x==='unknown')?'unknown':'partial';
  const response={actionId:id,state:a.state,confirmed:outcomes.filter(x=>x==='deleted').length,cancelled:outcomes.filter(x=>x==='cancelled'||x==='failed').length,unknown:outcomes.filter(x=>x==='unknown').length,version:a.version};a.resultReceipts[b.resultId]={digest:digest(b),response};put(s,'action',a.id,a);return response;
  });
 });}
 return {prepare,actionResult,readAction};
}
