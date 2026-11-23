// CR2 probe: device A backs up an edited pair (original+current). Device B of the same person
// (iCloud-synced) re-identifies the same photo via protocol-2 check: first the original, then the current.
// How many copies of this one logical photo does dad's NWEB timeline show at each step?
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const f = await fixture();
try {
  const local = randomUUID();
  const o = await f.upload(local, 'original'), c = await f.upload(local, 'current');
  const ids = [o.asset.id, c.asset.id];
  const show = async label => {
    const tl = await f.b.req('GET', '/api/photos/timeline');
    const key = tl.body.buckets.find(b => b.key.startsWith(o.asset.fileCreatedAt.slice(0, 7)))?.key;
    const g = await f.b.req('GET', `/api/photos/timeline/${key}`);
    const shown = g.body.items.filter(x => ids.includes(x.id)).map(x => x.id === o.asset.id ? 'original' : 'current');
    console.log(label, JSON.stringify({shown, total: tl.body.total}));
  };
  await show('after A uploads pair:');
  const reg = await f.call('POST', '/devices', {installationId: randomUUID(), deviceName: 'B', epoch: 1, permission: 'full', syncState: 'baselining'});
  const devB = reg.body.deviceId, localB = randomUUID();
  await f.call('PUT', `/devices/${devB}/state`, {epoch: 1, permission: 'full', syncState: 'ready', baselineCompletedAt: new Date().toISOString()});
  const check = (version, r) => f.b.req('POST', '/api/photos/backup/check', {headers: {'x-nweb-backup-protocol': '2'}, json: {items: [{id: localB, sha1: r.sha1, deviceId: devB, epoch: 1, localId: localB, manifestRevision: 1, version, role: 'photo', bytes: r.bytes}]}});
  const r1 = await check('original', o.resource);
  console.log('B check original ->', JSON.stringify(r1.body.results?.[0] ?? r1.body));
  await show('after B re-identifies original only:');
  const r2 = await check('current', c.resource);
  console.log('B check current ->', JSON.stringify(r2.body.results?.[0] ?? r2.body));
  await show('after B re-identifies current too:');
} finally { await f.t.teardown(); }
