import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {tempDb} from './helpers.mjs';
import {migrate} from '../../src/db.mjs';
import {createPush} from '../../src/push.mjs';

function fixture(t, send, concurrency=10) {
 const tmp=tempDb(); migrate(tmp.db);
 const config={apns:{enabled:true,topics:['test.app']},push:{enabled:false},services:{}};
 const push=createPush({db:tmp.db,config,concurrency,settings:{getAll:()=>({lang:'en'})},lookupUser:async()=>({}),apns:{send,close(){}}});
 t.after(()=>{push.close();tmp.cleanup();});
 return {push,config,db:tmp.db};
}
const dev=()=>({token:randomBytes(32).toString('hex'),env:'sandbox',topic:'test.app'});
const fire=(p,user=1)=>p.notify(user,'chat.member',{url:'/x'});
const tick=()=>new Promise(r=>setImmediate(r));

test('token/topic/environment addresses coexist per owner while transfer evicts every old environment',async t=>{
 const f=fixture(t,async d=>({result:'ok',env:d.env==='sandbox'?'production':'sandbox'}));
 const d=dev();f.push.subscribeApns(1,d);f.push.subscribeApns(2,{...d,env:'production'});
 assert.equal(f.push.listDevices(1).length,0);
 assert.equal(f.push.listDevices(2).length,1);
 await fire(f.push,2);assert.equal(f.db.prepare('SELECT env FROM nweb_push_apns').get().env,'sandbox');
});

test('simultaneous notifications admit only one in-flight send per native device',async t=>{
 let release;let calls=0;
 const f=fixture(t,()=>{calls++;return new Promise(r=>{release=r;});});
 f.push.subscribeApns(1,dev());
 const tasks=Array.from({length:5},()=>fire(f.push));await tick();
 assert.equal(calls,1);release({result:'retry',status:429});await Promise.all(tasks);
 assert.equal(f.db.prepare('SELECT fail_count FROM nweb_push_apns').get().fail_count,1);
});

test('queued notification rechecks ownership before sending after token transfer',async t=>{
 let release;const tokens=[];
 const f=fixture(t,async d=>{tokens.push(d.token);if(tokens.length===1)return new Promise(r=>release=r);return {result:'ok',env:d.env};},1);
 const first=dev(),second=dev();f.push.subscribeApns(1,first);f.push.subscribeApns(1,second);
 const pending=fire(f.push);await tick();f.push.subscribeApns(2,second);release({result:'ok',env:first.env});await pending;
 assert.equal(tokens.length,1);
});

test('owner can remove native delivery addresses when sender configuration is disabled',t=>{
 const f=fixture(t,async()=>({result:'ok'}));const d=dev();f.push.subscribeApns(1,d);f.config.apns={enabled:false};
 assert.equal(f.push.listDevices(1).length,1);assert.equal(f.push.unsubscribeApns(1,{token:d.token}).removed,true);
});
