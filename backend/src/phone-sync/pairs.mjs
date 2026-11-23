// Edited photos: the phone uploads the original and the current (edited) version; NWEB shows one.
// One row per uploaded current. shows='current' hides the original, 'original' hides this current,
// 'both' hides nothing (one side was trashed alone). At most one row per original shows 'current'.
// A side is dropped from a listing only when its shown partner is in the same result: a pair split over
// two pages or months shows both, never neither. Reads cost one local query and no upstream call.
import { fail } from './service.mjs';

export const monthOf = (a) => { const t = a?.localDateTime ?? a?.fileCreatedAt; return typeof t === 'string' && /^\d{4}-\d{2}/.test(t) ? `${t.slice(0, 7)}-01` : null; };
const ALBUM_TRIES = 3;

export function createPairs({ db, media, now = () => Date.now() }) {
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const sides = (r) => (r.shows === 'current' ? [r.original_asset_id, r.current_asset_id] : [r.current_asset_id, r.original_asset_id]);
  // Months holding a side that some listing might drop (the timeline recounts only those months from its rows).
  const months = (serverId) => new Set(db.prepare("SELECT CASE shows WHEN 'current' THEN original_month ELSE current_month END m FROM nweb_phone_pair WHERE server_id=? AND shows<>'both'").all(serverId).map((r) => r.m));
  // Ids among `ids` to leave out: the hidden side of a pair whose shown side is also among `ids`.
  function drop(serverId, ids) {
    const present = new Set(ids), out = new Set();
    if (!present.size) return out;
    for (const r of db.prepare("SELECT * FROM nweb_phone_pair WHERE server_id=? AND shows<>'both' AND (original_asset_id IN (SELECT value FROM json_each(?)) OR current_asset_id IN (SELECT value FROM json_each(?)))").all(serverId, JSON.stringify([...present]), JSON.stringify([...present]))) {
      const [hide, shown] = sides(r);
      if (present.has(hide) && present.has(shown)) out.add(hide);
    }
    return out;
  }

  function add({ serverId, userId, originalId, currentId, originalMonth, currentMonth }) {
    if (!originalId || !currentId || originalId === currentId) return;
    tx(() => {
      if (db.prepare('SELECT 1 FROM nweb_phone_pair WHERE current_asset_id=? OR original_asset_id=?').get(currentId, currentId)) return;
      // A newer current (another device, a later revision) replaces the shown one; the older stays in Immich.
      db.prepare("UPDATE nweb_phone_pair SET shows='original' WHERE server_id=? AND original_asset_id=? AND shows='current'").run(serverId, originalId);
      db.prepare("INSERT INTO nweb_phone_pair VALUES(?,?,?,?,'current',?,?,?,?)").run(currentId, originalId, serverId, userId, originalMonth, currentMonth, ALBUM_TRIES, now());
    });
    media.immich.clearCaches(); // the current must be in the cached rows the moment its original is hidden
  }

  const rowsFor = (serverId, ids) => db.prepare(`SELECT * FROM nweb_phone_pair WHERE server_id=? AND original_asset_id IN (
      SELECT original_asset_id FROM nweb_phone_pair WHERE server_id=? AND (original_asset_id IN (SELECT value FROM json_each(?)) OR current_asset_id IN (SELECT value FROM json_each(?))))`)
    .all(serverId, serverId, JSON.stringify(ids), JSON.stringify(ids));

  // Every asset of the pairs the given ids belong to (for trash, restore and album removal).
  function members(serverId, ids) {
    const out = new Set(ids);
    for (const r of rowsFor(serverId, ids)) { out.add(r.original_asset_id); out.add(r.current_asset_id); }
    return [...out];
  }

  // After an NWEB trash: a side trashed alone must not keep hiding the other side.
  function trashed(serverId, ids, done) {
    for (const r of rowsFor(serverId, ids)) {
      if (done.has(r.original_asset_id) !== done.has(r.current_asset_id)) db.prepare("UPDATE nweb_phone_pair SET shows='both' WHERE current_asset_id=?").run(r.current_asset_id);
    }
  }

  // Owner's explicit choice: show the original again (nothing is deleted), or show the current again.
  function show(userId, serverId, assetId, which) {
    if (!['original', 'current'].includes(which)) fail(400, 'bad_request');
    const rows = rowsFor(serverId, [assetId]);
    if (!rows.length || rows.some((r) => r.owner_user_id !== userId)) fail(404, 'not_found');
    const originalId = rows[0].original_asset_id;
    const target = which === 'current' ? (rows.find((r) => r.current_asset_id === assetId) ?? rows.reduce((a, b) => (b.created_at > a.created_at ? b : a))) : null;
    tx(() => {
      db.prepare("UPDATE nweb_phone_pair SET shows='original' WHERE server_id=? AND original_asset_id=?").run(serverId, originalId);
      if (target) db.prepare("UPDATE nweb_phone_pair SET shows='current' WHERE current_asset_id=?").run(target.current_asset_id);
    });
    return { originalId, currentId: target?.current_asset_id ?? null, shows: which };
  }

  // Best effort, once: put a new current into the albums its original is in, so family members who see
  // the original there see the edited version. Only albums the owner may write; a few tries, then give up.
  let running = null;
  function syncAlbums() {
    running ??= (async () => {
      const im = media.immich;
      for (const r of db.prepare('SELECT * FROM nweb_phone_pair WHERE album_tries>0').all()) {
        let done = false;
        try {
          const v = im.viewer(r.owner_user_id);
          if (v.serverId !== r.server_id) done = true;
          else {
            const albums = await im.call(() => v.src.listAlbums(v.cred, { assetId: r.original_asset_id }), { viewer: v });
            done = Array.isArray(albums);
            for (const a of albums ?? []) {
              if (!['owner', 'editor'].includes(a?.albumUsers?.find((u) => u.user?.id === v.me)?.role)) continue;
              const res = await im.call(() => v.src.albumAssets(v.cred, a.id, [r.current_asset_id]), { viewer: v });
              if (!Array.isArray(res) || !res.some((x) => x.id === r.current_asset_id && (x.success === true || x.error === 'duplicate'))) done = false;
            }
            im.clearCaches();
          }
        } catch { done = false; /* counted as one failed try */ }
        db.prepare('UPDATE nweb_phone_pair SET album_tries=? WHERE current_asset_id=?').run(done ? 0 : r.album_tries - 1, r.current_asset_id);
      }
    })().finally(() => { running = null; });
    return running;
  }

  return { months, drop, add, members, trashed, show, syncAlbums };
}
