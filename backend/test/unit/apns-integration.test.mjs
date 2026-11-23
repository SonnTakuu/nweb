import { test } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { generateKeyPairSync, randomBytes, createECDH } from 'node:crypto';
import { createPush } from '../../src/push.mjs';
import { createApns, parseApnsConfig } from '../../src/apns.mjs';
import { createApp } from '../../src/server.mjs';
import { migrate } from '../../src/db.mjs';
import { PUSH_KINDS } from '../../src/push-kinds.mjs';
import { makeNweb, browser, login, tempDb } from './helpers.mjs';

const topic = 'test.native.app';
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
const cfg = () => parseApnsConfig({ NWEB_APNS_TEAM_ID: 'TEAM123456', NWEB_APNS_KEY_ID: 'KEY1234567', NWEB_APNS_KEY: key.export({type:'pkcs8',format:'pem'}), NWEB_APNS_TOPICS: topic });
const device = (env = 'sandbox') => ({ token: randomBytes(32).toString('hex'), env, topic, device: 'iPhone · App' });
const webSub = () => { const e = createECDH('prime256v1'); e.generateKeys(); return {endpoint: `https://web.push.apple.com/${randomBytes(20).toString('hex')}`, keys: {p256dh:e.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}}; };

async function fixture(t, { policy = 'both', web = false } = {}) {
  const db = tempDb(); migrate(db.db); let clock = 1_700_000_000_000;
  const requests = [], webCalls = [], logs = []; let reply = [200, null]; let conns = 0;
  const server = http2.createServer();
  server.on('stream', (s,h) => { let text=''; s.on('data', d=>text+=d); s.on('end',()=>{ requests.push({h,p:JSON.parse(text)}); const answer=typeof reply==='function'?reply():reply; s.respond({':status':answer[0]}); s.end(answer[1] ? JSON.stringify({reason:answer[1]}) : ''); }); });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const config = {apns:cfg(),push:{enabled:web,allowHosts:['web.push.apple.com']},pushDeliveryPolicy:policy,services:{},slugs:{}};
  const settings = {lang:'en', sora:true, upload:true};
  const apns = createApns({config:()=>config.apns, now:()=>clock, connect:()=>{ conns++; return http2.connect(`http://127.0.0.1:${server.address().port}`); }});
  const push = createPush({db:db.db,config,now:()=>clock,settings:{getAll:()=>settings,readNotifications:()=>({health:true,sora:settings.sora!==false,upload:settings.upload!==false,startMinute:1200,endMinute:1440})},lookupUser:async id=>({username:`user${id}`}),apns,send:async(...args)=>{webCalls.push(args);},log:l=>logs.push(l)});
  t.after(async()=>{push.close();await new Promise(r=>server.close(r));db.cleanup();});
  return {push,config,settings,db:db.db,requests,webCalls,logs,get conns(){return conns;},advance:ms=>clock+=ms,reply:(s,r)=>reply=Array.isArray(s)?()=>s.shift():[s,r],row:()=>db.db.prepare('SELECT * FROM nweb_push_apns').get()};
}

test('local HTTP2 fallback success corrects stored environment and later sends reuse it',async t=>{
  const f=await fixture(t);f.push.subscribeApns(1,device());f.reply([[400,'BadDeviceToken'],[200,null],[200,null]]);
  assert.equal((await f.push.notify(1,'collab.card',{url:'/x'})).sent,1);assert.equal(f.row().env,'production');assert.equal(f.conns,2);
  await f.push.notify(1,'collab.card',{url:'/x'});assert.equal(f.requests.length,3);assert.equal(f.conns,2);
});

test('5xx waits fifteen minutes, 403 retains device and subsequent success resets failures',async t=>{
  const f=await fixture(t);f.push.subscribeApns(1,device());const fire=()=>f.push.notify(1,'chat.member',{url:'/x'});
  f.reply(503,'ServiceUnavailable');await fire();const next=f.row().next_attempt_at;assert.equal(next-f.requests.at(-1).p.ts/1000,900);
  f.advance(899000);await fire();assert.equal(f.requests.length,1);f.advance(1000);
  f.reply(403,'InvalidProviderToken');await fire();assert.equal(f.row().fail_count,1);assert.equal(f.push.apnsConfigError(),true);
  const error=f.logs.map(l=>JSON.parse(l)).find(l=>l.event==='apns_error' && l.status===403);
  assert.equal(error.kind,'chat.member');assert.equal(error.userId,1);assert.equal(error.reason,'InvalidProviderToken');
  f.reply(200);await fire();assert.equal(f.row().fail_count,0);assert.equal(f.row().next_attempt_at,0);assert.equal(f.push.apnsConfigError(),true);
});

test('native-only candidates receive actual post trigger and native_only policy stays native during cooldown',async t=>{
  const f=await fixture(t,{web:true,policy:'native_only'});f.push.subscribeApns(2,device());f.push.subscribe(2,webSub());
  const results=await f.push.postCreated({authorId:1,post:{id:'post1',content:'hello',visibility:'workspace'}});
  assert.equal(results[0].sent,1);assert.equal(f.requests[0].p.kind,'posts.new');assert.equal(f.webCalls.length,0);
  f.reply(429,'TooManyRequests');await f.push.notify(2,'collab.card',{url:'/x'});await f.push.notify(2,'collab.card',{url:'/x'});
  assert.equal(f.webCalls.length,0);assert.equal(f.requests.length,2);
});

test('all registered notification kinds use local HTTP2, obey switches and preview', async t=>{
  const f=await fixture(t); f.push.subscribeApns(1,device());
  for(const [kind,meta] of Object.entries(PUSH_KINDS)) {
    if(kind==='test' || !meta.setting) continue;
    const count=f.requests.length;
    f.settings[meta.setting]=false;
    assert.equal((await f.push.notify(1,kind,{url:'/chat',tag:'collab:cards',text:'private details'})).status,'off');
    assert.equal(f.requests.length,count);
    f.settings[meta.setting]=true; f.settings['push.preview']=false;
    assert.equal((await f.push.notify(1,kind,{url:'/chat',tag:'collab:cards',text:'private details'})).sent,1);
    const {h,p}=f.requests.at(-1);
    assert.equal(p.kind,kind); assert.equal(p.url,'/chat'); assert.equal(p.aps.sound,'default');
    assert.equal(p.aps['thread-id'],'collab:cards'); assert.equal(h['apns-collapse-id'],'collab:cards');
    assert.equal(h['apns-priority'],meta.urgency==='high'?'10':'5');
    assert.equal(Number(h['apns-expiration']),Math.floor(p.ts/1000)+meta.ttl);
    assert.equal(JSON.stringify(p).includes('private details'),false);
  }
  const n=f.requests.length;
  assert.equal((await f.push.notify(1,'chat.member',{url:'/x',senderId:1})).status,'self');
  assert.equal((await f.push.notify(1,'chat.member',{url:'/x'},{user:{disabled:true}})).status,'inactive');
  assert.equal(f.requests.length,n); assert.equal(f.conns,1);
  await f.push.sendTest(1,{testId:'receipt_123'}); assert.equal(f.requests.at(-1).p.testId,'receipt_123');
  assert.equal(f.logs.join('').includes('receipt_123'),false);
});

test('410 cleanup and opposite environment success are persisted from HTTP2 responses',async t=>{
  const f=await fixture(t); const d=device(); f.push.subscribeApns(1,d);
  f.reply(410,'Unregistered'); assert.equal((await f.push.notify(1,'collab.card',{url:'/x'})).removed,1); assert.equal(f.row(),undefined);
  f.push.subscribeApns(1,d); f.reply(400,'BadDeviceToken');
  assert.equal((await f.push.notify(1,'collab.card',{url:'/x'})).removed,1);
  assert.equal(f.requests.length,3); assert.equal(f.row(),undefined);
  assert.equal(f.logs.join('').includes(d.token),false);
});

test('429 backoff skips fresh events, caps delay and retains tokens beyond fifth failure',async t=>{
  const f=await fixture(t); f.push.subscribeApns(1,device()); f.reply(429,'TooManyRequests');
  const fire=()=>f.push.notify(1,'chat.member',{url:'/x'});
  for(let i=0;i<4;i++) {
    await fire(); assert.equal(f.requests.length,i+1); assert.equal(f.row().fail_count,i+1);
    const delay=60*2**i; assert.equal(f.row().next_attempt_at-f.requests.at(-1).p.ts/1000,delay);
    await fire(); assert.equal(f.requests.length,i+1); f.advance(delay*1000);
  }
  assert.equal((await fire()).removed,0); assert.equal(f.row().fail_count,5); assert.equal(f.row().next_attempt_at-f.requests.at(-1).p.ts/1000,900); assert.equal(f.requests.length,5);
});

test('mixed subscriptions share cap, manual policy preserves web and explicit native policy suppresses it',async t=>{
  const f=await fixture(t,{web:true}); const web=webSub(); f.push.subscribe(1,web); f.push.subscribeApns(1,device());
  await f.push.notify(1,'collab.card',{url:'/x'}); assert.equal(f.requests.length,1); assert.equal(f.webCalls.length,1);
  f.config.pushDeliveryPolicy='native_only'; await f.push.notify(1,'collab.card',{url:'/x'}); assert.equal(f.requests.length,2); assert.equal(f.webCalls.length,1);
  for(let i=0;i<18;i++) f.push.subscribeApns(1,device());
  assert.throws(()=>f.push.subscribeApns(1,device()),e=>e.code==='push_device_limit');
  assert.throws(()=>f.push.subscribe(1,webSub()),e=>e.code==='push_device_limit');
  const owned=device(); f.push.subscribeApns(2,owned);
  assert.throws(()=>f.push.subscribeApns(1,owned),e=>e.code==='push_device_limit');
  assert.equal(f.push.listDevices(2).length,1);
});

test('APNs-only public config and authenticated settings expose transport, kinds and device views',async t=>{
  const n=makeNweb(); n.config.apns=cfg(); n.app=createApp({config:n.config,db:n.db,log:l=>n.logs.push(l),apns:{send:async d=>({result:'ok',env:d.env}),close(){}}});
  t.after(()=>{n.app.push.close();n.cleanup();});
  await n.addUser({username:'alice',password:'password-for-test'}); await n.addUser({username:'bob',password:'password-for-test'});
  const anon=browser(n); assert.equal((await anon.req('POST','/api/push/apns/subscribe',{json:device()})).status,401);
  const a=await login(n,'alice','password-for-test'), b=await login(n,'bob','password-for-test');
  const d=device();
  assert.equal((await a.req('POST','/api/push/apns/subscribe',{json:d,headers:{origin:'https://evil.example'}})).status,403);
  for(const patch of [{env:'development'},{topic:'other.brand'},{token:'not hex'},{token:'abc'},{device:123}]) assert.equal((await a.req('POST','/api/push/apns/subscribe',{json:{...d,...patch}})).status,400);
  const registered=await a.req('POST','/api/push/apns/subscribe',{json:d}); assert.equal(registered.status,201); const id=registered.body.device.id;
  assert.equal((await a.req('POST','/api/push/apns/subscribe',{json:d})).status,200);
  assert.equal((await b.req('DELETE',`/api/push/devices/${id}`)).status,404);
  assert.equal((await b.req('POST','/api/push/apns/unsubscribe',{json:{token:d.token}})).body.removed,false);
  const pub=await anon.req('GET','/api/config'); assert.equal(pub.body.push.enabled,true); assert.equal(pub.body.push.vapidPublicKey,null); assert.deepEqual(pub.body.push.transports,{web:false,apns:true});
  const settings=await a.req('GET','/api/settings'); assert.equal(settings.body.push.devices[0].id,id); assert.equal(settings.body.push.kinds.some(k=>k.kind==='collab.card'),true);
  assert.equal(JSON.stringify(settings.body).includes(d.token),false);
  assert.equal((await a.req('POST','/api/push/test',{json:{testId:'receipt_123'}})).body.sent,1);
  const transfer=await b.req('POST','/api/push/apns/subscribe',{json:d}); assert.equal(transfer.status,201);
  assert.equal((await a.req('GET','/api/push/devices')).body.items.length,0);
  assert.equal((await a.req('POST','/api/push/apns/unsubscribe',{json:{token:d.token}})).body.removed,false);
  assert.equal((await b.req('DELETE',`/api/push/devices/${id}`)).status,200);
  assert.equal(n.logs.join('').includes(d.token),false); assert.equal(n.transcript.join('').includes(d.token),false);
});

test('disabled APNs registration is explicit while existing web push still works',async t=>{
  const f=await fixture(t,{web:true}); f.config.apns={enabled:false}; f.push.subscribe(1,webSub());
  assert.throws(()=>f.push.subscribeApns(1,device()),e=>e.code==='apns_disabled'&&e.status===503);
  await f.push.notify(1,'chat.member',{url:'/x'}); assert.equal(f.webCalls.length,1); assert.equal(f.requests.length,0);
  const n=makeNweb();t.after(()=>n.cleanup()); await n.addUser({username:'alice',password:'password-for-test'}); const a=await login(n,'alice','password-for-test');
  const r=await a.req('POST','/api/push/apns/subscribe',{json:device()}); assert.equal(r.status,503); assert.equal(r.body.error.code,'apns_disabled');
});
