export const RELATIONS_MIGRATION = {
  version: 62,
  statements: [
    `CREATE TABLE nweb_person (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, birth_date TEXT, user_id INTEGER,
      scope TEXT NOT NULL CHECK (scope IN ('family','private') AND (user_id IS NULL OR scope = 'family')),
      created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
    )`,
    `CREATE UNIQUE INDEX nweb_person_user ON nweb_person(user_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE nweb_person_face (
      id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES nweb_person(id),
      server_id TEXT NOT NULL, immich_user_id TEXT NOT NULL, immich_person_id TEXT NOT NULL,
      linked_by INTEGER NOT NULL, linked_at INTEGER NOT NULL, deleted_at INTEGER
    )`,
    `CREATE UNIQUE INDEX nweb_person_face_source ON nweb_person_face(server_id, immich_user_id, immich_person_id) WHERE deleted_at IS NULL`,
    `CREATE INDEX nweb_person_face_node ON nweb_person_face(person_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE nweb_person_edge (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, from_id INTEGER NOT NULL REFERENCES nweb_person(id),
      to_id INTEGER NOT NULL REFERENCES nweb_person(id), date TEXT, date_kind TEXT NOT NULL,
      ended INTEGER NOT NULL CHECK (ended IN (0,1)), scope TEXT NOT NULL CHECK (scope = 'family'),
      created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
      CHECK (from_id <> to_id AND (kind = 'parent' OR from_id < to_id)),
      CHECK ((kind = 'parent' AND date_kind = 'birth' AND date IS NULL AND ended = 0)
          OR (kind = 'partner' AND date_kind IN ('met','married'))
          OR (kind = 'friend' AND date_kind = 'known' AND ended = 0))
    )`,
    `CREATE UNIQUE INDEX nweb_person_edge_pair ON nweb_person_edge(min(from_id,to_id),max(from_id,to_id)) WHERE deleted_at IS NULL`,
    `CREATE INDEX nweb_person_edge_from ON nweb_person_edge(from_id) WHERE deleted_at IS NULL`,
    `CREATE INDEX nweb_person_edge_to ON nweb_person_edge(to_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE nweb_person_log (
      id INTEGER PRIMARY KEY, actor_id INTEGER NOT NULL, operation TEXT NOT NULL,
      created_at INTEGER NOT NULL, changes TEXT NOT NULL, undone_at INTEGER
    )`,
  ],
};

// v102（T-369）：动物形象沿用 T-368 的 nweb_member_profile.animal，这里只给它加头像和最后改动人；
// 亲子线带 role（father|mother，可空）以分父系／母系。
export const PROFILE_MIGRATION = {
  version: 102,
  statements: [
    `ALTER TABLE nweb_member_profile ADD COLUMN avatar TEXT`,
    `ALTER TABLE nweb_member_profile ADD COLUMN updated_by INTEGER`,
    `ALTER TABLE nweb_person_edge ADD COLUMN role TEXT CHECK (role IN ('father','mother'))`,
  ],
};
