// 聊天模块的建表迁移（v40，只加不删；db.mjs 的 MIGRATIONS 里引用这一条）。设计说明见 05-聊天.md §2。
// 这个文件不能 import db.mjs（db.mjs 引用它）。
//
// 时间列一律毫秒（*_ms）。user_id / sender_id / uploader_id 都是 user.id，不建外键（和其他 nweb_ 表一致，级联在 store 层做）。

export const CHAT_MIGRATION = Object.freeze({
  version: 40,
  statements: [
    // 会话。type：dm 单聊 / group 群聊 / notify 通知 / assistant 家庭助手。
    // unique_key：单聊 dm:<小 user id>:<大 user id>、通知 notify:<user id>、助手 assistant:<user id>；群聊 NULL。
    //   UNIQUE 保证「两人之间只有一个单聊」「每人一个通知会话 / 助手会话」，并发创建也不会重复（INSERT … ON CONFLICT DO NOTHING）。
    // last_seq：会话里最后一条消息的 seq（发消息时 UPDATE … RETURNING 在同一个写事务里 +1，单调、不重复）。
    `CREATE TABLE nweb_chat_conv (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('dm', 'group', 'notify', 'assistant')),
      title TEXT,
      creator_id INTEGER,
      unique_key TEXT UNIQUE,
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_msg_id INTEGER,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL
    )`,
    // 成员。退出 / 被移出不删行，记 left_ms（重新加入时复用这一行并重置）。
    // joined_seq：加入时会话的 last_seq，只看得到 seq > joined_seq 的消息（新成员看不到入群前的历史）。
    // last_read_seq：已读位置；marked_unread：手动「标为未读」。
    // hidden + clear_seq：「对自己删除会话」——从列表消失，seq ≤ clear_seq 的消息对自己不再可见；有新消息时 hidden 回到 0。
    // activity_ms：这个会话对该成员的最近活动时间（列表排序；新消息时所有活跃成员一起更新）。
    `CREATE TABLE nweb_chat_member (
      conv_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
      joined_ms INTEGER NOT NULL,
      joined_seq INTEGER NOT NULL DEFAULT 0,
      left_ms INTEGER,
      muted INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      marked_unread INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      clear_seq INTEGER NOT NULL DEFAULT 0,
      activity_ms INTEGER NOT NULL,
      PRIMARY KEY (conv_id, user_id)
    ) WITHOUT ROWID`,
    `CREATE INDEX nweb_idx_chat_member_activity ON nweb_chat_member (user_id, activity_ms DESC, conv_id DESC)`,
    // 消息。sender_type：user（sender_id = user.id）/ system（sender_id NULL）/ assistant（sender_id NULL）。
    // kind：text / image / file / voice / card（通知卡片）/ system（群事件等，正文由前端字典按 card 里的 code 出）。
    // card：JSON。kind=card 时 {source, title, body, action?:{label?, url}}；kind=system 时 {code, actorId?, userIds?, title?}；
    //       助手回复时可带 {context:…}（不对外）。
    // voice_ms / waveform：语音时长（毫秒）与波形摘要（JSON 数组，0–255）；transcript：转写文本（语音）。
    // client_id：客户端生成的幂等键（同一 sender 唯一，部分唯一索引）。
    // edit_count / edited_ms：编辑；recalled_ms：撤回（对所有人；占位保留，正文、附件清空）。
    `CREATE TABLE nweb_chat_msg (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      sender_type TEXT NOT NULL CHECK (sender_type IN ('user', 'system', 'assistant')),
      sender_id INTEGER,
      kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file', 'voice', 'card', 'system')),
      body TEXT,
      reply_to_id INTEGER,
      file_id INTEGER,
      card TEXT,
      voice_ms INTEGER,
      waveform TEXT,
      transcript TEXT,
      client_id TEXT,
      edit_count INTEGER NOT NULL DEFAULT 0,
      edited_ms INTEGER,
      recalled_ms INTEGER,
      created_ms INTEGER NOT NULL,
      UNIQUE (conv_id, seq)
    )`,
    `CREATE UNIQUE INDEX nweb_idx_chat_msg_client ON nweb_chat_msg (sender_id, client_id) WHERE client_id IS NOT NULL`,
    // 「对自己删除」的单条消息。
    `CREATE TABLE nweb_chat_hidden (
      user_id INTEGER NOT NULL,
      msg_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, msg_id)
    ) WITHOUT ROWID`,
    // 聊天的文件（图片、文件、语音）。归属是会话（conv_id），只有会话的活跃成员能取；不进 Memos 的 attachment 表。
    // msg_id：发出去之前是 NULL（上传后 24 小时没发出去的会被清掉）。uploader_id：助手 / 系统生成的文件是 NULL。
    `CREATE TABLE nweb_chat_file (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      uploader_id INTEGER,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'voice')),
      mime TEXT NOT NULL,
      filename TEXT NOT NULL,
      size INTEGER NOT NULL,
      reference TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      msg_id INTEGER,
      created_ms INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_idx_chat_file_unbound ON nweb_chat_file (msg_id, created_ms)`,
    // 每人每条语音的「已听」。
    `CREATE TABLE nweb_chat_heard (
      msg_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      heard_ms INTEGER NOT NULL,
      PRIMARY KEY (msg_id, user_id)
    ) WITHOUT ROWID`,
  ],
  // 全文索引：FTS5 + trigram 分词（中文、日文没有空格也能按子串找；至少 3 个字符）。node:sqlite 自带的 SQLite 编入了 FTS5
  // （查证结果见 05 §7）；万一某个构建没有，建表失败就跳过，搜索退回 LIKE（store/chat.mjs 启动时看表在不在）。
  run(db) {
    try {
      db.exec(`CREATE VIRTUAL TABLE nweb_chat_fts USING fts5(body, tokenize = 'trigram')`);
    } catch {
      // 没有 FTS5：不建，退回 LIKE。
    }
  },
});

// v41：聊天第二轮（05-聊天.md §17）。
// - 助手会话从「每人一个」改成「每人多个」：unique_key 的 UNIQUE 约束留在表上（改约束要重建表），助手会话一律写 NULL
//   （SQLite 的 UNIQUE 允许多个 NULL）。原来那一个助手会话保留，成为该用户的第一个助手会话。
// - 消息加一列 meta（JSON）：助手回复的附加标记，例如 {"incomplete":true}（Hermes 跑到步数上限，答复可能不完整）。
// - 「人」这一块的列表要按「与某人的单聊」查会话：unique_key 已有唯一索引，够用；成员表按 (user_id, activity) 已有索引。
export const CHAT_MIGRATION_2 = Object.freeze({
  version: 41,
  statements: [
    // 助手会话的 creator_id 记成会话的主人（第一轮建的是 NULL），之后按 (type, creator_id) 数每人的助手会话。
    `UPDATE nweb_chat_conv SET creator_id = (SELECT user_id FROM nweb_chat_member WHERE conv_id = nweb_chat_conv.id ORDER BY joined_ms LIMIT 1)
       WHERE type = 'assistant' AND creator_id IS NULL`,
    `UPDATE nweb_chat_conv SET unique_key = NULL WHERE type = 'assistant'`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN meta TEXT`,
    `CREATE INDEX nweb_idx_chat_conv_type_creator ON nweb_chat_conv (type, creator_id)`,
    // Agent 通道（05 §18）：bot 对这个会话的已读位置（适配器取走更新后可前移，前端据此显示「已读」）。
    `ALTER TABLE nweb_chat_conv ADD COLUMN agent_read_seq INTEGER NOT NULL DEFAULT 0`,
    // Agent 通道的更新队列（落库，重启不丢）。update_id 由 nweb_chat_agent_state.next_id 分配（不用 rowid：
    // 表被清空后 rowid 会从 1 重来，破坏「单调递增」）。payload 是发给适配器的 JSON（不含文件内容）。
    `CREATE TABLE nweb_chat_agent_update (
      update_id INTEGER PRIMARY KEY,
      bot TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_ms INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_idx_chat_agent_update_bot ON nweb_chat_agent_update (bot, update_id)`,
    // 每个 bot 一行：已确认到哪（acked_id）、下一个 update_id、最近一次来取更新的时间（online 判断）。
    `CREATE TABLE nweb_chat_agent_state (
      bot TEXT PRIMARY KEY,
      acked_id INTEGER NOT NULL DEFAULT 0,
      next_id INTEGER NOT NULL DEFAULT 1,
      last_seen_ms INTEGER
    )`,
  ],
});

// v44（0.6.2）：语音转文字的状态（05-聊天.md §23）。只加列、加索引，不删不改原有的列。
// 转写的文字仍放在原来的 transcript 列（已经进全文索引、撤回时清空）；这里加的是状态与元数据：
//   stt_state：none（没排队：功能关着时收到的，或旧数据）| pending（排着队 / 等重试）| done（完成；文字可以为空 = 没有识别出内容）
//              | failed（重试用完或不可重试）| skipped（超过 NWEB_STT_MAX_SECONDS，没有自动转）。非语音消息为 NULL。
//   stt_lang：识别出的语言（小写代码，如 zh / ja / en；服务没给或认不出为 NULL）；stt_ms：状态最近一次变化的时间（毫秒）；
//   stt_attempts：已经调过几次转写服务（手动重试时清零）；stt_next_ms：pending 时下次可以尝试的时间（退避，重启后据此续跑）；
//   stt_error：failed / skipped 的原因代码（stt_timeout、stt_http_error、too_long…，见 05 §23.6；不存响应内容）。
// 旧数据：已有转写的语音记为 done，其余语音记为 none（不自动补转，成员可以手动点「转文字」）。
export const CHAT_MIGRATION_3 = Object.freeze({
  version: 44,
  statements: [
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_state TEXT`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_lang TEXT`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_ms INTEGER`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_next_ms INTEGER`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN stt_error TEXT`,
    `UPDATE nweb_chat_msg SET stt_state = CASE WHEN transcript IS NOT NULL THEN 'done' ELSE 'none' END, stt_ms = created_ms
       WHERE kind = 'voice' AND recalled_ms IS NULL`,
    // 进程重启后把排着队的重新入队：只扫 pending 的（部分索引，平时几乎是空的）。
    `CREATE INDEX nweb_idx_chat_msg_stt_pending ON nweb_chat_msg (stt_next_ms, id) WHERE stt_state = 'pending'`,
  ],
});

// v45（0.6.5）：消息效果（05-聊天.md §24，iMessage 的「带效果发送」）。只加列，不删不改原有的列。
//   effect_kind：bubble | screen；effect_name：对应的效果名（枚举在 chat/effects.mjs，由 service 校验；这里不加 CHECK，
//   以后加效果不用重建表）。没有效果、旧数据为 NULL；撤回时清空。
export const CHAT_MIGRATION_4 = Object.freeze({
  version: 45,
  statements: [
    `ALTER TABLE nweb_chat_msg ADD COLUMN effect_kind TEXT`,
    `ALTER TABLE nweb_chat_msg ADD COLUMN effect_name TEXT`,
  ],
});

// v46（0.6.5）：实时定位共享（05-聊天.md §25）。一行 = 某个成员在某个会话里的一次进行中的共享；**只存最新一个位置**，不存轨迹。
// 没有时长：点开即开始；本人停止、心跳超时（NWEB_CHAT_LIVE_TIMEOUT_SEC，默认 300 秒没有位置上报或心跳）、退群 / 被移出、账号停用、
// 对自己删除会话、实例关掉功能时结束——结束 = 整行删除，坐标随之消失；「谁在何时开始 / 结束过共享」只以系统消息（不含坐标）留在会话里。
// UNIQUE (conv_id, user_id) = 每人每会话至多一条。
//   lat / lng / accuracy（米）/ heading（度，可空）/ speed（米每秒，可空）/ located_ms（服务端收到这个位置的时间）：最新位置，没报过为 NULL。
//   seen_ms：最近一次收到位置或心跳的时间（超时判断、stale 判断都看它）。
export const CHAT_MIGRATION_5 = Object.freeze({
  version: 46,
  statements: [
    `CREATE TABLE nweb_chat_live_share (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      started_ms INTEGER NOT NULL,
      seen_ms INTEGER NOT NULL,
      lat REAL,
      lng REAL,
      accuracy REAL,
      heading REAL,
      speed REAL,
      located_ms INTEGER,
      UNIQUE (conv_id, user_id)
    )`,
    `CREATE INDEX nweb_idx_chat_live_seen ON nweb_chat_live_share (seen_ms)`,
    `CREATE INDEX nweb_idx_chat_live_user ON nweb_chat_live_share (user_id)`,
  ],
});

// v47: assistant session title and icon provenance.
export const CHAT_MIGRATION_6 = Object.freeze({
  version: 47,
  statements: [
    `ALTER TABLE nweb_chat_conv ADD COLUMN icon TEXT`,
    `ALTER TABLE nweb_chat_conv ADD COLUMN icon_color TEXT`,
    `ALTER TABLE nweb_chat_conv ADD COLUMN title_source TEXT NOT NULL DEFAULT 'auto'`,
    `ALTER TABLE nweb_chat_conv ADD COLUMN icon_source TEXT NOT NULL DEFAULT 'none'`,
  ],
});

// v104（T-372；v103 归 T-373 许愿池）：中间人模式（聊天共用规格 §3 的简化版，会话级开关）。
// - nweb_chat_mediation：一行 = 某个成员在某个会话里的一批「待转达」消息。original 是 JSON 数组 [{c: clientId, t: text}]，永不覆盖；
//   state：collecting（收集中，等静默满 120 秒）| summarizing（Sora 在整理）| confirming（等发送者确认）| fallback（整理失败，60 秒后发原话）| sent | cancelled。
// - nweb_chat_mediation_pref：会话级开关（两人共用一个）；pending_off = 关开关时对方还有一批在 confirming，等它结束后再关。
export const CHAT_MIGRATION_8 = Object.freeze({
  version: 104,
  statements: [
    `CREATE TABLE nweb_chat_mediation (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      sender_user INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('collecting','summarizing','confirming','fallback','sent','cancelled')),
      original TEXT NOT NULL DEFAULT '[]',
      summary TEXT,
      draft TEXT,
      due_ms INTEGER,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL
    )`,
    `CREATE INDEX nweb_idx_chat_mediation_conv ON nweb_chat_mediation (conv_id, id)`,
    `CREATE INDEX nweb_idx_chat_mediation_due ON nweb_chat_mediation (state, due_ms)`,
    `CREATE TABLE nweb_chat_mediation_pref (
      conv_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      pending_off INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL
    )`,
  ],
});

// v105（T-372 补两步）：「不是这个意思」「Sora 先问你」。state 加 asking（SQLite 改不了 CHECK，整表重建）；
// 新列 question（asking 时 Sora 的问题）、notes（JSON 数组，他说过的「哪里不对／回答」，只给本人看）。v104 已上站，不改它。
export const CHAT_MIGRATION_9 = Object.freeze({
  version: 105,
  statements: [
    `CREATE TABLE nweb_chat_mediation_new (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      sender_user INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('collecting','summarizing','confirming','asking','fallback','sent','cancelled')),
      original TEXT NOT NULL DEFAULT '[]',
      summary TEXT,
      draft TEXT,
      due_ms INTEGER,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      question TEXT,
      notes TEXT NOT NULL DEFAULT '[]'
    )`,
    `INSERT INTO nweb_chat_mediation_new (id, uid, conv_id, sender_user, state, original, summary, draft, due_ms, created_ms, updated_ms)
      SELECT id, uid, conv_id, sender_user, state, original, summary, draft, due_ms, created_ms, updated_ms FROM nweb_chat_mediation`,
    `DROP TABLE nweb_chat_mediation`,
    `ALTER TABLE nweb_chat_mediation_new RENAME TO nweb_chat_mediation`,
    `CREATE INDEX nweb_idx_chat_mediation_conv ON nweb_chat_mediation (conv_id, id)`,
    `CREATE INDEX nweb_idx_chat_mediation_due ON nweb_chat_mediation (state, due_ms)`,
  ],
});

// v91（T-070）：助手的「处理过程」（chat/activity.mjs）。一行 = 助手为一条用户消息做的一轮工具步骤；不是消息：不推送、不计未读。
//   msg_uid：这一轮在回答的用户消息；reply_uid：助手回复到了以后的那条回复。state：running | answered | completed | failed。
//   steps：JSON 数组 [{id, kind, state, at}]，kind 是固定的类别（照片、网页…），不存工具名、参数、命令、输出。保留 14 天。
export const CHAT_MIGRATION_7 = Object.freeze({
  version: 91,
  statements: [
    `CREATE TABLE nweb_chat_activity (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      msg_uid TEXT,
      state TEXT NOT NULL,
      started_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      ended_ms INTEGER,
      reply_uid TEXT,
      steps TEXT NOT NULL DEFAULT '[]'
    )`,
    `CREATE INDEX nweb_idx_chat_activity_conv ON nweb_chat_activity (conv_id, started_ms)`,
  ],
});
