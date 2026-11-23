import {test} from 'node:test';import assert from 'node:assert/strict';import {fixture} from './phone-sync-fixture.mjs';import {createPhoneSync} from '../../src/phone-sync/service.mjs';
// Two service objects on one SQLite (same process): a second write on the SAME photo waits for the first
// instead of failing; reads and writes on other photos do not wait at all.
test('second service object waits on the same photo, never 409, and reads do not wait',async()=>{const f=await fixture();try{const a=await f.bind(),other=await f.bind();const first=f.t.nweb.app.media.phoneSync;const second=createPhoneSync({db:f.t.nweb.db,store:f.t.nweb.store,config:f.t.nweb.config,media:f.t.nweb.app.media});let release,entered;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r),fetchImpl=first.media.net.fetchImpl;
 first.media.net.fetchImpl=async(url,opts)=>{if(String(url).endsWith('/assets/'+a.asset.id)&&(opts?.method??'GET')==='GET'){entered();await gate;}return(fetchImpl??fetch)(url,opts);};
 const work=first.changes(f.t.users.dad.id,f.batch([{kind:'deleted',localId:a.localId}]));await started;
 assert.equal((await second.summary(f.t.users.dad.id)).count,0);
 const v=f.t.nweb.app.media.immich.viewer(f.t.users.dad.id);
 assert.deepEqual((await f.t.nweb.app.media.immich.trash(v,[other.asset.id])).trashed,[other.asset.id]);
 let waited=false;const same=second.complete(f.t.users.dad.id,{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]}).then(r=>{waited=true;return r;});
 await new Promise(r=>setTimeout(r,30));assert.equal(waited,false);release();await work;
 assert.equal((await same).results[0].state,'complete');assert.equal((await second.summary(f.t.users.dad.id)).count,1);
 first.media.net.fetchImpl=fetchImpl;
 }finally{await f.t.teardown();}});
