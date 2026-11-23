// Called by the v61 migration; safe to call again during an upgrade.
export function migratePhoneSync(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS nweb_phone_receipt (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, device_id TEXT NOT NULL, epoch INTEGER NOT NULL,
    local_hash TEXT NOT NULL, revision INTEGER NOT NULL, version TEXT NOT NULL, role TEXT NOT NULL,
    sha1 TEXT NOT NULL, bytes INTEGER NOT NULL, asset_id TEXT NOT NULL, status TEXT NOT NULL, verified_at TEXT NOT NULL, month TEXT,
    UNIQUE(scope,device_id,epoch,local_hash,revision,version,role,sha1,bytes,asset_id));
    CREATE TABLE IF NOT EXISTS nweb_phone_backup_token (
    backup_device_id TEXT PRIMARY KEY, scope TEXT NOT NULL, phone_device_id TEXT NOT NULL, epoch INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS nweb_phone_pair (
    current_asset_id TEXT PRIMARY KEY, original_asset_id TEXT NOT NULL, server_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
    shows TEXT NOT NULL CHECK (shows IN ('current','original','both')), original_month TEXT, current_month TEXT,
    album_tries INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS nweb_phone_pair_original ON nweb_phone_pair(original_asset_id);
    CREATE INDEX IF NOT EXISTS nweb_phone_pair_server ON nweb_phone_pair(server_id, shows);`);
  db.exec(`CREATE TABLE IF NOT EXISTS nweb_phone_device (
    scope TEXT NOT NULL,
    id TEXT PRIMARY KEY NOT NULL,
    installation_id TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK (epoch >= 1),
    permission TEXT NOT NULL CHECK (permission IN ('full', 'limited', 'denied')),
    sync_state TEXT NOT NULL CHECK (sync_state IN ('baselining', 'ready', 'suspended')),
    data TEXT NOT NULL,
    UNIQUE (scope, installation_id)
  );
  CREATE TABLE IF NOT EXISTS nweb_phone_record (
    scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(scope,kind,id)
  );
  CREATE INDEX IF NOT EXISTS nweb_phone_item_list ON nweb_phone_record(scope,id,data) WHERE kind='item';
  CREATE INDEX IF NOT EXISTS nweb_phone_binding_list ON nweb_phone_record(scope,id,data) WHERE kind='binding';
  CREATE INDEX IF NOT EXISTS nweb_phone_photo_server_owner ON nweb_phone_record(json_extract(data,'$.serverId'),json_extract(data,'$.ownerId')) WHERE kind='photo';
  CREATE INDEX IF NOT EXISTS nweb_phone_receipt_created_asset ON nweb_phone_receipt(scope,asset_id) WHERE status='created'`);
}
