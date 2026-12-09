// 打开 SQLite、执行迁移（建 Memos 0.26.2 结构的表和 NWeb 自己的 nweb_ 表）。
//
// NWeb 用自己的独立库（NWEB_DB_PATH），不再和正在运行的 Memos 共用文件，也不交给 Memos 进程打开
// （更新版本的 Memos 会按它自己的脚本把结构升级掉）。规则：
// 1. 迁移只加不删：新版本只往 MIGRATIONS 里追加，已发布的条目不要改。
// 2. 编号：v1–v5 是第 1 段的 nweb_ 表；v6 是 Emby 媒体来源（合并进来的）；v7–v19 留给其他模块；直连库这一批从 v20 起。
//    每个版本单独记「已执行」（nweb_meta 里 key = 'migration:<版本>'），所以晚合并进来的小编号（比如 v6）
//    在已经跑过 v20 的库上也会补执行；执行顺序始终按版本号从小到大。
//    旧库只有 schema_version（第 1 段的记法）时，把 ≤ 它的版本都当作已执行。
// 3. 写事务用 BEGIN IMMEDIATE 并且尽量短；busy_timeout 10 秒；WAL（和 Memos 自己的开库参数一致，sq/sqlite.go）。
// 4. 外键：Memos 的表没有外键，开库时 foreign_keys 关着（SQLite 默认），级联删除全在 store 层做。

import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProto } from './store/codec.mjs';
import { CHAT_MIGRATION, CHAT_MIGRATION_2, CHAT_MIGRATION_3, CHAT_MIGRATION_4, CHAT_MIGRATION_5, CHAT_MIGRATION_6, CHAT_MIGRATION_7, CHAT_MIGRATION_8, CHAT_MIGRATION_9 } from './store/chat-schema.mjs';
import { VIDEO_MIGRATION } from './store/video.mjs';
import { IMMICH_MIGRATION, IMMICH_MIGRATION_2 } from './store/immich-schema.mjs';
import { RECO_MIGRATION } from './reco/store.mjs';
import { WORK_MIGRATION } from './work/schema.mjs';
import { COLLAB_MIGRATION, COLLAB_MIGRATION_2 } from './collab/schema.mjs';
import { BACKUP_MIGRATION } from './store/backup-schema.mjs';
import { migratePhoneSync } from './phone-sync/migration-061.mjs';
import { PHOTO_INTEL_MIGRATION } from './store/photo-intel-schema.mjs';
import { COEDIT_MIGRATION, PARTICIPANTS_MIGRATION } from './store/coedit.mjs';
import { PHOTO_PENDING_COEDIT_MIGRATION } from './store/photo-pending-schema.mjs';
import { RELATIONS_MIGRATION } from './store/relations-schema.mjs';
import { CANDIDATES_MIGRATION, SORA_CANDIDATES_MIGRATION } from './store/candidates-schema.mjs';
import { SORA_WRITING_MIGRATION } from './store/sora-writing-schema.mjs';
import { SORA_PREFERENCE_MIGRATION } from './store/sora-preference-schema.mjs';
import { JOURNAL_MIGRATION } from './store/journal-schema.mjs';
import { ISOLATION_MIGRATION } from './store/isolation-schema.mjs';
import { PUSH_T056_MIGRATION } from './store/push-schema.mjs';
import { FAMILY_SHARING_MIGRATION } from './store/family-sharing-schema.mjs';
import { PHOTO_EDIT_MIGRATION } from './photoedit/schema.mjs';
import { SHOT_CLEAN_MIGRATION } from './store/shot-clean.mjs';
import { PLAY_GROUPS_MIGRATION, PLAY_GROUPS_OWN_REPORT_MIGRATION } from './store/play-groups.mjs';
import { MEMBER_PROFILE_MIGRATION } from './store/member-profile.mjs';
import { PROFILE_MIGRATION } from './store/relations-schema.mjs';
import { wishpoolMigration } from '#digitaq-core/wishpool/index.mjs';

export class DbError extends Error {}

// Memos 0.26.2 的建库脚本（原样复制，见文件头注释）。
export const MEMOS_SCHEMA_SQL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'store', 'memos-0.26.2-LATEST.sql'), 'utf8');

// Memos 0.26.2 的 10 张表。
export const MEMOS_TABLES = Object.freeze(['system_setting', 'user', 'user_setting', 'memo', 'memo_relation', 'attachment', 'activity', 'idp', 'inbox', 'reaction']);

// 0.26.2 全新建库时写进 system_setting BASIC 的 schemaVersion：
// store/migrator.go GetCurrentSchemaVersion 取 migration/sqlite/0.26/ 里最后一个文件（04__migrate_host_to_admin.sql）的序号再加 1，
// 即 "0.26.5"（02 规格 §2a/§5.8 写的 "0.26.4" 有误，见 04 说明文档）。
export const MEMOS_SCHEMA_VERSION = '0.26.5';
export const DEFAULT_REACTIONS = Object.freeze(['👍', '👎', '❤️', '🎉', '😄', '😕', '😢', '😡']);

const tableExists = (db, name) => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));

// v20：在空库上建 0.26.2 的全部表，写版本标记和 NWeb 的默认实例设置。
// 判定「已经是 Memos 库」照 Memos 自己的 IsInitialized（memo 表存在）。已有的库不重建、不改设置，
// 只检查 BASIC 的 schemaVersion 是 0.26.x（别的版本的结构 NWeb 没有对齐过，拒绝启动）。
function memosSchema(db) {
  if (tableExists(db, 'memo')) {
    const missing = MEMOS_TABLES.filter((t) => !tableExists(db, t));
    if (missing.length) throw new DbError(`库里已有 memo 表，但缺少 Memos 的表：${missing.join('、')}`);
    const row = db.prepare(`SELECT value FROM system_setting WHERE name = 'BASIC'`).get();
    let version = '';
    try { version = JSON.parse(row?.value ?? '{}').schemaVersion ?? ''; } catch {}
    if (!/^0\.26\.\d+$/.test(version)) throw new DbError('这个库的 Memos 结构版本不是 0.26.x，NWeb 不能打开它');
    return;
  }
  const present = MEMOS_TABLES.filter((t) => tableExists(db, t));
  if (present.length) throw new DbError(`库里没有 memo 表，却已有 Memos 的表：${present.join('、')}；请换一个空库`);
  db.exec(MEMOS_SCHEMA_SQL);
  const put = db.prepare('INSERT INTO system_setting (name, value) VALUES (?, ?)');
  put.run('BASIC', encodeProto('InstanceBasicSetting', { schemaVersion: MEMOS_SCHEMA_VERSION }));
  // 自助注册默认关（已定）；用户只能由管理员添加。
  put.run('GENERAL', encodeProto('InstanceGeneralSetting', { disallowUserRegistration: true }));
  put.run('MEMO_RELATED', encodeProto('InstanceMemoRelatedSetting', { contentLengthLimit: 8192, reactions: DEFAULT_REACTIONS }));
  // 附件默认存本地文件（NWEB_DATA_DIR 下），模板照 Memos 默认。
  put.run('STORAGE', encodeProto('InstanceStorageSetting', { storageType: 'LOCAL', filepathTemplate: 'assets/{timestamp}_{filename}', uploadSizeLimitMb: 30 }));
}

// v42（第三批）。
const MIGRATION_V42 = {
  version: 42,
  statements: [
    // 快捷筛选（0.26.2 的 user_setting SHORTCUTS 存 CEL；NWeb 按 02 §8-Q8 改成结构化条件，存 nweb_ 表）。
    // uid：对外 id（22 位）；filter_json：列表接口参数的子集（store/shortcuts.mjs 校验）；position：用户自己排的顺序（小的在前）。
    `CREATE TABLE nweb_shortcut (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      filter_json TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_shortcut_user ON nweb_shortcut (user_id, position, id)`,
    // 标签重命名 / 删除的批量任务（可中断续做）：cursor_memo_id = 已处理到的 memo.id（按 id 升序分批，每批一个短事务）。
    // op：rename | delete；mode：delete 时 unmark（只去掉 #）| remove（连词去掉）；state：running | done。
    `CREATE TABLE nweb_tag_job (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      op TEXT NOT NULL,
      from_tag TEXT NOT NULL,
      to_tag TEXT,
      mode TEXT,
      state TEXT NOT NULL,
      cursor_memo_id INTEGER NOT NULL DEFAULT 0,
      scanned INTEGER NOT NULL DEFAULT 0,
      changed INTEGER NOT NULL DEFAULT 0,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_tag_job_user ON nweb_tag_job (user_id, state)`,
    // 已登录设备（会话管理）：最近活动时间、登录时的 User-Agent（截到 256 字）、来源地址的前缀（IPv4 /24、IPv6 /48，不存完整地址）。
    `ALTER TABLE nweb_session ADD COLUMN last_seen_at INTEGER`,
    `ALTER TABLE nweb_session ADD COLUMN ua TEXT`,
    `ALTER TABLE nweb_session ADD COLUMN addr_prefix TEXT`,
    // 统计：按作者 + 状态 + 时间聚合（GET /api/posts/stats）。
    `CREATE INDEX IF NOT EXISTS nweb_idx_memo_creator_status ON memo (creator_id, row_status, created_ts)`,
  ],
  // 动态全文索引：FTS5 + trigram（聊天已经用上的同一套，05 §7）。rowid = memo.id（动态和评论都进），body = 正文，files = 附件文件名（空格分隔）。
  // 给已有数据回填。没有 FTS5 的构建：不建，搜索全部退回 LIKE（store/search.mjs 启动时看表在不在）。
  run(db) {
    try {
      db.exec(`CREATE VIRTUAL TABLE nweb_memo_fts USING fts5(body, files, tokenize = 'trigram')`);
    } catch {
      return;
    }
    db.exec(`INSERT INTO nweb_memo_fts (rowid, body, files)
             SELECT m.id, m.content, coalesce((SELECT group_concat(a.filename, ' ') FROM attachment a WHERE a.memo_id = m.id), '') FROM memo m`);
  },
};

// v43（第四批，0.6.0）：webhook 投递队列、SSO 账号绑定。只建 nweb_ 表，不碰 Memos 的表结构。
// webhook 本身和个人访问令牌存在 Memos 的 user_setting（WEBHOOKS / PERSONAL_ACCESS_TOKENS，0.26.2 的位置与编码），
// IdP 存在 Memos 的 idp 表；这里只放 0.26.2 没有、又需要按行查的东西。
export const MIGRATION_V43 = {
  version: 43,
  statements: [
    // 投递队列（落库：重启不丢）。一行 = 一次要发出去的事件（含重试）。
    //   id：对外 id（22 位，请求头 X-NWeb-Delivery）；webhook_id：user_setting WEBHOOKS 里那条的 id（16 位十六进制）；
    //   event：memos.memo.created | memos.memo.updated | memos.memo.deleted | nweb.test；memo_uid：触发它的 memo（测试事件为 NULL）；
    //   payload：请求体（JSON 文本；投递结束且是删除事件、或那条 memo 后来被删时清成 ''，不再能重发）；
    //   state：pending（等着发 / 等重试）| success | failed（重试用完或不可重试）| cancelled（webhook 删了 / 停用了 / 用户停用了）；
    //   attempts：已经发过几次；next_at：下次可以发的时间（毫秒）；locked_until：正在发（毫秒，过期 = 进程中途退出，重新捡起）；
    //   last_*：最近一次尝试的状态码、耗时（毫秒）、失败原因代码（timeout、status_500、dns_private…；不存响应体）、时间（毫秒）；
    //   manual：1 = 「发送测试」或「重发」产生的（不计入连续失败）。
    `CREATE TABLE nweb_webhook_delivery (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      webhook_id TEXT NOT NULL,
      event TEXT NOT NULL,
      memo_uid TEXT,
      payload TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      locked_until INTEGER,
      last_status INTEGER,
      last_ms INTEGER,
      last_error TEXT,
      last_attempt_at INTEGER,
      manual INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_webhook_delivery_due ON nweb_webhook_delivery (state, next_at)`,
    `CREATE INDEX nweb_webhook_delivery_hook ON nweb_webhook_delivery (user_id, webhook_id, created_at)`,
    `CREATE INDEX nweb_webhook_delivery_memo ON nweb_webhook_delivery (memo_uid)`,
    // SSO 账号绑定：IdP 的稳定主体标识（fieldMapping.identifier 指向的声明，建议 sub）→ 本地用户。
    // 0.26.2 没有这张表（按「identifier == 用户名」找人，用户不存在且允许注册时自动建号）；NWeb 只认这里的绑定，绝不自动建号或接管。
    //   created_by：谁绑的（管理员预先填的 = 管理员 id；本人登录后绑的 = 本人 id）；last_login_at：最近一次经它登录（秒）。
    `CREATE TABLE nweb_idp_binding (
      id INTEGER PRIMARY KEY,
      idp_id INTEGER NOT NULL,
      subject TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      created_by INTEGER,
      last_login_at INTEGER,
      UNIQUE (idp_id, subject),
      UNIQUE (idp_id, user_id)
    )`,
    `CREATE INDEX nweb_idp_binding_user ON nweb_idp_binding (user_id)`,
  ],
};

// v63：b26 液态玻璃档位重排。旧版 0 = 最通透，1/2/3 = 旧默认或更厚；新版把旧 0 迁到默认档 2，其余统一迁到标准档 3。
// 只改已有 instance.appearance 的 glass 字段，保留同组其它设置；无字段的库直接使用新默认值 2。
const MIGRATION_V63 = {
  version: 63,
  run(db) {
    const row = db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.appearance'").get();
    if (!row) return;
    let value;
    try { value = JSON.parse(row.value_json); } catch { return; }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isInteger(value.glass) || value.glass < 0 || value.glass > 3) return;
    const glass = value.glass === 0 ? 2 : 3;
    if (value.glass === glass) return;
    value.glass = glass;
    db.prepare("UPDATE nweb_instance_setting SET value_json = ? WHERE key = 'instance.appearance'").run(JSON.stringify(value));
  },
};

// v69：fx2 液态玻璃改成连续色调。v68 及更早库里的旧四档（0/1/2/3）一律迁到默认 15，
// 包括 v63 已经把旧值重排成 2/3 的库；实例和可能存在的用户级旧值都一起处理。
// 只执行一次：迁移完成后，实例 / 用户新设置的 0–100 是新刻度，不会在下一次启动时被再次改写。
function normalizeLegacyGlassScalar(value) {
  const oldGlass = (glass) => (Number.isInteger(glass) && glass >= 0 && glass <= 3)
    || (typeof glass === 'string' && /^[0-3]$/.test(glass));
  if (oldGlass(value)) return 15;
  return null;
}

function normalizeLegacyGlassGroup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const normalized = normalizeLegacyGlassScalar(value.glass);
  if (normalized === null) return null;
  return { ...value, glass: normalized };
}

const MIGRATION_V69 = {
  version: 69,
  run(db) {
    const row = db.prepare("SELECT value_json FROM nweb_instance_setting WHERE key = 'instance.appearance'").get();
    if (row) {
      let value;
      try { value = JSON.parse(row.value_json); } catch { value = undefined; }
      const normalized = normalizeLegacyGlassGroup(value);
      if (normalized !== null) {
        db.prepare("UPDATE nweb_instance_setting SET value_json = ? WHERE key = 'instance.appearance'")
          .run(JSON.stringify(normalized));
      }
    }

    // 若库中仍有每用户设置的旧外观键，升级时仍须清理残留，
    // 只认外观相关键，避免碰到别的设置对象里的同名字段。
    const rows = db.prepare(`SELECT user_id, key, value FROM nweb_user_setting
                             WHERE key IN ('glass', 'appearance.glass', 'theme.glass', 'appearance', 'theme')`).all();
    const update = db.prepare('UPDATE nweb_user_setting SET value = ? WHERE user_id = ? AND key = ?');
    for (const user of rows) {
      let value;
      try { value = JSON.parse(user.value); } catch { value = undefined; }
      const direct = user.key === 'glass' || user.key === 'appearance.glass' || user.key === 'theme.glass';
      const normalized = direct ? normalizeLegacyGlassScalar(value) : normalizeLegacyGlassGroup(value);
      if (normalized !== null) update.run(JSON.stringify(normalized), user.user_id, user.key);
    }
  },
};

// 版本号递增。statements 是 SQL 文本数组；run(db) 是需要判断的迁移。每个版本在同一个事务里执行，失败整体回滚。
export const MIGRATIONS = [
  {
    version: 1,
    statements: [
      // NWeb 自己的会话。id_hash 是会话 ID 的 SHA-256：库里不存原始 ID。user_id 是 user.id，不建外键。
      `CREATE TABLE nweb_session (
        id_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX nweb_session_expires ON nweb_session (expires_at)`,
      // 第 1 段经 Memos API 时存 PAT 用。直连库后不再读写；已发布的迁移不改，所以新库里也会有这张空表（只加不删）。
      `CREATE TABLE nweb_memos_token (
        user_id INTEGER PRIMARY KEY,
        token_enc TEXT NOT NULL,
        token_name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    version: 2,
    statements: [
      // 收藏（每个用户分开、别人看不到）。memo_uid 是 memo.uid，不建外键。
      `CREATE TABLE nweb_post_fav (
        user_id INTEGER NOT NULL,
        memo_uid TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        PRIMARY KEY (user_id, memo_uid)
      )`,
      `CREATE INDEX nweb_post_fav_by_time ON nweb_post_fav (user_id, created_ts DESC, memo_uid DESC)`,
    ],
  },
  {
    version: 3,
    statements: [
      // 每用户设置。只存用户改过的键；value 是 JSON 文本。
      `CREATE TABLE nweb_user_setting (
        user_id INTEGER NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_ts INTEGER NOT NULL,
        PRIMARY KEY (user_id, key)
      )`,
    ],
  },
  {
    version: 4,
    statements: [
      // 会话里记下登录时的角色。直连库后只作记录：requireLogin 每次都读 user 表的角色和状态。
      `ALTER TABLE nweb_session ADD COLUMN role TEXT`,
    ],
  },
  {
    version: 5,
    statements: [
      // Web Push 订阅（见 push.mjs）。id 不用 AUTOINCREMENT。
      `CREATE TABLE nweb_push_sub (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        ua TEXT NOT NULL DEFAULT '',
        lang TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_ok_at INTEGER,
        fail_count INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX nweb_push_sub_user ON nweb_push_sub (user_id)`,
    ],
  },
  {
    version: 6,
    // 媒体来源（03-媒体来源.md，原在 app/ 分支，合并进来时编号保持 6）。SQL 在 store/instance-settings.mjs、
    // store/emby-binding.mjs、store/media-state.mjs。只建 nweb_ 表，不依赖 v20 的 Memos 表，所以在全新库上（v6 先于 v20 执行）
    // 和已经跑过 v20/v21 的库上（按「已执行集合」补跑 v6）结果相同。
    statements: [
      // 实例级（按项目）设置，只有管理员能改。一键一行，value_json 是 JSON 文本。
      // 现有键：media.emby / media.photos / media.videos / media.options。
      // media.emby 里的 Emby 服务令牌是 AES-256-GCM 密文（crypto.mjs，aad = 'instance:media.emby'），明文不落库。
      // updated_by 是改它的管理员的用户 ID（user.id，普通字段，不建外键）。
      `CREATE TABLE nweb_instance_setting (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by INTEGER
      )`,
      // 每个 NWeb 用户（user.id）绑定的 Emby 账号。只存 AuthenticateByName 换来的令牌（密文，aad = 'emby:<user_id>'），
      // 不存密码。server_id 是绑定时 Emby 的服务器 ID：管理员换了 Emby 服务器后，旧绑定按「未绑定」处理。
      `CREATE TABLE nweb_emby_binding (
        user_id INTEGER PRIMARY KEY,
        server_id TEXT NOT NULL,
        emby_user_id TEXT NOT NULL,
        emby_user_name TEXT NOT NULL,
        token_enc TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      // NWEB_READ_STATE=local 时照片的「已读」存这里（emby 模式不用这张表）。item_id 是来源里的条目 ID。
      `CREATE TABLE nweb_media_state (
        user_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        item_id TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, source, item_id)
      )`,
    ],
  },
  // v7–v19：留给其他模块。
  {
    version: 20,
    // Memos 0.26.2 的全部表（结构与 LATEST.sql 一致）+ 版本标记 + NWeb 默认实例设置。
    run: memosSchema,
  },
  {
    version: 21,
    statements: [
      // NWeb 自己加的索引（02 规格 §5.5：加索引不影响迁移）。名字以 nweb_ 开头，和 Memos 的对象区分开。
      `CREATE INDEX IF NOT EXISTS nweb_idx_memo_feed ON memo (row_status, created_ts DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS nweb_idx_memo_creator ON memo (creator_id, created_ts DESC)`,
      `CREATE INDEX IF NOT EXISTS nweb_idx_memo_relation_related ON memo_relation (related_memo_id, type)`,
      `CREATE INDEX IF NOT EXISTS nweb_idx_attachment_memo ON attachment (memo_id)`,
      `CREATE INDEX IF NOT EXISTS nweb_idx_attachment_creator ON attachment (creator_id, memo_id)`,
      `CREATE INDEX IF NOT EXISTS nweb_idx_reaction_content ON reaction (content_id)`,
      `CREATE INDEX IF NOT EXISTS nweb_session_user ON nweb_session (user_id)`,
    ],
  },
  {
    version: 22,
    // 第二批：reaction、评论、标签、缩略图、收件箱（04 说明文档「第二批」）。
    statements: [
      // 附件的宽高（上传时读出，给前端占位排版）。0.26.2 的 attachment.payload 只有 s3Object，没有放宽高的位置，
      // 所以放 NWeb 自己的附表；attachment_id 是 attachment.id，不建外键，删附件时 store 层一起删。
      // width / height 是「按 EXIF 方向转正后」的显示尺寸；取不到（非图片、解码失败、视频没解析出来）时整行不写。
      `CREATE TABLE nweb_attachment_meta (
        attachment_id INTEGER PRIMARY KEY,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        created_ts INTEGER NOT NULL
      )`,
      // 收件箱：按收件人、状态、时间倒序翻页 / 数未读。
      `CREATE INDEX IF NOT EXISTS nweb_idx_inbox_receiver ON inbox (receiver_id, status, created_ts DESC, id DESC)`,
      // reaction：按「动态 + 表情」聚合。
      `CREATE INDEX IF NOT EXISTS nweb_idx_reaction_content_type ON reaction (content_id, reaction_type, id)`,
      // 评论：按所属动态 + 时间顺序翻页（memo_relation 已有 (related_memo_id, type) 索引，这里给评论 memo 按时间排序用）。
      `CREATE INDEX IF NOT EXISTS nweb_idx_memo_created ON memo (created_ts, id)`,
    ],
  },
  // v23–v29：留给并行开发的分支（聊天等）。v40 起也留给聊天分支。
  {
    version: 30,
    // 刷图（套图），03-媒体来源.md「刷图（套图）」。SQL 在 store/photo-sets.mjs。只建 nweb_ 表，不碰 Memos 的表。
    statements: [
      // 一套。user_id 是 user.id；source/server_id/library_id 记下生成时的照片库：管理员换了照片库（或换了 Emby 服务器）后，
      // 与当前配置不一致的套图一律不显示，并在该用户下次打开书架时删除（照片的已读状态不动）。
      // state：new 未开始 / reading 阅读中 / done 已完成。pos：读到第几张（0 起，只增不减）。total：当前有效成员数。
      // short：生成时凑不满 40 张（未读不够、放宽后仍不够）。cover_item_id：封面（成员之一，优先竖图）。
      `CREATE TABLE nweb_set (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        mode TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'new',
        pos INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL,
        short INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        server_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        cover_item_id TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        done_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX nweb_set_user_mode ON nweb_set (user_id, mode, state, created_at)`,
      // 成员：seq 是阅读顺序（生成时随机混排后固定，看完之前不变）。kind 这一版恒为 photo（套图不含视频）；
      // w/h/tag 是生成时的宽高和图片 tag，书架的封面、厚度直接用，不再问 Emby。
      `CREATE TABLE nweb_set_item (
        set_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'photo',
        w INTEGER,
        h INTEGER,
        tag TEXT,
        PRIMARY KEY (set_id, seq)
      )`,
      // 同一套里同一张照片只出现一次（库层面兜底）。
      `CREATE UNIQUE INDEX nweb_set_item_unique ON nweb_set_item (set_id, item_id)`,
    ],
  },
  {
    version: 31,
    // 动态定位（06-定位.md，实现说明在该文末尾）。SQL 在 store/memo-location.mjs、store/geo.mjs。只建 nweb_ 表，不碰 Memos 的表。
    statements: [
      // 动态位置的 NWeb 附加信息（payload.location 只存 0.26.2 的三个字段）。memo_id 是 memo.id，不建外键（foreign_keys 关着，
      // 删动态时 store 层一起删，见 memos.mjs purgeInTx）。source：osm | geoapify | photo | device | manual；没有这一行的位置当 legacy。
      // hide_coords = 1：坐标只返回给作者本人（其他用户、管理员、匿名都拿不到）。
      `CREATE TABLE nweb_memo_location (
        memo_id INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '',
        hide_coords INTEGER NOT NULL DEFAULT 0,
        updated_ts INTEGER NOT NULL
      )`,
      // 上游地点结果的缓存。key_hash 是缓存键（提供方|种类|语言|网格坐标|半径|规范化查询词）的 SHA-256，库里不存明文坐标和搜索词。
      // 时间是 Unix 秒。最多 5,000 行（store/geo.mjs）。管理员关闭位置功能时清空。
      `CREATE TABLE nweb_geo_cache (
        key_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX nweb_geo_cache_expires ON nweb_geo_cache (expires_at)`,
      `CREATE INDEX nweb_geo_cache_created ON nweb_geo_cache (created_at)`,
      // Geoapify 每日用量：day 是 UTC 日期 YYYY-MM-DD；units 的单位是 1/4 点（瓦片 1 张 = 1，地点请求 1 次 = 4）。
      `CREATE TABLE nweb_geo_usage (
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        units INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, provider)
      )`,
    ],
  },
  // v40：聊天模块（05-聊天.md §2）。表结构和说明在 store/chat-schema.mjs。
  CHAT_MIGRATION,
  // v41：聊天第二轮（多个助手会话、消息 meta 列）。
  CHAT_MIGRATION_2,
  // v42：第三批（04 说明文档「第三批」）：动态全文索引、快捷筛选、标签批量改写的任务表、会话的设备信息。SQL 在 store/search.mjs、
  // store/shortcuts.mjs、store/tag-ops.mjs、store/sessions.mjs。只建 nweb_ 表 / 加 nweb_ 表的列，不碰 Memos 的表结构。
  MIGRATION_V42,
  // v43：第四批（04 说明文档「第四批」）：webhook 投递队列、SSO 账号绑定。SQL 在 store/webhooks.mjs、store/idps.mjs。
  MIGRATION_V43,
  // v44（0.6.2）：聊天语音转文字的状态列（05-聊天.md §23）。表结构和说明在 store/chat-schema.mjs，SQL 在 store/chat.mjs。
  CHAT_MIGRATION_3,
  // v45（0.6.5）：聊天消息效果（05-聊天.md §24）：消息表加 effect_kind / effect_name 两列。
  CHAT_MIGRATION_4,
  // v46（0.6.5）：实时定位共享（05-聊天.md §25）：nweb_chat_live_share（只存每条共享的最新位置）。SQL 在 store/chat-live.mjs。
  CHAT_MIGRATION_5,
  CHAT_MIGRATION_6,
  // v48（0.6.11）：视频上传 / 截取 / 拍摄的四张表、附件的拍摄位置、按引用附的图库媒体（10-视频与嵌入-接口契约.md）。SQL 在 store/video.mjs、store/media-refs.mjs、store/attachments.mjs。
  VIDEO_MIGRATION,
  // v49（R1 视频推荐）：观看记录、每人的开关、不感兴趣、Sora 的挑选和临时倾向、审计。SQL 在 reco/store.mjs。
  RECO_MIGRATION,
  // v50（Immich 接入，13-Immich接入-架构与接口约定.md）：nweb_immich_binding、nweb_photo_protect、nweb_photo_post_ref。建表在 store/immich-schema.mjs，SQL 在 store/immich-binding.mjs。
  IMMICH_MIGRATION,
  // v51（0.6.12 合并）：nweb_post_media_ref 加 server_id（引用钉住是哪台 Immich；emby 的引用为空）。见 store/immich-schema.mjs。
  IMMICH_MIGRATION_2,
  // v52：聊天里的「项目」（docs/18、18b）：助手会话属于哪个 bot（agent_bot）、看板快照、卡详情、签发的令牌。表结构在 work/schema.mjs，SQL 在 work/store.mjs。
  WORK_MIGRATION,
  // v53（BI3 照片备份，docs/20-照片备份-服务端交付说明.md）：设备备份令牌、实况配对、续传会话、进度上报。建表在 store/backup-schema.mjs，SQL 在 store/backup.mjs。（v52 归 projects 线）
  BACKUP_MIGRATION,
  COEDIT_MIGRATION,
  PHOTO_INTEL_MIGRATION,
  PHOTO_PENDING_COEDIT_MIGRATION,
  COLLAB_MIGRATION,
  { version: 59, statements: [
    `CREATE TABLE nweb_push_apns (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, token TEXT NOT NULL, env TEXT NOT NULL CHECK (env IN ('sandbox', 'production')), topic TEXT NOT NULL, device TEXT, lang TEXT, created_at INTEGER NOT NULL, last_ok_at INTEGER, fail_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(token, topic))`,
    `CREATE INDEX nweb_push_apns_user ON nweb_push_apns (user_id)`
  ] },
  COLLAB_MIGRATION_2,
  { version: 61, run: migratePhoneSync },
  RELATIONS_MIGRATION,
  MIGRATION_V63,
  CANDIDATES_MIGRATION,
  PUSH_T056_MIGRATION,
  PARTICIPANTS_MIGRATION,
  FAMILY_SHARING_MIGRATION,
  PHOTO_EDIT_MIGRATION,
  MIGRATION_V69,
  SORA_CANDIDATES_MIGRATION,
  SORA_WRITING_MIGRATION,
  SORA_PREFERENCE_MIGRATION,
  JOURNAL_MIGRATION,
  ISOLATION_MIGRATION,
  // v91（T-070）：助手的「处理过程」nweb_chat_activity。表结构在 store/chat-schema.mjs，SQL 在 chat/activity.mjs。
  CHAT_MIGRATION_7,
  SHOT_CLEAN_MIGRATION,
  // v98（T-119 播放小组）：nweb_play_group / _member / _ep。SQL 在 store/play-groups.mjs。
  PLAY_GROUPS_MIGRATION,
  // v99（T-119）：nweb_play_group_own_report（NWEB 自己报给 Emby 的进度，重启后仍认得出）。SQL 在 store/play-groups.mjs。
  PLAY_GROUPS_OWN_REPORT_MIGRATION,
  // v101（T-368）：成员的动物形象与生日 nweb_member_profile。SQL 在 store/member-profile.mjs。
  MEMBER_PROFILE_MIGRATION,
  // v102（T-369）：nweb_member_profile 加 avatar、updated_by；亲子线加 role。SQL 在 store/people-graph.mjs。
  PROFILE_MIGRATION,
  // v103（T-373 许愿池；v100 归线 D、v101 归 T-368、v102 归 T-369）：dq_wish_pool／viewer／cowisher／sponsorship／deposit／card／share。共用 Module digitaq-core wishpool，建表 SQL 在 vendor/digitaq-core/src/wishpool/schema.mjs。
  wishpoolMigration(103),
  // v104（T-372；v103 归 T-373）：中间人模式（会话级开关 + 待转达批）。SQL 在 store/chat-schema.mjs，逻辑在 chat/mediation.mjs。
  CHAT_MIGRATION_8,
  // v105（T-372 补两步）：中间人批加 asking 状态与 question／notes 列（整表重建）。
  CHAT_MIGRATION_9,
];

// 打开数据库。文件不存在时新建（首次启动），但所在目录必须已存在：
// 目录都不存在多半是 NWEB_DB_PATH 写错或数据卷没挂上，宁可报错也不在错误的地方建库。
export function openDb(path) {
  const dir = dirname(path);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new DbError('NWEB_DB_PATH 所在的目录不存在，请确认数据卷已挂载、路径写对');
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

// 短写事务。BEGIN IMMEDIATE 一开头就拿写锁。fn 必须是同步的（node:sqlite 是同步接口）。
export function writeTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function appliedVersions(db) {
  const rows = db.prepare(`SELECT key, value FROM nweb_meta WHERE key = 'schema_version' OR key LIKE 'migration:%'`).all();
  const set = new Set();
  let legacy = 0;
  for (const r of rows) {
    if (r.key === 'schema_version') legacy = Number(r.value);
    else set.add(Number(r.key.slice('migration:'.length)));
  }
  // 第 1 段的库只有 schema_version：≤ 它的版本都已执行过。
  if (set.size === 0 && legacy > 0) for (let v = 1; v <= legacy; v++) set.add(v);
  return set;
}

// 执行还没执行过的迁移，返回已执行的最大版本号。任何一步失败：该版本整体回滚，抛 DbError。
export function migrate(db, migrations = MIGRATIONS) {
  writeTx(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS nweb_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  });
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (const m of ordered) {
    try {
      writeTx(db, () => {
        // 在事务里重新读，防止两个进程同时启动时重复执行。
        const done = appliedVersions(db);
        if (done.has(m.version)) return;
        if (m.run) m.run(db);
        for (const sql of m.statements ?? []) db.exec(sql);
        const set = db.prepare(`INSERT INTO nweb_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
        // 旧库第一次走到这里：把隐含的已执行版本也显式记下来，之后只看 migration:* 记录。
        const keep = db.prepare(`INSERT INTO nweb_meta (key, value) VALUES (?, '0') ON CONFLICT (key) DO NOTHING`);
        for (const v of done) keep.run(`migration:${v}`);
        set.run(`migration:${m.version}`, String(Math.floor(Date.now() / 1000)));
        const max = Math.max(m.version, ...done);
        set.run('schema_version', String(max));
      });
    } catch (err) {
      if (err instanceof DbError) throw new DbError(`数据表升级到第 ${m.version} 版失败，已回滚：${err.message}`);
      throw new DbError(`数据表升级到第 ${m.version} 版失败，已回滚，没有改动任何表：${err.message}`);
    }
  }
  return Math.max(0, ...appliedVersions(db));
}
