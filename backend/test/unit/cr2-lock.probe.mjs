// CR2 probe: the per-user scope guard fails fast. While the phone runs a long complete/check,
// the yellow-bar summary, the pending list and ordinary NWEB photo deletion of an unrelated photo get 409.
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const f = await fixture();
try {
  const items = [];
  for (let i = 0; i < 60; i++) {
    const local = randomUUID(), u = await f.upload(local);
    items.push({localId: local, manifestRevision: 1, manifest: {kind: 'photo', hasAdjustments: false, resources: [u.resource], currentUsesOriginalRoles: ['photo']}});
  }
  const plain = f.t.fam.dadPlain ?? [...f.t.im.state.assets.values()].find(a => a.ownerId === f.t.fam.dad.id && a.visibility === 'timeline');
  // slow upstream a little, like a real NAS (5 ms per request)
  const net = f.t.nweb.app.media.net, real = net.fetchImpl;
  net.fetchImpl = async (u, o) => { await new Promise(r => setTimeout(r, 5)); return real(u, o); };
  const long = f.call('POST', '/backups/complete', {deviceId: f.deviceId, epoch: 1, items});
  await new Promise(r => setTimeout(r, 50));
  const summary = await f.call('GET', '/pending/summary');
  const del = await f.b.req('DELETE', '/api/photos', {json: {ids: [plain.id]}});
  const done = await long;
  net.fetchImpl = real;
  console.log(JSON.stringify({
    completeStatus: done.status, completed: done.body.results?.filter(r => r.state === 'complete').length,
    summaryDuringComplete: {status: summary.status, body: summary.body},
    unrelatedOrdinaryDeleteDuringComplete: {status: del.status, body: del.body},
  }));
} finally { await f.t.teardown(); }
