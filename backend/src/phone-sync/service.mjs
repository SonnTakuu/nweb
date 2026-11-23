import {createHash} from 'node:crypto';
import {MediaError} from '../media/service.mjs';
import {createPhoneReceipts} from './receipts.mjs';
import {createPairs} from './pairs.mjs';
import {createPhoneStore} from './store.mjs';
import {installIntegration} from './integration.mjs';
import {actionMethods} from './actions.mjs';
import {decisionMethods} from './decisions.mjs';
import {eventMethods} from './events.mjs';
import {resourceMethods} from './resources.mjs';
export const canonical = x => JSON.stringify(x,(_,v)=>v && !Array.isArray(v) && typeof v==='object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
export const digest = x=>createHash('sha256').update(canonical(x)).digest('hex');
export const fail=(status,code,extra)=>{throw new MediaError(status,code,'相册同步请求未完成',{'cache-control':'no-store'},extra);};
export const uuid=x=>typeof x==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
export const integer=(x,min=1,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
export const local=x=>typeof x==='string'&&x.length>0&&x.length<=512&&!/[\u0000-\u001f\u007f]/.test(x);
export const iso=x=>typeof x==='string'&&/T.*Z$/.test(x)&&Number.isFinite(Date.parse(x));
// Per-photo / per-device / per-operation ordering inside this single Node process: a second request on
// the same photo waits for the first; requests on other photos, and reads, do not wait at all.
const chains=new Map();
async function serial(keys,fn){const ks=[...new Set(keys)],before=ks.map(k=>chains.get(k)).filter(Boolean);let release;const mine=new Promise(r=>{release=r;});for(const k of ks)chains.set(k,mine);
 try{await Promise.all(before);return await fn();}finally{release();for(const k of ks)if(chains.get(k)===mine)chains.delete(k);}}
export function createPhoneSync({db,store,config,media,now=()=>Date.now()}){
 const pairs=createPairs({db,media,now});
 const receipts=createPhoneReceipts({db,store,config,media,pairs,now});
 const devices=createPhoneStore({db});
 const scope=uid=>{if(!store.users.getById(uid)||store.users.getById(uid).disabled)fail(401,'unauthenticated'); if(!store.users.isFamily(uid))fail(403,'forbidden'); if(!media.immich.active())fail(404,'feature_unavailable'); return receipts.scope(uid);};
 const get=(s,k,id)=>{const r=db.prepare('SELECT data FROM nweb_phone_record WHERE scope=? AND kind=? AND id=?').get(s,k,id);return r?JSON.parse(r.data):null;};
 const put=(s,k,id,data)=>db.prepare('INSERT INTO nweb_phone_record VALUES(?,?,?,?) ON CONFLICT(scope,kind,id) DO UPDATE SET data=excluded.data').run(s,k,id,JSON.stringify(data));
 const list=(s,k)=>db.prepare('SELECT data FROM nweb_phone_record WHERE scope=? AND kind=?').all(s,k).map(r=>JSON.parse(r.data));
 const hash=(s,d,e,l)=>digest(['nweb-phone-local-v1',s,d,e,l]);
 // keys(s) names what the operation touches: 'photo:<photoKey>', 'device:<id>', 'action:<id>', 'op:<id>', 'local:<hash>'.
 // Unresolved intents stay durable (assertIdle); this only stops two requests interleaving.
 const keyList=(s,keys)=>{try{return (typeof keys==='function'?keys(s):keys).filter(Boolean).map(k=>s+'|'+k);}catch{return [];}};
 async function locked(uid,keys,fn){const s=scope(uid);return serial(keyList(s,keys),()=>fn(s));}
 const photoKeys=(s,keys)=>keys.filter(Boolean).map(k=>'photo:'+k);
 const device=(uid,id,epoch,ready=false)=>{const d=devices.getDevice(scope(uid),id);if(!d)fail(404,'not_found'); if(epoch!==undefined&&epoch!==d.epoch)fail(409,'epoch_conflict'); if(ready&&(d.permission!=='full'||d.syncState!=='ready'||d.epochFrozen))fail(409,'baseline_required');return d;};
 const saveDevice=(s,d)=>db.prepare('UPDATE nweb_phone_device SET data=? WHERE scope=? AND id=?').run(JSON.stringify({deviceName:d.deviceName,lastAckSeq:d.lastAckSeq,lastSyncedAt:d.lastSyncedAt,baselineCompletedAt:d.baselineCompletedAt,epochFrozen:d.epochFrozen??false}),s,d.deviceId);
 const deviceView=d=>({deviceId:d.deviceId,epoch:d.epoch,lastAckSeq:d.lastAckSeq,syncState:d.syncState});
 function register(uid,b){if(!uuid(b?.installationId)||!integer(b.epoch)||!['full','limited','denied'].includes(b.permission)||b.syncState!=='baselining'||typeof b.deviceName!=='string'||b.deviceName.length>80)fail(400,'bad_request');const r=devices.registerDevice(scope(uid),b);return {status:r.created?201:200,body:deviceView(r.device)};}
 const state=(uid,id,b)=>locked(uid,['device:'+id],s=>stateLocked(uid,s,id,b));
 function stateLocked(uid,s,id,b){device(uid,id);if(!integer(b?.epoch)||!['full','limited','denied'].includes(b.permission)||!['baselining','ready','suspended'].includes(b.syncState)||(b.baselineCompletedAt!==undefined&&!iso(b.baselineCompletedAt)))fail(400,'bad_request');const acks=b.generationAcks??[];if(!Array.isArray(acks)||acks.length>200)fail(400,'bad_request');
 const verified=acks.map(a=>{const binding=get(s,'binding',a.bindingId);const p=binding&&get(s,'photo',binding.photoKey);if(!binding||binding.deviceId!==id||binding.epoch!==b.epoch||!p||a.expectedGeneration!==p.generation)fail(409,'state_conflict');return {binding,p};});
 const previous=device(uid,id);const d=atomic(()=>{const updated=devices.updateDevice(s,id,b);if(previous.epoch!==updated.epoch)releaseDeviceMutex(s,id);return updated;});for(const {binding,p} of verified){binding.acceptedGeneration=p.generation;put(s,'binding',binding.id,binding);}return {...deviceView(d),...(acks.length?{acked:verified.map(({binding,p})=>({bindingId:binding.id,photoGeneration:p.generation}))}:{})};}
 function readState(uid,id,q){const s=scope(uid),d=device(uid,id);const limit=Number(q.limit??200);if(!integer(limit,1,200))fail(400,'bad_request');const items=list(s,'binding').filter(b=>b.deviceId===id&&b.epoch===d.epoch).sort((a,b)=>a.id.localeCompare(b.id)).map(b=>({bindingId:b.id,photoGeneration:get(s,'photo',b.photoKey).generation,acceptedGeneration:b.acceptedGeneration,needsRebaseline:b.acceptedGeneration!==get(s,'photo',b.photoKey).generation}));const sig=digest([id,d.epoch,items,limit]);let offset=0;if(q.cursor){let c;try{c=JSON.parse(Buffer.from(q.cursor,'base64url').toString());}catch{fail(400,'bad_cursor');}if(c.sig!==sig||!integer(c.offset,0,items.length))fail(409,'state_conflict');offset=c.offset;}return {...deviceView(d),items:items.slice(offset,offset+limit),nextCursor:offset+limit<items.length?Buffer.from(JSON.stringify({sig,offset:offset+limit})).toString('base64url'):null};}
 const atomic=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
 const releaseDeviceMutex=(s,id)=>{for(const a of list(s,'action').filter(a=>a.deviceId===id)){for(const it of a.items)if(it.outcome==null||it.outcome==='unknown')it.mutexReleased=true;put(s,'action',a.id,a);}};
 function retireDevice(s,id){atomic(()=>{releaseDeviceMutex(s,id);for(const link of db.prepare('SELECT backup_device_id FROM nweb_phone_backup_token WHERE scope=? AND phone_device_id=?').all(s,id)){db.prepare('DELETE FROM nweb_backup_device WHERE id=?').run(link.backup_device_id);}db.prepare('DELETE FROM nweb_phone_device WHERE scope=? AND id=?').run(s,id);db.prepare('DELETE FROM nweb_phone_backup_token WHERE scope=? AND phone_device_id=?').run(s,id);});}
 const removeDevice=(uid,id)=>locked(uid,['device:'+id],s=>{device(uid,id);retireDevice(s,id);return {removed:true};});
 const showPair=(uid,id,b)=>{scope(uid);if(!b||Object.keys(b).some(k=>k!=='show'))fail(400,'bad_request');return pairs.show(uid,media.immich.viewer(uid).serverId,id,b.show);};
 const cleanupConfirmation=(s,key)=>digest([key,get(s,'photo',key)?.generation,list(s,'action').filter(a=>a.items.some(it=>it.photoKey===key&&!it.mutexReleased&&(it.outcome==null||it.outcome==='unknown')))]);
 const assertIdle=(s,keys,{confirmCleanup=false}={})=>{const targets=new Set(Array.isArray(keys)?keys:[keys]);
  if(!confirmCleanup&&list(s,'action').some(a=>a.items.some(it=>targets.has(it.photoKey)&&!it.mutexReleased&&(it.outcome==null||it.outcome==='unknown'))))fail(409,'operation_busy',{messageKey:'photos.phoneSync.localActionBusy'});
  if(list(s,'operation').some(op=>op.state!=='completed'&&op.results.some(r=>targets.has(r.photoKey)&&['pending','unknown'].includes(r.state)))||[...targets].some(key=>get(s,'legacy',key)?.state==='unknown'))fail(409,'operation_busy');
 };
 const ctx={db,atomic,assertIdle,cleanupConfirmation,releaseDeviceMutex,retireDevice,removeDevice,receipts,pairs,showPair,register,state,readState,scope,device,locked,photoKeys,get,put,list,hash,saveDevice,now,store,media,config};
 Object.assign(ctx,resourceMethods(ctx)); Object.assign(ctx,eventMethods(ctx)); Object.assign(ctx,decisionMethods(ctx)); Object.assign(ctx,actionMethods(ctx)); Object.assign(ctx,installIntegration(ctx)); return ctx;
}
