// 照片备份（BI3，13-Immich接入-架构与接口约定.md §5.6、§5.7、§6.7；17-照片后台上传-服务端要求.md；20-照片备份-服务端交付说明.md）的表与 SQL：
//   nweb_backup_device   设备备份令牌（17 §2）：只存令牌的 SHA-256。令牌绑在「成员 + 签发时的 Immich 绑定」上：
//                        server_id / immich_user_id / bound_at（= 当时绑定行的 created_at）。解绑后重绑会生成新的绑定行 → bound_at 对不上 → 令牌作废；
//                        不解绑直接换成别的 Immich 账号 → immich_user_id 对不上 → 409 account_changed。吊销 = 删行。
//   nweb_backup_live     实况照片两半的配对（13 §5.7）：按成员 + 服务器 + 组号（手机给的 X-NWEB-Live 的 SHA-256，不存原文）记两半各自的 Immich 条目 id。
//   nweb_backup_upload   续传会话（17 §3）：一次「手机 → NWEB」的上传。字节在临时文件里（路径由 media/backup-service.mjs 按 id 算），
//                        这里只记元数据、偏移（参考值，真偏移以临时文件长度为准）、完成后的结果。
//   nweb_backup_report   各台设备最近一次上报的备份进度（POST /api/photos/backup/report），给「设置 › 照片 › 备份」在别的设备上看。
// 建表迁移 v53 在 store/backup-schema.mjs（v52 被 projects 线占了）。

import { writeTx } from '../db.mjs';
export { BACKUP_MIGRATION } from './backup-schema.mjs';

const parse = (s, dflt) => { try { const v = JSON.parse(s); return v ?? dflt; } catch { return dflt; } };

export function createBackupStore(db, { now = () => Date.now() } = {}) {
  const sec = () => Math.floor(now() / 1000);

  // ---- 设备令牌 ----
  const devRow = (r) => r && ({
    id: r.id, userId: r.user_id, tokenHash: r.token_hash, deviceName: r.device_name, purpose: r.purpose, serverId: r.server_id,
    immichUserId: r.immich_user_id, boundAt: r.bound_at, createdAt: r.created_at, lastUsedAt: r.last_used_at,
  });
  const devices = {
    // 同一个事务里数数量，超了抛 limitError()。
    add(d, { max, limitError }) {
      writeTx(db, () => {
        const n = db.prepare('SELECT count(*) AS n FROM nweb_backup_device WHERE user_id = ?').get(d.userId).n;
        if (n >= max) throw limitError();
        db.prepare(`INSERT INTO nweb_backup_device (id, user_id, token_hash, device_name, purpose, server_id, immich_user_id, bound_at, created_at, last_used_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(d.id, d.userId, d.tokenHash, d.deviceName, d.purpose, d.serverId, d.immichUserId, d.boundAt, sec());
      });
      return devices.get(d.id);
    },
    get: (id) => devRow(db.prepare('SELECT * FROM nweb_backup_device WHERE id = ?').get(id)),
    byHash: (hash) => devRow(db.prepare('SELECT * FROM nweb_backup_device WHERE token_hash = ?').get(hash)),
    list: (userId) => db.prepare('SELECT * FROM nweb_backup_device WHERE user_id = ? ORDER BY created_at DESC, id').all(userId).map(devRow),
    remove: (userId, id) => writeTx(db, () => db.prepare('DELETE FROM nweb_backup_device WHERE user_id = ? AND id = ?').run(userId, id).changes),
    removeUser: (userId) => writeTx(db, () => db.prepare('DELETE FROM nweb_backup_device WHERE user_id = ?').run(userId).changes),
    removeAll: () => writeTx(db, () => db.prepare('DELETE FROM nweb_backup_device').run().changes),
    touch: (id, t = sec()) => { try { db.prepare('UPDATE nweb_backup_device SET last_used_at = ? WHERE id = ?').run(t, id); } catch {} },
    // 管理员看的：每人几台、最近一次使用（不给设备名、不给令牌的任何部分）。
    counts: () => db.prepare('SELECT user_id, count(*) AS n, max(last_used_at) AS last FROM nweb_backup_device GROUP BY user_id').all()
      .map((r) => ({ userId: r.user_id, devices: r.n, lastUsedAt: r.last || 0 })),
  };

  // ---- 实况配对 ----
  const liveRow = (r) => r && ({ photo: r.photo_asset_id, video: r.video_asset_id, linked: r.linked === 1 });
  const live = {
    get: (k) => liveRow(db.prepare('SELECT * FROM nweb_backup_live WHERE user_id = ? AND server_id = ? AND immich_user_id = ? AND live_hash = ?').get(k.userId, k.serverId, k.immichUserId, k.hash)),
    // half：'photo' | 'video'。换了条目 id（同一组重新传）时 linked 归零。
    set(k, half, assetId) {
      const t = sec();
      const col = half === 'video' ? 'video_asset_id' : 'photo_asset_id';
      writeTx(db, () => {
        db.prepare(`INSERT INTO nweb_backup_live (user_id, server_id, immich_user_id, live_hash, ${col}, linked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
                    ON CONFLICT (user_id, server_id, immich_user_id, live_hash) DO UPDATE SET
                      linked = CASE WHEN nweb_backup_live.${col} IS excluded.${col} THEN nweb_backup_live.linked ELSE 0 END,
                      ${col} = excluded.${col}, updated_at = excluded.updated_at`)
          .run(k.userId, k.serverId, k.immichUserId, k.hash, assetId, t, t);
      });
      return live.get(k);
    },
    markLinked: (k) => writeTx(db, () => db.prepare('UPDATE nweb_backup_live SET linked = 1, updated_at = ? WHERE user_id = ? AND server_id = ? AND immich_user_id = ? AND live_hash = ?')
      .run(sec(), k.userId, k.serverId, k.immichUserId, k.hash).changes),
  };

  // ---- 续传会话 ----
  const upRow = (r) => r && ({
    id: r.id, userId: r.user_id, deviceId: r.device_id, meta: parse(r.meta_json, {}), length: r.length, offset: r.received, interop: r.interop, style: r.style,
    result: r.result_json ? parse(r.result_json, null) : null, createdAt: r.created_at, updatedAt: r.updated_at,
  });
  const uploads = {
    insert(u) {
      const t = sec();
      writeTx(db, () => db.prepare(`INSERT INTO nweb_backup_upload (id, user_id, device_id, meta_json, length, received, interop, style, result_json, created_at, updated_at)
                                    VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)`).run(u.id, u.userId, u.deviceId ?? null, JSON.stringify(u.meta ?? {}), u.length ?? null, u.interop ?? '', u.style ?? 'complete', t, t));
      return uploads.get(u.id);
    },
    get: (id) => upRow(db.prepare('SELECT * FROM nweb_backup_upload WHERE id = ?').get(id)),
    listUser: (userId) => db.prepare('SELECT id FROM nweb_backup_upload WHERE user_id = ?').all(userId).map((r) => r.id),
    update(id, { offset, length, result }) {
      const sets = ['updated_at = ?']; const args = [sec()];
      if (offset !== undefined) { sets.push('received = ?'); args.push(offset); }
      if (length !== undefined) { sets.push('length = ?'); args.push(length); }
      if (result !== undefined) { sets.push('result_json = ?'); args.push(result === null ? null : JSON.stringify(result)); }
      writeTx(db, () => db.prepare(`UPDATE nweb_backup_upload SET ${sets.join(', ')} WHERE id = ?`).run(...args, id));
    },
    remove: (id) => writeTx(db, () => db.prepare('DELETE FROM nweb_backup_upload WHERE id = ?').run(id).changes),
    // 没收完的（result 为空）。
    countOpen: (userId) => db.prepare('SELECT count(*) AS n FROM nweb_backup_upload WHERE user_id = ? AND result_json IS NULL').get(userId).n,
    inactive: () => db.prepare(`SELECT b.id FROM nweb_backup_upload b LEFT JOIN user u ON u.id=b.user_id
      WHERE u.id IS NULL OR u.row_status != 'NORMAL'`).all().map((r) => r.id),
    // 过期的：updated_at 早于 before（秒）。
    expired: (before) => db.prepare('SELECT id FROM nweb_backup_upload WHERE updated_at < ?').all(before).map((r) => r.id),
    ids: () => new Set(db.prepare('SELECT id FROM nweb_backup_upload').all().map((r) => r.id)),
    removeUser: (userId) => writeTx(db, () => db.prepare('DELETE FROM nweb_backup_upload WHERE user_id = ?').run(userId).changes),
  };

  // ---- 进度上报 ----
  const reports = {
    get: (userId, key) => db.prepare('SELECT updated_at FROM nweb_backup_report WHERE user_id = ? AND device_key = ?').get(userId, key) ?? null,
    put(userId, key, r) {
      const t = sec();
      writeTx(db, () => db.prepare(`INSERT INTO nweb_backup_report (user_id, device_key, device_name, model, os, counts_json, last_run_at, last_run_kind, updated_at)
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT (user_id, device_key) DO UPDATE SET device_name = excluded.device_name, model = excluded.model, os = excluded.os,
                                      counts_json = excluded.counts_json, last_run_at = excluded.last_run_at, last_run_kind = excluded.last_run_kind, updated_at = excluded.updated_at`)
        .run(userId, key, r.deviceName, r.model, r.os, JSON.stringify(r.counts ?? {}), r.lastRunAt ?? null, r.lastRunKind ?? null, t));
    },
    list: (userId) => db.prepare('SELECT * FROM nweb_backup_report WHERE user_id = ? ORDER BY updated_at DESC').all(userId).map((r) => ({
      deviceKey: r.device_key, deviceName: r.device_name, model: r.model, os: r.os, counts: parse(r.counts_json, {}), lastRunAt: r.last_run_at, lastRunKind: r.last_run_kind,
      reportedAt: new Date(r.updated_at * 1000).toISOString(),
    })),
  };

  return { devices, live, uploads, reports };
}
