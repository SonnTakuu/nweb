// T-368：家庭成员的动物形象与生日（契约：vendor/digitaq-core/src/festive/README.md）。
// 只加一张 nweb_ 表，不改 Memos 的 user 表；撤销＝DROP TABLE nweb_member_profile（再删 nweb_meta 里的 migration:101）。
// animal：digitaq-core festive 的 ANIMALS 之一；birthday：'MM-DD' / 'YYYY-MM-DD' / NULL。没有行＝都没设。
// 家庭固定形象（猫 Sora，不是账号）存在 nweb_instance_setting 的 'family.mascot'（{ name, animal }）。

export const MEMBER_PROFILE_MIGRATION = Object.freeze({
  version: 101,
  statements: [
    `CREATE TABLE nweb_member_profile (
      user_id INTEGER PRIMARY KEY,
      animal TEXT,
      birthday TEXT,
      updated_ts INTEGER NOT NULL
    )`,
  ],
});

export const MASCOT_KEY = 'family.mascot';

// T-369：生日只有一个来源＝账户对应 person 节点的 birth_date（无年存 '--MM-DD'）；nweb_member_profile.birthday 列不再读写。
// 对外（admin 路由、today-skin）仍是 'MM-DD' / 'YYYY-MM-DD'。
const toPerson = (b) => (b === null || b === undefined ? null : /^\d{2}-\d{2}$/.test(b) ? `--${b}` : b);
const fromPerson = (b) => (b ? b.replace(/^--/, '') : null);

export function createMemberProfiles(db) {
  const node = (userId) => db.prepare('SELECT id, birth_date FROM nweb_person WHERE user_id = ? AND deleted_at IS NULL').get(userId);
  const get = (userId) => {
    const r = db.prepare('SELECT animal FROM nweb_member_profile WHERE user_id = ?').get(userId);
    return { animal: r?.animal ?? null, birthday: fromPerson(node(userId)?.birth_date) };
  };
  // changes 里没有的字段不动（undefined）；null ＝清空。调用方已校验过值。actorId＝改动的人，记进 updated_by（资料页的「代填」横幅用）。
  const set = (userId, { animal, birthday }, actorId = null) => {
    const at = Math.floor(Date.now() / 1000);
    const cur = db.prepare('SELECT animal FROM nweb_member_profile WHERE user_id = ?').get(userId);
    db.prepare(`INSERT INTO nweb_member_profile (user_id, animal, updated_by, updated_ts) VALUES (?, ?, ?, ?)
                ON CONFLICT (user_id) DO UPDATE SET animal = excluded.animal, updated_by = excluded.updated_by, updated_ts = excluded.updated_ts`)
      .run(userId, animal === undefined ? cur?.animal ?? null : animal, actorId, at);
    if (birthday === undefined) return;
    const n = node(userId);
    if (n) db.prepare('UPDATE nweb_person SET birth_date = ?, updated_at = ? WHERE id = ?').run(toPerson(birthday), at, n.id);
    else if (birthday !== null) {
      const u = db.prepare('SELECT nickname, username FROM user WHERE id = ?').get(userId);
      db.prepare(`INSERT INTO nweb_person (name, birth_date, user_id, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'family', ?, ?, ?)`)
        .run((u?.nickname || u?.username || '').slice(0, 40), toPerson(birthday), userId, actorId ?? userId, at, at);
    }
  };
  // T-369：这张附件是不是该成员当前设为头像的图（imageId 是附件 uid）；files.mjs 用它给同实例家人开只读缩略图。
  const hasAvatar = (userId, uid) => Boolean(db.prepare("SELECT 1 FROM nweb_member_profile WHERE user_id = ? AND json_extract(avatar, '$.imageId') = ?").get(userId, uid));
  return { get, set, hasAvatar };
}
