export const PHOTO_EDIT_MIGRATION = {
 version:68,
 statements:[
 `CREATE TABLE nweb_photo_edit_photo (
 server_id TEXT NOT NULL, owner_id TEXT NOT NULL, id TEXT NOT NULL,
 current_asset_id TEXT NOT NULL, baseline_asset_id TEXT, original_json TEXT, previous_json TEXT, delete_boot_id TEXT, revision INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(server_id,id))`,
 `CREATE TABLE nweb_photo_edit_alias (
 server_id TEXT NOT NULL, asset_id TEXT NOT NULL, photo_id TEXT NOT NULL, owner_id TEXT NOT NULL,
 PRIMARY KEY(server_id,asset_id))`,
 `CREATE INDEX nweb_photo_edit_alias_photo ON nweb_photo_edit_alias(server_id,photo_id)`,
 `CREATE TABLE nweb_photo_edit_operation (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, server_id TEXT NOT NULL, owner_id TEXT NOT NULL,
 photo_id TEXT NOT NULL, state TEXT NOT NULL, payload_json TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
 `CREATE UNIQUE INDEX nweb_photo_edit_one_active ON nweb_photo_edit_operation(server_id,photo_id)
 WHERE state NOT IN ('committed','cancelled','failed','abandoned')`,
 `CREATE INDEX nweb_photo_edit_user ON nweb_photo_edit_operation(user_id,state)`
 ]
};
