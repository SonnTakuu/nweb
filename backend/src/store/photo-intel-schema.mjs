// 照片智能第一期；只使用 v55，尚未部署。
import { statements as pendingStatements } from './photo-pending-schema.mjs';
export const PHOTO_INTEL_MIGRATION = Object.freeze({
  version: 55,
  statements: [
    `CREATE TABLE nweb_photo_asset_binding (
      user_id INTEGER NOT NULL, device_id TEXT NOT NULL, local_id TEXT NOT NULL,
      asset_id TEXT NOT NULL, server_id TEXT, priority TEXT NOT NULL, updated_at INTEGER NOT NULL, intel_state TEXT,
      PRIMARY KEY (user_id, device_id, local_id)
    )`,
    `CREATE TABLE nweb_photo_intel (
      user_id INTEGER NOT NULL, device_id TEXT NOT NULL, local_id TEXT NOT NULL,
      asset_id TEXT, src TEXT NOT NULL, rev_json TEXT NOT NULL, data_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, device_id, local_id)
    )`,
    `CREATE INDEX nweb_photo_intel_asset ON nweb_photo_intel(user_id, asset_id)`,
    `CREATE TABLE nweb_photo_cards (
      user_id INTEGER NOT NULL, id TEXT NOT NULL, device_id TEXT NOT NULL,
      kind TEXT NOT NULL, event_id TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL,
      local_ids_json TEXT NOT NULL, source_local_ids_json TEXT NOT NULL DEFAULT '[]', reviewed_local_ids_json TEXT NOT NULL DEFAULT '[]', asset_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
      post_id TEXT, data_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, published_at INTEGER, snoozed_until INTEGER,
      PRIMARY KEY(user_id,device_id,id), UNIQUE(user_id,device_id,kind,event_id)
    )`,
    `CREATE INDEX nweb_photo_cards_interval ON nweb_photo_cards(user_id,kind,start,end)`,
    `CREATE TABLE nweb_photo_home (
      user_id INTEGER PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL,
      radius REAL NOT NULL, source TEXT NOT NULL
    )`,
    ...pendingStatements,
  ],
});
