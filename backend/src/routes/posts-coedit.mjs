// 家人共编接口。媒体增减使用稳定引用号（不是会随并发漂移的数组下标）。
import { AppError } from '../errors.mjs';
import { canEditAll, sameSide } from '../store/acl.mjs';
import { isValidUid } from '../store/codec.mjs';

export function registerCoeditRoutes({ r, store, push, embeds, visible, presentOne, jsonBody, parseLibraryMedia, libOpts, maxFiles }) {
  const forbidden = () => new AppError(403, 'forbidden', '不能执行这个共同编辑操作');
  const co = store.coedit;
  function editable(c) {
    const p = visible(c);
    if (!canEditAll(p._row, c.get('viewer')) && !co.allowed(p._row, c.get('viewer'))) throw forbidden();
    return p;
  }
  function fields(b, allowed) {
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !allowed.includes(k))) throw new AppError(400, 'bad_request', '请求中有不认识的字段');
  }
  function count(p, media, allowEmpty = false) {
    if (media.attachments.length + media.libraryMedia.length + (media.unavailableAttachments?.length ?? 0) > maxFiles) throw new AppError(400, 'too_many_files', `一条动态最多 ${maxFiles} 个附件`);
    if (!allowEmpty && !p.content && !media.attachments.length && !media.libraryMedia.length) throw new AppError(400, 'empty_post', '动态不能是空的');
  }
  function mediaOrderFor(p, media) {
    const available = new Set([
      ...media.attachments.map((a) => `o${a.id}`),
      ...media.libraryMedia.map((m) => `r${m.refId}`),
    ]);
    const out = store.coedit.mediaOrder(p.id).filter((key) => available.has(key));
    for (const key of available) if (!out.includes(key)) out.push(key);
    return out;
  }
  async function finish(c, p, before, media, { content, summary, baseRev, restoreOwners, mediaOrder, result = {}, restoring = false } = {}) {
    count({ ...p, content: content ?? p.content }, media, restoring);
    const viewer = c.get('viewer');
    const updated = store.memos.update(p.id, { ...(content !== undefined ? { content } : {}),
      attachmentIds: media.attachments.map((a) => a.id), libraryMedia: media.libraryMedia },
    { editorId: viewer.userId, baseRev, summary, restoreOwners, unavailableAttachments: media.unavailableAttachments,
      mediaOrder: mediaOrder ?? mediaOrderFor(p, media) });
    const actualSummary = co.describe(co.revisionDelta(p.id));
    const keep = new Set(media.libraryMedia.map((m) => m.refId));
    const removed = before.libraryMedia.filter((m) => !keep.has(m.refId));
    await embeds?.assetsUsedInPost(media.libraryMedia, { memoUid: p.id, userId: viewer.userId, removed });
    if (actualSummary && push?.enabled && push.postCoedited) push.background(() => push.postCoedited({ editorId: viewer.userId,
      post: updated, contributors: co.config(p.id).contributors, summary: actualSummary }));
    return c.json({ post: presentOne(store.memos.get(p.id), viewer), ...result });
  }
  // 同一个人重复加同一张：图库照片看来源和编号，待定照片看手机和本地编号。
  function sameAddition(x, ref, userId) {
    if (x.addedBy !== userId || x.provider !== ref.provider) return false;
    if (ref.pending) return x.id === ref.pending.localId;
    return x.serverId === ref.serverId && x.id === ref.id;
  }
  // 旧版里的图库照片按现在的状态解析；已作废的待定照片不挂回去，记成「已不可用」。
  function resolveLibrary(current, items, unavailable) {
    const out = [];
    for (const item of items) {
      const resolved = co.resolveRef(current, item);
      if (resolved) out.push(resolved);
      else unavailable.push({ refId: item.refId, source: 'library', addedBy: item.addedBy, unavailable: true, message: '已不可用' });
    }
    return out;
  }
  function publicRevision(v) {
    return { ...v, media: { attachments: v.media.attachments,
      mediaOrder: v.media.mediaOrder ?? [],
      // 不把钉住的服务器和 Immich 账号身份暴露给浏览器。
      // 待定照片的 id 是手机里的本地编号，和动态详情一样不给。
      libraryMedia: v.media.libraryMedia.map(({ serverId, bindingUserId, ...m }) => (m.provider === 'pending' ? { ...m, id: undefined } : m)) } };
  }
  function participantIds(body, { single = false } = {}) {
    const raw = single ? body?.userId ?? body?.id : body?.participants ?? body?.userIds;
    const list = single ? [raw] : raw;
    if (!Array.isArray(list) || list.length > 100) throw new AppError(400, 'bad_participants', '参与者列表要是 0–100 个用户 id');
    const ids = list.map((id) => typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id) ? Number(id) : id);
    if (!ids.every((id) => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== ids.length) {
      throw new AppError(400, 'bad_participants', '参与者列表要是 0–100 个不重复的用户 id');
    }
    return ids;
  }
  function validateParticipants(c, p, ids) {
    const viewer = c.get('viewer');
    if (!canEditAll(p._row, viewer)) throw forbidden();
    if (ids.includes(p.authorId)) throw new AppError(400, 'bad_participants', '作者不需要加到参与者里');
    const current = new Set(store.coedit.config(p.id).participants);
    for (const id of ids) {
      const u = store.users.getById(id);
      if (!u || !['user', 'admin'].includes(u.role) || (u.disabled && !current.has(id)) || !sameSide(viewer, id)) {
        throw new AppError(400, 'bad_participants', '参与者必须是启用中的家庭成员');
      }
    }
  }
  r.get('/:id/participants', (c) => {
    const p = visible(c);
    const participants = store.coedit.info(p.id).participants;
    const selected = new Set(participants.map((u) => u.id));
    const viewer = c.get('viewer');
    const candidates = store.users.list()
      .filter((u) => sameSide(viewer, u.id) && u.id !== p.authorId && !u.disabled && ['user', 'admin'].includes(u.role) && !selected.has(u.id))
      .map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, avatarUrl: u.avatarUrl }));
    return c.json({ participants, candidates });
  });
  r.put('/:id/participants', async (c) => {
    const body = await jsonBody(c);
    if (Object.keys(body).some((k) => !['participants', 'userIds', 'baseRev'].includes(k))) throw new AppError(400, 'bad_request', '请求中有不认识的字段');
    const p = visible(c);
    const ids = participantIds(body);
    validateParticipants(c, p, ids);
    store.coedit.setParticipants(p.id, ids);
    return c.json({ participants: store.coedit.info(p.id).participants, post: presentOne(store.memos.get(p.id), c.get('viewer')) });
  });
  r.post('/:id/participants', async (c) => {
    const body = await jsonBody(c);
    if (Object.keys(body).some((k) => !['userId', 'id', 'baseRev'].includes(k))) throw new AppError(400, 'bad_request', '请求中有不认识的字段');
    const p = visible(c);
    const current = store.coedit.config(p.id).participants;
    const ids = [...new Set([...current, ...participantIds(body, { single: true })])];
    validateParticipants(c, p, ids);
    store.coedit.setParticipants(p.id, ids);
    return c.json({ participants: store.coedit.info(p.id).participants, post: presentOne(store.memos.get(p.id), c.get('viewer')) });
  });
  r.delete('/:id/participants/:userId', (c) => {
    const p = visible(c);
    const raw = c.req.param('userId');
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new AppError(400, 'bad_participants', '用户 id 不对');
    const id = Number(raw);
    const current = store.coedit.config(p.id).participants;
    if (!current.includes(id)) throw new AppError(404, 'participant_not_found', '这个人不是这条动态的参与者');
    validateParticipants(c, p, current.filter((x) => x !== id));
    store.coedit.setParticipants(p.id, current.filter((x) => x !== id));
    return c.json({ participants: store.coedit.info(p.id).participants, post: presentOne(store.memos.get(p.id), c.get('viewer')) });
  });
  r.get('/:id/revisions', (c) => {
    const p = visible(c);
    const viewer = c.get('viewer');
    if (!canEditAll(p._row, viewer) && !co.allowed(p._row, viewer)) throw forbidden();
    const cursor = c.req.query('cursor');
    const limit = c.req.query('limit') === undefined ? 20 : Number(c.req.query('limit'));
    if ((cursor !== undefined && !/^[1-9]\d{0,9}$/.test(cursor)) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new AppError(400, 'bad_cursor', '版本列表参数不对');
    }
    const page = co.page(p.id, { ...(cursor ? { before: Number(cursor) } : {}), limit, author: canEditAll(p._row, viewer) });
    // 旧动态首次编辑前没有历史记录，返回当前的虚拟初版。
    if (!co.rev(p.id) && !cursor) page.items = [{ rev: 1, editorId: p.authorId, at: p.updatedAt, content: p.content, media: co.snapshot(p), summary: '原始版本' }];
    return c.json({ ...page, items: page.items.map(publicRevision) });
  });
  r.post('/:id/media', async (c) => {
    const b = await jsonBody(c);
    fields(b, ['add', 'baseRev', 'confirmPublic']);
    let p = editable(c);
    if (!Array.isArray(b.add) || b.add.length < 1 || b.add.length > maxFiles) throw new AppError(400, 'bad_media', 'add 要是 1–20 个引用');
    co.checkBase(p.id, b.baseRev, undefined, p.content, false, c.get('userId'));
    const rawLibrary = []; const attachmentIds = [];
    for (const ref of b.add) {
      if (ref?.source === 'library') rawLibrary.push(ref);
      else if (ref?.source === 'attachment' && isValidUid(ref.id) && Object.keys(ref).every((k) => ['source', 'id'].includes(k))) attachmentIds.push(ref.id);
      else throw new AppError(400, 'bad_media', '照片引用不对');
    }
    const raw = parseLibraryMedia(rawLibrary, libOpts()) ?? [];
    if (raw.length && !embeds) throw new AppError(503, 'media_not_configured', '管理员还没有设置媒体来源');
    const added = raw.length ? await embeds.checkLibraryRefs(c.get('userId'), raw) : [];
    // await 期间可能有别的保存：只向最新集合加，不覆盖它。
    p = editable(c);
    co.checkBase(p.id, b.baseRev, undefined, p.content, false, c.get('userId'));
    const before = co.snapshot(p);
    const media = structuredClone(before);
    for (const id of attachmentIds) {
      const a = store.attachments.get(id);
      const isOwned = a && a.creator_id === c.get('userId');
      const isAvailable = a && (a.memo_id === null || a.memo_id === p._row.id);
      if (!isOwned || !isAvailable) throw new AppError(400, 'bad_attachments', '只能加入自己上传的附件');
      if (!media.attachments.some((x) => x.id === id)) media.attachments.push({ id, addedBy: c.get('userId') });
    }
    for (const ref of added) {
      if (!media.libraryMedia.some((x) => sameAddition(x, ref, c.get('userId')))) media.libraryMedia.push({ ...ref, addedBy: c.get('userId') });
    }
    const total = media.attachments.length + media.libraryMedia.length - before.attachments.length - before.libraryMedia.length;
    return finish(c, p, before, media, { baseRev: b.baseRev, summary: `加了 ${total} 张照片` });
  });
  r.delete('/:id/media/:n', async (c) => {
    const b = await c.req.json().catch(() => ({}));
    fields(b, ['baseRev']);
    const p = editable(c);
    co.checkBase(p.id, b.baseRev, undefined, p.content, false, c.get('userId'));
    const before = co.snapshot(p);
    const media = structuredClone(before);
    const key = c.req.param('n');
    const found = [...media.attachments, ...media.libraryMedia].find((a) => (a.refId ?? a.id) === key);
    if (!found) throw new AppError(404, 'media_not_found', '这张照片已经不在动态里');
    media.attachments = media.attachments.filter((a) => a.id !== key);
    media.libraryMedia = media.libraryMedia.filter((a) => a.refId !== key);
    return finish(c, p, before, media, { baseRev: b.baseRev, summary: '去掉了 1 张照片' });
  });
  r.post('/:id/revisions/:rev/restore', async (c) => {
    const b = await jsonBody(c);
    fields(b, ['baseRev', 'confirmPublic']);
    const p = visible(c);
    if (!canEditAll(p._row, c.get('viewer'))) throw forbidden();
    co.checkBase(p.id, b.baseRev, undefined, p.content, true, c.get('userId'));
    if (b.baseRev !== co.info(p.id).rev) throw new AppError(409, 'post_conflict', '动态已改变，请刷新');
    const raw = c.req.param('rev');
    const target = /^[1-9]\d{0,9}$/.test(raw) ? co.getRevision(p.id, Number(raw)) : null;
    if (!target) throw new AppError(404, 'revision_not_found', '找不到这个版本');
    const current = co.snapshot(p);
    const media = structuredClone(target.media);
    const unavailableAttachments = media.unavailableAttachments ?? [];
    media.unavailableAttachments = unavailableAttachments;
    media.libraryMedia = resolveLibrary(current, media.libraryMedia, unavailableAttachments);
    media.attachments = media.attachments.filter((item) => {
      const row = store.attachments.get(item.id);
      const available = row && (row.memo_id === null || row.memo_id === p._row.id)
        && (row.storage_type === 'EXTERNAL' || store.attachments.source(row));
      if (available) return true;
      unavailableAttachments.push({ id: item.id, addedBy: item.addedBy, unavailable: true, message: '已不可用' });
      return false;
    });
    const summary = `恢复到第 ${target.rev} 版`;
    return finish(c, p, current, media, { content: target.content, summary, mediaOrder: target.media.mediaOrder,
      baseRev: b.baseRev, restoreOwners: media.attachments, restoring: true,
      result: { unavailableAttachments } });
  });
  // 撤回自己的那次修改：仅撤回该次的差量，不覆盖后来的家人修改。
  r.post('/:id/revisions/:rev/undo', async (c) => {
    const b = await jsonBody(c);
    fields(b, ['baseRev', 'confirmPublic']);
    const p = editable(c);
    co.checkBase(p.id, b.baseRev, undefined, p.content, true, c.get('userId'));
    const raw = c.req.param('rev');
    const target = /^[1-9]\d{0,9}$/.test(raw) ? co.getRevision(p.id, Number(raw)) : null;
    const prior = target && co.getRevision(p.id, target.rev - 1);
    if (!target || !prior) throw new AppError(404, 'revision_not_found', '找不到这次修改');
    if (target.editorId !== c.get('userId')) throw forbidden();
    co.assertUndo(p.id, target, prior);
    const before = co.snapshot(p);
    const media = structuredClone(before);
    let content = p.content;
    if (prior.content !== target.content) {
      if (p.content !== target.content) throw new AppError(409, 'post_conflict', '文字后来又被改过，请手动修改');
      content = prior.content;
    }
    for (const kind of ['attachments', 'libraryMedia']) {
      const key = (m) => m.refId ?? m.id;
      const added = target.media[kind].filter((m) => !prior.media[kind].some((v) => key(v) === key(m)));
      const removed = prior.media[kind].filter((m) => !target.media[kind].some((v) => key(v) === key(m)));
      media[kind] = media[kind].filter((m) => !added.some((v) => key(v) === key(m)));
      for (const m of removed) if (!media[kind].some((v) => key(v) === key(m))) media[kind].push(m);
    }
    media.libraryMedia = resolveLibrary(before, media.libraryMedia, media.unavailableAttachments);
    return finish(c, p, before, media, { content, summary: `撤回自己的第 ${target.rev} 版修改`, baseRev: b.baseRev, restoreOwners: prior.media.attachments });
  });
}
