// Immich 资料库整理：层级标签、重复项和回收站生命周期。
//
// 这里不维护第二份媒体状态，也不在 NWEB 自己定时删除。所有变更都走
// Immich v3.4.1 的原生接口；NWEB 只补充当前绑定账号的所有权、动态引用保护
// 和二次确认。回收站的保留天数只读 Immich 的 /server/config.trashDays，自动清理仍由
// Immich 服务器自己的后台任务负责。

import { MediaError } from './service.mjs';

export const LIBRARY_ORGANIZE_PERMISSIONS = Object.freeze({
  tagsRead: ['tag.read'],
  tagsWrite: ['tag.create', 'tag.update', 'tag.delete', 'tag.asset'],
  duplicatesRead: ['duplicate.read'],
  duplicatesWrite: ['duplicate.delete'],
  trashEmpty: ['asset.delete'],
  configRead: [],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isUuid = (value) => typeof value === 'string' && UUID.test(value);

export function retentionFromConfig(config) {
  const days = config && Number.isSafeInteger(config.trashDays) && config.trashDays >= 0 ? config.trashDays : null;
  return {
    known: days !== null,
    days,
    automatic: days !== null && days > 0,
    note: '自动清理由 Immich 服务器执行；NWEB 不在本地重复删除。',
  };
}

function tagShape(tag) {
  if (!isObject(tag) || !isUuid(tag.id) || typeof tag.name !== 'string' || typeof tag.value !== 'string') return null;
  return {
    id: tag.id,
    name: tag.name,
    value: tag.value,
    parentId: isUuid(tag.parentId) ? tag.parentId : null,
    color: typeof tag.color === 'string' ? tag.color : null,
    createdAt: typeof tag.createdAt === 'string' ? tag.createdAt : null,
    updatedAt: typeof tag.updatedAt === 'string' ? tag.updatedAt : null,
  };
}

export function buildTagTree(tags) {
  const flat = (Array.isArray(tags) ? tags : []).map(tagShape).filter(Boolean);
  const byId = new Map(flat.map((tag) => [tag.id, { ...tag, children: [] }]));
  const roots = [];
  for (const tag of byId.values()) {
    const parent = tag.parentId ? byId.get(tag.parentId) : null;
    if (parent && parent.id !== tag.id) parent.children.push(tag);
    else roots.push(tag);
  }
  const compare = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);
  const sort = (rows) => { rows.sort(compare); rows.forEach((row) => sort(row.children)); return rows; };
  sort(roots);
  return { items: flat.sort(compare), tree: roots };
}

function tagError(message = '标签参数不正确') {
  return new MediaError(400, 'bad_request', message);
}

function idsOf(value, max = 500) {
  if (!Array.isArray(value) || !value.length || value.length > max || value.some((id) => !isUuid(id))) throw tagError('条目号不正确');
  return [...new Set(value)];
}

function tagCreateBody(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !['name', 'parentId', 'color'].includes(key))) throw tagError();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 200 || name.includes('/')) throw tagError('标签名不能为空、不能含 /，且不超过 200 字');
  if (body.parentId !== undefined && body.parentId !== null && !isUuid(body.parentId)) throw tagError('父标签不正确');
  if (body.color !== undefined && body.color !== null && (typeof body.color !== 'string' || !/^#?(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(body.color))) throw tagError('标签颜色不正确');
  return { name, parentId: body.parentId ?? null, ...(body.color !== undefined ? { color: body.color } : {}) };
}

function tagUpdateBody(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !['name', 'color'].includes(key)) || !Object.keys(body).length) throw tagError();
  const out = {};
  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 200 || name.includes('/')) throw tagError('标签名不能为空、不能含 /，且不超过 200 字');
    out.name = name;
  }
  if (body.color !== undefined && body.color !== null && (typeof body.color !== 'string' || !/^#?(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(body.color))) throw tagError('标签颜色不正确');
  if (body.color !== undefined) out.color = body.color;
  return out;
}

function duplicateGroup(body) {
  if (!isObject(body) || !isUuid(body.duplicateId)) throw tagError('重复组不正确');
  const keepAssetIds = idsOf(body.keepAssetIds, 500);
  const trashAssetIds = idsOf(body.trashAssetIds, 500);
  const overlap = new Set(keepAssetIds.filter((id) => trashAssetIds.includes(id)));
  if (overlap.size) throw tagError('同一条目不能同时保留和清理');
  if (!keepAssetIds.length || !trashAssetIds.length) throw tagError('每组至少要保留一项并清理一项');
  return { duplicateId: body.duplicateId, keepAssetIds, trashAssetIds };
}

function protectedIds(store, viewer, ids) {
  const protect = store?.photoProtect?.referencedBy?.('immich', viewer.serverId, ids) ?? new Map();
  const current = store?.mediaRefs?.referencedAmong?.('immich', viewer.serverId, ids) ?? new Set();
  return new Set([...protect.keys(), ...current]);
}

function safeDuplicateAsset(asset) {
  // Keep the duplicate UI useful without forwarding Immich's owner, path,
  // lock state, people or any other raw AssetResponseDto fields.
  return {
    id: asset.id,
    name: asset.name || '',
    kind: asset.kind === 'video' ? 'video' : 'photo',
    w: Number.isFinite(asset.w) ? asset.w : null,
    h: Number.isFinite(asset.h) ? asset.h : null,
    takenAt: typeof asset.takenAt === 'string' ? asset.takenAt : null,
  };
}

export function createImmichLibraryOrganizer({ immich, media = null, store = null }) {
  if (!immich || typeof immich.call !== 'function') throw new TypeError('immich service is required');

  const call = (viewer, fn, requiredPermissions) => immich.call(fn, { viewer, requiredPermissions });

  async function tags(viewer) {
    const rows = await call(viewer, () => viewer.src.listTags(viewer.cred), LIBRARY_ORGANIZE_PERMISSIONS.tagsRead);
    return buildTagTree(rows);
  }

  async function createTag(viewer, body) {
    const payload = tagCreateBody(body);
    return call(viewer, () => viewer.src.createTag(viewer.cred, payload), ['tag.create']);
  }

  async function updateTag(viewer, id, body) {
    if (!isUuid(id)) throw tagError('标签号不正确');
    return call(viewer, () => viewer.src.updateTag(viewer.cred, id, tagUpdateBody(body)), ['tag.update']);
  }

  async function deleteTag(viewer, id) {
    if (!isUuid(id)) throw tagError('标签号不正确');
    await call(viewer, () => viewer.src.deleteTag(viewer.cred, id), ['tag.delete']);
    return { id, deleted: true };
  }

  async function setTagAssets(viewer, tagId, assetIds, remove = false) {
    if (!isUuid(tagId)) throw tagError('标签号不正确');
    const ids = idsOf(assetIds);
    for (const id of ids) {
      const item = await immich.visibleItem(viewer, id, { fresh: true });
      if (!item || item.ownerId !== viewer.me) throw new MediaError(403, 'not_owner', '只能给自己的照片打标签');
    }
    const result = await call(viewer, () => viewer.src.tagAssets(viewer.cred, tagId, ids, remove), ['tag.asset']);
    immich.clearCaches?.();
    return result;
  }

  async function duplicates(viewer) {
    const rows = await call(viewer, () => viewer.src.listDuplicates(viewer.cred), LIBRARY_ORGANIZE_PERMISSIONS.duplicatesRead);
    // Resolution submits the whole native group. Only offer groups that can be shown in full.
    const visibleGroups = rows.filter(group => group.assets.length > 1 && group.assets.every(asset =>
      asset.ownerId === viewer.me && !asset.trashed && ['timeline', 'archive'].includes(asset.visibility)));
    return { items: visibleGroups.map(group => ({
      duplicateId: group.duplicateId, assets: group.assets.map(safeDuplicateAsset),
      suggestedKeepAssetIds: group.suggestedKeepAssetIds,
    })) };
  }

  function assertNativeTrashEnabled(viewer) {
    if (typeof immich.features === 'function' && !immich.features(viewer.userId).trash) throw immich.ERR.featureUnavailable();
  }

  function assertPhoneSyncSafe(viewer, ids) {
    const phone = media?.phoneSync;
    if (!phone) return;
    let scope;
    try { scope = phone.scope(viewer.userId); } catch { return; }
    const members = phone.pairs?.members ? phone.pairs.members(viewer.serverId, ids) : ids;
    if (phone.assertIdle) phone.assertIdle(scope, members);
    const pending = phone.pendingIds?.(viewer.userId) ?? new Set();
    const pendingIds = members.filter((id) => pending.has(id));
    if (pendingIds.length) throw new MediaError(409, 'operation_busy', '手机相册同步仍在处理这些照片，请先完成或确认同步结果', undefined, { ids: pendingIds });
    if (phone.list && phone.ids && phone.managedElsewhere) {
      const records = phone.list(scope, 'photo');
      for (const photo of records) {
        if (phone.ids(photo).some((id) => ids.includes(id)) && phone.managedElsewhere(scope, photo)) {
          throw new MediaError(409, 'shared_resource_conflict', '手机相册同步中的共享资源不能在这里清理');
        }
      }
    }
  }

  async function resolveDuplicates(viewer, body) {
    if (!isObject(body) || !Array.isArray(body.groups) || !body.groups.length || body.groups.length > 100) throw tagError('重复组不正确');
    const groups = body.groups.map(duplicateGroup);
    if (new Set(groups.map((group) => group.duplicateId)).size !== groups.length) throw tagError('同一重复组不能提交两次');
    const {items: visibleGroups} = await duplicates(viewer);
    const visibleById = new Map(visibleGroups.map((group) => [group.duplicateId, group]));
    for (const group of groups) {
      const visible = visibleById.get(group.duplicateId);
      const visibleIds = new Set((visible?.assets ?? []).map((asset) => asset.id));
      const submittedIds = new Set([...group.keepAssetIds, ...group.trashAssetIds]);
      if (!visible || submittedIds.size !== visibleIds.size || [...submittedIds].some((id) => !visibleIds.has(id))) {
        throw new MediaError(409, 'duplicate_group_changed', '重复组已经变化，请刷新后重新选择');
      }
    }
    const trashIds = [...new Set(groups.flatMap((group) => group.trashAssetIds))];
    assertNativeTrashEnabled(viewer);
    assertPhoneSyncSafe(viewer, trashIds);
    const protectedSet = protectedIds(store, viewer, trashIds);
    const blocked = trashIds.filter((id) => protectedSet.has(id));
    if (blocked.length) throw new MediaError(409, 'used_in_post', '动态正在使用其中的照片，已跳过清理', undefined, { ids: blocked });
    for (const id of [...new Set(groups.flatMap((group) => [...group.keepAssetIds, ...group.trashAssetIds]))]) {
      const item = await immich.visibleItem(viewer, id, { fresh: true });
      if (!item || item.ownerId !== viewer.me) throw new MediaError(403, 'not_owner', '只能清理自己的重复照片');
    }
    const result = await call(viewer, () => viewer.src.resolveDuplicates(viewer.cred, groups), LIBRARY_ORGANIZE_PERMISSIONS.duplicatesWrite);
    immich.clearCaches?.();
    return result;
  }

  async function emptyTrash(viewer) {
    assertNativeTrashEnabled(viewer);
    const result = await call(viewer, () => viewer.src.emptyTrash(viewer.cred), LIBRARY_ORGANIZE_PERMISSIONS.trashEmpty);
    immich.clearCaches?.();
    return { emptied: true, count: result.count };
  }

  async function trashPolicy(viewer) {
    try {
      const config = await call(viewer, () => viewer.src.serverConfig(viewer.cred), LIBRARY_ORGANIZE_PERMISSIONS.configRead);
      return retentionFromConfig(config);
    } catch (error) {
      // Unknown is safer than assuming 30 days or offering a client-side delete button.
      if (error instanceof MediaError && ['immich_error', 'feature_unavailable'].includes(error.code)) {
        return retentionFromConfig(null);
      }
      throw error;
    }
  }

  return {
    tags,
    createTag,
    updateTag,
    deleteTag,
    setTagAssets,
    duplicates,
    resolveDuplicates,
    emptyTrash,
    trashPolicy,
  };
}

export const libraryOrganizeValidation = Object.freeze({ tagCreateBody, tagUpdateBody, duplicateGroup, isUuid });


