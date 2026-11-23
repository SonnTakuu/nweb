// CR2 probes (switch on):
// A) one transient upstream failure during post-upload verification strands the photo hidden; phone retry cannot recover it.
// B) owner removes the displayed (current) photo from an album shared with mom; does mom still see the photo?
import {randomUUID, createHash} from 'node:crypto';
import {fixture, P} from './phone-sync-fixture.mjs';
const out = (k, v) => console.log(k, JSON.stringify(v));

// ---- A
{
  const f = await fixture();
  try {
    const net = f.t.nweb.app.media.net, real = net.fetchImpl;
    let failed = false;
    net.fetchImpl = async (url, o) => { if (!failed && String(url).endsWith('/original')) { failed = true; throw new Error('simulated timeout'); } return real(url, o); };
    const local = randomUUID(), bytes = Buffer.from([255,216,255,224, ...Buffer.from('strand-' + local)]);
    let r1; try { r1 = await f.upload(local, 'original', 'photo', {bytes}); } catch (e) { r1 = {error: String(e.message).slice(0, 160)}; }
    net.fetchImpl = real;
    const asset = [...f.t.im.state.assets.values()].find(a => a.originalBytes?.equals?.(bytes));
    out('A1 first upload (verify hit one timeout)', {result: r1.error ?? r1.status, upstreamVisibility: asset?.visibility});
    const r2 = await f.upload(local, 'original', 'photo', {bytes});
    out('A2 phone retries same upload', {status: r2.status, upstreamVisibility: asset?.visibility});
    const sha1 = createHash('sha1').update(bytes).digest('hex');
    const chk = await f.b.req('POST', '/api/photos/backup/check', {headers: {'x-nweb-backup-protocol': '2'}, json: {items: [{id: local, sha1, deviceId: f.deviceId, epoch: 1, localId: local, manifestRevision: 1, version: 'original', role: 'photo', bytes: bytes.length}]}});
    out('A3 backup/check', chk.body);
    const manifest = {kind: 'photo', hasAdjustments: false, resources: [{version: 'original', role: 'photo', sha1, bytes: bytes.length}], currentUsesOriginalRoles: ['photo']};
    const c = await f.call('POST', '/backups/complete', {deviceId: f.deviceId, epoch: 1, items: [{localId: local, manifestRevision: 1, manifest}]});
    out('A4 complete', c.body);
    const tl = await f.b.req('GET', '/api/photos/timeline');
    const key = tl.body.buckets.find(b => b.key.startsWith(asset.fileCreatedAt.slice(0, 7)))?.key;
    const grid = key ? await f.b.req('GET', `/api/photos/timeline/${key}`) : {body: {items: []}};
    out('A5 visible in NWEB timeline?', {inGrid: grid.body.items.some(x => x.id === asset.id), upstreamVisibility: asset.visibility, stillOnServer: f.t.im.state.assets.has(asset.id)});
  } finally { await f.t.teardown(); }
}

// ---- B
{
  const f = await fixture();
  try {
    const {im, fam} = f.t;
    const local = randomUUID(), o = await f.upload(local);
    const album = im.addAlbum(fam.dad, {name: 'shared with mom', assets: [o.asset], users: [{userId: fam.mom.id, role: 'viewer'}]});
    im.state.partners = im.state.partners.filter(p => !(p.sharedById === fam.dad.id && p.sharedWithId === fam.mom.id));
    const c = await f.upload(local, 'current');
    for (const reconcile of [false, true]) {
      if (reconcile) { album.assetIds = [o.asset.id]; await f.t.nweb.app.media.phoneSync.pairs.syncAlbums(); }
      const dadView = await f.b.req('GET', `/api/photos/timeline?albumId=${album.id}`);
      const shown = (await f.b.req('GET', `/api/photos/albums/${album.id}`)).body.cover?.id;
      const rm = await f.b.req('DELETE', `/api/photos/albums/${album.id}/items`, {json: {ids: [shown]}});
      const mom = await f.t.bound('mom');
      const momAlbum = await mom.req('GET', `/api/photos/albums/${album.id}`);
      const dadAfter = await f.b.req('GET', `/api/photos/albums/${album.id}`);
      out(`B reconcile=${reconcile}`, {dadSawCount: dadView.body.total, dadRemovedShownId: shown === c.asset.id ? 'current' : shown === o.asset.id ? 'original' : shown, removeResponse: rm.body, upstreamAlbumAfter: album.assetIds.map(id => id === o.asset.id ? 'original' : id === c.asset.id ? 'current' : id), dadCountAfter: dadAfter.body.count, momCountAfter: momAlbum.body.count});
      // restore for next round
      album.assetIds = [o.asset.id];
    }
  } finally { await f.t.teardown(); }
}
