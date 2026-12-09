import {randomUUID} from 'node:crypto';
import {fail} from './service.mjs';
export function installIntegration(ctx){
 const {media,scope,get,put,list,locked,photoKeys,pairs,ids,assets,upstream,pending,managedElsewhere,groupReady,protection,resolveItem,now,store}=ctx;
 const im=media.immich,originalTrash=im.trash,originalRestore=im.restore;
 // Photos this phone manages go through the release mutex and whole-group trash; every other id goes
 // straight to the 0.6.32 path without waiting for anything.
 async function legacy(v,requested,restore,opts){
  let s=null;try{s=scope(v.userId);}catch{/* not a phone-sync user: plain path only */}
  const photos=s?list(s,'photo'):[],managed=new Map();
  for(const id of requested){const p=photos.find(p=>ids(p).includes(id));if(p)managed.set(id,p);}
  const plain=requested.filter(id=>!managed.has(id));
  const phone=managed.size?await locked(v.userId,photoKeys(s,[...new Set([...managed.values()].map(p=>p.photoKey))]),async s=>{
   const done=[],skipped=[];const handled=new Set();
   for(const id of requested){if(!managed.has(id))continue;const p=get(s,'photo',managed.get(id).photoKey);if(handled.has(p.photoKey)){if(done.some(x=>ids(p).includes(x)))done.push(id);continue;}handled.add(p.photoKey);
    try{ctx.assertIdle(s,p.photoKey,{confirmCleanup:!restore&&!opts?.cull&&opts?.phoneCleanupConfirmations?.[id]===ctx.cleanupConfirmation(s,p.photoKey)});}catch(e){if(e.code==='operation_busy'){skipped.push({id,reason:'operation_busy',...(e.extra?.messageKey?{messageKey:e.extra.messageKey,message:'手机清理结果未确认，手机上那份可能已经被清掉。仍要删除服务器上这张吗？',phoneCleanupConfirmation:ctx.cleanupConfirmation(s,p.photoKey)}:{})});continue;}throw e;}
    let reason;
    if(pending(s,p.photoKey)&&!restore)reason='confirmation_required';
    else if(managedElsewhere(s,p))reason='shared_resource_conflict';
    else if(get(s,'legacy',p.photoKey)?.state==='unknown')reason='result_unknown';
    if(reason){skipped.push({id,reason});continue;}
    try{groupReady(v.userId,p);}catch(e){if(e.code==='version_group_not_ready'){skipped.push({id,reason:'version_group_not_ready'});continue;}throw e;}
    const aa=await assets(v.userId,p);if(aa.some(a=>!a)||restore&&aa.some(a=>!a.isTrashed)||!restore&&aa.some(a=>a.isTrashed)){skipped.push({id,reason:'not_found'});continue;}
    const protect=protection(v.userId,p,aa);if(!restore&&(Object.values(protect).some(Boolean)||opts?.cull&&(p.manifest.kind!=='photo'||aa.some(a=>a.projectionType)))){skipped.push({id,reason:'protected'});continue;}
    if(!im.features().trash)fail(403,'trash_disabled');
    const intent={id:randomUUID(),photoKey:p.photoKey,resources:ids(p),restore,state:'unknown'};put(s,'legacy',p.photoKey,intent);
    try{if(restore)await upstream(v.userId,'/trash/restore/assets',{method:'POST',body:{ids:intent.resources}});else await upstream(v.userId,'/assets',{method:'DELETE',body:{ids:intent.resources,force:false}});
     const after=await assets(v.userId,p);if(after.every(a=>a&&a.isTrashed===!restore)){intent.state='completed';p.generation++;if(restore)p.keptAt=new Date(now()).toISOString();put(s,'photo',p.photoKey,p);const i=list(s,'item').find(i=>i.photoKey===p.photoKey&&['pending','deleted'].includes(i.state));if(i)resolveItem(s,i,restore?'kept':'auto_withdrawn',restore?'restored':'server_removed');done.push(id);}else skipped.push({id,reason:'result_unknown'});
    }catch(e){if(e.code==='account_changed')throw e;skipped.push({id,reason:'result_unknown'});}put(s,'legacy',p.photoKey,intent);
   }
   return {done,skipped};
  }):{done:[],skipped:[]};
  const key=restore?'restored':'trashed';
  const other=plain.length?await (restore?originalRestore(v,plain):originalTrash(v,plain,opts)):{[key]:[],skipped:[]};im.clearCaches();
  return {[key]:[...phone.done,...other[key]],skipped:[...phone.skipped,...other.skipped]};
 }
 // An edited photo is trashed / restored as one: both versions go together (still force:false, still the person's own action).
 async function whole(v,targets,restore,opts){
  const all=pairs.members(v.serverId,targets),key=restore?'restored':'trashed';
  const r=await legacy(v,all,restore,opts);
  if(!restore)pairs.trashed(v.serverId,all,new Set(r[key]));
  return {[key]:r[key].filter(id=>targets.includes(id)),skipped:r.skipped.filter(x=>targets.includes(x.id))};
 }
 im.trash=(v,targets,opts)=>whole(v,targets,false,opts);im.restore=(v,targets)=>whole(v,targets,true);
 const pendingIds=uid=>{const s=scope(uid);return new Set(list(s,'item').filter(i=>i.state==='pending').flatMap(i=>ids(get(s,'photo',i.photoKey))));};
 // Binding generation lives independently of second-resolution legacy timestamps.
 const domain=uid=>put('domains','domain',String(uid),{generation:randomUUID()});
 const rebinding=new Set();
 for(const name of ['bindWithPassword','bindWithKey']){const old=im.binding[name];im.binding[name]=async(uid,...args)=>{if(rebinding.has(uid))fail(409,'operation_busy');rebinding.add(uid);try{return await old(uid,...args);}finally{rebinding.delete(uid);}};}
 const rows=store.immichBindings,save=rows.put,remove=rows.remove,removeAll=rows.removeAll;
 rows.put=(uid,...args)=>{const r=save(uid,...args);if(rebinding.has(uid))domain(uid);return r;};
 rows.remove=(uid,...args)=>{const r=remove(uid,...args);if(r)domain(uid);return r;};
 rows.removeAll=(...args)=>{const users=rows.all().map(u=>u.userId);const r=removeAll(...args);for(const uid of users)domain(uid);return r;};
 return {pendingIds};
}
