// 手记聚合读取使用候选历史的更新时间 / 处理时间排序。
// 数据仍以现有动态和候选表为准，这里只补查询索引，不复制一份动态内容。
export const JOURNAL_MIGRATION = {
  version: 83,
  statements: [
    `CREATE INDEX nweb_candidate_journal ON nweb_candidate (user_id, updated_at DESC, id DESC)`,
  ],
};


