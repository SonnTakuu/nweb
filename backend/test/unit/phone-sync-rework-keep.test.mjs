import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fixture} from './phone-sync-fixture.mjs';
import {decisionMethods} from '../../src/phone-sync/decisions.mjs';
import {migratePhoneSync} from '../../src/phone-sync/migration-061.mjs';

function harness(n=1) {
 const records=new Map(), entries=[], writes=[];
 const key=(k,id)=>`${k}:${id}`;
 const put=(s,k,id,v)=>{writes.push(k);records.set(key(k,id),structuredClone(v));};
 const get=(s,k,id)=>structuredClone(records.get(key(k,id))??null);
 for(let x=0;x<n;x++){const id=`i${x}`,photoKey=`p${x}`;entries.push({id,version:1});put('s','item',id,{id,photoKey,version:1,state:'pending'});put('s','photo',photoKey,{photoKey,generation:1,resources:[{assetId:`a${x}`}],editLogicalPhotoId:'blocked'});}
 writes.length=0;
 const forbidden=()=>{throw new Error('upstream/protection accessed');};
 const ctx={get,put,list:()=>[],scope:()=> 's',locked:async(uid,keys,fn)=>{if(typeof keys==='function')keys('s');return fn('s');},photoKeys:(s,keys)=>keys,atomic:fn=>fn(),assertIdle:()=>{},assets:forbidden,ids:p=>p.resources.map(r=>r.assetId),managedElsewhere:forbidden,groupReady:forbidden,upstream:forbidden,snapshot:()=>({items:entries}),resolveItem:(s,i,state,reason)=>{i.state=state;i.reason=reason;i.version++;put(s,'item',i.id,i);},media:{immich:{viewer:forbidden,clearCaches:forbidden}},store:{},now:()=>0};
 return {ctx,entries,get,put,writes,decisions:decisionMethods(ctx)};
}

test('keep all is local, linear in snapshot and writes operation a bounded number of times',async()=>{
 const h=harness(10000);h.entries.find=()=>{throw new Error('linear snapshot scan');};
 const request={operationId:randomUUID(),snapshotId:'snapshot',action:'keep',selection:{all:true}};
 const result=await h.decisions.decide('user',request);
 assert.equal(result.state,'completed');assert.equal(result.results.length,10000);assert.ok(result.results.every(r=>r.state==='kept'));
 assert.equal(h.get('s','photo','p9999').generation,2);assert.equal(h.get('s','item','i9999').state,'kept');
 assert.ok(h.writes.filter(k=>k==='operation').length<=2);
 assert.deepEqual(await h.decisions.decide('user',request),result);
});

test('explicit keep retains snapshot CAS, scope and idle refusals',async()=>{
 const request=()=>({operationId:randomUUID(),snapshotId:'snapshot',action:'keep',selection:{items:[{id:'i0',version:1}]}});
 for(const mode of ['stale','idle','scope']){
  const h=harness();
  if(mode==='stale'){const i=h.get('s','item','i0');i.version=2;h.put('s','item','i0',i);}
  if(mode==='idle')h.ctx.assertIdle=()=>{throw Object.assign(new Error('busy'),{code:'operation_busy'});};
  if(mode==='scope')h.ctx.scope=()=> 'other';
  const code={stale:'list_conflict',idle:'operation_busy',scope:'account_changed'}[mode];
  await assert.rejects(decisionMethods(h.ctx).decide('user',request()),{code});
  assert.equal(h.get('s','item','i0').state,'pending');assert.equal(h.get('s','photo','p0').generation,1);
 }
 const h=harness();const r=await h.decisions.decide('user',request());assert.equal(r.results[0].state,'kept');
});

test('keep all over HTTP succeeds with Immich unavailable and sends no upstream request',async()=>{
 const f=await fixture();try{
  const a=await f.bind();await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));
  const page=await f.call('GET','/pending');assert.equal(page.status,200);
  let calls=0;const net=f.t.nweb.app.media.net,old=net.fetchImpl;net.fetchImpl=async()=>{calls++;throw new Error('synthetic upstream offline');};
  try{const r=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:page.body.snapshotId,action:'keep',selection:{all:true}});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.results[0].state,'kept');assert.equal(calls,0);assert.equal(a.asset.isTrashed,false);}finally{net.fetchImpl=old;}
 }finally{await f.t.teardown();}
});

test('real keep all scans action and operation history once, not once per target',async()=>{
 const f=await fixture();try{
  const sync=f.t.nweb.app.media.phoneSync,uid=f.t.users.dad.id,s=sync.scope(uid),entries=[];
  sync.atomic(()=>{for(let n=0;n<10000;n++){
   const id=`bulk-${n}`,photoKey=`bulk-photo-${n}`;entries.push({id,version:1});
   sync.put(s,'photo',photoKey,{photoKey,generation:1,resources:[{assetId:`asset-${n}`} ]});sync.put(s,'item',id,{id,version:1,photoKey,state:'pending'});
  }for(let n=0;n<100;n++){sync.put(s,'action',`old-${n}`,{items:[{photoKey:`bulk-photo-${n}`,outcome:'cancelled'}]});sync.put(s,'operation',`old-${n}`,{state:'completed',results:[{photoKey:`bulk-photo-${n}`,state:'kept'}]});}});
  sync.put(s,'snapshot','bulk',{items:entries,expires:Date.now()+900000});
  const db=f.t.nweb.db,prepare=db.prepare.bind(db),counts={action:0,operation:0};
  db.prepare=(sql)=>{const stmt=prepare(sql);if(sql==='SELECT data FROM nweb_phone_record WHERE scope=? AND kind=?'){const all=stmt.all.bind(stmt);stmt.all=(...args)=>{if(Object.hasOwn(counts,args[1]))counts[args[1]]++;return all(...args);};}return stmt;};
  try{const result=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:'bulk',action:'keep',selection:{all:true}});assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.results.length,10000);assert.deepEqual(counts,{action:1,operation:1});}finally{db.prepare=prepare;}
 }finally{await f.t.teardown();}
});

test('v61 indexes serve actual cross-scope photo and created receipt queries',()=>{
 const db=new DatabaseSync(':memory:');try{migratePhoneSync(db);migratePhoneSync(db);
 const plan=(sql,...args)=>db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(x=>x.detail).join(' ');
 const photo=plan("SELECT data FROM nweb_phone_record WHERE kind='photo' AND json_extract(data,'$.serverId')=? AND json_extract(data,'$.ownerId')=?",'server','owner');
 const receipt=plan("SELECT 1 FROM nweb_phone_receipt WHERE scope=? AND asset_id=? AND status='created'",'s','asset');
 const item=plan('SELECT data FROM nweb_phone_record WHERE scope=? AND kind=?','s','item');
 const binding=plan('SELECT data FROM nweb_phone_record WHERE scope=? AND kind=?','s','binding');
 assert.match(item,/USING COVERING INDEX nweb_phone_item_list/i);assert.match(binding,/USING COVERING INDEX nweb_phone_binding_list/i);
 assert.match(photo,/USING INDEX.*server/i);assert.match(receipt,/USING (?:COVERING )?INDEX.*asset/i);
 }finally{db.close();}
});
