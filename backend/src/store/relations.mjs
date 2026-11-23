// 动态之间的引用关系（第三批；0.26.2 的 memo_relation type = 'REFERENCE'，02 规格 F15 / §5.5）。
//
// 存法照 0.26.2：memo_relation(memo_id = 引用方, related_memo_id = 被引用方, type = 'REFERENCE')，UNIQUE(memo_id, related_memo_id, type)。
// 设置语义照 SetMemoRelations：先删掉本条全部 REFERENCE，再逐条插（跳过自引用）。COMMENT 关系不在这里管。
// 0.26.2 没有「正文里的引用语法」：引用只通过编辑器的「引用 memo」对话框建关系（web/src/components/MemoEditor/hooks/useLinkMemo.ts），
// 正文和 payload 里都没有引用的痕迹（proto/store/memo.proto 的 MemoPayload 只有 property / location / tags）。NWeb 照做。
// NWeb 的收紧（0.26.2 不检查）：
//   - 被引用的必须存在、是动态（不是评论）、并且引用者自己看得到（不能借引用探测别人的私密动态）；最多 MAX_REFERENCES 条；
//   - 列出时两个方向都只给当前读者看得到的（0.26.2 ListMemoRelations 按 creator_id == 我 || PUBLIC/PROTECTED 过滤，不看归档；NWeb 用统一的可见性规则）。
// 删除动态时两个方向的关系都删（memos.mjs purgeInTx）。

import { viewSql, canViewMemo } from './acl.mjs';
import { AppError } from '../errors.mjs';
import { isValidUid } from './codec.mjs';

export const MAX_REFERENCES = 20;
export const MAX_RELATION_LIST = 100;

export function createRelations({ db }) {
  const NOT_COMMENT = (a) => `NOT EXISTS (SELECT 1 FROM memo_relation c WHERE c.memo_id = ${a}.id AND c.type = 'COMMENT')`;

  // 请求里的引用列表（uid）→ memo.id 列表；不合法 → 400 bad_relations。selfId：本条（改动态时；发动态时 null）。
  function resolveReferences(raw, viewer, selfId = null) {
    if (raw === undefined) return undefined;
    if (raw === null) return [];
    if (!Array.isArray(raw) || raw.length > MAX_REFERENCES || !raw.every(isValidUid)) {
      throw new AppError(400, 'bad_relations', `引用列表要是动态 id 的数组，最多 ${MAX_REFERENCES} 条`);
    }
    const uniq = [...new Set(raw)];
    const out = [];
    for (const uid of uniq) {
      const row = db.prepare(`SELECT m.id, m.creator_id, m.visibility, m.row_status FROM memo m WHERE m.uid = ?`).get(uid);
      const isComment = row && Boolean(db.prepare(`SELECT 1 FROM memo_relation WHERE memo_id = ? AND type = 'COMMENT'`).get(row.id));
      if (!row || isComment || !canViewMemo(row, null, viewer)) throw new AppError(400, 'bad_relations', '引用的动态不存在、是评论，或者你看不到它');
      if (row.id === selfId) continue; // 自引用跳过（0.26.2 同样跳过）
      out.push(row.id);
    }
    return out;
  }

  function setReferencesInTx(memoId, ids) {
    db.prepare(`DELETE FROM memo_relation WHERE memo_id = ? AND type = 'REFERENCE'`).run(memoId);
    const ins = db.prepare(`INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (?, ?, 'REFERENCE') ON CONFLICT DO NOTHING`);
    for (const id of ids) if (id !== memoId) ins.run(memoId, id);
  }

  // 一条动态的两个方向（只给 viewer 看得到的、不是评论的；新的在前；各最多 MAX_RELATION_LIST 条）。
  // → { references: rows（本条引用了谁）, referencedBy: rows（谁引用了本条） }，每行 { id, uid, content, creator_id, created_ts, … , author_nickname, author_username, author_avatar }
  function listFor(memoId, viewer) {
    const v = viewSql(viewer, 'm');
    const cols = `m.id, m.uid, m.content, m.creator_id, m.created_ts, m.updated_ts, m.visibility, m.row_status,
                  u.username AS author_username, u.nickname AS author_nickname, u.avatar_url AS author_avatar`;
    const q = (dirCol, otherCol) => db.prepare(`SELECT ${cols} FROM memo_relation r JOIN memo m ON m.id = r.${otherCol} LEFT JOIN user u ON u.id = m.creator_id
        WHERE r.${dirCol} = ? AND r.type = 'REFERENCE' AND ${v.sql} AND m.row_status = 'NORMAL' AND ${NOT_COMMENT('m')}
        ORDER BY m.created_ts DESC, m.id DESC LIMIT ${MAX_RELATION_LIST}`).all(memoId, ...v.args);
    return { references: q('memo_id', 'related_memo_id'), referencedBy: q('related_memo_id', 'memo_id') };
  }

  // 本条现在引用了谁（uid，按关系插入顺序）：给作者编辑时回填。不过滤可见性（作者自己建的关系），但只给还存在的。
  const referenceUidsOf = (memoId) => db.prepare(`SELECT m.uid FROM memo_relation r JOIN memo m ON m.id = r.related_memo_id
      WHERE r.memo_id = ? AND r.type = 'REFERENCE' ORDER BY r.rowid`).all(memoId).map((r) => r.uid);

  return { resolveReferences, setReferencesInTx, listFor, referenceUidsOf };
}
