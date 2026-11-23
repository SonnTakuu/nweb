import { writeTx } from '../db.mjs';

const DAY = 86400;
const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v);
const invalid = () => { throw new TypeError('invalid photo card'); };

function normalizeCard(card, time) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) invalid();
  const statuses = { new: 'pending', seen: 'pending', snoozed: 'pending', done: 'completed', dismissed: 'ignored' };
  const result = { ...card,
    start: typeof card.start === 'string' ? Date.parse(card.start) / 1000 : card.start,
    end: typeof card.end === 'string' ? Date.parse(card.end) / 1000 : card.end,
    snoozedUntil: card.status === 'snoozed' ? time + 3 * DAY : null,
    status: card.status === 'done' && card.kind === 'memory' ? 'published' : statuses[card.status] ?? card.status ?? 'pending',
  };
  if (!validId(result.id) || !validId(result.eventId) || !['cull', 'memory'].includes(result.kind)) invalid();
  if (!Number.isSafeInteger(result.version) || result.version < 0) invalid();
  if (!['ios', 'mac'].includes(result.origin ?? 'ios')) invalid();
  if (!['pending', 'partial', 'published', 'ignored', 'completed', 'archived'].includes(result.status)) invalid();
  if (!Array.isArray(result.localIds) || result.localIds.length > 500 || !result.localIds.every(validId)) invalid();
  if (!Number.isFinite(result.start) || !Number.isFinite(result.end) || result.start > result.end) invalid();
  if (result.postId != null && !validId(result.postId)) invalid();
  if (Buffer.byteLength(JSON.stringify(result)) > 300000) invalid();
  return result;
}

function blocksUpdate(row, card, time) {
  if (row.status === 'ignored' || (row.status === 'completed' && row.kind !== 'cull')) return true;
  if (row.origin === 'ios' && card.origin === 'mac') return true;
  if (row.origin === (card.origin ?? 'ios') && row.version >= card.version) return true;
  return row.published_at != null && time > row.published_at + 3 * DAY;
}

function mergeCard(previous, card) {
  if (!previous) return card;
  const reviewed = new Set(JSON.parse(previous.reviewed_local_ids_json));
  const added = card.localIds.filter(id => !reviewed.has(id));
  if (previous.status === 'completed') {
    return { ...card, status: added.length ? 'pending' : 'completed', localIds: added };
  }
  let data = { ...card };
  if (['pending', 'partial'].includes(previous.status) && ['pending', 'partial'].includes(card.status)) {
    data = { ...data, status: previous.status === 'partial' ? 'partial' : card.status, localIds: added };
  }
  if (previous.status === 'published') {
    const oldData = JSON.parse(previous.data_json);
    const changed = previous.start !== card.start || previous.end !== card.end || previous.source_local_ids_json !== JSON.stringify(card.localIds);
    data = { ...data, status: 'published', needsFollowup: oldData.needsFollowup === true || changed };
  }
  return data;
}

export function createPhotoCards(db, { now = () => Date.now(), getAsset } = {}) {
  const sec = () => Math.floor(now() / 1000);
  function rowCard(row) {
    return { ...JSON.parse(row.data_json), id: row.id, deviceId: row.device_id, status: row.status,
      version: row.version, origin: row.origin, postId: row.post_id, createdAt: row.created_at,
      updatedAt: row.updated_at, publishedAt: row.published_at, snoozedUntil: row.snoozed_until,
      assetIds: JSON.parse(row.local_ids_json).map(localId => getAsset({ userId: row.user_id, deviceId: row.device_id, localId })?.assetId).filter(Boolean) };
  }
  function syncCard(userId, deviceId, card) {
    const origin = card.origin ?? 'ios';
    const own = db.prepare('SELECT * FROM nweb_photo_cards WHERE user_id=? AND device_id=? AND id=?').get(userId, deviceId, card.id);
    if (own && (own.kind !== card.kind || own.event_id !== card.eventId || blocksUpdate(own, card, sec()))) return;
    const matches = db.prepare(`SELECT * FROM nweb_photo_cards WHERE user_id=? AND kind=?
      AND ((device_id=? AND event_id=?) OR (start<=? AND end>=? AND origin!=?)) LIMIT 501`)
      .all(userId, card.kind, deviceId, card.eventId, card.end, card.start, origin)
      .filter(row => row.device_id !== deviceId || row.id !== card.id);
    if (matches.length > 500) invalid();
    if (matches.some(row => blocksUpdate(row, card, sec()))) return;
    const previous = own ?? matches[0];
    const data = mergeCard(previous, card);
    for (const row of matches) db.prepare('DELETE FROM nweb_photo_cards WHERE user_id=? AND device_id=? AND id=?').run(userId, row.device_id, row.id);
    const reviewed = new Set(previous ? JSON.parse(previous.reviewed_local_ids_json) : []);
    if (data.status === 'completed') for (const id of card.localIds) reviewed.add(id);
    if (new Set([...reviewed, ...card.localIds]).size > 500) invalid();
    const reopened = previous?.status === 'completed' && data.status === 'pending';
    const assetIds = data.localIds.map(localId => getAsset({ userId, deviceId, localId })?.assetId).filter(Boolean);
    db.prepare(`INSERT INTO nweb_photo_cards
      (user_id,device_id,id,kind,event_id,start,end,local_ids_json,source_local_ids_json,reviewed_local_ids_json,asset_ids_json,status,version,origin,post_id,data_json,created_at,updated_at,published_at,snoozed_until)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,device_id,id) DO UPDATE SET
      start=excluded.start,end=excluded.end,local_ids_json=excluded.local_ids_json,source_local_ids_json=excluded.source_local_ids_json,
      reviewed_local_ids_json=excluded.reviewed_local_ids_json,asset_ids_json=excluded.asset_ids_json,status=excluded.status,version=excluded.version,origin=excluded.origin,post_id=excluded.post_id,
      data_json=excluded.data_json,created_at=excluded.created_at,updated_at=excluded.updated_at,published_at=excluded.published_at,snoozed_until=excluded.snoozed_until`)
      .run(userId, deviceId, card.id, card.kind, card.eventId, card.start, card.end, JSON.stringify(data.localIds), JSON.stringify(card.localIds),
        JSON.stringify([...reviewed]), JSON.stringify(assetIds), data.status, card.version, origin, card.postId ?? previous?.post_id ?? null, JSON.stringify(data),
        (reopened ? sec() : previous?.created_at) ?? sec(), sec(), previous?.published_at ?? (data.status === 'published' ? sec() : null),
        (reopened ? null : previous?.snoozed_until ?? card.snoozedUntil) ?? null);
  }
  function syncCards(userId, deviceId, cards) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !validId(deviceId) || !Array.isArray(cards) || cards.length > 500) invalid();
    const rejected = [];
    let accepted = 0;
    // Per-card transactions keep invalid entries from rolling back valid neighbours.
    for (const input of cards) {
      try {
        const card = normalizeCard(input, sec());
        writeTx(db, () => syncCard(userId, deviceId, card));
        accepted++;
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        rejected.push(typeof input?.id === 'string' ? input.id : null);
      }
    }
    return { accepted, rejected };
  }
  function listCards(userId, { archived = false, limit = 100, offset = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 10000) invalid();
    const rows = db.prepare(`SELECT * FROM nweb_photo_cards WHERE user_id=? AND
      ${archived ? "(status='archived' OR (status IN ('pending','partial') AND created_at<=?))" : "((status IN ('pending','partial') AND created_at>?) OR (status='published' AND json_extract(data_json,'$.needsFollowup')=1))"}
      ORDER BY (snoozed_until>?) ASC, CASE kind WHEN 'memory' THEN 0 ELSE 1 END, updated_at DESC, device_id, id LIMIT ? OFFSET ?`)
      .all(userId, sec() - 14 * DAY, sec(), limit, offset);
    return rows.map(rowCard).map(card => ({ ...card, status: ['pending', 'partial'].includes(card.status) && sec() >= card.createdAt + 14 * DAY ? 'archived' : card.status }));
  }
  function processCard(userId, id, { action, localIds, postId, deviceId } = {}) {
    if (!validId(id) || !['open', 'snooze', 'dismiss', 'partial', 'complete', 'publish'].includes(action)) invalid();
    if (deviceId !== undefined && !validId(deviceId)) invalid();
    if (localIds !== undefined && (!Array.isArray(localIds) || localIds.length > 500 || !localIds.every(validId))) invalid();
    if (postId != null && !validId(postId)) invalid();
    return writeTx(db, () => {
      const rows = deviceId === undefined
        ? db.prepare('SELECT * FROM nweb_photo_cards WHERE user_id=? AND id=? LIMIT 2').all(userId, id)
        : db.prepare('SELECT * FROM nweb_photo_cards WHERE user_id=? AND device_id=? AND id=?').all(userId, deviceId, id);
      if (rows.length > 1) invalid();
      const row = rows[0];
      if (!row || ['ignored', 'completed'].includes(row.status)) return null;
      const data = JSON.parse(row.data_json);
      if (action === 'open') data.seenAt = sec();
      if (localIds !== undefined) data.localIds = localIds;
      if (action === 'publish') data.needsFollowup = false;
      const reviewed = new Set(JSON.parse(row.reviewed_local_ids_json));
      if (action === 'partial' || action === 'complete') {
        for (const localId of JSON.parse(row.source_local_ids_json)) {
          if (action === 'complete' || !data.localIds.includes(localId)) reviewed.add(localId);
        }
      }
      if (reviewed.size > 500) invalid();
      const status = { dismiss: 'ignored', partial: 'partial', complete: 'completed', publish: 'published' }[action] ?? row.status;
      db.prepare(`UPDATE nweb_photo_cards SET status=?,data_json=?,local_ids_json=?,reviewed_local_ids_json=?,post_id=?,published_at=?,snoozed_until=?,updated_at=?
        WHERE user_id=? AND device_id=? AND id=?`)
        .run(status, JSON.stringify(data), JSON.stringify(data.localIds), JSON.stringify([...reviewed]), postId ?? row.post_id, action === 'publish' ? (row.published_at ?? sec()) : row.published_at,
          action === 'snooze' ? sec() + 3 * DAY : row.snoozed_until, sec(), userId, row.device_id, id);
      return rowCard(db.prepare('SELECT * FROM nweb_photo_cards WHERE user_id=? AND device_id=? AND id=?').get(userId, row.device_id, id));
    });
  }
  return { syncCards, listCards, processCard };
}
