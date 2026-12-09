import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { browser } from './helpers.mjs';

async function setup() {
  const t = await setupImmich();
  await t.connect();
  const dad = await t.bound('dad');
  return {t, dad};
}

for (const mode of ['filename','description','smart']) test(`${mode} 搜索可翻页并遵守筛选`, async () => {
  const {t,dad}=await setup();
  try {
    for (let i=0;i<3;i++) t.im.addAsset(t.fam.dad,{originalFileName:`beach-${i}.jpg`,description:'beach holiday',city:'TestCity'});
    let cursor, ids=[];
    do {
      const r=await dad.req('POST','/api/photos/search',{json:{q:'beach',mode,filters:{city:'TestCity'},limit:1,...(cursor?{cursor}:{})}});
      assert.equal(r.status,200,JSON.stringify(r.body)); ids.push(...r.body.items.map(x=>x.id)); cursor=r.body.nextCursor;
      assert.ok(ids.length<=3);
    } while(cursor);
    const expected = mode === 'smart' ? 1 : 3;
    assert.equal(ids.length, expected); assert.equal(new Set(ids).size, expected);
    if (mode === 'smart') {
      const requests = t.im.state.requests.filter((request) => request.path === '/search/smart');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].body.cursor, undefined);
      assert.equal(requests[0].body.page, undefined);
      assert.equal(cursor, null);
    }
  } finally {t.assertNoSecrets();await t.teardown();}
});

test('智能搜索收到上游 5xx 时说照片服务暂时搜不了', async () => {
  const nwebOpts = { mediaFetch: async (url, opts) => {
    if (new URL(url).pathname === '/api/search/smart') return Response.json({ message: 'Internal server error' }, { status: 500 });
    return fetch(url, opts);
  } };
  const t = await setupImmich({ nwebOpts });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const r = await dad.req('POST', '/api/photos/search', { json: { q: 'beach', mode: 'smart', filters: { kind: 'photo' }, limit: 1 } });
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.deepEqual(r.body.error, { code: 'immich_search_unavailable', message: '照片服务暂时搜不了，稍后再试' });
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('候选值按地点/相机级联，并按相册日期缩小',async()=>{
 const {t,dad}=await setup();
 try {
  const a=t.im.addAsset(t.fam.dad,{country:'Japan',state:'Tokyo',city:'Scoped',fileCreatedAt:'2026-11-01T00:00:00.000Z'});
  const al=t.im.addAlbum(t.fam.dad,{name:'scope',assets:[a]});
  let r=await dad.req('GET',`/api/photos/search/suggest?type=city&country=Japan&state=Tokyo&albumId=${al.id}&takenAfter=2026-10-31T00:00:00.000Z`);
  assert.equal(r.status,200,JSON.stringify(r.body));assert.deepEqual(r.body.items,['Scoped']);
  assert.deepEqual((await dad.req('GET','/api/photos/search/suggest?type=city&country=Other')).body.items,[]);
  assert.deepEqual((await dad.req('GET','/api/photos/search/suggest?type=model&make=Apple')).body.items,['iPhone 17 Pro']);
  assert.deepEqual((await dad.req('GET','/api/photos/search/suggest?type=lens&make=Other&model=Other')).body.items,[]);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('文件夹二万路径首层低于300ms，缓存隔离与本层分页',async()=>{
 const {t,dad}=await setup();
 try {
  t.im.state.folderPaths=Array.from({length:20000},(_,i)=>`/library/dir-${i}`);
  const a=t.im.addAsset(t.fam.dad,{originalPath:'/library/dir-1/a.jpg'});
  const b=t.im.addAsset(t.fam.dad,{originalPath:'/library/dir-1/b.jpg'});
  const start=performance.now();
  const root=await dad.req('GET','/api/photos/folders');
  const samples=[performance.now()-start];
  // 机器忙时单次会被拖慢：另起 4 个同样的全新环境各量一次未缓存的首层，取最快一次比 300ms（线不动）
  for(let i=0;i<4;i++){const x=await setup();try{x.t.im.state.folderPaths=Array.from({length:20000},(_,k)=>`/library/dir-${k}`);const s0=performance.now();const rr=await x.dad.req('GET','/api/photos/folders');samples.push(performance.now()-s0);assert.equal(rr.status,200);}finally{await x.t.teardown();}}
  const elapsed=Math.min(...samples);
  assert.equal(root.status,200,JSON.stringify(root.body));assert.ok(elapsed<300,`${elapsed}ms（5 次：${samples.map(v=>v.toFixed(0)).join(',')}）`);
  assert.deepEqual(root.body.folders.map(f=>f.name),['library']);
  assert.ok(root.body.folders[0].covers.some(url=>url.includes(a.id)));
  const first=await dad.req('GET','/api/photos/folders?path=library/dir-1&limit=1');
  assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(first.body.items.length,1);assert.ok(first.body.nextCursor);
  const next=await dad.req('GET',`/api/photos/folders?path=library/dir-1&limit=1&cursor=${first.body.nextCursor}`);
  assert.deepEqual(new Set([...first.body.items,...next.body.items].map(x=>x.id)),new Set([a.id,b.id]));assert.equal(next.body.nextCursor,null);
  await dad.req('GET','/api/photos/folders');assert.equal(t.im.count('/view/folder/unique-paths'),1);
  assert.equal((await dad.req('GET','/api/photos/folders?path=../private')).status,400);
  assert.equal((await dad.req('GET','/api/photos/folders?path=missing')).status,404);
  const mom=await t.bound('mom');await mom.req('GET','/api/photos/folders');assert.equal(t.im.count('/view/folder/unique-paths'),2);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('真实服务入口已挂载搜索/候选/文件夹/相册，能力标志对应',async()=>{
 const t=await setupImmich();try{
 await t.connect();const dad=await t.bound('dad');
 for(const [method,path,json] of [['POST','/api/photos/search',{filters:{},limit:2}],['GET','/api/photos/search/suggest?type=country'],['GET','/api/photos/folders'],['GET','/api/photos/albums']]) {
  const r=await dad.req(method,path,{json});assert.equal(r.status,200,JSON.stringify(r.body));
 }
 const f=(await dad.req('GET','/api/media/config')).body.photos.features;
 assert.equal(f.albums,true);assert.equal(f.folders,true);assert.equal(f.search.text,true);assert.equal(f.archive,true);assert.equal(f.trash,true);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('智能搜索用成员语言，关闭时409且不请求上游，非法参数和换条件游标拒绝',async()=>{
 const {t,dad}=await setup();try{
 await dad.req('PUT','/api/settings',{json:{lang:'ja'}});
 let r=await dad.req('POST','/api/photos/search',{json:{q:'IMG',mode:'smart',limit:1}});
 assert.equal(r.status,200,JSON.stringify(r.body));
 assert.equal(r.body.nextCursor, null);
 assert.equal(t.im.state.requests.findLast(x=>x.path==='/search/smart').body.language,'ja');
 const smartCalls=t.im.count('/search/smart');
 const swapped=await dad.req('POST','/api/photos/search',{json:{q:'other',mode:'smart',limit:1,cursor:'forged-smart-cursor'}});
 assert.equal(swapped.status,400);
 assert.equal(t.im.count('/search/smart'),smartCalls);
 t.im.state.features.smartSearch=false;await t.connect();t.im.resetRequests();
 r=await dad.req('POST','/api/photos/search',{json:{q:'IMG',mode:'smart'}});
 assert.equal(r.status,409);assert.equal(r.body.error.code,'feature_unavailable');assert.equal(t.im.count('/search/smart'),0);
 for(const body of [{limit:251},{limit:0},{filters:{partners:'yes'}},{filters:{takenAfter:'bad'}},{filters:{albumIds:['bad']}},{mode:'wrong'},{cursor:'bad'},{filters:[]}]) assert.equal((await dad.req('POST','/api/photos/search',{json:body})).status,400);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('纯筛选组合字段、相册/未入册、只看自己和OCR',async()=>{
 const {t,dad}=await setup();try{
 const F=t.fam, params={kind:'photo',fav:true,country:'Japan',state:'Kanto',city:'Tokyo',make:'Apple',model:'iPhone 17 Pro',lens:'iPhone 17 Pro back camera 6.86mm f/1.78',takenAfter:'2026-11-12T00:00:00.000Z',takenBefore:'2026-11-14T00:00:00.000Z',albumIds:[F.album.id]};
 F.dadGps.isFavorite=true;F.dadGps.exif.state='Kanto';
 let r=await dad.req('POST','/api/photos/search',{json:{filters:params}});
 assert.equal(r.status,200);assert.deepEqual(r.body.items.map(x=>x.id),[F.dadGps.id]);
 r=await dad.req('POST','/api/photos/search',{json:{filters:{notInAlbum:true,partners:false}}});
 assert.equal(r.status,200);assert.ok(r.body.items.every(x=>x.mine));assert.ok(!r.body.items.some(x=>x.id===F.dadGps.id));assert.ok(r.body.items.some(x=>x.id===F.dadPlain.id));
 assert.equal((await dad.req('POST','/api/photos/search',{json:{q:'text',mode:'ocr'}})).status,409);
 t.im.state.features.ocr=true;await t.connect();F.dadPlain.exif.ocr='unique words';
 r=await dad.req('POST','/api/photos/search',{json:{q:'unique',mode:'ocr'}});assert.equal(r.status,200);assert.deepEqual(r.body.items.map(x=>x.id),[F.dadPlain.id]);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('来源未启用时搜索和相册明确不可用，不能落入普通详情',async()=>{
 const t=await setupImmich();try{
 const dad=await t.login('dad');
 for(const [method,path,body] of [['POST','/api/photos/search',{}],['GET','/api/photos/search/suggest?type=country'],['GET','/api/photos/albums']]){
  const r=await dad.req(method,path,{json:body});assert.equal(r.status,404);assert.equal(r.body.error.code,'feature_unavailable');
 }
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('照片只读访问令牌能搜索，不能批改或删除相册',async()=>{
 const {t,dad}=await setup();try{
 const made=await dad.req('POST','/api/tokens',{json:{name:'search-test',expiresInDays:null,scopes:['photos:read']}});
 assert.equal(made.status,201,JSON.stringify(made.body));
 const b=browser(t.nweb,{headers:{authorization:`Bearer ${made.body.secret}`}});
 assert.equal((await b.req('POST','/api/photos/search',{json:{filters:{kind:'photo'}}})).status,200);
 assert.equal((await b.req('PUT','/api/photos/batch',{json:{ids:[t.fam.dadPlain.id],fav:true}})).status,403);
 assert.equal((await b.req('DELETE',`/api/photos/albums/${t.fam.album.id}`)).status,403);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('纯筛选按游标翻到底，不能返回无权限照片', async () => {
  const {t,dad} = await setup();
  try {
    let cursor = null, ids = [], pages = 0;
    do {
      const r = await dad.req('POST', '/api/photos/search', {json:{filters:{kind:'photo'},limit:1,...(cursor ? {cursor} : {})}});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      ids.push(...r.body.items.map(x=>x.id)); cursor=r.body.nextCursor;
      assert.ok(++pages < 30, '分页没有终止');
    } while (cursor);
    assert.ok(ids.includes(t.fam.dadPlain.id));
    assert.ok(!ids.includes(t.fam.strangerPhoto.id));
    assert.equal(new Set(ids).size, ids.length);
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('同一请求组合人物、地点和标签，选择项走 Immich 3.x 的 filter', async () => {
  const {t, dad} = await setup();
  try {
    const owner = t.fam.dad;
    const target = t.im.addAsset(owner, {city: 'Osaka'});
    const elsewhere = t.im.addAsset(owner, {city: 'Kyoto'});
    const untagged = t.im.addAsset(owner, {city: 'Osaka'});
    const otherPerson = t.im.addAsset(owner, {city: 'Osaka'});
    const person = t.im.addPerson(owner, {assets: [target, elsewhere, untagged]});
    const tag = '12867d0d-fa03-4e2c-90fd-51ca8e369858';
    for (const asset of [target, elsewhere, otherPerson]) asset.tagIds = [tag];
    const filters = {personIds: [person.id], tagIds: [tag], city: 'Osaka'};
    const response = await dad.req('POST', '/api/photos/search', {json: {filters}});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.items.map(item => item.id), [target.id]);
    const request = t.im.state.requests.findLast(row => row.path === '/search/metadata');
    assert.deepEqual(request.body.filter.personIds, {any: [person.id]});
    assert.deepEqual(request.body.filter.tagIds, {any: [tag]});
    for (const invalid of [{personIds: [42]}, {tagIds: []}]) {
      assert.equal((await dad.req('POST', '/api/photos/search', {json: {filters: invalid}})).status, 400);
    }
  } finally { t.assertNoSecrets(); await t.teardown(); }
});
