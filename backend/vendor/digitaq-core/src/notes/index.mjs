// 笔记的统一接口：同一套调用，背后要么是本机的 memos 库（单机部署），要么是 TYDD 的 memos 接口（与 TYDD 装在一起时）。
//
// 笔记的形状（两种背后都一样）：
//   { id, content, visibility: 'private'|'workspace'|'public', tags: [], createdAt, updatedAt, displayTime, authorId }
// viewer：{ userId, isAdmin? }。本机背后按它判权限；TYDD 背后用它找这个人的授权（tokenFor）。
//
// 接口（全部 async）：
//   create(viewer, { content, visibility?, displayTime? })   → note
//   get(viewer, id)                                         → note | null（看不到也是 null）
//   update(viewer, id, { content?, visibility?, displayTime? }) → note（不是作者 → 403；没有 → 404）
//   remove(viewer, id)                                      → true | false
//   list(viewer, { tag?, limit?, mine? = true })            → note[]（新的在前）
export { createLocalNotes } from './local.mjs';
export { createRemoteNotes } from './remote.mjs';

export const NOTE_VISIBILITIES = Object.freeze(['private', 'workspace', 'public']);

export function pickNote(p) {
  if (!p) return null;
  return {
    id: String(p.id), content: String(p.content ?? ''), visibility: p.visibility || 'private', tags: Array.isArray(p.tags) ? p.tags : [],
    createdAt: p.createdAt ?? null, updatedAt: p.updatedAt ?? null, displayTime: p.displayTime ?? p.createdAt ?? null,
    authorId: p.authorId ?? p.author?.id ?? null,
    ...(Array.isArray(p.attachments) && p.attachments.length ? { attachments: p.attachments } : {}),
  };
}
