import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setupImmich} from './immich-helpers.mjs';
const P='/api/photos/phone-sync';
test('device registration, permission freeze and scoped generation state use real HTTP',async()=>{
 const t=await setupImmich();
 try { await t.connect(); const b=await t.bound('dad'); t.nweb.config.phoneSync=true; t.nweb.reopen();
 const req={installationId:randomUUID(),deviceName:'Synthetic',epoch:1,permission:'full',syncState:'baselining'};
 const r=await b.req('POST',P+'/devices',{json:req}); assert.equal(r.status,201,JSON.stringify(r.body)); const id=r.body.deviceId;
 assert.equal((await b.req('POST',P+'/devices',{json:req})).body.deviceId,id);
 assert.equal((await b.req('PUT',P+`/devices/${id}/state`,{json:{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()}})).status,200);
 assert.equal((await b.req('GET',P+`/devices/${id}/state`)).body.items.length,0);
 const mom=await t.bound('mom'); assert.equal((await mom.req('GET',P+`/devices/${id}/state`)).status,404);
 }finally{await t.teardown();}
});
