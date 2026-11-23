// CR2 probes on PS2 (switch on). Can a photo end up invisible in NWEB with nothing deleted?
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const out = (k, v) => console.log(k, JSON.stringify(v));
const albumCount = async (who, id) => (await who.req('GET', `/api/photos/timeline?albumId=${id}`)).body.total;
const inTimeline = async (who, ids, month) => {
  const tl = await who.req('GET', '/api/photos/timeline');
  const key = tl.body.buckets.find(b => b.key.startsWith(month))?.key;
  const g = key ? await who.req('GET', `/api/photos/timeline/${key}`) : {body: {items: []}};
  return g.body.items.filter(x => ids.includes(x.id)).length;
};

// P1: mom's own album holds dad's original (dad is not a member). Owner A edits on the phone.
{
  const f = await fixture();
  try {
    const {im, fam} = f.t;
    const local = randomUUID(), o = await f.upload(local);
    const album = im.addAlbum(fam.mom, {name: 'mom own album', assets: [o.asset]});
    const mom = await f.t.bound('mom');
    const before = await albumCount(mom, album.id);
    const c = await f.upload(local, 'current');
    for (let i = 0; i < 4; i++) await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
    out('P1 mom album (dad not member) after dad edit + 4 sync runs', {before, after: await albumCount(mom, album.id), upstreamAlbum: album.assetIds.map(id => id === o.asset.id ? 'original' : id === c.asset.id ? 'current' : id)});
  } finally { await f.t.teardown(); }
}

// P2: dad's shared album; adding the current fails 3 times (NAS hiccup) -> sync gives up.
{
  const f = await fixture();
  try {
    const {im, fam} = f.t;
    const local = randomUUID(), o = await f.upload(local);
    const album = im.addAlbum(fam.dad, {name: 'dad shared', assets: [o.asset], users: [{userId: fam.mom.id, role: 'viewer'}]});
    const c = await f.upload(local, 'current');
    const mom = await f.t.bound('mom');
    const v = f.t.nweb.app.media.immich.viewer(f.t.users.dad.id);
    const real = v.src.albumAssets; let fails = 0;
    v.src.albumAssets = async () => { fails++; throw new Error('simulated 503'); };
    for (let i = 0; i < 3; i++) await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
    v.src.albumAssets = real;
    for (let i = 0; i < 3; i++) await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
    out('P2 dad shared album, 3 failed adds then NAS healthy again', {failedAdds: fails, dadAlbum: await albumCount(f.b, album.id), momAlbum: await albumCount(mom, album.id), upstreamAlbum: album.assetIds.map(id => id === o.asset.id ? 'original' : id === c.asset.id ? 'current' : id)});
  } finally { await f.t.teardown(); }
}

// P3: the current is deleted (trashed, then purged) outside NWEB, e.g. in Immich's own app.
{
  const f = await fixture();
  try {
    const local = randomUUID(), o = await f.upload(local), c = await f.upload(local, 'current');
    const month = o.asset.fileCreatedAt.slice(0, 7);
    const before = await inTimeline(f.b, [o.asset.id, c.asset.id], month);
    c.asset.isTrashed = true; c.asset.trashedAt = new Date().toISOString(); f.t.nweb.app.media.immich.clearCaches();
    const trashed = await inTimeline(f.b, [o.asset.id, c.asset.id], month);
    f.t.im.state.assets.delete(c.asset.id); f.t.nweb.app.media.immich.clearCaches();
    const purged = await inTimeline(f.b, [o.asset.id, c.asset.id], month);
    out('P3 current removed outside NWEB', {before, afterTrashedOutside: trashed, afterPurged: purged, originalStillOnServerAndTimeline: f.t.im.state.assets.get(o.asset.id)?.visibility});
  } finally { await f.t.teardown(); }
}

// P4: the original duplicates an older, independent, already-visible photo X (e.g. backed up unedited
// last month, edited on the phone today). Who still sees X?
{
  const f = await fixture();
  try {
    const {im, fam} = f.t;
    const local0 = randomUUID(), x = await f.upload(local0); // older independent backup of the same bytes
    await f.call('POST', '/backups/complete', {deviceId: f.deviceId, epoch: 1, items: [{localId: local0, manifestRevision: 1, manifest: {kind: 'photo', hasAdjustments: false, resources: [x.resource], currentUsesOriginalRoles: ['photo']}}]});
    const album = im.addAlbum(fam.mom, {name: 'mom album with X', assets: [x.asset]});
    const mom = await f.t.bound('mom');
    const before = await albumCount(mom, album.id);
    // Phone now treats it as edited: new revision with the same original bytes, plus a current.
    const bytes = x.asset.originalBytes;
    const o = await f.upload(local0, 'original', 'photo', {bytes, revision: 2});
    const c = await f.upload(local0, 'current', 'photo', {revision: 2});
    for (let i = 0; i < 4; i++) await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
    out('P4 original duplicates existing photo X in mom album', {sameAssetAsX: o.asset?.id === x.asset.id, status: o.status, momAlbumBefore: before, momAlbumAfter: await albumCount(mom, album.id)});
  } finally { await f.t.teardown(); }
}
