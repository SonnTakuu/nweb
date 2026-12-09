// 建库与迁移：空库上建出的 Memos 表和 0.26.2 的 LATEST.sql 逐表逐列一致；版本标记；已有 Memos 库不重建；迁移编号与回滚；
// 「SQL 只在 store 层」的代码检查。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { migrate, MIGRATIONS, DbError, openDb, MEMOS_TABLES, MEMOS_SCHEMA_SQL, MEMOS_SCHEMA_VERSION } from '../../src/db.mjs';
import { decodeProto } from '../../src/store/codec.mjs';
import { tempDb, MEMOS_SCHEMA, FIXTURES } from './helpers.mjs';

const EXPECTED = JSON.parse(readFileSync(join(FIXTURES, 'memos-0.26.2-schema.json'), 'utf8')).tables;

function describeTables(db, tables) {
  const out = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_xinfo("${t}")`).all().map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value, pk: c.pk }));
    const unique = db.prepare(`PRAGMA index_list("${t}")`).all().filter((i) => i.unique && i.origin !== 'pk')
      .map((i) => db.prepare(`PRAGMA index_info("${i.name}")`).all().map((x) => x.name).join(',')).sort();
    const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(t).sql;
    const checks = [...sql.matchAll(/CHECK \(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)].map((m) => m[1]);
    out[t] = { columns: cols, unique, checks, autoincrement: /AUTOINCREMENT/.test(sql) };
  }
  return out;
}

test('夹具自洽：预期结构就是 LATEST.sql 建出来的；src 里的建库脚本与夹具正文相同', () => {
  const mem = new DatabaseSync(':memory:');
  mem.exec(MEMOS_SCHEMA);
  assert.deepEqual(describeTables(mem, MEMOS_TABLES), EXPECTED);
  const body = (s) => s.split('\n').filter((l) => !l.startsWith('-- 来源') && !l.startsWith('-- 本文件') && !l.startsWith('-- 用 git show')).join('\n');
  assert.equal(body(MEMOS_SCHEMA_SQL), body(MEMOS_SCHEMA));
});

test('空库首启：0.26.2 的 10 张表逐表逐列与 LATEST.sql 一致；写入版本标记和默认实例设置；nweb_ 表和索引齐全', () => {
  const t = tempDb();
  try {
    assert.equal(migrate(t.db), MIGRATIONS.at(-1).version);
    assert.deepEqual(Object.keys(EXPECTED).sort(), [...MEMOS_TABLES].sort());
    const actual = describeTables(t.db, MEMOS_TABLES);
    for (const table of MEMOS_TABLES) {
      assert.deepEqual(actual[table].columns, EXPECTED[table].columns, `${table} 的列`);
      assert.deepEqual(actual[table].unique, EXPECTED[table].unique, `${table} 的唯一约束`);
      assert.deepEqual(actual[table].checks, EXPECTED[table].checks, `${table} 的 CHECK`);
      assert.equal(actual[table].autoincrement, EXPECTED[table].autoincrement, `${table} 的 AUTOINCREMENT`);
    }
    // 没有外键、没有触发器、没有视图（和 0.26.2 一样）
    assert.equal(t.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type IN ('trigger','view')`).get().n, 0);
    for (const table of MEMOS_TABLES) assert.equal(t.db.prepare(`PRAGMA foreign_key_list("${table}")`).all().length, 0);
    // 版本标记（照 store/migrator.go：0.26 目录最后一个文件 04__ → 0.26.5）
    const settings = Object.fromEntries(t.db.prepare('SELECT name, value FROM system_setting').all().map((r) => [r.name, r.value]));
    assert.equal(settings.BASIC, `{"schemaVersion":"${MEMOS_SCHEMA_VERSION}"}`);
    assert.equal(MEMOS_SCHEMA_VERSION, '0.26.5');
    assert.equal(settings.GENERAL, '{"disallowUserRegistration":true}');
    assert.deepEqual(decodeProto('InstanceMemoRelatedSetting', settings.MEMO_RELATED).reactions, ['👍', '👎', '❤️', '🎉', '😄', '😕', '😢', '😡']);
    assert.equal(settings.STORAGE, '{"storageType":"LOCAL","filepathTemplate":"assets/{timestamp}_{filename}","uploadSizeLimitMb":"30"}');
    const nweb = t.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'nweb\\_%' ESCAPE '\\' ORDER BY name`).all().map((r) => r.name);
    assert.deepEqual(nweb.filter((n) => !n.startsWith('nweb_chat_')), ['nweb_attachment_geo', 'nweb_attachment_meta',
      'nweb_backup_device', 'nweb_backup_live', 'nweb_backup_report', 'nweb_backup_upload', // v53（BI3）：照片备份
      'nweb_candidate', 'nweb_collab_card', 'nweb_collab_client_op', 'nweb_collab_event', 'nweb_collab_file', 'nweb_collab_idea', 'nweb_collab_inbox', 'nweb_collab_line', 'nweb_collab_message', 'nweb_collab_op', 'nweb_collab_project', 'nweb_collab_state', 'nweb_collab_step', 'nweb_collab_ticket', 'nweb_collab_token',
      'nweb_emby_binding', 'nweb_family_share', 'nweb_geo_cache', 'nweb_geo_usage', 'nweb_idp_binding', 'nweb_immich_binding', 'nweb_instance_setting', 'nweb_isolated_user', 'nweb_media_state', 'nweb_media_used', 'nweb_member_profile',
      'nweb_memo_fts', 'nweb_memo_fts_config', 'nweb_memo_fts_content', 'nweb_memo_fts_data', 'nweb_memo_fts_docsize', 'nweb_memo_fts_idx', // v42 全文索引（FTS5 的影子表）
      'nweb_memo_location', 'nweb_memos_token', 'nweb_meta', 'nweb_person', 'nweb_person_edge', 'nweb_person_face', 'nweb_person_log', 'nweb_phone_backup_token', 'nweb_phone_device', 'nweb_phone_pair', 'nweb_phone_receipt', 'nweb_phone_record', 'nweb_photo_asset_binding', 'nweb_photo_cards', 'nweb_photo_edit_alias', 'nweb_photo_edit_operation', 'nweb_photo_edit_photo', 'nweb_photo_home', 'nweb_photo_intel', 'nweb_photo_pending_refs', 'nweb_photo_post_ref', 'nweb_photo_protect', 'nweb_play_group', 'nweb_play_group_ep', 'nweb_play_group_member', 'nweb_play_group_own_report', 'nweb_post_coedit', 'nweb_post_fav', 'nweb_post_media_ref', 'nweb_post_ref_bound', 'nweb_post_revisions', 'nweb_push_apns', 'nweb_push_apns_upload_slot', 'nweb_push_sub',
      'nweb_reco_audit', 'nweb_reco_event', 'nweb_reco_feedback', 'nweb_reco_pick', 'nweb_reco_pref', 'nweb_reco_signal', // v49（R1）：视频推荐
      'nweb_session', 'nweb_set', 'nweb_set_item',
      'nweb_shortcut', 'nweb_shot_batch', 'nweb_shot_flag', 'nweb_shot_seen', 'nweb_sora_event', 'nweb_sora_preference_event', 'nweb_sora_write_call', 'nweb_sora_write_group', 'nweb_tag_job', 'nweb_user_setting',
      'nweb_video_capture', 'nweb_video_file', 'nweb_video_job', 'nweb_video_upload', // v48（0.6.11）：视频上传 / 截取 / 拍摄；v50：Immich 绑定、保护名单、仍被引用
      'nweb_webhook_delivery', // v43：SSO 绑定、webhook 投递队列
      'nweb_work_card', 'nweb_work_project', 'nweb_work_snapshot', 'nweb_work_state', 'nweb_work_token']); // v52：聊天里的「项目」（docs/18b）
    // NWeb 加的索引都叫 nweb_ 开头，不和 Memos 的对象混
    const idx = t.db.prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL`).all();
    assert.ok(idx.every((i) => i.name.startsWith('nweb_') || i.name.startsWith('dq_wish_')), JSON.stringify(idx));
    assert.ok(idx.some((i) => i.tbl_name === 'memo'));
    // 第二次启动：不报错、什么都不变
    const before = JSON.stringify(t.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all()) + JSON.stringify(t.db.prepare('SELECT * FROM system_setting').all());
    migrate(t.db);
    assert.equal(JSON.stringify(t.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all()) + JSON.stringify(t.db.prepare('SELECT * FROM system_setting').all()), before);
  } finally {
    t.cleanup();
  }
});

test('v63 旧液态玻璃档位迁移保持不变：0→2，1/2/3→3', () => {
  for (const [oldGlass, newGlass] of [[0, 2], [1, 3], [2, 3], [3, 3]]) {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 62));
      t.db.prepare("INSERT INTO nweb_instance_setting (key, value_json, updated_at, updated_by) VALUES ('instance.appearance', ?, 1, NULL)")
        .run(JSON.stringify({ theme: 'mint', glass: oldGlass }));
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 63)), 63);
      assert.deepEqual(JSON.parse(t.db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.appearance'").get().value_json), { theme: 'mint', glass: newGlass });
    } finally { t.cleanup(); }
  }
});

test('v69 一次迁移 v68 库里的旧液态玻璃值：实例和用户的 0/1/2/3 都变成 15，新刻度保留且第二次无改动', () => {
  for (const oldGlass of [0, 1, 2, 3]) {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 68));
      t.db.prepare("INSERT INTO nweb_instance_setting (key, value_json, updated_at, updated_by) VALUES ('instance.appearance', ?, 1, NULL)")
        .run(JSON.stringify({ theme: 'mint', glass: oldGlass }));
      t.db.prepare("INSERT INTO nweb_user_setting (user_id, key, value, updated_ts) VALUES (1, 'glass', ?, 1), (2, 'appearance', ?, 2), (3, 'theme.glass', ?, 3), (4, 'glass', ?, 4), (5, 'theme', ?, 5), (6, 'appearance', ?, 6)")
        .run(JSON.stringify(oldGlass), JSON.stringify({ theme: 'dark', glass: oldGlass }), JSON.stringify(oldGlass), JSON.stringify(50), JSON.stringify('1'), JSON.stringify(50));
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 69)), 69);
      assert.deepEqual(JSON.parse(t.db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.appearance'").get().value_json), { theme: 'mint', glass: 15 });
      assert.deepEqual(t.db.prepare("SELECT user_id, key, value FROM nweb_user_setting ORDER BY user_id").all().map((row) => ({ ...row })), [
        { user_id: 1, key: 'glass', value: '15' },
        { user_id: 2, key: 'appearance', value: JSON.stringify({ theme: 'dark', glass: 15 }) },
        { user_id: 3, key: 'theme.glass', value: '15' },
        { user_id: 4, key: 'glass', value: '50' },
        { user_id: 5, key: 'theme', value: '"1"' },
        { user_id: 6, key: 'appearance', value: '50' },
      ]);
      assert.equal(t.db.prepare("SELECT count(*) AS n FROM nweb_meta WHERE key = 'migration:69'").get().n, 1);
      const before = {
        instance: t.db.prepare("SELECT value_json, updated_at, updated_by FROM nweb_instance_setting WHERE key = 'instance.appearance'").get(),
        users: t.db.prepare('SELECT user_id, key, value, updated_ts FROM nweb_user_setting ORDER BY user_id').all().map((row) => ({ ...row })),
      };
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 69)), 69);
      assert.deepEqual({
        instance: t.db.prepare("SELECT value_json, updated_at, updated_by FROM nweb_instance_setting WHERE key = 'instance.appearance'").get(),
        users: t.db.prepare('SELECT user_id, key, value, updated_ts FROM nweb_user_setting ORDER BY user_id').all().map((row) => ({ ...row })),
      }, before);
    } finally { t.cleanup(); }
  }
});

test('v70 共享候选只给既有候选行加草稿 uid / 分组索引，不复制正文、媒体或 ACL 表', () => {
  const t = tempDb();
  try {
    migrate(t.db, MIGRATIONS.filter((m) => m.version <= 68));
    const before = t.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name LIKE 'nweb_candidate_%'").all().map((r) => r.name).sort();
    assert.deepEqual(before, ['nweb_candidate_active']);
    migrate(t.db, MIGRATIONS.filter((m) => m.version <= 70));
    const columns = t.db.prepare('PRAGMA table_xinfo(nweb_candidate)').all().map((r) => r.name);
    assert.deepEqual(columns.slice(-5), ['group_id', 'draft_post_id', 'notify_claimed', 'kind', 'deferred_members_json']);
    const index = t.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND name='nweb_candidate_group'").get();
    assert.match(index.sql, /\(group_id, user_id, state\)/);
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('nweb_candidate_group','nweb_candidate_photo','nweb_candidate_member')").get().n, 0);
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='nweb_sora_event'").get().n, 1);
    const after = JSON.stringify(t.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') AND name LIKE 'nweb_candidate%' ORDER BY name").all());
    migrate(t.db, MIGRATIONS.filter((m) => m.version <= 70));
    assert.equal(JSON.stringify(t.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') AND name LIKE 'nweb_candidate%' ORDER BY name").all()), after);
  } finally { t.cleanup(); }
});

test('v62→v83 全链路顺序稳定：v63 先完成旧四档归并，v69 再转换连续色调，v70 候选扩展，v71 写作账本，v82/83 手记偏好与索引', () => {
  const t = tempDb();
  try {
    migrate(t.db, MIGRATIONS.filter((m) => m.version <= 62));
    t.db.prepare("INSERT INTO nweb_instance_setting (key, value_json, updated_at, updated_by) VALUES ('instance.appearance', ?, 1, NULL)")
      .run(JSON.stringify({ theme: 'mint', glass: 0 }));
    assert.equal(migrate(t.db), 105);
    assert.deepEqual(JSON.parse(t.db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.appearance'").get().value_json), { theme: 'mint', glass: 15 });
    assert.equal(t.db.prepare("SELECT value FROM nweb_meta WHERE key = 'schema_version'").get().value, '105');
  } finally { t.cleanup(); }
});

test('已有 Memos 0.26 表的库（以后迁移过来的情形）：不重建、不改数据和设置；版本不是 0.26.x 或表不全时拒绝', () => {
  const t = tempDb();
  try {
    t.db.exec(MEMOS_SCHEMA);
    t.db.exec(`INSERT INTO system_setting (name, value) VALUES ('BASIC', '{"secretKey":"k","schemaVersion":"0.26.5"}'), ('GENERAL', '{}');
               INSERT INTO user (username, role, password_hash) VALUES ('old', 'HOST', '$2a$10$x');
               INSERT INTO memo (uid, creator_id, content) VALUES ('m1', 1, 'hi');`);
    const before = JSON.stringify([t.db.prepare('SELECT * FROM user').all(), t.db.prepare('SELECT * FROM memo').all(), t.db.prepare('SELECT * FROM system_setting').all()]);
    migrate(t.db);
    assert.equal(JSON.stringify([t.db.prepare('SELECT * FROM user').all(), t.db.prepare('SELECT * FROM memo').all(), t.db.prepare('SELECT * FROM system_setting').all()]), before);
  } finally {
    t.cleanup();
  }
  const v = tempDb();
  try {
    v.db.exec(MEMOS_SCHEMA);
    v.db.exec(`INSERT INTO system_setting (name, value) VALUES ('BASIC', '{"schemaVersion":"0.27.0"}')`);
    assert.throws(() => migrate(v.db), (e) => e instanceof DbError && /0\.26/.test(e.message));
    assert.equal(v.db.prepare(`SELECT count(*) AS n FROM nweb_meta WHERE key = 'migration:20'`).get().n, 0);
  } finally {
    v.cleanup();
  }
  const p = tempDb();
  try {
    p.db.exec('CREATE TABLE user (id INTEGER)');
    assert.throws(() => migrate(p.db), (e) => e instanceof DbError && /user/.test(e.message));
    assert.equal(p.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'memo'`).get().n, 0);
  } finally {
    p.cleanup();
  }
});

test('迁移失败整体回滚', () => {
  const t = tempDb();
  try {
    const bad = [{ version: 1, statements: ['CREATE TABLE nweb_x (a INTEGER)', 'THIS IS NOT SQL'] }];
    assert.throws(() => migrate(t.db, bad), DbError);
    assert.equal(t.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'nweb_x'`).get().n, 0);
    assert.equal(t.db.prepare(`SELECT count(*) AS n FROM nweb_meta`).get().n, 0);
  } finally {
    t.cleanup();
  }
});

test('迁移按「已执行集合」判断：已跑过 v20 的库，后合并进来的小编号（v7）也会补执行；第 1 段只有 schema_version 的旧库照常识别', () => {
  const t = tempDb();
  try {
    migrate(t.db);
    const later = [...MIGRATIONS, { version: 7, statements: ['CREATE TABLE nweb_media_x (id INTEGER)'] }];
    migrate(t.db, later);
    assert.equal(t.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'nweb_media_x'`).get().n, 1);
    migrate(t.db, later); // 不重复执行
  } finally {
    t.cleanup();
  }
  const old = tempDb();
  try {
    // 模拟第 1 段：v1–v5 用旧方式执行过，只记了 schema_version = 5
    for (const m of MIGRATIONS.filter((x) => x.version <= 5)) for (const sql of m.statements) old.db.exec(sql);
    old.db.exec(`CREATE TABLE nweb_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO nweb_meta VALUES ('schema_version', '5')`);
    migrate(old.db);
    assert.equal(old.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'memo'`).get().n, 1);
    assert.equal(old.db.prepare(`SELECT value FROM nweb_meta WHERE key = 'schema_version'`).get().value, String(MIGRATIONS.at(-1).version));
  } finally {
    old.cleanup();
  }
});

test('库文件可以不存在（首启新建），但所在目录不存在就报错', () => {
  assert.throws(() => openDb('/nonexistent/dir/nweb.db'), DbError);
});

// 代码层面的保证：路由层不写 SQL；碰 Memos 结构表的 SQL 只在 src/store/ 和 src/db.mjs 里。
test('SQL 只在 store 层：routes/ 里没有 SQL；Memos 的表只在 src/store/ 和 db.mjs 里被引用', () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const files = [];
  const walk = (d) => readdirSync(d).forEach((f) => {
    const p = join(d, f);
    statSync(p).isDirectory() ? walk(p) : p.endsWith('.mjs') && files.push(p);
  });
  walk(srcDir);
  const sqlStart = /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE|PRAGMA|BEGIN|COMMIT|ROLLBACK)\b/i;
  const tableRef = /\b(?:FROM|INTO|(?<!DO\s+)UPDATE|JOIN|TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+\w+\s+ON)\s+["`]?([A-Za-z_][A-Za-z0-9_]*)/gi;
  let checked = 0;
  for (const f of files) {
    const rel = f.slice(srcDir.length + 1);
    const code = readFileSync(f, 'utf8');
    const inStore = rel.startsWith('store/') || rel === 'db.mjs';
    for (const [, , str] of code.matchAll(/(['`])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
      if (!sqlStart.test(str)) continue;
      checked++;
      assert.ok(!rel.startsWith('routes/'), `${rel} 里写了 SQL：${str.slice(0, 60)}`);
      for (const [, name] of str.matchAll(tableRef)) {
        if (MEMOS_TABLES.includes(name)) assert.ok(inStore, `${rel} 引用了 Memos 的表 ${name}`);
      }
    }
  }
  assert.ok(checked >= 40, `应该至少扫到 40 条 SQL，实际 ${checked}`);
});

// 媒体来源的 v6（从 app/ 分支合并进来，编号保持 6）。
const MEDIA_TABLES = ['nweb_emby_binding', 'nweb_instance_setting', 'nweb_media_state'];
const mediaSchema = (db) => db.prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${MEDIA_TABLES.map(() => '?').join(',')}) ORDER BY name`).all(...MEDIA_TABLES);

test('v6 媒体来源的三张表：全新库按 v1…v6…v20、v21 顺序建好；已跑过 v20/v21 但没有 v6 的库补跑 v6，结构相同、原有数据不动', () => {
  const fresh = tempDb();
  const old = tempDb();
  try {
    migrate(fresh.db);
    const order = fresh.db.prepare(`SELECT key FROM nweb_meta WHERE key LIKE 'migration:%'`).all().map((r) => Number(r.key.split(':')[1])).sort((a, b) => a - b);
    assert.deepEqual(order, [1, 2, 3, 4, 5, 6, 20, 21, 22, 30, 31, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 82, 83, 90, 91, 97, 98, 99, 101, 102, 103, 104, 105]);
    assert.equal(mediaSchema(fresh.db).length, 3);

    // 模拟合并前的主干库：v1–v5、v20、v21 都执行过，有用户和动态，没有 v6。
    migrate(old.db, MIGRATIONS.filter((m) => m.version <= 21 && m.version !== 6));
    assert.equal(mediaSchema(old.db).length, 0);
    old.db.exec(`INSERT INTO user (username, role, password_hash) VALUES ('boss', 'ADMIN', '$2a$10$x');
                 INSERT INTO memo (uid, creator_id, content) VALUES ('m1', 1, 'hi');`);
    const before = JSON.stringify([old.db.prepare('SELECT * FROM user').all(), old.db.prepare('SELECT * FROM memo').all(), old.db.prepare('SELECT * FROM system_setting').all()]);
    assert.equal(migrate(old.db), MIGRATIONS.at(-1).version);
    assert.deepEqual(mediaSchema(old.db), mediaSchema(fresh.db));
    assert.equal(JSON.stringify([old.db.prepare('SELECT * FROM user').all(), old.db.prepare('SELECT * FROM memo').all(), old.db.prepare('SELECT * FROM system_setting').all()]), before);
    assert.equal(old.db.prepare(`SELECT value FROM nweb_meta WHERE key = 'schema_version'`).get().value, String(MIGRATIONS.at(-1).version));
    assert.ok(old.db.prepare(`SELECT 1 FROM nweb_meta WHERE key = 'migration:6'`).get());
    // 再启动一次：不重复执行（CREATE TABLE 没有 IF NOT EXISTS，重复执行会失败）
    assert.doesNotThrow(() => migrate(old.db));
    // 能正常读写
    old.db.prepare(`INSERT INTO nweb_media_state (user_id, source, item_id, read, updated_at) VALUES (1, 'emby', 'x', 1, 0)`).run();
  } finally {
    fresh.cleanup();
    old.cleanup();
  }
});

test('app/ 分支的旧库（只有 schema_version = 6）：v6 视为已执行，不重复建表', () => {
  const t = tempDb();
  try {
    for (const m of MIGRATIONS.filter((x) => x.version <= 6)) for (const sql of m.statements) t.db.exec(sql);
    t.db.exec(`CREATE TABLE nweb_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO nweb_meta VALUES ('schema_version', '6')`);
    assert.equal(migrate(t.db), MIGRATIONS.at(-1).version);
    assert.equal(mediaSchema(t.db).length, 3);
  } finally {
    t.cleanup();
  }
});

// 0.4.0 合并：主干的 v30（刷图）、v31（定位）与聊天分支的 v40、v41 并存。三种库都要能升到同一个结构。
const schemaOf = (db) => db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all()
  .map((r) => ({ ...r, sql: r.sql?.replace(/\s+/g, ' ') ?? null }));
const migrationKeys = (db) => db.prepare(`SELECT key FROM nweb_meta WHERE key LIKE 'migration:%'`).all().map((r) => Number(r.key.split(':')[1])).sort((a, b) => a - b);

test('0.4.0 合并：迁移数组里 v30、v31、v40、v41 按版本号排好；全新库、跑到 v31 的主干库、跑到 v41 的聊天分支库都升到同一个结构，原有数据不动', () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b), '数组本身按版本号递增');
  assert.deepEqual(versions.filter((v) => v >= 30), [30, 31, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 82, 83, 90, 91, 97, 98, 99, 101, 102, 103, 104, 105]);
  const fresh = tempDb();
  const trunk = tempDb();
  const chat = tempDb();
  try {
    assert.equal(migrate(fresh.db), MIGRATIONS.at(-1).version); // v60 看板记账，v61 手机同步，v62 人物关系图，v63–71 本轮四路后端、fx2 与 Sora 迁移，v82/83 手记偏好与索引
    assert.deepEqual(migrationKeys(fresh.db), [1, 2, 3, 4, 5, 6, 20, 21, 22, 30, 31, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 82, 83, 90, 91, 97, 98, 99, 101, 102, 103, 104, 105]);
    const want = schemaOf(fresh.db);
    for (const t of ['nweb_set', 'nweb_set_item', 'nweb_memo_location', 'nweb_geo_cache', 'nweb_chat_conv', 'nweb_chat_msg']) {
      assert.ok(want.some((r) => r.type === 'table' && r.name === t), `全新库有 ${t}`);
    }

    // 主干 0.3.x 的库：跑到 v31，有用户、动态、位置、套图；没有聊天的表。升级补跑 v40、v41。
    migrate(trunk.db, MIGRATIONS.filter((m) => m.version <= 31));
    assert.equal(trunk.db.prepare(`SELECT value FROM nweb_meta WHERE key = 'schema_version'`).get().value, '31');
    trunk.db.exec(`INSERT INTO user (username, role, password_hash) VALUES ('boss', 'ADMIN', '$2a$10$x');
      INSERT INTO memo (uid, creator_id, content) VALUES ('m1', 1, 'hi');
      INSERT INTO nweb_memo_location (memo_id, category, source, hide_coords, updated_ts) VALUES (1, 'cafe', 'osm', 0, 1);
      INSERT INTO nweb_set (user_id, mode, total, source, server_id, library_id, created_at, updated_at) VALUES (1, 'shuffle', 40, 'emby', 's', 'l', 1, 1);`);
    const trunkData = JSON.stringify(['user', 'memo', 'nweb_memo_location', 'nweb_set'].map((t) => trunk.db.prepare(`SELECT * FROM ${t}`).all()));
    assert.equal(migrate(trunk.db), MIGRATIONS.at(-1).version);
    assert.deepEqual(migrationKeys(trunk.db), migrationKeys(fresh.db));
    assert.deepEqual(schemaOf(trunk.db), want);
    assert.equal(JSON.stringify(['user', 'memo', 'nweb_memo_location', 'nweb_set'].map((t) => trunk.db.prepare(`SELECT * FROM ${t}`).all())), trunkData);

    // 聊天分支的库：从 0.3.0 分出，跑过 v40、v41，没有 v30、v31。升级补跑 v30、v31，聊天数据不动。
    migrate(chat.db, MIGRATIONS.filter((m) => m.version !== 30 && m.version !== 31 && m.version <= 41));
    assert.equal(chat.db.prepare(`SELECT value FROM nweb_meta WHERE key = 'schema_version'`).get().value, '41');
    assert.equal(chat.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name IN ('nweb_set', 'nweb_memo_location')`).get().n, 0);
    chat.db.exec(`INSERT INTO user (username, role, password_hash) VALUES ('a', 'USER', 'x');
      INSERT INTO nweb_chat_conv (uid, type, creator_id, last_seq, created_ms, updated_ms) VALUES ('c1', 'assistant', 1, 0, 1, 1);
      INSERT INTO nweb_chat_member (conv_id, user_id, role, joined_ms, activity_ms) VALUES (1, 1, 'owner', 1, 1);`);
    const chatData = JSON.stringify(['user', 'nweb_chat_conv', 'nweb_chat_member'].map((t) => chat.db.prepare(`SELECT * FROM ${t}`).all().map(({ icon, icon_color, title_source, icon_source, ...original }) => original)));
    assert.equal(migrate(chat.db), MIGRATIONS.at(-1).version);
    assert.deepEqual(migrationKeys(chat.db), migrationKeys(fresh.db));
    assert.deepEqual(schemaOf(chat.db), want);
    assert.equal(JSON.stringify(['user', 'nweb_chat_conv', 'nweb_chat_member'].map((t) => chat.db.prepare(`SELECT * FROM ${t}`).all().map(({ icon, icon_color, title_source, icon_source, agent_bot, ...original }) => original))), chatData); // v52 加的 agent_bot 也是新列
    // 再启动一次都不重复执行
    for (const d of [fresh, trunk, chat]) assert.doesNotThrow(() => migrate(d.db));
  } finally {
    fresh.cleanup();
    trunk.cleanup();
    chat.cleanup();
  }
});
