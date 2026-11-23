import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { photoCullRoutes } from '../../src/routes/photos-cull.mjs';
import { createImmichSource, normAsset } from '../../src/media/immich.mjs';
import { createImmichService, IMMICH_KEY } from '../../src/media/immich-service.mjs';
import { KEYS } from '../../src/media/service.mjs';

function setup() {
  const requests=[];
  const viewer={userId:1,me:'mine',key:'v',serverId:'s',cred:{},src:{metadataSearch:async (_cred,body)=>{requests.push(body);return {items:[{id:'one',ownerId:'mine',trashed:true,kind:'photo'},{id:'other',ownerId:'other',trashed:true},{id:'live',ownerId:'mine',trashed:false}],nextCursor:null};}}};
  const im={active:()=>true,viewer:()=>viewer,features:()=>({trash:true}),call:fn=>fn()};
  const app=new Hono();app.route('/api/photos',photoCullRoutes({sessions:{hasCookie:()=>true,current:()=>({userId:1})},media:{immich:im}}));
  return {app,requests,viewer,im};
}
test('回收站只列本人已删除照片，限制分页',async()=>{
 const {app,requests}=setup();
 const res=await app.request('/api/photos/trash?limit=200');assert.equal(res.status,200);
 const body=await res.json();assert.deepEqual(body.items.map(x=>x.id),['one']);
 assert.deepEqual(requests[0].filter,{trashedAt:{ne:null}});assert.equal(requests[0].size,200);
 for (const query of ['limit=201','limit=0','limit=1.5','limit=-1','cursor=bogus','force=true']) assert.equal((await app.request('/api/photos/trash?'+query)).status,400,query);
});
test('无登录不得查看回收站',async()=>{
 const app=new Hono();
 app.route('/api/photos',photoCullRoutes({sessions:{hasCookie:()=>false},media:{immich:{}}}));
 assert.equal((await app.request('/api/photos/trash')).status,401);
});


test('甄选只删除本人普通照片', async () => {
  const {app, im} = setup();
  const items = {ok:{}, fav:{user:{fav:true}}, star:{rating:5}, live:{livePhotoVideoId:'vid'}, video:{kind:'video'}, pano:{projectionType:'equirectangular'}, other:{ownerId:'other'}};
  im.visibleItem = async (_v,id) => ({id,ownerId:'mine',kind:'photo',user:{fav:false},...items[id]});
  let sent;
  im.trash = async (_v,ids) => { sent=ids; return {trashed:ids,skipped:[]}; };
  const res=await app.request('/api/photos/cull',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids:Object.keys(items)})});
  assert.equal(res.status,200);
  assert.deepEqual(sent,['ok']);
  assert.equal((await res.json()).skipped.length,6);
});

test('恢复路由校验数量并去重，拒绝永久删除参数', async () => {
  const { app, im, viewer } = setup();
  let received;
  im.restore = async (v, ids) => { assert.equal(v, viewer); received = ids; return { restored: ids, skipped: [] }; };
  const post = (body) => app.request('/api/photos/trash/restore', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body) });
  assert.equal((await post({ ids: ['one', 'one'] })).status, 200);
  assert.deepEqual(received, ['one']);
  for (const body of [{ids: []}, {ids: Array(201).fill('one')}, {ids:['one'], force:true}, {ids:['../bad']}]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal((await post({ids: Array.from({length:200}, (_, i) => `id${i}`)})).status, 200);
});

test('游标不能换用户或分页大小使用', async () => {
  const { app, viewer } = setup();
  viewer.src.metadataSearch = async () => ({items:[], nextCursor:'opaque'});
  const first = await (await app.request('/api/photos/trash?limit=1')).json();
  assert.equal((await app.request(`/api/photos/trash?limit=2&cursor=${first.nextCursor}`)).status, 400);
  viewer.me = 'different';
  assert.equal((await app.request(`/api/photos/trash?limit=1&cursor=${first.nextCursor}`)).status, 400);
});

test('恢复适配器发往 Immich 官方批量恢复端点，保留全景标记', async () => {
  let request;
  const src = createImmichSource({baseUrl:'https://example.invalid', guard:{check:async()=>{}}, fetchImpl:async (url, opts) => {
    request = {url, method:opts.method, body:JSON.parse(opts.body)};
    return new Response(JSON.stringify({count:1}), {status:200});
  }});
  await src.restoreAssets({apiKey:'test'}, ['one']);
  assert.deepEqual(request, {url:'https://example.invalid/api/trash/restore/assets', method:'POST', body:{ids:['one']}});
  const item = normAsset({id:'11111111-1111-1111-1111-111111111111', type:'IMAGE', exifInfo:{projectionType:'equirectangular'}});
  assert.equal(item.projectionType, 'equirectangular');
});

test('恢复服务只提交本人回收站条目', async () => {
  const values = {
    [IMMICH_KEY]: {url:'https://example.invalid', serverId:'s', features:{trash:true}},
    [KEYS.photos]: {source:'immich', serverId:'s', allowTrash:true},
  };
  const store = {
    instanceSettings:{get:(key) => values[key] ? {value:values[key]} : null},
    immichBindings:{get:() => ({serverId:'s', keyPerms:['asset.delete']})},
  };
  const im = createImmichService({store, config:{}, media:{net:{}}});
  let sent;
  const entries = {mine:{ownerId:'mine', trashed:true}, other:{ownerId:'other', trashed:true}, live:{ownerId:'mine', trashed:false}};
  const v = {userId:1, key:'v', me:'mine', cred:{}, src:{
    getItem:async (_cred,id) => entries[id] ?? null,
    restoreAssets:async (_cred,ids) => { sent = ids; },
  }};
  const result = await im.restore(v, ['mine','other','live','missing']);
  assert.deepEqual(sent, ['mine']);
  assert.deepEqual(result, {restored:['mine'], skipped:['other','live','missing'].map(id => ({id, reason:'not_found'}))});
});
