// CR2 probe on PS2: summary is no longer serialised with decisions. A summary that reads the item list
// while a pending-list delete is in flight writes back its stale copy. Does "undo" still work?
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const f = await fixture();
try {
  const a = await f.bind();
  await f.call('POST', '/changes/batches', f.batch([{kind: 'deleted', localId: a.localId}]));
  const page = await f.call('GET', '/pending');
  const selection = {items: page.body.groups.flatMap(g => g.items).map(({id, version}) => ({id, version}))};
  const net = f.t.nweb.app.media.net, real = net.fetchImpl;
  let summaryP = null;
  net.fetchImpl = async (url, o) => {
    const u = String(url);
    if (o?.method === 'DELETE' && u.endsWith('/api/assets')) {
      const r = await real(url, o);
      summaryP = f.call('GET', '/pending/summary'); // the web page refreshes the yellow bar meanwhile
      await new Promise(r => setTimeout(r, 5));
      return r;
    }
    if ((!o?.method || o.method === 'GET') && /\/api\/assets\/[^/]+$/.test(u)) await new Promise(r => setTimeout(r, 30));
    return real(url, o);
  };
  const del = await f.call('POST', '/decisions', {operationId: randomUUID(), action: 'delete', snapshotId: page.body.snapshotId, selection});
  const sum = await summaryP;
  await new Promise(r => setTimeout(r, 200));
  net.fetchImpl = real;
  const undo = await f.call('POST', `/operations/${del.body.operationId}/undo`, {operationId: randomUUID()});
  console.log(JSON.stringify({decide: del.body.results, summaryDuring: sum?.body, undoStatus: undo.status, undo: undo.body, assetTrashed: a.asset.isTrashed}));
} finally { await f.t.teardown(); }
