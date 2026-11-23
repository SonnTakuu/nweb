import {randomUUID} from 'node:crypto';
import {fail,uuid,integer,digest,canonical} from './service.mjs';
export function decisionMethods(ctx){
 const {get,put,list,scope,locked,photoKeys,assets,ids,managedElsewhere,groupReady,upstream,snapshot,resolveItem,media,store,now}=ctx;
 const opKeys=(s,id)=>(get(s,'operation',id)?.results??[]).map(r=>r.photoKey);
 function protection(uid,p,aa){const v=media.immich.viewer(uid),targets=ids(p);const refs=store.photoProtect.referencedBy('immich',v.serverId,targets),committed=store.mediaRefs.referencedAmong('immich',v.serverId,targets);return {byPost:targets.some(id=>refs.has(id)||committed.has(id)),favorite:aa.some(a=>a?.isFavorite),rating5:aa.some(a=>a?.exifInfo?.rating===5)};}
 const protectionVersion=(uid,p)=>{const v=media.immich.viewer(uid);return digest([ [...store.photoProtect.referencedBy('immich',v.serverId,ids(p))].sort(), [...store.mediaRefs.referencedPosts('immich',v.serverId,ids(p))].sort() ]);};
 const requireTrash=async uid=>{if(!media.immich.features().trash)fail(403,'trash_disabled');const live=await upstream(uid,'/server/features');if(live?.trash!==true)fail(403,'trash_disabled');};
 function view(op){return {operationId:op.id,kind:op.kind,state:op.state,results:op.results.map(({resources,photoKey,itemVersion,...r})=>r),undoAvailable:op.kind==='delete'&&op.results.some(r=>r.state==='deleted')&&!op.undone};}
 function replay(s,id,request){const old=get(s,'operation',id);if(!old)return null;if(old.digest!==digest(request))fail(409,'idempotency_conflict');return view(old);}
 function settle(s,op,r,state){const i=get(s,'item',r.id),p=get(s,'photo',r.photoKey);if(!i||i.operationId&&i.operationId!==op.id&&op.kind!=='undo')return false;
  if(state==='deleted'){i.operationId=op.id;resolveItem(s,i,'deleted','confirmed');p.generation++;put(s,'photo',p.photoKey,p);r.state='deleted';}
  else{p.keptAt=new Date(now()).toISOString();p.generation++;put(s,'photo',p.photoKey,p);resolveItem(s,i,'kept','restored');r.state='kept';r.restored=true;}
  return true;
 }
 async function decide(uid,b){return locked(uid,s=>['op:'+b.operationId,...photoKeys(s,[...opKeys(s,b.operationId),...(get(s,'snapshot',b.snapshotId)?.items??[]).map(x=>get(s,'item',x.id)?.photoKey)])],async s=>{
  if(!uuid(b?.operationId)||!['keep','delete'].includes(b.action)||typeof b.snapshotId!=='string'||!b.selection||Object.keys(b).some(k=>!['operationId','snapshotId','action','selection','acknowledgeProtection','confirmationVersion'].includes(k)))fail(400,'bad_request');
  const cached=replay(s,b.operationId,b);if(cached)return cached;
  const snap=snapshot(s,b.snapshotId);let selected;
  if(b.action==='keep'&&canonical(b.selection)===canonical({all:true}))selected=snap.items;
  else{selected=b.selection.items;if(Object.keys(b.selection).some(k=>k!=='items')||!Array.isArray(selected)||!integer(selected.length,1,200)||new Set(selected.map(x=>x.id)).size!==selected.length)fail(400,'bad_request');}
  const frozenById=new Map(snap.items.map(x=>[x.id,x]));
  const targets=selected.map(entry=>{const frozen=frozenById.get(entry?.id),i=get(s,'item',entry?.id);if(!frozen||!i)fail(404,'not_found');if(i.state!=='pending'||i.version!==entry.version||frozen.version!==entry.version)fail(409,'list_conflict');return {i,p:get(s,'photo',i.photoKey)};});
  ctx.assertIdle(s,targets.map(({i})=>i.photoKey));
  if(b.action==='keep'){
   if(scope(uid)!==s)fail(409,'account_changed');for(const {i}of targets)if(get(s,'item',i.id)?.version!==i.version)fail(409,'list_conflict');
   return ctx.atomic(()=>{const op={id:b.operationId,digest:digest(b),kind:'keep',state:'completed',results:targets.map(({i,p})=>({id:i.id,photoKey:p.photoKey,itemVersion:i.version,resources:ids(p),state:'kept',step:'complete'}))};
    for(const {i,p}of targets){p.keptAt=new Date(now()).toISOString();p.generation++;put(s,'photo',p.photoKey,p);resolveItem(s,i,'kept','kept');}put(s,'operation',op.id,op);return view(op);});
  }
  const pre=[];for(const t of targets){groupReady(uid,t.p);const aa=await assets(uid,t.p);if(aa.some(a=>!a||a.isTrashed))fail(409,'list_conflict');if(b.action==='delete'&&managedElsewhere(s,t.p))fail(409,'shared_resource_conflict');pre.push({...t,aa});}
  if(scope(uid)!==s)fail(409,'account_changed');for(const {i}of pre)if(get(s,'item',i.id).version!==i.version)fail(409,'list_conflict');
  if(b.action==='delete')await requireTrash(uid);
  const protectedItems=pre.map(({i,p,aa})=>({id:i.id,protection:protection(uid,p,aa)}));
  const confirmDigest=digest([s,selected,protectedItems,pre.map(({p})=>[p.photoKey,p.revision,p.generation,protectionVersion(uid,p)])]);
  if(b.action==='delete'){
   const protectedOnes=protectedItems.filter(x=>Object.values(x.protection).some(Boolean));
   if(protectedOnes.length){const confirm=uuid(b.confirmationVersion)?get(s,'confirmation',b.confirmationVersion):null;if(!b.acknowledgeProtection||!confirm||confirm.digest!==confirmDigest||confirm.expires<now()){const key=randomUUID();put(s,'confirmation',key,{digest:confirmDigest,expires:now()+300000});fail(409,'confirmation_required',{items:protectedOnes,confirmationVersion:key});}}
  }
  const op={id:b.operationId,digest:digest(b),kind:b.action,state:'started',results:pre.map(({i,p})=>({id:i.id,photoKey:p.photoKey,itemVersion:i.version,resources:ids(p),state:'pending',step:'prepared'}))};put(s,'operation',op.id,op);
  for(const r of op.results){const p=get(s,'photo',r.photoKey),i=get(s,'item',r.id);
   if(scope(uid)!==s)fail(409,'account_changed');i.operationId=op.id;put(s,'item',i.id,i);r.state='unknown';r.step='trash';put(s,'operation',op.id,op);
   try{await upstream(uid,'/assets',{method:'DELETE',body:{ids:r.resources,force:false}});const aa=await assets(uid,p);if(aa.every(a=>a?.isTrashed))settle(s,op,r,'deleted');}catch(e){if(e.code==='account_changed')throw e;}
   put(s,'operation',op.id,op);
  }
  op.state=op.results.every(r=>['kept','deleted'].includes(r.state))?'completed':op.results.some(r=>r.state==='deleted')?'partial':'unknown';put(s,'operation',op.id,op);media.immich.clearCaches();return view(op);
 });}
 async function operation(uid,id){return locked(uid,s=>['op:'+id,...photoKeys(s,opKeys(s,id))],async s=>{const op=get(s,'operation',id);if(!op)fail(404,'not_found');for(const r of op.results.filter(r=>r.state==='unknown')){const p=get(s,'photo',r.photoKey);try{const aa=await assets(uid,p);if(op.kind==='delete'&&aa.every(a=>a?.isTrashed))settle(s,op,r,'deleted');else if(op.kind==='undo'&&aa.every(a=>a&&!a.isTrashed))settle(s,op,r,'kept');}catch(e){if(e.code==='account_changed')throw e;}}
  op.state=op.results.every(r=>op.kind==='undo'?r.restored===true:['kept','deleted'].includes(r.state))?'completed':op.results.some(r=>r.state==='deleted'||r.state==='kept')?'partial':'unknown';put(s,'operation',id,op);return view(op);});}
 async function undo(uid,deleteId,b){return locked(uid,s=>['op:'+deleteId,'op:'+b.operationId,...photoKeys(s,opKeys(s,deleteId))],async s=>{
  if(!uuid(b?.operationId)||Object.keys(b).some(k=>k!=='operationId'))fail(400,'bad_request');const request={deleteId,...b};const cached=replay(s,b.operationId,request);if(cached)return cached;
  const old=get(s,'operation',deleteId);if(!old||old.kind!=='delete')fail(404,'not_found');if(old.undoId)return view(get(s,'operation',old.undoId));await requireTrash(uid);const rr=old.results.filter(r=>r.state==='deleted');if(!rr.length)fail(409,'operation_not_complete');
  const targets=[];for(const r of rr){const i=get(s,'item',r.id),p=get(s,'photo',r.photoKey);if(i?.operationId!==old.id||i.state!=='deleted')fail(409,'restore_conflict');groupReady(uid,p);const aa=await assets(uid,p);targets.push({r,p,aa});}
  if(targets.every(t=>t.aa.some(a=>!a)))fail(410,'asset_purged');
  const op={id:b.operationId,digest:digest(request),kind:'undo',state:'started',deleteId,results:[]};put(s,'operation',op.id,op);old.undoId=op.id;put(s,'operation',old.id,old);
  for(const {r:original,p,aa}of targets){const r={...original,state:'deleted',restored:false};op.results.push(r);
   if(aa.some(a=>!a)){r.code='asset_purged';put(s,'operation',op.id,op);continue;}r.state='unknown';r.step='restore';put(s,'operation',op.id,op);
   try{await upstream(uid,'/trash/restore/assets',{method:'POST',body:{ids:r.resources}});const after=await assets(uid,p);if(after.every(a=>a&&!a.isTrashed))settle(s,op,r,'kept');}catch(e){if(e.code==='account_changed')throw e;}
   put(s,'operation',op.id,op);
  }
  op.state=op.results.every(r=>r.restored)?'completed':'partial';put(s,'operation',op.id,op);old.undone=op.state==='completed';put(s,'operation',old.id,old);media.immich.clearCaches();return view(op);
 });}
 return {protection,decide,undo,operation};
}
