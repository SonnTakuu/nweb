// nweb_memo_location（迁移 v31，06-定位.md §6.4）：动态位置的 NWeb 附加信息。
// payload.location 只存 Memos 0.26.2 的三个字段（placeholder / latitude / longitude）；来源、地点 id、分类、地址、
// 是否隐藏坐标放这里。memo_id 是 memo.id。不建外键（库里 foreign_keys 关着，和其他 nweb_ 附表一样），删动态时 store 层一起删。
// 没有附表行的位置（迁移来的、Memos 时代发的）按 source = legacy 处理。

export function createMemoLocations(db) {
  // 一批 memo 的附加信息：Map<memo.id, { source, sourceId, category, address, hideCoords }>。一条 SQL。
  function forMemos(memoIds) {
    const out = new Map();
    const ids = [...new Set(memoIds)].filter((x) => Number.isInteger(x));
    if (ids.length === 0) return out;
    const rows = db.prepare(`SELECT memo_id, source, source_id, category, address, hide_coords FROM nweb_memo_location
                             WHERE memo_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    for (const r of rows) out.set(r.memo_id, { source: r.source, sourceId: r.source_id, category: r.category, address: r.address, hideCoords: r.hide_coords === 1 });
    return out;
  }

  // 写事务里调用：写入或替换。extra = { source, sourceId, category, address, hideCoords }（已校验）。
  function upsertInTx(memoId, extra, t) {
    db.prepare(`INSERT INTO nweb_memo_location (memo_id, source, source_id, category, address, hide_coords, updated_ts)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (memo_id) DO UPDATE SET source = excluded.source, source_id = excluded.source_id, category = excluded.category,
                  address = excluded.address, hide_coords = excluded.hide_coords, updated_ts = excluded.updated_ts`)
      .run(memoId, extra.source, extra.sourceId, extra.category, extra.address, extra.hideCoords ? 1 : 0, t);
  }

  function deleteInTx(memoIds) {
    const ids = memoIds.filter((x) => Number.isInteger(x));
    if (ids.length === 0) return;
    db.prepare(`DELETE FROM nweb_memo_location WHERE memo_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  }

  return { forMemos, upsertInTx, deleteInTx };
}
