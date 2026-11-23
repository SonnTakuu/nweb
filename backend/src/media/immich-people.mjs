// Immich 3.4.1 人物 / 人脸写操作扩展。
//
// 只负责 6.5 / 6.6 在现有 Immich service 之上的新增写操作。人物列表、
// 人物详情、头像、照片详情和人物时间线继续走 immich-service.mjs，避免两套
// 访问策略、缓存和游标并存。父路由把本模块挂到 /api/photos 即可。
// Immich 的原生路径和请求体只在 media/immich.mjs 的 source adapter 中出现。

import { MediaError } from './service.mjs';

export const IMMICH_PEOPLE_PERMISSIONS = Object.freeze({
  read: 'person.read',
  update: 'person.update',
  statistics: 'person.statistics',
  merge: 'person.merge',
  reassign: 'person.reassign',
  faceRead: 'face.read',
  faceCreate: 'face.create',
  faceUpdate: 'face.update',
  faceDelete: 'face.delete',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_MERGE = 100;

function validId(value) { return typeof value === 'string' && UUID.test(value); }
function plainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function bad(message, field) { return new MediaError(400, 'bad_request', message, undefined, field ? { field } : undefined); }

/**
 * @param {object} options
 * @param {object} options.immich Existing createImmichService() result.
 * @param {() => number} [options.now]
 */
export function createImmichPeopleModule({ immich } = {}) {
  if (!immich || typeof immich.viewer !== 'function' || typeof immich.features !== 'function') {
    throw new TypeError('immich people module requires the Immich service');
  }

  function requirePeople(v) {
    if (!immich.features(v.userId)?.people) throw immich.ERR.featureUnavailable();
  }
  function requireFaces(v) {
    if (!immich.features(v.userId)?.faces) throw immich.ERR.featureUnavailable();
  }
  async function person(v, personId) {
    requirePeople(v);
    if (!validId(personId)) throw new MediaError(404, 'person_not_found', '没有这个人物');
    try {
      return await immich.getPerson(v, personId);
    } catch (error) {
      if (error instanceof MediaError && ['media_not_found', 'immich_error'].includes(error.code)) {
        throw new MediaError(404, 'person_not_found', '没有这个人物');
      }
      throw error;
    }
  }
  async function ownPhoto(v, assetId) {
    if (!validId(assetId)) throw new MediaError(404, 'media_not_found', '找不到这张照片');
    const item = await immich.visibleItem(v, assetId, {fresh: true});
    if (item.ownerId !== v.me || item.kind !== 'photo') throw new MediaError(403, 'not_owner', '只能修改自己的照片');
    return item;
  }
  async function call(v, fn, requiredPermissions) {
    return immich.call(fn, { viewer: v, requiredPermissions });
  }

  async function update(v, personId, patch) {
    if (patch.featureFaceAssetId) await ownPhoto(v, patch.featureFaceAssetId);
    return immich.patchPerson(v, personId, patch);
  }

  async function merge(v, ids) {
    requirePeople(v);
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_MERGE || ids.some((value) => !validId(value)) || new Set(ids).size !== ids.length) {
      throw bad('合并至少需要两个不同的人物');
    }
    await Promise.all(ids.map((personId) => person(v, personId)));
    const result = await call(v, () => v.src.mergePeople(v.cred, ids), [IMMICH_PEOPLE_PERMISSIONS.merge]);
    immich.clearCaches?.();
    if (!Array.isArray(result) || ids.some(id => !result.some(row => row.id === id && row.success === true))) {
      throw new MediaError(409, 'person_merge_incomplete', '部分人物未能合并，请刷新人物列表');
    }
    return { ids, result };
  }

  async function faceRows(v, assetId) {
    return call(v, () => v.src.faces(v.cred, assetId), [IMMICH_PEOPLE_PERMISSIONS.faceRead]);
  }
  async function faces(v, assetId) {
    requireFaces(v);
    const result = await immich.faces(v, assetId);
    return result?.faces ?? [];
  }

  async function createFace(v, payload) {
    requireFaces(v);
    if (!plainObject(payload) || !validId(payload.assetId) || !validId(payload.personId)) throw bad('人脸参数不完整');
    const item = await ownPhoto(v, payload.assetId);
    await person(v, payload.personId);
    const fields = ['x', 'y', 'width', 'height', 'imageWidth', 'imageHeight'];
    if (fields.some((field) => !Number.isInteger(payload[field])) || payload.imageWidth <= 0 || payload.imageHeight <= 0 || payload.width <= 0 || payload.height <= 0 ||
        payload.x < 0 || payload.y < 0 || payload.x + payload.width > payload.imageWidth || payload.y + payload.height > payload.imageHeight) {
      throw bad('人脸框不在照片范围内');
    }
    if (item.w > 0 && item.h > 0 && (payload.imageWidth !== item.w || payload.imageHeight !== item.h)) throw bad('人脸框的照片尺寸不匹配');
    await call(v, () => v.src.createFace(v.cred, {
      assetId: payload.assetId, personId: payload.personId, userId: v.me,
      x: payload.x, y: payload.y, width: payload.width, height: payload.height,
      imageWidth: payload.imageWidth, imageHeight: payload.imageHeight,
    }), [IMMICH_PEOPLE_PERMISSIONS.faceCreate]);
    immich.clearCaches?.();
    return { id: payload.assetId, faces: await faces(v, payload.assetId) };
  }

  async function reassignFace(v, assetId, faceId, personId) {
    requireFaces(v);
    await ownPhoto(v, assetId);
    await person(v, personId);
    if (!validId(faceId)) throw bad('人脸编号不合法');
    const current = await faceRows(v, assetId);
    if (!Array.isArray(current) || !current.some((face) => face?.id === faceId)) throw new MediaError(404, 'media_not_found', '找不到这张脸');
    await call(v, () => v.src.reassignFace(v.cred, personId, faceId), [IMMICH_PEOPLE_PERMISSIONS.faceUpdate]);
    immich.clearCaches?.();
    return { id: assetId, faces: await faces(v, assetId) };
  }

  async function deleteFace(v, assetId, faceId, force = false) {
    requireFaces(v);
    await ownPhoto(v, assetId);
    if (!validId(faceId)) throw bad('人脸编号不合法');
    const current = await faceRows(v, assetId);
    if (!Array.isArray(current) || !current.some((face) => face?.id === faceId)) throw new MediaError(404, 'media_not_found', '找不到这张脸');
    await call(v, () => v.src.deleteFace(v.cred, faceId, force === true), [IMMICH_PEOPLE_PERMISSIONS.faceDelete]);
    immich.clearCaches?.();
    return { id: assetId, faces: await faces(v, assetId) };
  }

  return { update, merge, createFace, reassignFace, deleteFace };
}



