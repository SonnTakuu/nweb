import { documentReasons } from './photo-filter.mjs';

// Sora 的照片读取层。
//
// 只读 Immich 元数据，不取任何照片/视频字节。读取边界是当前 NWeb 数据库里的
// 一个家庭：每个启用且已绑定的成员用自己的 Immich viewer 扫描「本人上传」的
// IMAGE，不能因为伙伴时间线把别人的照片映射到当前账户。调用者只需要：
//
//   readSoraPhotos({ store, media, since, until, enabled })
//
// since / until 是毫秒时间戳；since === null 表示夜间全量，否则按拍摄时间做增量
// 窗口。每个上游分页前会调用 enabled()，因此管理员关闭任务后不会继续扫描下一个
// 页面或账户。返回的每行固定为 { ownerId, asset, memberIds }，没有原图、路径或密钥。

export const SORA_PAGE_SIZE = 1000;

export class SoraPhotoReadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SoraPhotoReadError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new SoraPhotoReadError(code, message); };

function finiteMillis(value, field) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) fail('bad_request', `${field} 不对`);
  return value;
}

function isoMillis(value, field) {
  const millis = finiteMillis(value, field);
  return millis === null ? null : new Date(millis).toISOString();
}

function positiveId(value) {
  const id = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function personId(value) {
  if (typeof value === 'string' && value) return value;
  if (!value || typeof value !== 'object') return null;
  return typeof value.id === 'string' && value.id ? value.id
    : typeof value.personId === 'string' && value.personId ? value.personId : null;
}

function peopleOf(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const people = [];
  for (const raw of value) {
    const id = personId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // 人物名字来自上游账户私有数据；归组只需要稳定的人物 id，显示名由后续
    // 参与者解析负责，不把人脸名字复制进工作队列。
    people.push({ id });
  }
  return people;
}

function homeOf(value) {
  if (!value || typeof value !== 'object') return null;
  const lat = numberOrNull(value.lat ?? value.latitude);
  const lng = numberOrNull(value.lng ?? value.longitude);
  const radius = numberOrNull(value.radius);
  if (lat === null || lng === null || radius === null || radius < 0 || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, radius, source: typeof value.source === 'string' ? value.source : null };
}

function distanceMeters(aLat, aLng, bLat, bLng) {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLng = (bLng - aLng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(Math.max(0, 1 - x)));
}

// 这里只给归组器过滤线索，不把图片内容交给 Sora。文件名和描述是 Immich 已有的
// 元数据；分类是保守的提示，不是安全策略。
function filterHints(asset, people, home, intel) {
  const reasons = documentReasons(asset, intel);
  const hasLocation = Number.isFinite(asset.lat) && Number.isFinite(asset.lng);
  const nearHome = home && hasLocation
    ? distanceMeters(home.lat, home.lng, asset.lat, asset.lng) <= home.radius
    : null;
  return {
    sensitive: reasons.length > 0,
    reasons,
    hasLocation,
    hasTime: typeof asset.takenAt === 'string' || typeof asset.localAt === 'string',
    peopleCount: people.length,
    nearHome,
    ...(intel?.utilityLike !== undefined ? { utilityLike: intel.utilityLike === true } : {}),
  };
}

function safeAsset(item, people, home, intel = null) {
  // 不把 Immich owner UUID、原始路径、目录名、checksum 或 normAsset 的空字段交给
  // 工作层。归组只需要这些稳定的时间、地点、人物 id 和优选线索。
  const asset = {
    id: item.id,
    kind: 'photo',
    name: typeof item.name === 'string' ? item.name : '',
    mime: typeof item.mime === 'string' ? item.mime : null,
    w: numberOrNull(item.w),
    h: numberOrNull(item.h),
    sharp: numberOrNull(intel?.sharp),
    takenAt: typeof item.takenAt === 'string' ? item.takenAt : null,
    localAt: typeof item.localAt === 'string' ? item.localAt : null,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
    lat: numberOrNull(item.lat),
    lng: numberOrNull(item.lng),
    place: item.place && typeof item.place === 'object' ? {
      city: typeof item.place.city === 'string' ? item.place.city : null,
      state: typeof item.place.state === 'string' ? item.place.state : null,
      country: typeof item.place.country === 'string' ? item.place.country : null,
      ...(typeof item.place.district === 'string' ? { district: item.place.district } : {}),
    } : null,
    tz: typeof item.tz === 'string' ? item.tz : null,
    description: typeof item.description === 'string' ? item.description : '',
    tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === 'string').slice(0, 50) : [],
    user: { fav: item.user?.fav === true },
    rating: Number.isInteger(item.rating) ? item.rating : null,
    stack: item.stack && typeof item.stack === 'object' ? {
      id: item.stack.id ?? null,
      count: item.stack.count ?? 0,
      ...(item.stack.primaryId ? { primaryId: item.stack.primaryId } : {}),
    } : null,
    people,
  };
  asset.sora = {
    time: asset.takenAt ?? asset.localAt ?? null,
    place: asset.place ?? (Number.isFinite(asset.lat) && Number.isFinite(asset.lng)
      ? { lat: asset.lat, lng: asset.lng } : null),
    personIds: people.map((person) => person.id),
    filter: filterHints(item, people, home, intel),
    home,
    ...(intel ? {
      intel: {
        utilityLike: intel.utilityLike === true,
        subtypes: Array.isArray(intel.subtypes) ? intel.subtypes.slice(0, 20) : [],
        labels: Array.isArray(intel.labels) ? intel.labels.slice(0, 5) : [],
      },
    } : {}),
  };
  return asset;
}

function loadHomes(store, userIds) {
  const homes = new Map();
  for (const [id, row] of store.photoIntel.getHomes(userIds)) {
    const home = homeOf(row);
    if (home) homes.set(id, home);
  }
  return homes;
}

function loadGraphFaces(store, accounts) {
  const out = new Map();
  for (const account of accounts) {
    const map = new Map();
    if (account.serverId && account.immichUserId) {
      for (const row of store.familySharing.graphMembers(account.serverId, account.immichUserId)) {
        const memberId = positiveId(row.userId);
        if (memberId && typeof row.personId === 'string') map.set(row.personId, memberId);
      }
    }
    out.set(account.userId, map);
  }
  return out;
}

function queryBody(since, until, cursor) {
  const takenAt = {};
  if (since !== null) takenAt.gte = since;
  if (until !== null) takenAt.lte = until;
  return {
    filter: {
      visibility: { eq: 'timeline' },
      type: { eq: 'IMAGE' },
      trashedAt: { eq: null },
      ...(Object.keys(takenAt).length ? { takenAt } : {}),
    },
    size: SORA_PAGE_SIZE,
    withExif: true,
    withPeople: true,
    orderBy: { field: 'fileCreatedAt', direction: 'desc' },
    ...(cursor ? { cursor } : {}),
  };
}

/**
 * Scan all active, bound accounts in one NWeb family.
 *
 * `since` and `until` are Unix milliseconds. Pass `since: null` for a full scan. The
 * returned `photos` rows are deliberately account-owned: an upstream row is accepted
 * only when its ownerId equals the Immich identity of the viewer that fetched it.
 */
export async function readSoraPhotos({ store, media, since = null, until = null, enabled = () => true } = {}) {
  if (!media?.immich?.viewer) fail('bad_reader', '照片媒体服务不可用');
  const sinceIso = isoMillis(since, 'since');
  const untilIso = isoMillis(until, 'until');
  if (sinceIso && untilIso && Date.parse(sinceIso) > Date.parse(untilIso)) fail('bad_request', 'since 不能晚于 until');

  const bindings = store.immichBindings.all().filter(row => row.status === 'ok' && store.users.isFamily(row.userId));
  const bindingView = new Map(bindings.map((binding) => [binding.userId, {
    serverId: binding.serverId ?? null,
    immichUserId: binding.immichUserId ?? null,
  }]));
  const accounts = [];
  let stopped = false;
  for (const binding of bindings.sort((a, b) => a.userId - b.userId)) {
    let viewer;
    try {
      viewer = media.immich.viewer(binding.userId);
    } catch {
      continue;
    }
    if (!viewer?.src?.metadataSearch || typeof viewer.me !== 'string' || !viewer.me) continue;
    // A binding row is the NWeb→Immich identity boundary. Never substitute another
    // member's key when the row and the live viewer disagree.
    if (binding.immichUserId && binding.immichUserId !== viewer.me) fail('owner_mismatch', '照片账户身份对不上');
    if (binding.serverId && viewer.serverId && binding.serverId !== viewer.serverId) fail('tenancy_mismatch', '照片账户不属于当前 Immich 家庭');
    accounts.push({ userId: binding.userId, immichUserId: viewer.me, serverId: viewer.serverId ?? binding.serverId ?? null, viewer });
  }

  if (!accounts.length) return { photos: [], bindings: bindingView, homes: new Map(), complete: !stopped, scannedAccounts: accounts.length };
  const homes = loadHomes(store, accounts.map((account) => account.userId));
  const publicHomes = new Map([...homes].map(([userId, home]) => [userId, {
    lat: home.lat,
    lng: home.lng,
    radius: home.radius,
  }]));
  const graphFaces = loadGraphFaces(store, accounts);
  const photos = [];
  const seenByAccount = new Map(accounts.map((account) => [account.userId, new Set()]));
  const states = accounts.map((account) => ({ account, cursor: null, done: false }));

  // One page per account per round: a large uploader cannot starve the other family
  // members. Cursors are local to this scan; they never cross the API boundary and
  // never carry seen sets or photo payloads.
  while (states.some((state) => !state.done) && !stopped) {
    for (const state of states) {
      if (state.done) continue;
      if (!enabled()) { stopped = true; break; }
      const { account } = state;
      const result = await media.immich.call(
        () => account.viewer.src.metadataSearch(account.viewer.cred, queryBody(sinceIso, untilIso, state.cursor)),
        { viewer: account.viewer, requiredPermissions: ['asset.read'] },
      );
      const items = result.items;
      const nextCursor = result.nextCursor;
      if (nextCursor !== null && nextCursor === state.cursor) fail('upstream_cursor_loop', 'Immich 的照片游标没有前进');
      state.cursor = nextCursor;
      state.done = nextCursor === null;
      const seen = seenByAccount.get(account.userId);
      const faceMap = graphFaces.get(account.userId) ?? new Map();
      const home = homes.get(account.userId) ?? null;
      const pageRows = [];
      for (const item of items) {
        // Do not trust an owner filter from the upstream. This strict comparison is the
        // protection against partners/foreign tenants being attributed to this account.
        if (item.kind !== 'photo' || item.ownerId !== account.immichUserId || item.trashed || item.offline || item.visibility !== 'timeline') continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const people = peopleOf(item.people);
        const memberSet = new Set();
        for (const person of people) {
          const memberId = faceMap.get(person.id);
          if (memberId) memberSet.add(memberId);
        }
        pageRows.push({
          ownerId: account.userId,
          item,
          people,
          home,
          memberIds: [...memberSet].sort((a, b) => a - b),
        });
      }
      const intelMap = store.photoIntel.getIntelForAssets(account.userId, pageRows.map(row => row.item.id));
      for (const row of pageRows) photos.push({
        ownerId: row.ownerId,
        asset: safeAsset(row.item, row.people, row.home, intelMap.get(row.item.id) ?? null),
        memberIds: row.memberIds,
      });
    }
  }

  return { photos, bindings: bindingView, homes: publicHomes, complete: !stopped, scannedAccounts: accounts.length };
}
