const test=require('node:test'), assert=require('node:assert/strict'), vm=require('node:vm');
const fs=require('node:fs'), path=require('node:path');
/* 页面文件（frontend/pages/）里的段按 pages_inline.py 的规则原位换回，和构建时一样 */
const segs={};for(const f of fs.readdirSync(path.join(__dirname,'../pages')))if(/\.(js|css)$/.test(f)){const t=fs.readFileSync(path.join(__dirname,'../pages',f),'utf8');for(const m of t.matchAll(/\/\*@@seg:(\w+)\*\/\n([\s\S]*?)(?=\/\*@@seg:|$)/g))segs[f+'#'+m[1]]=m[2].replace(/\n$/,'');}
const src=fs.readFileSync(path.join(__dirname,'../nweb.tpl.html'),'utf8').replace(/\/\*\{\{PAGE:([\w.\-]+#\w+)\}\}\*\//g,(_,k)=>segs[k]);
const turn=()=>new Promise(r=>setImmediate(r));
function setup(storage=new Map(),uid='owner'){
  const localStorage={get length(){return storage.size},key:i=>[...storage.keys()][i],getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  const posts=[], calls=[], pending={},handlers={};
  const draft={vis:1,old:[],rel:[],w1Participants:['friend'],atts:[
    {k:'a1',local:{scope:'scope',localId:'first',name:'first.jpg',thumbnail:'data:image/jpeg;base64,PRIVATE',token:'SECRET'},name:'first.jpg',type:'image',file:{name:'first.jpg',type:'image/jpeg'}},
    {k:'a2',lib:{id:'remote',type:'video'},att:{id:'lib:remote',source:'library',libraryId:'remote',libKind:'video'}},
    {k:'a3',local:{scope:'scope',localId:'last',name:'last.jpg'},name:'last.jpg',type:'image',file:{name:'last.jpg',type:'image/jpeg'}},
    {k:'a4',att:{id:'file'}}]};
  const discarded=[];const c={API:{posts:{discard:id=>discarded.push(id)}},CP:draft, T056:{epoch:1},t056Uid:()=> uid,t056Valid:(e,u)=>e===c.T056.epoch&&u===uid,
    $:id=>id==='cpt'?{value:'mixed draft'}:null,LANG:'en',crypto:require('node:crypto').webcrypto,navigator:{locks:{request:async(k,o,fn)=>fn({name:k})}},NWEB_NATIVE_CALL:async()=>({scope:'scope'}),window:{momentLocalReady(x){calls.push(x.localId);return new Promise((yes,no)=>pending[x.localId]={yes,no})}},
    t:k=>require("../dict/en.json")[k]||k, cseJoin:x=>x,plim:()=>({}), cpatts(){}, cperr(){}, VISK:['private','workspace'],cpdtiso:()=>null,
    plsGeoOn:()=>false, S:{g:2}, pcontent:()=>'', journalScope:()=>false,pkid:()=>[],PS:{items:[]},pnorm:x=>x,
    t056CreatePost:async (_,o)=>(posts.push(o),{id:'result'}), cseClose(){},shut(){},OV:{}, clearTimeout, dkey:()=> 'nweb-draft:'+uid,localStorage,
    draw(){},toast(){},cpdraw(){},document:{addEventListener(k,v){handlers[k]=v}},imesc:String,errText:()=> 'error',menu(){}};
  let start=src.indexOf('/* T236 post jobs');if(start<0)start=src.indexOf('function cppub()');
  vm.runInNewContext(src.slice(start,src.indexOf('document.addEventListener("change"',start)),c);
  return {c,draft,posts,calls,pending,discarded,click:data=>handlers.click({target:{closest:()=>({dataset:data})}})};
}
test('mixed publish prioritizes local items, detaches, and retries only unresolved media',async()=>{
  const {c,draft,posts,calls,pending}=setup();c.cppub();await turn();
  assert.deepEqual(calls,['first','last']);assert.equal(c.CP,null);assert.equal(posts.length,0);
  c.CP={text:'other composer'};
  pending.first.yes({id:'ready1',type:'photo'});pending.last.no(Error('offline'));await turn();
  assert.equal(posts.length,0);assert.match(c.momentRows(),/last.jpg · Failed/);const [job]=c.momentJobs.values();assert.equal(job.draft.text,'mixed draft');assert.equal(draft.atts.length,4);
  c.momentRun(job);c.momentRun(job);await turn();assert.deepEqual(calls,['first','last','last']);
  pending.last.yes({id:'ready2',type:'photo'});await turn();assert.equal(posts.length,1);
  assert.deepEqual(Array.from(posts[0].media,x=>x.id),['ready1','remote','ready2','file']);assert.deepEqual(Array.from(posts[0].ids),['file']);
  assert.equal(posts[0].content,'mixed draft');assert.equal(c.CP.text,'other composer');assert.equal(c.momentJobs.size,0);
});
test('late matching receipt keeps first selected position and independent file on retry',async()=>{
  const {c,draft,posts,calls,pending}=setup();
  const [local,remote,other,file]=draft.atts;
  file.att.id='remote'; // Independent files and library assets have separate identities.
  draft.atts=[local,file,other,remote];
  c.cppub();await turn();pending.first.yes({id:'remote',type:'photo'});pending.last.no(Error('offline'));await turn();
  const [job]=c.momentJobs.values();assert.equal(posts.length,0);assert.equal(job.draft.text,'mixed draft');
  assert.deepEqual(Array.from(job.draft.atts,x=>x.k),['a1','a4','a3','a2']);
  c.momentRun(job);c.momentRun(job);await turn();assert.deepEqual(calls,['first','last','last']);
  pending.last.yes({id:'other',type:'video'});await turn();assert.equal(posts.length,1);
  const [post]=posts;assert.deepEqual(Array.from(post.media,x=>[x.source||'file',x.id]),[['library','remote'],['file','remote'],['library','other']]);
  assert.deepEqual(Array.from(post.mediaOrder),['lremote','oremote','lother']);
  assert.deepEqual(Array.from(post.atts,x=>x.id),['lib:remote','remote','lib:other']);assert.deepEqual(Array.from(post.ids),['remote']);
});
test('a failed create keeps its attachment receipts for explicit retry',async()=>{
  const {c,posts,calls,pending}=setup();const create=c.t056CreatePost;
  c.t056CreatePost=async()=>{throw Object.assign(Error('rejected'),{status:422})};c.cppub();await turn();
  pending.first.yes({id:'one'});pending.last.yes({id:'two'});await turn();
  const [job]=c.momentJobs.values();assert.ok(job.error);assert.match(c.momentRows(),/mixed draft/);
  c.t056CreatePost=create;await c.momentRun(job);assert.equal(posts.length,1);
  assert.deepEqual(calls,['first','last']);assert.deepEqual(Array.from(posts[0].mediaOrder),['lone','lremote','ltwo','ofile']);
  assert.deepEqual(Array.from(posts[0].participants),['friend']);
});
test('reload keeps ordered receipts and inputs, without credentials, previews or automatic sends',async()=>{
  const storage=new Map(),a=setup(storage);a.draft.loc={placeholder:'Park',latitude:1,longitude:2};a.draft.rel=[{id:'related',snippet:'relation'}];a.c.cpdtiso=()=> '2026-11-27T12:00:00Z';a.c.cppub();await turn();
  a.pending.first.yes({id:'ready1',thumbUrl:'https://example/?token=SECRET'});await turn();
  assert.match(a.c.momentRows(),/first.jpg[^<]*.{0,60}Ready/is);assert.match(a.c.momentRows(),/last.jpg[^<]*.{0,60}Waiting/is);
  const raw=[...storage.values()].join('');assert.ok(raw.includes('ready1'));assert.doesNotMatch(raw,/SECRET|data:image|thumbUrl/);
  const other=setup(storage,'other');assert.doesNotMatch(other.c.pcontent(),/mixed draft/);
  const b=setup(storage);assert.match(b.c.pcontent(),/mixed draft/);assert.deepEqual(b.calls,[]);const [j]=b.c.momentJobs.values();b.c.momentRun(j);await turn();assert.deepEqual(b.calls,['last']);b.pending.last.yes({id:'ready2'});await turn();
  assert.deepEqual(Array.from(b.posts[0].media,x=>x.id),['ready1','remote','ready2','file']);assert.equal(b.posts[0].loc.placeholder,'Park');assert.equal(b.posts[0].dt,'2026-11-27T12:00:00Z');assert.equal(b.posts[0].rel[0],'related');assert.equal(storage.size,0);
});
test('unknown commit survives reload; neither refresh nor retry posts again',async()=>{
  const storage=new Map(),a=setup(storage);let count=0;a.c.t056CreatePost=async()=>{count++;throw Error('lost receipt')};a.c.cppub();await turn();a.pending.first.yes({id:'one'});a.pending.last.yes({id:'two'});await turn();
  const b=setup(storage);assert.match(b.c.pcontent(),/check.*feed/i);const [j]=b.c.momentJobs.values();await b.c.momentRun(j);assert.equal(count,1);assert.equal(b.posts.length,0);assert.doesNotMatch(b.c.momentRows(),/data-moment-job=/);
});
test('reload while create is still pending sees the fence; changing native account blocks recovery',async()=>{
  const storage=new Map(),a=setup(storage);let resolvePost,calls=0;a.c.t056CreatePost=()=>{calls++;return new Promise(r=>resolvePost=r)};
  a.c.cppub();await turn();const preparing=new Map(storage);a.pending.first.yes({id:'one'});a.pending.last.yes({id:'two'});await turn();
  assert.equal(calls,1);const b=setup(storage);assert.match(b.c.pcontent(),/check your feed/i);await b.c.momentRun([...b.c.momentJobs.values()][0]);assert.equal(b.posts.length,0);
  const wrong=setup(preparing);wrong.c.NWEB_NATIVE_CALL=async()=>({scope:'changed'});wrong.c.pcontent();await wrong.c.momentRun([...wrong.c.momentJobs.values()][0]);assert.equal(wrong.calls.length,0);assert.equal(wrong.posts.length,0);
  resolvePost({id:'ok'});await turn();assert.equal(storage.size,0);
});
test('edit recovery preserves the prior checkpoint until a new publish; busy tabs use the latest saved draft',async()=>{
  const storage=new Map(),a=setup(storage);a.c.cppub();await turn();a.pending.first.yes({id:'one'});a.pending.last.no(Error('offline'));await turn();
  const b=setup(storage);b.c.CP=null;b.c.pcontent();const [j]=b.c.momentJobs.values();b.click({momentEdit:j.id});await turn();assert.equal(b.c.CP.atts[0].lib.id,'one');assert.equal(b.c.CP.w1Participants[0],'friend');assert.ok(storage.size);b.c.API.posts.discard('file');b.c.API.posts.discard('new-attachment');assert.deepEqual(b.discarded,['new-attachment']);
  b.c.$=id=>id==='cpt'?{value:'edited checkpoint'}:null;b.c.cppub();await turn();b.pending.last.no(Error('offline'));await turn();
  a.c.momentRun([...a.c.momentJobs.values()][0]);await turn();a.pending.last.yes({id:'two'});await turn();assert.equal(a.posts[0].content,'edited checkpoint');
});
test('storage failure keeps composer intact and never starts readiness',async()=>{
  const a=setup();a.c.localStorage.setItem=()=>{throw Error('quota')};a.c.cppub();await turn();assert.equal(a.c.CP,a.draft);assert.equal(a.calls.length,0);assert.equal(a.posts.length,0);
});
test('account change during readiness never sends the detached post',async()=>{
  const {c,posts,pending}=setup();c.cppub();await turn();c.T056.epoch++;
  pending.first.yes({id:'ready1'});pending.last.yes({id:'ready2'});await turn();assert.equal(posts.length,0);
});
test('mixed publish labels Immich library videos so the server does not treat them as Emby',async()=>{
  const {c,posts,pending}=setup();c.cppub();await turn();
  pending.first.yes({id:'ready1',type:'photo'});pending.last.yes({id:'ready2',type:'video'});await turn();
  assert.equal(posts.length,1);
  assert.deepEqual(Array.from(posts[0].media,x=>x.provider||null),['immich','immich','immich',null]);
  const i=src.indexOf('function ksMediaFd'),j=src.indexOf('/* live:',i);const k={};vm.runInNewContext(src.slice(i,j),k);
  const fd=new Map();k.ksMediaFd({append:(n,v)=>fd.set(n,v)},[...posts[0].media,{source:'library',id:'plain',type:'video'}]);
  assert.deepEqual(JSON.parse(fd.get('libraryMedia')).map(x=>[x.id,x.type,x.provider||null]),[['ready1','photo','immich'],['remote','video','immich'],['ready2','video','immich'],['plain','video',null]]);
});
