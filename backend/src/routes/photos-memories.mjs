// 回忆代理：本人卡只使用当前成员身份；家人补充照片只来自 store 已发布且对
// 当前成员可见的动态引用，并通过动态媒体 URL 取图。
import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { bucketRowFromAsset } from '../media/immich.mjs';

const bad = () => new MediaError(400, 'bad_request', '回忆参数不正确');
const missing = () => new MediaError(404, 'memory_not_found', '没有这个回忆');
const uuid = (x) => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (!Number.isFinite(Date.parse(value))) return false;
  return new Date(value).toISOString().slice(0, 10) === value;
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 64 || !date(value.slice(0, 10))) return false;
  const format = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  return format.test(value) && Number.isFinite(Date.parse(value));
}

function queryOf(c, allowed) {
  const params = new URL(c.req.url).searchParams;
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) throw bad();
  }
  return Object.fromEntries(params);
}
function paging(q, defaultLimit, maxLimit) {
  const integer = (value, fallback, max) => {
    if (value === undefined) return fallback;
    if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > max) throw bad();
    return Number(value);
  };
  return { page: integer(q.page, 1, 1000), limit: integer(q.limit, defaultLimit, maxLimit) };
}
function pageResult(page, limit, total) {
  const more = page * limit < total;
  return { page, limit, nextPage: more && page < 1000 ? page + 1 : null, partial: more && page === 1000 };
}

// 回忆是 Immich 生成的「本人卡」；家人的照片只从 store 按日期、来源和
// 当前 viewer 可见性查到的已发布动态引用补进来。动态引用本身就是授权入口，
// 不再用发帖人的 Immich 身份回查原图详情。
function memoryDate(memory) {
  if (memory.type !== 'on_this_day' || !Number.isInteger(memory.year)) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(memory.memoryAt ?? '');
  if (!match) return null;
  const day = new Date(Date.UTC(memory.year, Number(match[2]) - 1, Number(match[3])));
  if (day.toISOString().slice(5, 10) !== `${match[2]}-${match[3]}`) return null;
  return day.toISOString().slice(0, 10);
}

function postAsset(ref) {
  const width = Number.isFinite(ref.width) && ref.width > 0 ? ref.width : 1;
  const height = Number.isFinite(ref.height) && ref.height > 0 ? ref.height : 1;
  return {
    id: ref.itemId, ownerId: 'published-post', kind: 'photo', w: width, h: height,
    aspect: width / height, ratio: width / height, takenAt: ref.takenAt,
    localAt: ref.takenAt, visibility: 'timeline', trashed: false, locked: false,
    thumbhash: null, livePhotoVideoId: null, stack: null, durationSec: null,
    user: { fav: false, played: false }, place: null, lat: null, lng: null,
  };
}

async function materialize(deps, v, memory) {
  const date = memoryDate(memory);
  const refs = date && deps.store?.memos?.memoryMediaRefs
    ? deps.store.memos.memoryMediaRefs({ viewer: { userId: v.userId, isAdmin: false }, serverId: v.serverId, date })
    : [];
  const assets = await deps.media.immich.filterVisibleAssetsAsync(v, memory.assets);
  const seen = new Set(assets.map((asset) => asset.id));
  const postRefs = new Map();
  for (const ref of refs) {
    if (ref.authorId === v.userId || !ref.itemId || !ref.refId || seen.has(ref.itemId)) continue;
    seen.add(ref.itemId);
    assets.push(postAsset(ref));
    const revision = deps.media.photoEdit?.identities.find(v.serverId, ref.itemId)?.revision;
    postRefs.set(ref.itemId, { postId: ref.postId, refId: ref.refId, ...(Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}) });
  }
  return { ...memory, assets, postRefs };
}

async function memoryItems(v, memory, im, start = 0, limit = memory.assets.length) {
  const assets = memory.assets.slice(start, start + limit);
  const items = await im.gridItems(v, assets.map(bucketRowFromAsset));
  return items.map((item) => {
    const ref = memory.postRefs?.get(item.id);
    if (!ref) return item;
    const url = `/api/posts/${encodeURIComponent(ref.postId)}/media/${encodeURIComponent(ref.refId)}`;
    const version = ref.revision ? `&v=edit-r${ref.revision}` : '';
    const previewVersion = ref.revision ? `?v=edit-r${ref.revision}` : '';
    // 动态引用是这类照片的授权入口；不要把 /api/photos/:id 的当前成员
    // 直链塞回卡片，否则「只共享动态」会再次绕开动态 ACL。
    return { ...item, thumb: `${url}?thumbnail=true${version}`, preview: `${url}${previewVersion}` };
  });
}

export function photosMemoryRoutes(deps) {
  const r = new Hono();
  const im = deps.media.immich;
  r.use('*', mediaAuth(deps).login);
  const handle = (fn) => async (c) => {
    try {
      if (!im.active()) throw im.ERR.featureUnavailable();
      return await fn(c, im.viewer(c.get('userId')));
    } catch (e) {
      if (e instanceof MediaError) return apiError(c, e.status, e.code, e.message, e.headers, e.extra);
      if (e instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw e;
    }
  };
  const call = (v, fn) => im.call(fn, { viewer: v });
  const singleCall = (v, fn) => call(v, async () => {
    try { return await fn(); }
    catch (e) {
      if (e instanceof SourceError && ['bad_request', 'not_found'].includes(e.kind)) throw missing();
      throw e;
    }
  });
  const own = (v, memory) => {
    if (memory.ownerId !== v.me) throw missing();
    return memory;
  };
  // 跟随手机相册（开关打开时）：编辑过的照片只留一张；本人待确认删除的照片不进回忆（docs/34 §9.1）。
  const phone = deps.media.phoneSync;
  const trim = (v, memory) => {
    let pending = new Set();
    try { pending = phone.pendingIds(v.userId); } catch { /* 不是跟随手机相册的用户 */ }
    return { ...memory, assets: im.visibleOnly(v, memory.assets.filter((a) => !pending.has(a.id))) };
  };
  async function get(v, id) {
    if (!uuid(id)) throw missing();
    const rows = await singleCall(v, () => v.src.searchMemories(v.cred, { id, page: 1, size: 1 }));
    if (!rows.length || rows[0].id.toLowerCase() !== id.toLowerCase() || !rows[0].assets.length) throw missing();
    const memory = await materialize(deps, v, phone ? trim(v, rows[0]) : rows[0]);
    if (!memory.assets.length) throw missing();
    return own(v, memory);
  }
  async function card(v, memory) {
    own(v, memory);
    const { ownerId, assets, postRefs, ...fields } = memory;
    return { ...fields, count: assets.length, covers: await memoryItems(v, memory, im, 0, 3) };
  }

  r.get('/', handle(async (c, v) => {
    const q = queryOf(c, ['for', 'type', 'isSaved', 'page', 'limit']);
    const { page, limit } = paging(q, 20, 100);
    const filter = {};
    if (q.for !== undefined) {
      if (!date(q.for)) throw bad();
      filter.for = q.for;
    }
    if (q.type !== undefined) {
      if (!['on_this_day', 'birthday'].includes(q.type)) throw bad();
      filter.type = q.type;
    }
    if (q.isSaved !== undefined) {
      if (!['true', 'false'].includes(q.isSaved)) throw bad();
      filter.isSaved = q.isSaved === 'true';
    }
    let [rows, total] = await Promise.all([
      call(v, () => v.src.searchMemories(v.cred, { ...filter, page, size: limit })),
      call(v, () => v.src.memoryStatistics(v.cred, filter)),
    ]);
    rows = await Promise.all(rows.map((memory) => materialize(deps, v, phone ? trim(v, memory) : memory)));
    rows = rows.filter((memory) => memory.assets.length);
    const items = [];
    // 一页最多100条；每批最多四条封面并行，保持上游顺序。
    for (let offset = 0; offset < rows.length; offset += 4) {
      items.push(...await Promise.all(rows.slice(offset, offset + 4).map((memory) => card(v, memory))));
    }
    return c.json({ items, ...pageResult(page, limit, total) });
  }));
  r.get('/:id/items', handle(async (c, v) => {
    const q = queryOf(c, ['page', 'limit']);
    const { page, limit } = paging(q, 100, 250);
    const memory = await get(v, c.req.param('id'));
    const offset = (page - 1) * limit;
    const items = await memoryItems(v, memory, im, offset, limit);
    return c.json({ items, ...pageResult(page, limit, memory.assets.length) });
  }));
  r.get('/:id', handle(async (c, v) => {
    queryOf(c, []);
    return c.json(await card(v, await get(v, c.req.param('id'))));
  }));
  r.patch('/:id', handle(async (c, v) => {
    queryOf(c, []);
    const b = await c.req.json().catch(() => null);
    if (!object(b) || !Object.keys(b).length || Object.keys(b).some((key) => !['seenAt', 'isSaved'].includes(key))) throw bad();
    if (b.seenAt !== undefined && !timestamp(b.seenAt)) throw bad();
    if (b.isSaved !== undefined && typeof b.isSaved !== 'boolean') throw bad();
    const id = c.req.param('id');
    await get(v, id);
    await singleCall(v, () => v.src.updateMemory(v.cred, id, b));
    // PUT的assets不做隐藏人物过滤，必须重新从带隐私过滤的列表投影封面。
    return c.json(await card(v, await get(v, id)));
  }));
  r.delete('/:id', handle(async (c, v) => {
    queryOf(c, []);
    const id = c.req.param('id');
    await get(v, id);
    await singleCall(v, () => v.src.deleteMemory(v.cred, id));
    return c.json({ id, deleted: true });
  }));
  // 保证整组保留在这里，不落进后面的普通照片 /:id 路由。
  r.all('*', handle(async (c) => apiError(c, 404, 'not_found', '没有这个接口')));
  return r;
}
