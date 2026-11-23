// Card filtering is scoped to the caller's current Immich binding and device epoch.
export function cardFilter({ store, media }, userId) {
  const im = media.immich;
  const cfg = im.active() && im.immichConfig();
  const binding = store.immichBindings.get(userId);
  const user = store.users.getById(userId);
  if (!cfg || !binding || binding.status !== 'ok' || binding.serverId !== cfg.serverId || !binding.immichUserId || binding.createdAt == null || !user || user.disabled || !store.users.isFamily(userId)) return card => card;
  const phone = media.phoneSync;
  const scope = phone.scope(userId);
  const pending = phone.pendingIds(userId);
  const devices = new Map();
  const blocked = (deviceId, localId) => {
    const legacy = store.photoIntel.getAsset({ userId, deviceId, localId });
    if (legacy && pending.has(legacy.assetId)) return true;
    if (!devices.has(deviceId)) devices.set(deviceId, phone.db.prepare('SELECT epoch FROM nweb_phone_device WHERE scope=? AND id=?').get(scope, deviceId)?.epoch);
    const epoch = devices.get(deviceId);
    if (epoch === undefined) return false;
    const b = phone.binding(scope, deviceId, epoch, localId);
    const photo = b && phone.get(scope, 'photo', b.photoKey);
    return !!photo && phone.ids(photo).some(id => pending.has(id));
  };
  const serverId = im.viewer(userId).serverId;
  return async (card, deviceId = card?.deviceId) => {
    if (!card || !Array.isArray(card.localIds) || card.localIds.length > 500 || !card.localIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id)) || typeof deviceId !== 'string' || !deviceId.length || deviceId.length > 512 || /[\u0000-\u001f\u007f]/.test(deviceId)) return card;
    const localIds = card.localIds.filter(id => !blocked(deviceId, id));
    const kept = Array.isArray(card.assetIds) ? card.assetIds.filter(id => !pending.has(id)) : undefined;
    const dropped = kept ? phone.pairs.drop(serverId, kept) : null;
    const assetIds = kept?.filter(id => !dropped.has(id));
    return { ...card, localIds, ...(assetIds ? { assetIds } : {}) };
  };
}
