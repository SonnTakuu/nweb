// 原模板在草稿的首个修订，当前标题、正文在 memo；只有卡片说明需要另存。
export const SORA_WRITING_MIGRATION = {
  version: 71,
  statements: [
    `CREATE TABLE nweb_sora_write_group (
      group_id TEXT PRIMARY KEY,
      draft_post_id TEXT NOT NULL UNIQUE REFERENCES memo(uid) ON DELETE CASCADE,
      facts_json TEXT NOT NULL,
      expected_revision INTEGER NOT NULL,
      summary TEXT
    )`,
    // v70 尚在展示的卡可立即手动改写。只取事件索引中现成的事实，首版之后的编辑仍受保护。
    `INSERT INTO nweb_sora_write_group(group_id,draft_post_id,facts_json,expected_revision)
      SELECT DISTINCT c.group_id,c.draft_post_id,json_object('kind',e.kind,'photoCount',e.photo_count,
        'time',json_object('start',strftime('%Y-%m-%d %H:%M',e.started_at/1000,'unixepoch','localtime'),
                           'end',strftime('%Y-%m-%d %H:%M',e.ended_at/1000,'unixepoch','localtime')),
        'places',json_array(),'people',json_object('count',json_array_length(d.participants_json),'names',json_array()),'weather',NULL),1
      FROM nweb_candidate c JOIN nweb_sora_event e ON e.group_id=c.group_id
      JOIN nweb_post_coedit d ON d.post_uid=c.draft_post_id AND d.draft=1
      JOIN memo m ON m.uid=d.post_uid AND m.row_status='NORMAL'
      JOIN nweb_post_revisions r ON r.post_uid=d.post_uid AND r.rev=1
      WHERE c.state='active' AND c.expires_at>unixepoch()*1000 AND e.kind IN ('meal','outing','trip')`,
    // 尝试过的请求即占额。草稿在当天被删，也不能退还一次已发出的调用。
    `CREATE TABLE nweb_sora_write_call (
      id INTEGER PRIMARY KEY,
      group_id TEXT NOT NULL,
      rephrase INTEGER NOT NULL,
      day TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished INTEGER NOT NULL DEFAULT 0
    )`,
    'CREATE INDEX nweb_sora_write_day ON nweb_sora_write_call(day)',
    'CREATE INDEX nweb_sora_write_card ON nweb_sora_write_call(group_id, day, rephrase)',
  ],
};
