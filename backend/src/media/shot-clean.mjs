// 截图/录屏清理候选（I-008）。只认两种证据，认不准的一律不列入：
//   1. 手机备份时带来的标记（PhotoKit 的 photoScreenshot / videoScreenRecording，nweb_shot_flag）；
//   2. 系统自己起的文件名（macOS/Windows/Android 的 Screenshot…、Screen Recording…、截屏、屏幕录制…）。
// 不用「PNG 且没有相机信息」这类猜测：Immich 3.4.1 没有截图字段，它的「截图」搜索是 CLIP 语义搜索。
// 只放进回收站（可恢复），不做永久删除；不自动清理，必须成员点按钮。

const DAY = 24 * 60 * 60 * 1000;
export const SHOT_MIN_AGE_MS = 3 * DAY;
export const SHOT_BATCH_MAX = 200;
const NAME_PATTERNS = ['screenshot', 'screen shot', 'screen recording', 'screen_recording', 'screenrecorder', 'screen-recording', '截屏', '截图', '屏幕录制', '屏幕录像', 'スクリーンショット', '画面収録'];
const NAME_RE = /screen[ _-]?shot|screen[ _-]?record|截屏|截图|屏幕录[制像]|スクリーンショット|画面収録/i;
const like = (s) => ({ like: `%${s.replace(/[\\%_]/g, '\\$&')}%` });

export function createShotClean({ im, store, now = Date.now }) {
  const sc = store.shotClean;
  const server = (v) => v.serverId;

  // 一张是不是「该清理的截图/录屏」的最终判断，列入和一键清理都走这里。
  function eligible(v, it, flags, minAgeMs = SHOT_MIN_AGE_MS) {
    if (!it || it.ownerId !== v.me || it.trashed || it.locked || it.visibility !== 'timeline') return null;
    if (!['photo', 'video'].includes(it.kind) || it.user?.fav || it.rating === 5 || it.livePhotoVideoId) return null;
    const at = Date.parse(it.takenAt ?? '');
    if (!Number.isFinite(at) || now() - at < minAgeMs) return null;
    const kind = flags.get(it.id) ?? (NAME_RE.test(it.name ?? '') ? (it.kind === 'video' ? 'recording' : 'screenshot') : null);
    return kind;
  }

  async function lookup(v, ids, extra = {}) {
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const res = await im.call(() => v.src.metadataSearch(v.cred, {
        filter: { or: batch.map((id) => ({ id: { eq: id } })), visibility: { eq: 'timeline' }, trashedAt: { eq: null }, ...extra }, size: batch.length, withExif: true,
      }), { viewer: v });
      out.push(...res.items);
    }
    return out;
  }

  // 相册 / 动态 / 分享：一并排除。分享链接读不出来就不出卡（宁可不列，不能把分享过的清掉）。
  async function excluded(v, ids) {
    const used = new Set([
      ...store.photoProtect.referencedBy('immich', server(v), ids).keys(),
      ...store.mediaRefs.referencedAmong('immich', server(v), ids),
      ...store.mediaRefs.usedAmong('immich', ids),
    ]);
    const links = await im.call(() => v.src.listSharedLinks(v.cred), { viewer: v, requiredPermissions: ['sharedLink.read'] });
    for (const link of links) for (const a of Array.isArray(link.assets) ? link.assets : []) if (typeof a?.id === 'string') used.add(a.id);
    const inAlbum = new Set();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const res = await im.call(() => v.src.metadataSearch(v.cred, {
        filter: { or: batch.map((id) => ({ id: { eq: id } })), hasAlbums: { eq: true } }, size: batch.length,
      }), { viewer: v });
      for (const it of res.items) inAlbum.add(it.id);
    }
    return { used, inAlbum, links };
  }

  // 找一批：满 3 天、没收藏、不在相册、没在动态用过、没分享过、没出现在以前的批次里。
  async function scan(v) {
    const cutoff = new Date(now() - SHOT_MIN_AGE_MS).toISOString();
    const flags = new Map();
    const found = new Map();
    const base = { visibility: { eq: 'timeline' }, trashedAt: { eq: null }, isFavorite: { eq: false }, hasAlbums: { eq: false }, takenAt: { lte: cutoff } };
    for (const p of NAME_PATTERNS) {
      const res = await im.call(() => v.src.metadataSearch(v.cred, {
        filter: { ...base, originalFileName: like(p) }, size: 250, withExif: true, orderBy: { field: 'fileCreatedAt', direction: 'asc' },
      }), { viewer: v });
      for (const it of res.items) found.set(it.id, it);
    }
    const marked = sc.flagged(v.userId, server(v), 400).map((r) => r.id);
    for (const [id, kind] of sc.kindOf(server(v), marked)) flags.set(id, kind);
    for (const it of await lookup(v, marked.filter((id) => !found.has(id)), { isFavorite: { eq: false }, hasAlbums: { eq: false } })) found.set(it.id, it);
    const ids = [...found.keys()];
    const seen = sc.seenAmong(v.userId, server(v), ids);
    const pool = ids.filter((id) => !seen.has(id));
    if (!pool.length) return [];
    const ex = await excluded(v, pool);
    const picked = [];
    for (const id of pool) {
      const it = found.get(id);
      if (ex.used.has(id) || ex.inAlbum.has(id)) continue;
      const kind = eligible(v, it, flags);
      if (kind) picked.push({ id, kind, at: Date.parse(it.takenAt) });
    }
    picked.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    return picked.slice(0, SHOT_BATCH_MAX);
  }

  // 批次里现在仍然符合条件的条目（收藏、进相册、被动态用过、已进回收站的都会掉出来）。
  async function stillEligible(v, batch) {
    const items = await lookup(v, batch.ids);
    const flags = sc.kindOf(server(v), batch.ids);
    const ex = await excluded(v, items.map((it) => it.id));
    const out = [];
    for (const it of items) {
      if (ex.used.has(it.id) || ex.inAlbum.has(it.id)) continue;
      const kind = eligible(v, it, flags);
      if (kind) out.push({ it, kind });
    }
    return out;
  }
  const present = (batch, rows) => ({
    id: batch.id,
    count: rows.length,
    screenshots: rows.filter((r) => r.kind === 'screenshot').length,
    recordings: rows.filter((r) => r.kind === 'recording').length,
    thumbs: rows.slice(0, 4).map((r) => `/api/photos/${r.it.id}/image?size=thumb`),
  });

  // 首页取卡：已有未处理的批次先复核；没有就扫一次。没有候选 → null。
  async function current(userId) {
    const v = im.viewer(userId);
    if (!im.features().trash) return null;
    let batch = sc.active(userId, server(v));
    if (batch) {
      const rows = await stillEligible(v, batch);
      if (rows.length) return present(batch, rows);
      sc.finish(userId, batch.id, 'stale');
    }
    const picked = await scan(v);
    if (!picked.length) return null;
    batch = sc.get(userId, sc.create(userId, server(v), picked.map((p) => p.id)));
    return present(batch, await stillEligible(v, batch));
  }

  async function trash(userId, id) {
    const v = im.viewer(userId);
    const batch = sc.get(userId, id);
    if (!batch || batch.state !== 'active') return null;
    const rows = await stillEligible(v, batch);
    const result = rows.length ? await im.trash(v, rows.map((r) => r.it.id)) : { trashed: [], skipped: [] };
    sc.finish(userId, id, 'trashed');
    return { trashed: result.trashed.length, skipped: batch.ids.length - result.trashed.length };
  }
  function dismiss(userId, id) {
    const batch = sc.get(userId, id);
    if (!batch || batch.state !== 'active') return false;
    sc.finish(userId, id, 'dismissed');
    return true;
  }
  return { current, trash, dismiss };
}
