import { documentReasons } from './photo-filter.mjs';
import { createHash } from 'node:crypto';

// Pure photo grouping, representative-photo selection, and copy generation.
//
// The input is deliberately the small boundary that the Sora integration owns:
// an array of { ownerId, asset, memberIds } wrappers around Immich assets. No
// Immich client, database, URL builder, OCR service, or account lookup belongs
// here. Keeping this module pure makes it safe to run on a bounded batch and
// makes the privacy rules testable before a caller publishes anything.

const HOUR = 60 * 60 * 1000;
const EARTH_RADIUS_M = 6_371_008.8;

export const GROUP_DEFAULTS = Object.freeze({
  maxPhotos: 5,
  minAssets: 2,
  eventGapMs: 6 * HOUR,
  eventRadiusMeters: 5_000,
  residenceRadiusMeters: 1_000,
  finalizationDelayMs: 0,
  titleTimeZone: 'Asia/Tokyo',
});

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const idKey = (value) => {
  if (typeof value === 'string') {
    const clean = value.trim();
    return clean && clean.length <= 256 && !/[\u0000-\u001f\u007f]/.test(clean) ? clean : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
};

function stableId(value) {
  return idKey(value);
}

function idSort(a, b) {
  return String(a).localeCompare(String(b), 'en', { numeric: true });
}

function uniqIds(values) {
  const out = [];
  const seen = new Set();
  for (const value of values ?? []) {
    const key = stableId(value);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    // Preserve the caller's representation (NWEB IDs are commonly numbers in
    // one route and strings in another) while comparing by a stable string.
    out.push(value);
  }
  return out.sort((a, b) => idSort(stableId(a), stableId(b)));
}

function valueAt(value) {
  if (finite(value)) {
    // Immich timestamps are ISO strings in 3.4.1, but accepting seconds and
    // milliseconds here keeps the pure boundary useful to local importers.
    if (value > 0 && value < 100_000_000_000) return value * 1000;
    return value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function takenAtOf(asset) {
  const exif = object(asset?.exifInfo) ? asset.exifInfo : {};
  const exifAlt = object(asset?.exif) ? asset.exif : {};
  for (const value of [
    asset?.fileCreatedAt,
    asset?.localDateTime,
    asset?.takenAt,
    asset?.dateTimeOriginal,
    exif.dateTimeOriginal,
    exif.dateTimeDigitized,
    exifAlt.dateTimeOriginal,
  ]) {
    const parsed = valueAt(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function coordinate(value, keys) {
  for (const key of keys) {
    const candidate = value?.[key];
    if (finite(candidate)) return candidate;
    if (typeof candidate === 'string' && candidate.trim() && Number.isFinite(Number(candidate))) return Number(candidate);
  }
  return null;
}

function labelOf(value) {
  if (!object(value)) return null;
  // Deliberately do not use address, description, originalFileName, or OCR
  // text for a title. City/locality metadata is enough and avoids copying
  // names and document contents into a user-facing caption.
  for (const key of ['city', 'town', 'locality', 'district', 'neighbourhood', 'name', 'label']) {
    const candidate = value[key];
    if (typeof candidate !== 'string') continue;
    const clean = candidate.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean && clean.length <= 80) return clean;
  }
  return null;
}

function locationOf(wrapper, asset) {
  const exif = object(asset?.exifInfo) ? asset.exifInfo : {};
  const exifAlt = object(asset?.exif) ? asset.exif : {};
  const values = [
    wrapper?.location,
    asset?.location,
    asset?.place,
    asset?.gps,
    exif.gps,
    exif,
    exifAlt,
    asset,
  ].filter(object);
  // Keep the raw asset object in the coordinate candidates, but never treat
  // asset.name (usually a filename) as a place label.
  const labelValues = [
    wrapper?.location,
    asset?.location,
    object(asset?.place) ? asset.place : null,
    object(asset?.gps) ? asset.gps : null,
    exif.gps,
    exif,
    exifAlt,
  ].filter(object);
  let lat = null;
  let lng = null;
  for (const value of values) {
    lat ??= coordinate(value, ['latitude', 'lat', 'y']);
    lng ??= coordinate(value, ['longitude', 'lng', 'lon', 'long', 'x']);
    if (lat !== null && lng !== null) break;
  }
  if (lat !== null && (lat < -90 || lat > 90)) lat = null;
  if (lng !== null && (lng < -180 || lng > 180)) lng = null;
  let label = null;
  if (typeof asset?.place === 'string') label = normalizePlace(asset.place);
  for (const value of labelValues) {
    if (label) break;
    label = labelOf(value);
  }
  let category = null;
  for (const value of labelValues) {
    const candidate = value.category ?? value.kind;
    if (typeof candidate !== 'string') continue;
    const clean = candidate.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().toLocaleLowerCase();
    if (clean && clean.length <= 40) {
      category = clean;
      break;
    }
  }
  return lat !== null && lng !== null || label || category ? { lat, lng, label, category } : null;
}

function normalizePlace(value) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean && clean.length <= 80 ? clean : null;
}

function haversineMeters(a, b) {
  if (!a || !b || !finite(a.lat) || !finite(a.lng) || !finite(b.lat) || !finite(b.lng)) return null;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, x)));
}

function samePlace(a, b, radiusMeters) {
  if (!a || !b) return false;
  const distance = haversineMeters(a, b);
  // Coordinates are the stronger signal. A stale or same-named city label
  // must not join points tens of kilometres apart.
  if (distance !== null) return distance <= radiusMeters;
  const left = normalizePlace(a.label);
  const right = normalizePlace(b.label);
  return Boolean(left && right && left.toLocaleLowerCase() === right.toLocaleLowerCase());
}

function filterReason(asset) {
  if (asset.rating === -1) return 'rejected';
  const hints = asset.sora?.filter;
  if (hints) return hints.sensitive || hints.utilityLike ? 'sensitive' : null;
  return documentReasons(asset)[0] ?? null;
}

function normalizeWrapper(wrapper, index) {
  if (!object(wrapper) || !object(wrapper.asset)) return { invalid: true, index };
  const ownerKey = stableId(wrapper.ownerId);
  const asset = wrapper.asset;
  const assetId = stableId(asset.id);
  const takenAt = takenAtOf(asset);
  if (ownerKey === null || assetId === null || takenAt === null) return { invalid: true, index };
  const memberIds = uniqIds(Array.isArray(wrapper.memberIds) ? wrapper.memberIds : [wrapper.ownerId]);
  if (!memberIds.some((id) => stableId(id) === ownerKey)) memberIds.push(wrapper.ownerId);
  const location = locationOf(wrapper, asset);
  return {
    key: `${ownerKey}/${assetId}`,
    assetId,
    assetIdValue: asset.id,
    ownerId: wrapper.ownerId,
    ownerKey,
    memberIds: uniqIds(memberIds),
    takenAt,
    takenAtIso: new Date(takenAt).toISOString(),
    location,
    filtered: filterReason(asset),
    asset,
  };
}

function residenceEntries(options) {
  const homes = [];
  for (const [ownerId, home] of options.trustedHomes ?? []) {
    homes.push({ ownerKey: String(ownerId), lat: home.lat, lng: home.lng,
      radiusMeters: home.radius ?? options.residenceRadiusMeters });
  }
  return homes;
}

// 常住地按到访的不同日期投票，避免一次长连拍或单趟假期成为“家”。
// 采用约公里级的网格，只认跨三周且反复在清晨/晚间出现的主地点。
function inferHomes(records, explicitHomes) {
  const candidates = new Map();
  for (const { ownerId, ownerKey, location, takenAt, asset } of records) {
    if (explicitHomes.has(ownerKey) || !finite(location?.lat) || !finite(location.lng)) continue;
    const local = asset.localAt ?? asset.localDateTime;
    if (typeof local !== 'string') continue;
    const hour = /^\d{4}-\d\d-\d\dT(\d\d)/.exec(local);
    if (!hour || (+hour[1] >= 8 && +hour[1] < 18)) continue;
    let cells = candidates.get(ownerId);
    if (!cells) { cells = new Map(); candidates.set(ownerId, cells); }
    const key = Math.round(location.lat * 80) + '/' + Math.round(location.lng * 80);
    let cell = cells.get(key);
    if (!cell) {
      cell = { days: new Set(), first: takenAt, last: takenAt, lat: location.lat, lng: location.lng };
      cells.set(key, cell);
    }
    cell.days.add(local.slice(0, 10));
    cell.last = takenAt; // records 按拍摄时间排列
  }
  const homes = new Map();
  for (const [id, cells] of candidates) {
    const [first, second] = [...cells.values()].sort((a, b) => b.days.size - a.days.size);
    if (first.days.size >= 5 && first.last - first.first >= 21 * 24 * HOUR
        && first.days.size >= (second?.days.size ?? 0) * 1.5) {
      homes.set(id, { lat: first.lat, lng: first.lng, radius: 3000 });
    }
  }
  return homes;
}

function homeFor(record, homes) {
  if (record.asset?.isHome === true || record.asset?.atHome === true) return true;
  for (const home of homes.get(record.ownerKey) ?? []) {
    const distance = haversineMeters(record.location, home);
    if (distance !== null) {
      if (distance <= home.radiusMeters) return true;
      // When GPS exists, do not let a same-named city or locality override it.
      continue;
    }
    const label = normalizePlace(record.location?.label);
    if (label && home.label && label.toLocaleLowerCase() === home.label.toLocaleLowerCase()) return true;
  }
  return false;
}

function hasAwayEvidence(record, homes) {
  if (record.asset?.isAway === true || record.asset?.awayFromHome === true) return true;
  if (!record.location) return false;
  const bases = homes.get(record.ownerKey) ?? [];
  // 记录离开常住地区才开始旅行；同城聚餐仍按普通活动处理。
  return bases.length > 0 && bases.every(home => {
    const distance = haversineMeters(record.location, home);
    return distance !== null && distance > Math.max(25_000, home.radiusMeters);
  });
}

function optionsOf(options = {}) {
  const result = { ...GROUP_DEFAULTS, ...options };
  for (const key of ['maxPhotos', 'minAssets']) {
    if (!Number.isInteger(result[key]) || result[key] < 1) throw new TypeError(`invalid ${key}`);
  }
  for (const key of ['eventGapMs', 'eventRadiusMeters', 'residenceRadiusMeters', 'finalizationDelayMs']) {
    if (!finite(result[key]) || result[key] < 0) throw new TypeError(`invalid ${key}`);
  }
  return result;
}

function sortRecords(records) {
  return [...records].sort((a, b) => a.takenAt - b.takenAt || idSort(a.ownerKey, b.ownerKey) || idSort(a.assetId, b.assetId));
}

function ownerIdsOf(records) {
  return [...new Map(records.map((record) => [record.ownerKey, record.ownerId])).values()]
    .sort((a, b) => idSort(stableId(a), stableId(b)));
}

function participantIdsOf(records) {
  const participants = uniqIds(records.flatMap((record) => record.memberIds));
  for (const record of records) if (!participants.some((id) => stableId(id) === record.ownerKey)) participants.push(record.ownerId);
  return participants.sort((a, b) => idSort(stableId(a), stableId(b)));
}

function locationAnchors(records, limit = 8) {
  const out = [];
  const seen = new Set();
  if (!records.length) return out;
  const steps = Math.min(limit, records.length);
  for (let index = 0; index < steps; index++) {
    const rowIndex = steps === 1 ? 0 : Math.round(index * (records.length - 1) / (steps - 1));
    const location = records[rowIndex]?.location;
    if (!location) continue;
    const key = `${location.label ?? ''}|${location.lat ?? ''}|${location.lng ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(location);
  }
  return out;
}

function locationCompatible(record, records, radiusMeters) {
  if (!record.location) return false;
  const anchors = locationAnchors(records);
  return anchors.some((anchor) => samePlace(anchor, record.location, radiusMeters));
}

function ownerSegments(records, homes) {
  const byOwner = new Map();
  for (const record of records) {
    const list = byOwner.get(record.ownerKey) ?? [];
    list.push(record);
    byOwner.set(record.ownerKey, list);
  }
  const completed = [];
  const pending = [];
  const used = new Set();
  for (const [ownerKey, rows] of byOwner) {
    if (!(homes.get(ownerKey)?.length)) continue;
    let active = null;
    let sawHome = false;
    let lastHomeRecord = null;
    let awaitingDeparture = [];
    for (const record of rows) {
      // 相隔数周没有任何行踪照片，不足以把两次外出认作一次连续旅行。
      // 有连续照片的长途行程没有总天数上限，稀疏的旧记录仍可按本地活动归组。
      if (active && record.takenAt - active.lastSeenAt > 10 * 24 * HOUR) {
        active = null;
        sawHome = false;
        lastHomeRecord = null;
      }
      const atHome = homeFor(record, homes);
      if (!active) {
        if (atHome) {
          sawHome = true;
          lastHomeRecord = record;
          continue;
        }
        if (!hasAwayEvidence(record, homes)) continue;
        if (!sawHome) {
          // A bounded daytime query may begin in the middle of a long trip.
          // Keep it pending rather than publishing a truncated ordinary event.
          awaitingDeparture.push(record);
          continue;
        }
        if (lastHomeRecord) used.add(lastHomeRecord.key);
        lastHomeRecord = null;
        active = { ownerKey, startedAt: record.takenAt, anchorId: record.assetId, records: [record], lastSeenAt: record.takenAt };
        continue;
      }
      active.lastSeenAt = record.takenAt;
      if (atHome) {
        const segment = { ...active, returnedAt: record.takenAt, returnMarker: record };
        completed.push(segment);
        for (const row of active.records) used.add(row.key);
        used.add(record.key);
        active = null;
        sawHome = true;
        lastHomeRecord = record;
      } else {
        active.records.push(record);
      }
    }
    if (active) {
      pending.push({
        id: pendingId(active),
        reason: 'awaiting_return_home',
      });
      for (const row of active.records) used.add(row.key);
    }
    if (awaitingDeparture.length) {
      const first = awaitingDeparture[0];
      pending.push({
        id: pendingId({ ownerKey, startedAt: first.takenAt, records: awaitingDeparture }),
        reason: 'awaiting_departure_boundary',
      });
      for (const row of awaitingDeparture) used.add(row.key);
    }
  }
  return { completed, pending, used };
}

function pendingId(segment) {
  const key = `${segment.ownerKey}|${segment.startedAt}|${segment.records[0]?.assetId ?? ''}`;
  return `sora-pending-${stableHash(key)}`;
}

function stableHash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

// 一张照片只属于一次停留。先按同一时间、地点找到共同停留，再将已返家的
// 上传者行程合并；在不同日期分别经过同一城市的两个人不会被当作同行。
function assembleEvents(records, segments, reserved, options) {
  const origins = new Map();
  const trips = segments.map((segment, index) => {
    for (const record of segment.records) origins.set(record.key, index);
    return { ...segment, records: [...segment.records], travel: true, anchorOwnerKey: segment.ownerKey };
  });
  const parent = trips.map((_, i) => i);
  function root(i) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  const visits = genericEvents(records.filter(r => origins.has(r.key) || !reserved.has(r.key)), options);
  const ordinary = [];
  for (const visit of visits) {
    const witnesses = visit.records.filter(r => origins.has(r.key));
    if (!witnesses.length) { ordinary.push(visit); continue; }
    const indexes = [...new Set(witnesses.map(r => origins.get(r.key)))];
    for (const [pos, i] of indexes.entries()) {
      for (const j of indexes.slice(pos + 1)) {
        if (segments[i].ownerKey !== segments[j].ownerKey
            && segments[i].startedAt <= segments[j].returnedAt && segments[j].startedAt <= segments[i].returnedAt) {
          parent[root(j)] = root(i);
        }
      }
    }
    const outside = [];
    for (const r of visit.records) {
      if (origins.has(r.key)) continue;
      const match = indexes.find(i => segments[i].ownerKey !== r.ownerKey &&
        r.takenAt >= segments[i].startedAt - options.eventGapMs && r.takenAt <= segments[i].returnedAt);
      if (match === undefined) outside.push(r);
      else trips[match].records.push(r);
    }
    if (outside.length) ordinary.push({records: outside});
  }
  const merged = new Map();
  for (const [i, trip] of trips.entries()) {
    const id = root(i);
    const event = merged.get(id);
    if (!event) { merged.set(id, trip); continue; }
    for (const record of trip.records) event.records.push(record);
    if (trip.startedAt < event.startedAt) {
      event.startedAt = trip.startedAt;
      event.anchorId = trip.anchorId;
      event.anchorOwnerKey = trip.anchorOwnerKey;
    }
    event.returnedAt = Math.max(event.returnedAt, trip.returnedAt);
  }
  return [...ordinary, ...merged.values()];
}

function scoreCandidate(record) {
  const asset = record.asset;
  const width = finite(asset.w) ? asset.w : finite(asset.width) ? asset.width : finite(asset.exifInfo?.pixelXDimension) ? asset.exifInfo.pixelXDimension : 0;
  const height = finite(asset.h) ? asset.h : finite(asset.height) ? asset.height : finite(asset.exifInfo?.pixelYDimension) ? asset.exifInfo.pixelYDimension : 0;
  const megapixels = width > 0 && height > 0 ? Math.min(2, Math.log10(width * height) / 7) : 0;
  const favorite = asset.isFavorite === true || asset.favorite === true || asset.user?.fav === true ? 2 : 0;
  const rating = finite(asset.rating) ? Math.max(0, Math.min(1.5, asset.rating / 5)) : 0;
  const sharp = finite(asset.sharpness) ? Math.max(0, Math.min(1, asset.sharpness)) : finite(asset.sharp) ? Math.max(0, Math.min(1, asset.sharp)) : 0;
  const hasPlace = record.location ? 0.15 : 0;
  const hasStill = String(asset.type ?? asset.mediaType ?? '').toLocaleLowerCase() === 'video' ? -0.5 : 0;
  return favorite + rating + megapixels + sharp * 0.4 + hasPlace + hasStill;
}

function duplicateKey(record) {
  const asset = record.asset;
  const stack = asset.stack?.id ?? asset.stackId ?? asset.stack?.assetId;
  const exact = asset.checksum ?? asset.deviceAssetId ?? asset.phash ?? asset.perceptualHash ?? asset.thumbhash;
  if (stack !== undefined && stack !== null && String(stack)) return `stack:${stack}`;
  if (exact !== undefined && exact !== null && String(exact)) return `exact:${exact}`;
  return null;
}

function selectionNovelty(record, selected, span) {
  if (!selected.length) return 0;
  let time = 1;
  let place = 1;
  for (const picked of selected) {
    time = Math.min(time, span > 0 ? Math.min(1, Math.abs(record.takenAt - picked.takenAt) / span) : 0);
    if (!record.location || !picked.location || samePlace(record.location, picked.location, 100)) place = 0;
  }
  return time * 0.45 + place * 0.2;
}

function selectionRef(record, position) {
  return {
    id: record.assetIdValue,
    ownerId: record.ownerId,
    takenAt: record.takenAtIso,
    position,
  };
}

/** Pick only references to assets; no URLs, filenames, OCR, or explanations. */
export function selectPhotos(input, { limit = GROUP_DEFAULTS.maxPhotos } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('invalid photo limit');
  const source = Array.isArray(input) ? input : input?.records;
  if (!Array.isArray(source)) throw new TypeError('photos must be an array');
  const records = source.filter((record) => record && record.filtered === null && record.assetId !== undefined);
  if (!records.length) return [];
  const ordered = sortRecords(records);
  const span = ordered.at(-1).takenAt - ordered[0].takenAt;
  const remaining = new Set(ordered);
  const chosen = [];
  const duplicateKeys = new Set();
  while (remaining.size && chosen.length < limit) {
    let best = null;
    let bestValue = -Infinity;
    for (const record of remaining) {
      const key = duplicateKey(record);
      if (key && duplicateKeys.has(key)) continue;
      const value = scoreCandidate(record) + selectionNovelty(record, chosen, span);
      if (value > bestValue || (value === bestValue && (best === null || record.takenAt < best.takenAt || (record.takenAt === best.takenAt && idSort(record.assetId, best.assetId) < 0)))) {
        best = record;
        bestValue = value;
      }
    }
    if (!best) break;
    remaining.delete(best);
    const key = duplicateKey(best);
    if (key) duplicateKeys.add(key);
    chosen.push(best);
  }
  chosen.sort((a, b) => a.takenAt - b.takenAt || idSort(a.assetId, b.assetId));
  return chosen.map(selectionRef).map((photo, index) => ({ ...photo, position: index + 1 }));
}

function placeSummary(records) {
  const counts = new Map();
  for (const record of records) {
    const label = normalizePlace(record.location?.label);
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const labels = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || idSort(a[0], b[0]))
    .map(([label]) => label)
    .slice(0, 3);
  return { place: labels[0] ?? null, places: labels };
}

// Immich exif.timeZone is an IANA name or an offset such as "UTC+9" / "+09:00".
function usableZone(value) {
  if (typeof value !== 'string') return null;
  let zone = value.trim();
  const offset = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(zone);
  if (offset) zone = `${offset[1]}${offset[2].padStart(2, '0')}:${offset[3] ?? '00'}`;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return zone; } catch { return null; }
}

// The photos' own capture zone wins; callers fall back to the configured / Tokyo zone.
function zoneOf(records) {
  for (const record of records) {
    const zone = usableZone(record.asset?.tz);
    if (zone) return zone;
  }
  return null;
}

function dateParts(timestamp, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(timestamp));
    const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
    if (values.year && values.month && values.day) return values;
  } catch {
    // Fall through to UTC, which is deterministic and contains no private data.
  }
  const date = new Date(timestamp);
  return { year: String(date.getUTCFullYear()), month: String(date.getUTCMonth() + 1), day: String(date.getUTCDate()) };
}

function formatDate(timestamp, timeZone) {
  const { year, month, day } = dateParts(timestamp, timeZone);
  return `${year}年${month}月${day}日`;
}

/** Generate one short sentence without names, file text, or evidence. */
export function titleForGroup(group, { timeZone = GROUP_DEFAULTS.titleTimeZone } = {}) {
  if (!object(group) || !group.startedAt) return '这段家庭回忆。';
  timeZone = group.timeZone ?? timeZone;
  const start = valueAt(group.startedAt) ?? Date.now();
  const date = formatDate(start, timeZone);
  const place = normalizePlace(group.place);
  const places = Array.isArray(group.places) ? group.places.map(normalizePlace).filter(Boolean).slice(0, 2) : [];
  const placeText = place ?? (places.length > 1 ? places.join('和') : places[0] ?? null);
  const kind = group.kind ?? (group.travel ? 'trip' : 'outing');
  const plural = (Array.isArray(group.participantIds) ? group.participantIds.length : 0) > 1 || (Array.isArray(group.uploaderIds) ? group.uploaderIds.length : 0) > 1;
  if (kind === 'meal' || kind === 'dining') {
    if (placeText) return plural ? `${date}，大家在${placeText}一起吃了顿饭。` : `${date}，在${placeText}吃了顿饭。`;
    return plural ? `${date}，大家一起吃了顿饭。` : `${date}，吃了顿饭。`;
  }
  if (kind === 'trip' || group.travel) {
    if (placeText) return plural ? `${date}，大家一起走过了${placeText}这段旅程。` : `${date}，走过了${placeText}这段旅程。`;
    return plural ? `${date}，大家一起走过了这段旅程。` : `${date}，走过了这段旅程。`;
  }
  if (placeText) return plural ? `${date}，大家在${placeText}度过了一段时光。` : `${date}，在${placeText}度过了一段时光。`;
  return plural ? `${date}，大家一起度过了一段时光。` : `${date}，度过了一段时光。`;
}

export function shortTitleForGroup(group, { timeZone = GROUP_DEFAULTS.titleTimeZone } = {}) {
  if (!object(group) || !group.startedAt) return '家庭回忆';
  timeZone = group.timeZone ?? timeZone;
  const start = valueAt(group.startedAt) ?? Date.now();
  const date = formatDate(start, timeZone);
  const place = normalizePlace(group.place) ?? (Array.isArray(group.places) ? normalizePlace(group.places[0]) : null);
  return place ? `${place} · ${date}` : `家庭回忆 · ${date}`;
}

function eventKind(records, startedAt, endedAt, travel) {
  if (travel && endedAt - startedAt >= 8 * HOUR) return 'trip';
  const mealHint = records.some((record) => {
    const category = String(record.location?.category ?? record.asset?.location?.category ?? record.asset?.category ?? '').toLocaleLowerCase();
    const eventType = String(record.asset?.eventType ?? '').toLocaleLowerCase();
    const taggedMeal = record.asset.tags?.some(tag => typeof tag === 'string' && /^(聚餐|家族の食事|family dinner|family lunch)$/i.test(tag));
    return taggedMeal || ['restaurant', 'dining', 'meal'].includes(category) || ['restaurant', 'dining', 'meal'].includes(eventType);
  });
  if (mealHint) return 'meal';
  const explicitTrip = records.some((record) => record.asset?.travel === true || String(record.asset?.eventType ?? '').toLocaleLowerCase() === 'trip');
  if (travel && explicitTrip) return 'trip';
  // A short interval at one place is not enough evidence to call something a
  // meal; keep the neutral outing label unless the source metadata says so.
  return 'outing';
}

function materializeEvent(event, options) {
  const records = sortRecords(event.records.filter((record) => record.filtered === null));
  if (records.length < options.minAssets) return null;
  const participants = participantIdsOf(records);
  const ownerIds = ownerIdsOf(records);
  if (event.travel !== true && ownerIds.length < 2 && participants.length < 2) return null;
  const first = records[0].takenAt;
  const endedAt = event.returnedAt ?? records.at(-1).takenAt;
  const { place, places } = placeSummary(records);
  const travel = event.travel === true;
  const kind = eventKind(records, first, endedAt, travel);
  // Member-list updates do not enter this identity. If the same asset is
  // delivered again with a wider ACL, the event ID remains stable.
  // A persistent source anchor makes late member-list updates stable without
  // hashing every asset in a large event. The first away photo is fixed on a
  // travel segment; generic events use their first sorted photo.
  const anchorId = event.anchorId ?? records[0].assetId;
  const anchorOwnerKey = event.anchorOwnerKey ?? records[0].ownerKey;
  const idSource = `${anchorOwnerKey}|${anchorId}`;
  const group = {
    id: `sora-group-${stableHash(idSource)}`,
    kind,
    startedAt: new Date(first).toISOString(),
    endedAt: new Date(kind === 'trip' ? endedAt : records.at(-1).takenAt).toISOString(),
    peopleCount: records.reduce((n, row) => Math.max(n, row.asset.people?.length ?? 0), participants.length),
    quality: records.reduce((best, row) => Math.max(best, scoreCandidate(row)), 0),
    photoCount: records.length,
    timeZone: zoneOf(records),
    place,
    uploaderIds: ownerIds,
    participantIds: participants,
    photos: selectPhotos(records, { limit: options.maxPhotos }),
  };
  if (group.photos.length < options.minAssets) return null;
  if (options.includeCopy === false) return group;
  return {
    ...group,
    title: shortTitleForGroup(group, { timeZone: options.titleTimeZone }),
    draft: titleForGroup(group, { timeZone: options.titleTimeZone }),
  };
}

function coarseCell(location) {
  if (!location || !finite(location.lat) || !finite(location.lng)) return null;
  return `${Math.floor((location.lat + 90) / 0.05)}:${Math.floor((location.lng + 180) / 0.05)}`;
}

function nearbyCells(cell) {
  if (!cell) return [];
  const [lat, lng] = cell.split(':').map(Number);
  const out = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) out.push(`${lat + dy}:${lng + dx}`);
  return out;
}

function genericIndexKeys(record, bucketMs, gapMs) {
  const from = Math.floor((record.takenAt - gapMs) / bucketMs);
  const to = Math.floor((record.takenAt + gapMs) / bucketMs);
  const keys = [];
  const cell = coarseCell(record.location);
  if (cell) {
    for (let bucket = from; bucket <= to; bucket++) for (const near of nearbyCells(cell)) keys.push(`${bucket}|${near}`);
  } else if (record.location?.label) {
    for (let bucket = from; bucket <= to; bucket++) keys.push(`${bucket}|label:${record.location.label.toLocaleLowerCase()}`);
  }
  return keys;
}

// A single `current` event loses A/B/A/B interleavings. This bounded spatial
// index lets each photo rejoin its own nearby event without scanning every
// open event.
function genericEvents(records, options) {
  const events = [];
  const index = new Map();
  const bucketMs = Math.max(HOUR, options.eventGapMs);
  for (const record of records) {
    if (!record.location) {
      events.push({ records: [record], travel: false, ownerKeys: new Set([record.ownerKey]), anchorId: record.assetId, lastAt: record.takenAt });
      continue;
    }
    const candidateIds = new Set();
    for (const key of genericIndexKeys(record, bucketMs, options.eventGapMs)) for (const eventId of index.get(key) ?? []) candidateIds.add(eventId);
    let match = null;
    for (const eventId of candidateIds) {
      const event = events[eventId];
      if (!event || record.takenAt - event.lastAt > options.eventGapMs || record.takenAt - event.records[0].takenAt > 2 * options.eventGapMs) continue;
      if (!locationCompatible(record, event.records, options.eventRadiusMeters)) continue;
      if (!match || event.lastAt > match.lastAt) match = event;
    }
    if (!match) {
      match = { id: events.length, records: [], travel: false, ownerKeys: new Set(), anchorId: record.assetId, lastAt: record.takenAt };
      events.push(match);
    }
    match.records.push(record);
    match.ownerKeys.add(record.ownerKey);
    match.lastAt = record.takenAt;
    const eventId = match.id;
    for (const key of genericIndexKeys(record, bucketMs, options.eventGapMs)) {
      const list = index.get(key) ?? new Set();
      list.add(eventId);
      index.set(key, list);
    }
  }
  return events;
}

function compactPending(pending) {
  return pending.map((item) => ({ id: item.id, reason: item.reason }));
}

/**
 * Group a bounded flat Immich batch. It does not perform network calls and
 * does not return raw evidence. `pending` is a compact local state projection
 * for an away-from-home segment that has not yet observed a trusted return.
 */
export function groupAssets(input, options = {}) {
  if (!Array.isArray(input)) throw new TypeError('asset wrappers must be an array');
  const opts = optionsOf(options);
  const dropped = { invalid: 0, filtered: 0, tooSmall: 0 };
  const byKey = new Map();
  for (let index = 0; index < input.length; index++) {
    const row = normalizeWrapper(input[index], index);
    if (row.invalid) {
      dropped.invalid++;
      continue;
    }
    const previous = byKey.get(row.key);
    if (!previous) byKey.set(row.key, row);
    else {
      // Duplicate delivery may carry a newer visibility set. Merge only the
      // account IDs; the asset content remains caller-owned and unread here.
      previous.memberIds = uniqIds([...previous.memberIds, ...row.memberIds]);
    }
  }
  const records = sortRecords([...byKey.values()]);
  for (const record of records) if (record.filtered !== null) dropped.filtered++;
  const homes = new Map();
  for (const home of residenceEntries(opts)) {
    const list = homes.get(home.ownerKey) ?? [];
    list.push(home);
    homes.set(home.ownerKey, list);
  }
  const eligible = records.filter(record => record.filtered === null);
  const inferredHomes = opts.full ? inferHomes(eligible, homes) : new Map();
  for (const [owner, home] of inferredHomes) homes.set(String(owner), [{ ...home, radiusMeters: home.radius }]);
  const segmented = ownerSegments(eligible, homes);
  const now = finite(opts.now) ? opts.now : valueAt(opts.now) ?? Date.now();
  const completed = segmented.completed.filter((segment) => segment.returnedAt + opts.finalizationDelayMs <= now);
  const pending = compactPending([
    ...segmented.pending,
    ...segmented.completed.filter((segment) => segment.returnedAt + opts.finalizationDelayMs > now).map((segment) => ({
      id: pendingId(segment), reason: 'settling_after_return',
    })),
  ]);
  const groups = [];
  for (const event of assembleEvents(eligible, completed, segmented.used, opts)) {
    const group = materializeEvent(event, opts);
    if (group) groups.push(group);
    else dropped.tooSmall++;
  }
  groups.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || idSort(a.id, b.id));
  return {
    inferredHomes,
    groups,
    pending,
    dropped,
    stats: {
      input: input.length,
      accepted: records.length,
      filtered: dropped.filtered,
      groups: groups.length,
      pending: pending.length,
    },
  };
}

