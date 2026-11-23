import test from 'node:test';
import assert from 'node:assert/strict';
import { startImmichDouble } from './immich-double.mjs';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';

test('permission failures and invalid transforms do not throw and count named people', async () => {
 const {migrateNamedPeople}=await import('../../src/photoedit/people.mjs');
 const p={id:'p',name:'Named'}, source={id:'s',people:[p,{id:'u',name:''}]};
 assert.deepEqual(await migrateNamedPeople({source,adapter:{getFaces:async()=>{throw Error('denied');}}}),{unmigratedPeople:1});
 const f={id:'f',person:p};
 assert.deepEqual(await migrateNamedPeople({source,target:{id:'t'},recipe:{},adapter:{getFaces:async()=>[f]}}),{unmigratedPeople:1});
});

test('cropped and ambiguous faces are reported without assigning the wrong person', async () => {
 const {migrateNamedPeople}=await import('../../src/photoedit/people.mjs');
 const f=(id,person,x)=>({id,person,imageWidth:100,imageHeight:100,boundingBoxX1:x,boundingBoxY1:10,boundingBoxX2:x+20,boundingBoxY2:30});
 const people=[{id:'p1',name:'One'},{id:'p2',name:'Two'}]; let writes=0;
 const adapter={getFaces:async(_c,id)=>id==='source'?[f('a',people[0],90),f('b',people[1],10),f('c',{id:'p3',name:''},40)]:[f('x',null,10),f('y',null,10)],reassignFace:async()=>writes++};
 const result=await migrateNamedPeople({adapter,source:{id:'source'},target:{id:'target'},recipe:{faceTransform:{sourceWidth:100,sourceHeight:100,targetWidth:100,targetHeight:100,matrix:[1,0,0,1,0,0]}}});
 assert.deepEqual(result,{unmigratedPeople:2});assert.equal(writes,0);
});

test('named source faces are matched geometrically and reassigned over HTTP', async () => {
 const { migrateNamedPeople } = await import('../../src/photoedit/people.mjs');
 const im = await startImmichDouble();
 try {
  const u=im.addUser({email:'test@example.test',password:'test'}), cred={apiKey:im.issueKey(u).secret};
  const s=im.addAsset(u,{width:100,height:100}), t=im.addAsset(u,{width:100,height:100});
  const person=im.addPerson(u,{name:'A',assets:[s]});
  im.addFace(s,{person, boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});
  const face=im.addFace(t,{boundingBoxX1:20,boundingBoxY1:10,boundingBoxX2:40,boundingBoxY2:30});
  const adapter=createImmichPhotoEditAdapter({baseUrl:im.url,guard:{check:async()=>{}}});
  const result=await migrateNamedPeople({adapter,cred,source:await adapter.getAsset(cred,s.id),target:await adapter.getAsset(cred,t.id),recipe:{faceTransform:{sourceWidth:100,sourceHeight:100,targetWidth:100,targetHeight:100,matrix:[1,0,0,1,10,0]}},check:async()=>{}});
  assert.deepEqual(result,{unmigratedPeople:0}); assert.equal(im.state.faces.get(face.id).personId,person.id);
 } finally { await im.close(); }
});
