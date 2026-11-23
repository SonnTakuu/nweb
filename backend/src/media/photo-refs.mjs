// 「照片被动态用了」的提供方钩子与保护名单（13-Immich接入-架构与接口约定.md §4.2；10-视频与嵌入-接口契约.md 追加 C 说的「提供方钩子」）。
// 动态那一侧（引用怎么存、怎么取）不在这里——那是动态存储的事（0.6.11 视频线 / BI4）。它在发布 / 编辑 / 删除成功后调：
//   media.photoRefs.onPostReferences(postId, authorId, { added:[ref], removed:[ref] })
//   media.photoRefs.onPostDeleted(postId)
// 删除 / 清理照片之前调：
//   media.photoRefs.assertDeletable(provider, serverId, ids, { force })   仍被动态引用 → 409 used_in_post（error.posts:[{id}]）
// 错误码与 0.6.11 已发布的契约一致（10-视频与嵌入-接口契约.md 追加 C：409 used_in_post）；13 §4.2 原写的 referenced_by_post 不再用。
//
// 和 app-071（0.6.11 视频线）对接：它在发布时调 embed.assetsUsedInPost(refs, { memoUid, userId })、删除前调 embed.assertNotUsed(itemId, provider)，
// 记号表是 nweb_media_used（只有 emby）。合并时这两处在 provider === 'immich' 时改为转调这里同名的两个函数（见下），
// emby 仍走 nweb_media_used，两张表各管各的提供方；见 docs/15-Immich接入-BI1交付说明.md「合并」一节。
// ref = { source:'library', provider?, serverId?, id, type }；provider 省略 = 现在的照片来源。
//
// 规则（产品决定）：
// - 只在发布成功的那一刻写；每一张被引用的照片都记进保护名单 nweb_photo_protect（只增不减；动态后来删了也不撤）。
// - Immich：主人是发帖人自己的照片，用发帖人的绑定把评分写成 5（已经是 5 的不动；空、1–4、-1 都改成 5）。
//   别人的照片（伙伴共享来的）改不了评分，只靠名单。
// - 评分写失败不影响发布：名单兜着，之后 retryPendingRatings() 重试（server.mjs 每小时调一次）。
// - 这里的函数都不向动态那一侧抛错（onPostReferences 永远返回一个小结）。

import { AppError } from '../errors.mjs';
import { needsPostRating, PROTECTED_RATING } from './photo-marks.mjs';

export const MAX_RATING_ATTEMPTS = 48; // 重试这么多次还写不上就不再试（名单仍然有效）

export function createPhotoRefs({ store, media, log = () => {} }) {
  const protect = store.photoProtect;

  // 现在的照片来源 → { provider, serverId } | null
  function current() {
    if (media.photosSource() === 'immich' && media.immich?.active()) return { provider: 'immich', serverId: media.immich.immichConfig().serverId };
    if (media.photosSource() === 'emby' && media.photosConfig()) return { provider: 'emby', serverId: media.embyConfig()?.serverId ?? '' };
    return null;
  }
  // 把一批引用按「哪个来源的哪台服务器」归组；引用里没钉来源的按现在的来源算。
  function group(refs) {
    const cur = current();
    const out = new Map();
    for (const r of refs ?? []) {
      if (!r || typeof r.id !== 'string' || !r.id) continue;
      const provider = r.provider ?? cur?.provider;
      const serverId = r.serverId ?? (provider === cur?.provider ? cur?.serverId : undefined);
      if (!provider || serverId === undefined) continue;
      const k = `${provider}\n${serverId}\n${r.addedBy ?? ''}\n${r.bindingUserId ?? ''}`;
      if (!out.has(k)) out.set(k, { provider, serverId, addedBy: r.addedBy, bindingUserId: r.bindingUserId, ids: [] });
      if (!out.get(k).ids.includes(r.id)) out.get(k).ids.push(r.id);
    }
    return [...out.values()];
  }

  // 用某个成员的绑定，把他自己的这几张评分写成 5。→ { written:[id], failed:[id] }
  async function writeRatings(userId, serverId, ids, bindingUserId = null) {
    const im = media.immich;
    let v;
    try { v = im.viewer(userId); } catch { return { written: [], failed: ids }; }
    if (v.serverId !== serverId || (bindingUserId && v.me !== bindingUserId)) return { written: [], failed: ids };
    const written = []; const failed = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      try {
        await im.call(() => v.src.updateAssets(v.cred, part, { rating: PROTECTED_RATING }), { viewer: v });
        written.push(...part);
        for (const id of part) im.dropItem(v, id);
      } catch {
        failed.push(...part);
      }
    }
    return { written, failed };
  }

  async function onPostReferences(postId, authorId, { added = [], removed = [], referencesCommitted = false } = {}) {
    const summary = { protected: 0, rated: 0, pending: 0 };
    try {
      for (const g of group(removed)) protect.removeRefs(g.provider, g.serverId, postId, g.ids);
      for (const g of group(added)) {
        const contributorId = g.addedBy ?? authorId;
        const entries = []; const toRate = []; const already = [];
        if (g.provider === 'immich' && media.immich) {
          let v = null;
          try {
            v = media.immich.viewer(contributorId);
            if (g.bindingUserId && v.me !== g.bindingUserId) v = null;
          } catch {}
          for (const id of g.ids) {
            let it = null;
            if (v && v.serverId === g.serverId) { try { it = await media.immich.item(v, id, { fresh: true }); } catch {} }
            const mine = !!it && it.ownerId === v.me;
            // 取不到条目（Immich 暂时连不上）：先当成「发帖人能写」记下，重试时由 Immich 自己判（别人的照片会一直写不上，到上限就不再试）。
            entries.push({ assetId: id, ratingUserId: mine || (!it && (v || !g.bindingUserId)) ? contributorId : null, bindingUserId: g.bindingUserId ?? v?.me ?? null });
            if (mine) (needsPostRating(it) ? toRate : already).push(id);
            else if (!it && (v || !g.bindingUserId)) toRate.push(id);
          }
        } else {
          for (const id of g.ids) entries.push({ assetId: id, ratingUserId: null });
        }
        protect.add(g.provider, g.serverId, entries, { postId, byUserId: contributorId });
        if (!referencesCommitted && postId !== null && postId !== undefined) protect.addRefs(g.provider, g.serverId, postId, g.ids);
        summary.protected += entries.length;
        if (already.length) { protect.markRating(g.provider, g.serverId, already, true); summary.rated += already.length; }
        if (toRate.length) {
          const r = await writeRatings(contributorId, g.serverId, toRate, g.bindingUserId);
          protect.markRating(g.provider, g.serverId, r.written, true);
          protect.markRating(g.provider, g.serverId, r.failed, false);
          summary.rated += r.written.length; summary.pending += r.failed.length;
        }
      }
    } catch (err) {
      log(`照片引用：记保护名单时出错（${err?.code ?? 'error'}）`); // 不带条目、不带动态内容
    }
    return summary;
  }

  // 动态删了：评分不降、名单不撤，只是「现在仍被引用」的记录去掉。
  function onPostDeleted(postId) {
    try { return protect.removePost(postId); } catch { return 0; }
  }

  const referencedBy = (provider, serverId, ids) => {
    const out = protect.referencedBy(provider, serverId, ids);
    const current = store.mediaRefs?.referencedPosts(provider, serverId, ids) ?? new Map();
    for (const [id, posts] of current) out.set(id, [...new Set([...(out.get(id) ?? []), ...posts])]);
    return out;
  };

  // 删除 / 进回收站 / 清理之前调。仍被动态引用的：不带 force 一律 409（批量时前端默认跳过这些，要删必须单独带 force）。
  function assertDeletable(provider, serverId, ids, { force = false } = {}) {
    if (force) return;
    const refs = referencedBy(provider, serverId, ids);
    if (refs.size === 0) return;
    const posts = [...new Set([...refs.values()].flat())].map((id) => ({ id }));
    throw new AppError(409, 'used_in_post', '这张照片在动态里用着，删掉后那条动态里会显示不可用', undefined, { posts, ids: [...refs.keys()] });
  }

  // ---- app-071 的同名入口（签名照它的 embed.mjs）----
  // refs：[{ provider, id, type, serverId? }]（app-071 存的引用没有 serverId：按现在的来源补）；只处理 immich 的，其余原样忽略交给调用方。
  async function assetsUsedInPost(refs, { memoUid = null, userId = null } = {}) {
    const added = (refs ?? []).filter((r) => r?.provider === 'immich');
    if (!added.length || !userId) return { protected: 0, rated: 0, pending: 0 };
    return onPostReferences(memoUid, userId, { added });
  }
  // 删除 / 清理前：只看「现在仍被动态引用着」的。
  function assertNotUsed(itemId, provider = 'immich', { force = false } = {}) {
    const cur = current();
    if (provider !== 'immich' || !cur || cur.provider !== 'immich') return;
    assertDeletable('immich', cur.serverId, [itemId], { force });
  }

  // 没写成评分的再试一次（按该写的人分组）。→ { written, failed }
  async function retryPendingRatings() {
    const cur = current();
    if (!cur || cur.provider !== 'immich') return { written: 0, failed: 0 };
    const pending = protect.pendingRatings(cur.provider, cur.serverId).filter((p) => p.attempts < MAX_RATING_ATTEMPTS);
    const byUser = new Map();
    for (const p of pending) {
      const key = `${p.userId}:${p.bindingUserId ?? ''}`;
      if (!byUser.has(key)) byUser.set(key, { userId: p.userId, bindingUserId: p.bindingUserId, ids: [] });
      byUser.get(key).ids.push(p.assetId);
    }
    let written = 0; let failed = 0;
    for (const { userId, bindingUserId, ids } of byUser.values()) {
      // 一批里有一张不是他的，Immich 整批拒绝：逐张写，各记各的。
      for (const id of ids) {
        const r = await writeRatings(userId, cur.serverId, [id], bindingUserId);
        protect.markRating(cur.provider, cur.serverId, r.written, true);
        protect.markRating(cur.provider, cur.serverId, r.failed, false);
        written += r.written.length; failed += r.failed.length;
      }
    }
    return { written, failed };
  }

  // 发布前的校验（13 §4.1）：发帖人自己看得到每一张；上锁的、回收站里的拒绝；归档的允许。
  // → [{ provider, serverId, id, type, width, height, takenAt, lat, lng }]；不满足 → 400 bad_reference。
  async function resolveReferences(authorId, refs) {
    const cur = current();
    const bad = () => new AppError(400, 'bad_reference', '有一张照片找不到了，或者你看不到它');
    if (!cur || cur.provider !== 'immich') throw bad();
    const v = media.immich.viewer(authorId);
    const out = [];
    for (const r of refs ?? []) {
      if (!r || typeof r.id !== 'string') throw bad();
      let it;
      try { it = await media.immich.visibleItem(v, r.id, { fresh: true }); } catch (e) {
        if (e instanceof AppError && e.code === 'media_not_found') throw bad();
        throw e;
      }
      if (!it || it.trashed || it.locked || it.visibility === 'hidden' || (it.kind !== 'photo' && it.kind !== 'video')) throw bad();
      out.push({ provider: cur.provider, serverId: cur.serverId, addedBy: authorId, bindingUserId: v.me, id: it.id, type: it.kind, width: it.w, height: it.h, takenAt: it.takenAt, lat: it.lat, lng: it.lng });
    }
    return out;
  }

  // 按动态代取（13 §4.1「取」的第 3 条）：用**发帖人**的绑定，且引用里钉的来源就是现在的来源。动态可见、引用属于这条动态由调用方先判。
  // size：'thumb' | 'preview'（最大给到预览图）；视频给转好的播放文件。任何不满足 → 404 media_not_found（由 immich-service 的 call 映射）。
  async function fetchForPost(authorId, ref, { size = 'thumb', stream = false } = {}, req) {
    const cur = current();
    const im = media.immich;
    if (!cur || cur.provider !== 'immich' || ref?.provider !== 'immich' || ref.serverId !== cur.serverId) throw im.ERR.notFound();
    let v;
    try { v = im.viewer(ref.addedBy ?? authorId); } catch { throw im.ERR.notFound(); }
    if (ref.bindingUserId && ref.bindingUserId !== v.me) throw im.ERR.notFound();
    const it = await im.item(v, ref.id);
    if (!it || it.trashed || it.locked || (media.photoEdit && it.visibility === 'hidden')) throw im.ERR.notFound();
    if (stream) return im.video(v, ref.id, 'auto', req);
    return im.image(v, ref.id, size === 'preview' ? 'preview' : 'thumb', req);
  }

  return { current, onPostReferences, onPostDeleted, referencedBy, assertDeletable, assetsUsedInPost, assertNotUsed, retryPendingRatings, resolveReferences, fetchForPost };
}
