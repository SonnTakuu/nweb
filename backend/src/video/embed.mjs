// 「;」搜索、动态里的视频卡、按引用附的图库媒体（0.6.11，10-视频与嵌入-接口契约.md §6、§7、追加 B）。
//
// 动态里的视频卡由服务账号代取，不发带时效的签名地址；但已登录读者仍要有自己的 Emby 库权限。
// 每个请求都判三件事：① 动态对请求者可见（路由层）；② 这个条目确实在这条动态现在的正文里；
// ③ 动态作者和当前登录读者都能看到这个条目，且它在管理员开通的库里——所以作者不能嵌入自己看不到的内容，
//    读者也不能借动态绕过自己的 Emby 库限制。匿名公开动态仍按既有公开入口由服务账号代取。
// 任何一条不满足都是 404，不区分原因。

import { AppError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { createPlayback } from '../media/playback.mjs';
import { mediaInfo, qualitiesFor } from '../media/http.mjs';
import { parseCards, parseEmbedQuery, sourceTitle, fmtTime, watchUrl, mdLink, ITEM_ID } from './links.mjs';

const PLAYABLE = ['movie', 'episode', 'video'];
const MAX_CARDS = 10;
const EPISODES_PER_SERIES = 3;
// 列表里的不可用卡只在“作者仍有权、当前 viewer 无权”时给网页 reason=permission；
// 没有 reason 就是条目已失效 / 下架 / 不可读。流、图片和字幕接口仍统一返回 404，不把原因放进错误响应。
const gone = (reason = 'not_found') => {
  const error = new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
  Object.defineProperty(error, 'embedReason', { value: reason, enumerable: false });
  return error;
};

export function createEmbeds({ store, config, media, video, log = () => {} }) {
  const playback = createPlayback({ media, log });

  // 代取用的身份：服务账号，缓存键和别的访问者分开。没连 Emby / 服务令牌坏了 → 当作不可用。
  function serviceViewer() {
    try { return { ...media.publicViewer(), key: 'embed', public: false }; } catch { throw gone(); }
  }
  function authorViewer(userId) {
    try { return media.viewer(userId); } catch { throw gone(); }
  }
  // 作者现在看得到的、允许拿来嵌 / 引用的库。
  async function authorLibraries(av, { photos = false } = {}) {
    const ids = await video.allowedLibraryIds(av);
    if (photos) { const p = await media.photoLibrary(av); if (p && !ids.includes(p.id)) ids.push(p.id); }
    return ids;
  }
  async function authorCanSee(authorId, itemId, opts) {
    const av = authorViewer(authorId);
    return canSee(av, itemId, opts);
  }
  async function canSee(v, itemId, opts) {
    try { return Boolean(await media.libraryOf(v, itemId, await authorLibraries(v, opts))); } catch (e) { if (e instanceof MediaError) return false; throw e; }
  }

  // 已登录读者的权限要按他自己的 Emby 绑定检查；返回同一个 reader，实际取流也用它，
  // 避免权限刚撤销时服务账号仍凭自己的身份放行。匿名公开入口保持服务账号契约。
  async function viewerAccess(viewer, itemId) {
    if (!viewer?.userId) return { v: null, allowed: true };
    let v;
    try { v = media.viewer(viewer.userId); } catch (e) {
      if (e instanceof MediaError) return { v: null, allowed: false };
      throw e;
    }
    return { v, allowed: await canSee(v, itemId) };
  }

  // ---- 视频卡 ----
  // row：动态（或评论）在库里的一行。通过返回 { v（代取身份）, card }，否则抛 404。
  async function cardAccess(row, itemId, viewer = null) {
    if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw gone();
    const card = parseCards(row.content).slice(0, MAX_CARDS).find((c) => c.itemId === itemId);
    if (!card) throw gone();
    const current = await viewerAccess(viewer, itemId);
    if (viewer?.userId && viewer.userId === row.creator_id) {
      // 作者和读者是同一身份时只做一次 libraryOf 检查。
      if (!current.allowed) throw gone();
      return { v: current.v, card };
    }
    if (!(await authorCanSee(row.creator_id, itemId))) throw gone();
    if (viewer?.userId && !current.allowed) throw gone('permission');
    return { v: current.v ?? serviceViewer(), card };
  }

  const img = (prefix, id, type, tag) => `${prefix}/${id}/image/${type}${tag ? `?v=${tag}` : ''}`;
  function thumbOf(prefix, it) {
    if (it.images.primary && it.kind !== 'movie') return img(prefix, it.id, 'Primary', it.images.primary);
    if (it.images.thumb) return img(prefix, it.id, 'Thumb', it.images.thumb);
    if (it.images.backdrops[0]) return img(prefix, it.id, 'Backdrop', it.images.backdrops[0]);
    return it.images.primary ? img(prefix, it.id, 'Primary', it.images.primary) : null;
  }

  // 这条动态里所有的视频卡。base：/api/posts/<id> 或 /api/public/posts/<id>
  async function cardsOf(row, base, viewer = null) {
    const out = [];
    for (const c of parseCards(row.content).slice(0, MAX_CARDS)) {
      const pageUrl = watchUrl(config.slugs, c.itemId);
      const off = { itemId: c.itemId, startSec: c.startSec, available: false, pageUrl };
      try {
        const { v } = await cardAccess(row, c.itemId, viewer);
        const it = await playback.detail(v, c.itemId);
        if (!PLAYABLE.includes(it.kind)) { out.push(off); continue; }
        const info = mediaInfo(it);
        const prefix = `${base}/embeds`;
        out.push({
          itemId: it.id, startSec: c.startSec, available: true, kind: it.kind, title: c.text || sourceTitle(it), year: it.year,
          durationSec: it.durationSec, w: info.w ?? it.w, h: info.h ?? it.h,
          thumb: thumbOf(prefix, it), poster: it.kind === 'movie' && it.images.primary ? img(prefix, it.id, 'Primary', it.images.primary) : null,
          playback: playback.playbackUrls(`${prefix}/${it.id}`, it), qualities: qualitiesFor(info.h),
          subtitles: info.subtitles.map((s) => ({ ...s, url: `${prefix}/${it.id}/subtitles/${s.index}` })),
          pageUrl,
        });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        out.push(e.embedReason === 'permission' ? { ...off, reason: 'permission' } : off);
      }
    }
    return out;
  }

  // ---- 「;」搜索 ----
  async function search(v, { q, limit }) {
    const query = parseEmbedQuery(q);
    if (!query.text) return { query, items: [] };
    const libIds = await video.allowedLibraryIds(v);
    const found = (await Promise.all(libIds.map(async (libId) => {
      const r = await media.call(() => v.src.listItems(v.cred, { parentId: libId, recursive: true, kinds: ['movie', 'series', 'episode', 'video'], searchTerm: query.text, sort: 'name', order: 'asc', limit: 30 }), { viewer: v });
      media.remember(v, r.items, libId);
      return r.items.map((it) => ({ it, libId }));
    }))).flat();
    const items = [];
    const seen = new Set();
    const add = (it) => { if (PLAYABLE.includes(it.kind) && !seen.has(it.id)) { seen.add(it.id); items.push(it); } };
    const wantEp = query.season !== null && query.episode !== null;
    for (const { it, libId } of found) {
      if (items.length >= limit * 3) break;
      if (it.kind === 'series') {
        const eps = await media.call(() => v.src.episodes(v.cred, it.id, {}), { viewer: v });
        media.remember(v, eps, libId);
        const picked = wantEp ? eps.filter((e) => e.series?.season === query.season && e.series?.episode === query.episode)
          : [...eps].sort((a, b) => (a.series?.season ?? 0) - (b.series?.season ?? 0) || (a.series?.episode ?? 0) - (b.series?.episode ?? 0)).slice(0, EPISODES_PER_SERIES);
        picked.forEach(add);
      } else if (it.kind === 'episode') {
        if (!wantEp || (it.series?.season === query.season && it.series?.episode === query.episode)) add(it);
      } else if (!wantEp) add(it);
    }
    const prefix = '/api/videos/item';
    return {
      query,
      items: items.slice(0, limit).map((it) => {
        const title = sourceTitle(it);
        const startSec = query.startSec !== null && (it.durationSec === null || query.startSec <= it.durationSec) ? query.startSec : 0;
        const text = startSec > 0 ? `${title} - ${fmtTime(startSec)}` : title;
        const url = watchUrl(config.slugs, it.id, { t: startSec, card: true });
        return {
          id: it.id, kind: it.kind, title, subtitle: it.kind === 'episode' ? it.name : null, year: it.year,
          seriesName: it.series?.name ?? null, season: it.series?.season ?? null, episode: it.series?.episode ?? null,
          durationSec: it.durationSec, startSec,
          thumb: thumbOf(prefix, it), poster: it.kind === 'movie' && it.images.primary ? img(prefix, it.id, 'Primary', it.images.primary) : null,
          link: { text, url, markdown: mdLink(text, url) },
        };
      }),
    };
  }

  // ---- 按引用附的图库媒体 ----
  // 0.6.12 合并：provider 有 emby、immich 两种（docs/19-后端合并-0.6.12.md）。emby 的规则照 0.6.11 不变；
  // immich 的引用转给 media.photoRefs（media/photo-refs.mjs，15-Immich接入-BI1交付说明.md §5）：发布前校验、按发帖人的绑定取图、保护名单。
  const isImmich = (r) => r?.provider === 'immich';
  // 引用里没写 provider 的照片算哪个来源：照片来源是 Immich（且已设置好）时是 immich，否则 emby。
  const defaultPhotoProvider = () => (media.photoRefs?.current()?.provider === 'immich' ? 'immich' : 'emby');
  // 发 / 改动态时：发的人自己要看得到每个条目，类型要对得上。返回补好宽高和拍摄时间的引用（交给 store），顺序和请求一致。
  async function checkLibraryRefs(userId, refs) {
    const notFound = () => new AppError(400, 'library_item_not_found', '图库里找不到这个条目，或者你看不到它');
    const out = new Array(refs.length);
    for (const [i, r] of refs.entries()) {
      if (!r.pending) continue;
      const a = store.attachments.get(r.previewAttachmentId);
      if (!a || a.creator_id !== userId || a.memo_id !== null || a.type !== 'image/jpeg') throw notFound();
      const bound = store.photoIntel.getAsset({ userId, ...r.pending });
      if (bound?.serverId && bound.assetId) {
        try {
          const [resolved] = await media.photoRefs.resolveReferences(userId, [{ id: bound.assetId }]);
          if (resolved.serverId !== bound.serverId || resolved.type !== 'photo') { out[i] = r; continue; }
          out[i] = { provider: resolved.provider, serverId: resolved.serverId, bindingUserId: resolved.bindingUserId, addedBy: userId,
            id: resolved.id, type: 'photo', width: resolved.width, height: resolved.height };
        } catch (e) {
          if (!(e instanceof AppError) || e.code !== 'bad_reference') throw e;
          out[i] = r;
        }
      } else out[i] = r;
    }
    const embyIdx = refs.map((r, i) => (isImmich(r) || r.pending ? -1 : i)).filter((i) => i >= 0);
    const immichIdx = refs.map((r, i) => (isImmich(r) ? i : -1)).filter((i) => i >= 0);
    if (embyIdx.length) {
      let av;
      try { av = media.viewer(userId); } catch { throw notFound(); }
      const libIds = await authorLibraries(av, { photos: true });
      for (const i of embyIdx) {
        const r = refs[i];
        const libId = await media.libraryOf(av, r.id, libIds);
        if (!libId) throw notFound();
        const it = await media.call(() => av.src.getItem(av.cred, r.id, { detail: false }), { viewer: av });
        const kind = it?.kind === 'photo' ? 'photo' : PLAYABLE.includes(it?.kind) ? 'video' : null;
        if (!kind || kind !== r.type) throw notFound();
        const taken = r.takenAt !== undefined ? r.takenAt : (it.takenAt ? Date.parse(it.takenAt) : null);
        out[i] = { addedBy: userId, provider: r.provider, id: r.id, type: r.type, width: it.w, height: it.h, lat: r.lat ?? null, lng: r.lng ?? null, takenAt: Number.isFinite(taken) ? taken : null };
      }
    }
    if (immichIdx.length) {
      // 发帖人自己看得到（含伙伴共享来的）、没上锁、不在回收站（13 §4.1）。没绑定 / 照片来源不是 Immich / 不满足 → 同一个 400，不区分原因。
      // 错误码用 0.6.11 契约的 library_item_not_found（前端发动态照 10 号文档做），不用 13 里的 bad_reference。
      const im = media.immich;
      if (!im || !media.photoRefs) throw notFound();
      try { im.viewer(userId); } catch { throw notFound(); }
      let resolved;
      try { resolved = await media.photoRefs.resolveReferences(userId, immichIdx.map((i) => ({ provider: 'immich', id: refs[i].id, type: refs[i].type }))); } catch (e) {
        if (e instanceof AppError && e.code === 'bad_reference') throw notFound();
        throw e;
      }
      immichIdx.forEach((i, k) => {
        const r = refs[i]; const it = resolved[k];
        if (it.type !== r.type) throw notFound();
        // 位置只用发的人这次交上来的（和 emby 一样，不把 Immich 里的 GPS 自动带进动态）；拍摄时间没交就用 Immich 的。
        const taken = r.takenAt !== undefined ? r.takenAt : (it.takenAt ? Date.parse(it.takenAt) : null);
        out[i] = { provider: 'immich', serverId: it.serverId, bindingUserId: it.bindingUserId, addedBy: userId, id: it.id, type: it.type, width: it.width ?? null, height: it.height ?? null,
          lat: r.lat ?? null, lng: r.lng ?? null, takenAt: Number.isFinite(taken) ? taken : null };
      });
    }
    return out;
  }
  // 取图时：这条引用属于这条动态，且作者现在仍看得到原件。
  // emby → { v（服务账号）, ref }；immich → { ref, immich:true }，取图交给 fetchRef（用发帖人的绑定，引用钉的服务器要和现在的一致）。
  async function refAccess(row, refId) {
    const ref = typeof refId === 'string' && /^r_[0-9a-f]{24}$/.test(refId) ? store.mediaRefs.get(refId) : null;
    if (!ref || ref.memo_id !== row.id) throw gone();
    if (ref.provider === 'pending') {
      // 待定小图属于添加这张照片的人（作者或共编的家人），按他的身份取小图。
      const ownerId = ref.added_by ?? row.creator_id;
      const pending = store.photoPending.get(ref.id);
      if (!pending || pending.user_id !== ownerId) throw gone();
      return { ref, pending, ownerId };
    }
    if (ref.provider === 'immich') {
      if (!media.photoRefs) throw gone();
      return { ref, immich: true, authorId: row.creator_id };
    }
    if (ref.provider !== 'emby') throw gone();
    if (!(await authorCanSee(ref.added_by ?? row.creator_id, ref.item_id, { photos: true }))) throw gone();
    return { v: serviceViewer(), ref };
  }
  // immich 的引用取图：size 'thumb' | 'preview'（最大给到预览图）；视频给转好的播放文件（Range 透传）。不满足 → 404 media_not_found。
  function fetchRef(access, { size = 'preview' } = {}, req) {
    const { ref, authorId } = access;
    const pinned = { addedBy: ref.added_by ?? authorId, bindingUserId: ref.binding_user_id, provider: 'immich', serverId: ref.server_id ?? undefined, id: ref.item_id, type: ref.type };
    return media.photoRefs.fetchForPost(authorId, pinned, { size, stream: ref.type === 'video' }, req);
  }

  // 提供方钩子「这个条目被动态用了」：发布（发出 / 改动态时新带上引用）那一刻调，草稿和取消不调；之后删动态也不撤销。
  // emby：记一条 NWEB 侧的记号（nweb_media_used），刷图的随机模式不再抽它、删除 / 清理它会被拒绝。
  // immich：转给 media.photoRefs.assetsUsedInPost（评分写成 5、进保护名单、记「仍被引用」）。
  // removed：改动态时这次去掉的旧引用（只对 immich 有意义：撤掉「仍被引用」，评分和名单不撤；emby 的记号只增不减）。
  // 不向调用方抛错（photoRefs 自己吞错）；immich 那半边要问 Immich，返回 promise，调用方 await 它，响应前名单已经记好。
  async function assetsUsedInPost(refs, { memoUid, userId, removed = [] }) {
    for (const r of refs) {
      if (!r.pending) continue;
      const bound = store.photoIntel.getAsset({ userId, ...r.pending });
      if (bound?.serverId && bound.assetId && media.photoRefs) {
        try {
          const [resolved] = await media.photoRefs.resolveReferences(userId, [{ id: bound.assetId }]);
          if (resolved.serverId === bound.serverId && resolved.type === 'photo') {
            await store.photoPending.bindAsset({ userId, ...r.pending, assetId: bound.assetId, serverId: bound.serverId, bindingUserId: resolved.bindingUserId });
          }
        } catch (e) {
          if (!(e instanceof AppError) || e.code !== 'bad_reference') throw e;
        }
      }
    }
    const byProvider = new Map();
    for (const r of refs) { if (isImmich(r) || r.pending) continue; if (!byProvider.has(r.provider)) byProvider.set(r.provider, []); byProvider.get(r.provider).push(r.id); }
    for (const [provider, ids] of byProvider) store.mediaRefs.markUsed(provider, ids, { memoUid, userId });
    if (!media.photoRefs) return;
    const dropped = removed.filter(isImmich);
    if (dropped.length) await media.photoRefs.onPostReferences(memoUid, userId, { removed: dropped });
    const immichRefs = refs.filter(isImmich);
    if (immichRefs.length) await media.photoRefs.assetsUsedInPost(immichRefs, { memoUid, userId });
    store.photoProtect.syncPostRefs(memoUid);
  }
  // 动态删了：immich 的「仍被引用」去掉（评分和保护名单不撤）；emby 的记号照旧只增不减。
  function postDeleted(memoUid) {
    media.photoRefs?.onPostDeleted(memoUid);
  }
  // 删除 / 清理图库条目前调：被动态用过就拒绝（409 used_in_post）。immich 的只看「现在仍被动态引用着」的（media.photoRefs）。
  function assertNotUsed(itemId, provider = 'emby', { force = false } = {}) {
    if (provider === 'immich') { media.photoRefs?.assertNotUsed(itemId, 'immich', { force }); return; }
    if (store.mediaRefs.isUsed(provider, itemId)) throw new AppError(409, 'used_in_post', '这个条目被动态用过，不能删除或清理');
  }

  return { playback, cardAccess, cardsOf, search, checkLibraryRefs, refAccess, fetchRef, assetsUsedInPost, postDeleted, assertNotUsed, defaultPhotoProvider };
}
