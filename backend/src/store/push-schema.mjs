// T-056/APNs 设备偏好与静默上传唤醒槽。
//
// v59 的 APNs 表把 token/topic 当作唯一地址；同一 token 在沙盒、正式
// 环境可能同时存在，v65 重建为 token/topic/env 唯一，并保留已有投递
// 状态。偏好字段不含任何令牌或凭据。
export const PUSH_T056_MIGRATION = {
  version: 65,
  run(db) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nweb_push_apns'").get();
    if (!exists) return;
    db.exec('ALTER TABLE nweb_push_apns RENAME TO nweb_push_apns_v59');
    db.exec(`CREATE TABLE nweb_push_apns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token TEXT NOT NULL,
      env TEXT NOT NULL CHECK (env IN ('sandbox', 'production')),
      topic TEXT NOT NULL,
      device TEXT,
      lang TEXT,
      sora_enabled INTEGER CHECK (sora_enabled IS NULL OR sora_enabled IN (0, 1)),
      upload_enabled INTEGER CHECK (upload_enabled IS NULL OR upload_enabled IN (0, 1)),
      upload_start_minute INTEGER,
      upload_end_minute INTEGER,
      upload_time_zone TEXT,
      created_at INTEGER NOT NULL,
      last_ok_at INTEGER,
      fail_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      UNIQUE(token, topic, env)
    )`);
    db.exec(`INSERT INTO nweb_push_apns
      (id,user_id,token,env,topic,device,lang,sora_enabled,upload_enabled,upload_start_minute,upload_end_minute,upload_time_zone,created_at,last_ok_at,fail_count,next_attempt_at,revision)
      SELECT id,user_id,token,env,topic,device,lang,NULL,NULL,NULL,NULL,NULL,
        created_at,last_ok_at,fail_count,next_attempt_at,revision FROM nweb_push_apns_v59`);
    db.exec('DROP TABLE nweb_push_apns_v59');
    db.exec('CREATE INDEX nweb_push_apns_user ON nweb_push_apns (user_id)');
    db.exec(`CREATE TABLE IF NOT EXISTS nweb_push_apns_upload_slot (
      device_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      local_date TEXT NOT NULL,
      slot INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, user_id, local_date, slot)
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS nweb_push_apns_upload_slot_time ON nweb_push_apns_upload_slot (sent_at)');
  },
};
