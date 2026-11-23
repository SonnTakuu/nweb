import { randomUUID } from 'node:crypto';

// Scope is supplied by the caller; never accept it from the client.
export function createPhoneStore({ db }) {
  const decode = (row) => row ? { deviceId: row.id, installationId: row.installation_id, epoch: row.epoch,
    permission: row.permission, syncState: row.sync_state, ...JSON.parse(row.data) } : null;
  const getDevice = (scope, id) => decode(db.prepare('SELECT * FROM nweb_phone_device WHERE scope = ? AND id = ?').get(scope, id));
  function registerDevice(scope, request) {
    const prior = db.prepare('SELECT * FROM nweb_phone_device WHERE scope = ? AND installation_id = ?').get(scope, request.installationId);
    if (prior) {
      if (prior.epoch !== request.epoch) throw Object.assign(new Error('设备代际不一致'), {code: 'epoch_conflict', status: 409});
      return { created: false, device: decode(prior) };
    }
    const id = randomUUID();
    const data = JSON.stringify({ deviceName: request.deviceName, lastAckSeq: 0, lastSyncedAt: null, baselineCompletedAt: null });
    db.prepare('INSERT INTO nweb_phone_device (scope,id,installation_id,epoch,permission,sync_state,data) VALUES (?,?,?,?,?,?,?)')
      .run(scope, id, request.installationId, request.epoch, request.permission, request.syncState, data);
    return { created: true, device: getDevice(scope, id) };
  }
  function updateDevice(scope, id, request) {
    const current = getDevice(scope, id);
    const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
    if (!current) fail('not_found', 404);
    if (request.epoch !== current.epoch && request.epoch !== current.epoch + 1) fail('epoch_conflict');
    const rebuilding = request.epoch !== current.epoch;
    if (!rebuilding && current.epochFrozen && request.syncState === 'ready') fail('baseline_required');
    if ((rebuilding && request.syncState !== 'baselining') || (request.syncState === 'ready' && (request.permission !== 'full' || (!current.baselineCompletedAt && !request.baselineCompletedAt)))) fail('baseline_required');
    const data = { deviceName: current.deviceName, lastAckSeq: rebuilding ? 0 : current.lastAckSeq,
      epochFrozen: rebuilding ? request.permission !== 'full' : Boolean(current.epochFrozen || request.permission !== 'full'),
      lastSyncedAt: rebuilding ? null : current.lastSyncedAt,
      baselineCompletedAt: rebuilding ? null : request.baselineCompletedAt ?? current.baselineCompletedAt };
    db.prepare('UPDATE nweb_phone_device SET epoch=?,permission=?,sync_state=?,data=? WHERE scope=? AND id=? AND epoch=?')
      .run(request.epoch, request.permission, request.syncState, JSON.stringify(data), scope, id, current.epoch);
    return getDevice(scope, id);
  }
  return { registerDevice, getDevice, updateDevice };
}
