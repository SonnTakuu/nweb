const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const src=require('./tpl-src.cjs')();
function harness(){
 const m={id:'msg',seq:12,kind:'text',sender:{type:'assistant'},buttons:{id:'r1',status:'active',expiresAt:Date.now()+60000,selected:[],rows:[[{id:'yes',label:{en:'Yes',zh:'是',ja:'はい'}},{id:'no',label:'<No>"'}]]}};
 const c={LANG:'en',Date,CH:{cur:'conv'},m,toasts:[],calls:[],API:{chat:{button(...a){c.calls.push(a);return new Promise((r,j)=>{c.resolve=r;c.reject=j})}}},
 imc:()=>({id:'conv',type:'assistant'}),imfm:()=>c.m,impatch:()=>{},immerge:(k,m)=>c.m=m,toast:s=>c.toasts.push(s),errText:e=>e.code,
 t:(k,o)=>k+(o?':'+o.choice:''),imesc:s=>String(s).replace(/[&<>"]/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[x]))};
 vm.createContext(c);vm.runInContext(src.slice(src.indexOf('function imBtnLabel('),src.indexOf('function imtrOn(')),c);return c;
}
test('assistant-only renderer; user, family, recalled and non-text remain unchanged',()=>{
 const c=harness();assert.match(c.imButtons({type:'assistant'},c.m),/glass cap txt press imbtn/);
 for(const v of ['dm','group','notify'])assert.equal(c.imButtons({type:v},c.m),'');
 for(const change of [{sender:{type:'user'}},{recalled:true},{kind:'image'},{buttons:null}])assert.equal(c.imButtons({type:'assistant'},{...c.m,...change}),'');
});
test('three languages, escaping, rows, terminal choice and expired states',()=>{
 const c=harness();for(const [l,tx] of [['en','Yes'],['zh','是'],['ja','はい']]){c.LANG=l;assert.ok(c.imButtons({type:'assistant'},c.m).includes(tx))}
 assert.match(c.imButtons({type:'assistant'},c.m),/&lt;No&gt;&quot;/);
 c.m.buttons.status='selected';c.m.buttons.selected=['yes'];assert.match(c.imButtons({type:'assistant'},c.m),/aria-pressed="true"/);assert.match(c.imButtons({type:'assistant'},c.m),/chat.buttons.selected:はい/);
 c.m.buttons.status='active';c.m.buttons.expiresAt=1;assert.match(c.imButtons({type:'assistant'},c.m),/chat.buttons.expired/);
});
test('click sends the exact revision once and immediately locks all buttons',()=>{
 const c=harness();c.imButtonClick('msg','r1','yes');c.imButtonClick('msg','r1','no');assert.equal(c.calls.length,1);assert.deepEqual(c.calls[0],['conv','msg','r1','yes']);assert.equal(c.m.buttons.status,'pending');
});
test('stale, forged and already settled clicks never send',()=>{
 const c=harness();c.imButtonClick('msg','old','yes');c.imButtonClick('msg','r1','forged');assert.equal(c.calls.length,0);
 c.m.buttons.status='selected';c.imButtonClick('msg','r1','yes');assert.equal(c.calls.length,0);assert.equal(c.toasts[0],'chat.buttons.expired');
});
test('a late pending receipt cannot overwrite the next SSE layer',async()=>{
 const c=harness();c.imButtonClick('msg','r1','yes');const next={...c.m,buttons:{...c.m.buttons,id:'r2',status:'active'}};c.m=next;c.resolve({message:{...c.m,buttons:{id:'r1',status:'pending'}}});await Promise.resolve();assert.equal(c.m,next);
});
test('unsent POST reads back active revision; only a later manual click resubmits',async()=>{
 const c=harness(),active=structuredClone(c.m),reads=[];
 c.API.chat.messages=async(...args)=>{reads.push(args);return {items:[active]}};
 c.imButtonClick('msg','r1','yes');c.reject({code:'network'});
 await new Promise(setImmediate);
 assert.equal(c.m.buttons.status,'active');assert.equal(c.calls.length,1);
 assert.deepEqual(JSON.parse(JSON.stringify(reads[0])),['conv',{after:11,limit:1}]);
 c.imButtonClick('msg','r1','no');assert.equal(c.calls.length,2);
});
test('unreadable result is honest; another click only checks, never posts',async()=>{
 const c=harness(),active=structuredClone(c.m);let reads=0;
 c.API.chat.messages=async()=>{reads++;throw {code:'network'}};
 c.imButtonClick('msg','r1','yes');c.reject({code:'network'});await new Promise(setImmediate);
 assert.equal(c.m.buttons.status,'unknown');assert.match(c.imButtons({type:'assistant'},c.m),/chat.buttons.unknown/);
 c.API.chat.messages=()=>new Promise(resolve=>c.readResolve=resolve);
 c.imButtonClick('msg','r1','yes');c.imButtonClick('msg','r1','no');
 assert.equal(c.calls.length,1);assert.equal(c.m.buttons.status,'checking');
 c.readResolve({items:[active]});await new Promise(setImmediate);
 assert.equal(c.m.buttons.status,'active');assert.equal(c.calls.length,1);assert.equal(reads,1);
});
test('lost receipt and explicit 4xx reconcile server state without replay',async()=>{
 for(const code of ['network','forbidden','button_expired'])for(const status of ['active','pending','selected','expired']){
  const c=harness(),fresh=structuredClone(c.m);fresh.buttons.status=status;
  c.API.chat.messages=async()=>({items:[fresh]});c.imButtonClick('msg','r1','yes');c.reject({code});await new Promise(setImmediate);
  assert.equal(c.m.buttons.status,status);assert.equal(c.calls.length,1);
 }
 const c=harness(),fresh=structuredClone(c.m);fresh.buttons.id='r2';
 c.API.chat.messages=async()=>({items:[fresh]});c.imButtonClick('msg','r1','yes');c.reject({code:'network'});await new Promise(setImmediate);
 assert.equal(c.m.buttons.id,'r2');c.imButtonClick('msg','r1','yes');assert.equal(c.calls.length,1);
});
test('late read cannot clobber SSE even when SSE keeps the same revision',async()=>{
 const c=harness(),old=structuredClone(c.m);c.API.chat.messages=()=>new Promise(resolve=>c.readResolve=resolve);
 c.imButtonClick('msg','r1','yes');c.reject({code:'network'});await Promise.resolve();
 const next={...c.m,buttons:{...c.m.buttons,status:'selected'}};c.m=next;
 c.readResolve({items:[old]});await new Promise(setImmediate);assert.equal(c.m,next);
});
test('missing message never unlocks; explicit recheck may recover selected state',async()=>{
 const c=harness();c.API.chat.messages=async()=>({items:[]});c.imButtonClick('msg','r1','yes');c.reject({code:'network'});await new Promise(setImmediate);
 assert.equal(c.m.buttons.status,'unknown');const fresh=structuredClone(c.m);fresh.buttons.status='selected';
 c.API.chat.messages=async()=>({items:[fresh]});c.imButtonClick('msg','r1','yes');await new Promise(setImmediate);
 assert.equal(c.m.buttons.status,'selected');assert.equal(c.calls.length,1);
});
test('template renders panels inside the existing row and routes button clicks',()=>{
 assert.ok(src.includes('imButtons(v,m)+imtrBtn(m)+fxLine(m)'));
 assert.ok(src.includes('if(b&&d.imbutton){imButtonClick(d.immsg,d.impanel,d.imbutton);return 1}'));
 assert.ok(src.includes('panelId:pid,buttonId:bid'));
});
