// reaction 表（0.26.2 结构：id、created_ts、creator_id、content_id、reaction_type，UNIQUE(creator_id, content_id, reaction_type)）。
//
// content_id 照 0.26.2 存资源名字符串 'memos/<memo.uid>'（不是数字 ID；评论也是 memo，同样写法）。
// 和 0.26.2 不同（修 §4.1-4）：
//   - 加回应前按实例设置 MEMO_RELATED.reactions 校验表情（在路由层做，这里只管存）；
//   - 重复点同一个表情是幂等的（INSERT … ON CONFLICT DO NOTHING），0.26.2 是普通 INSERT，撞唯一约束报 500；
//   - 取消只删「自己的那一行」（creator_id = 当前用户），不能替别人取消；0.26.2 按 reaction ID 删，管理员可以删别人的。
// 列出时按 id ASC（0.26.2 的顺序）；聚合摘要里各表情按「第一次有人点它」的先后排。

import { nowSec } from './codec.mjs';

export const contentIdOf = (uid) => `memos/${uid}`;
export const RECENT_USERS = 5;

export function createReactions(db) {
  // 加或取消自己的一个表情。返回 true = 状态有变化（新加了 / 真删了），false = 本来就是这个状态。
  function set(userId, memoUid, type, on) {
    const cid = contentIdOf(memoUid);
    if (on) {
      return db.prepare(`INSERT INTO reaction (created_ts, creator_id, content_id, reaction_type) VALUES (?, ?, ?, ?)
                         ON CONFLICT (creator_id, content_id, reaction_type) DO NOTHING`).run(nowSec(), userId, cid, type).changes > 0;
    }
    return db.prepare('DELETE FROM reaction WHERE creator_id = ? AND content_id = ? AND reaction_type = ?').run(userId, cid, type).changes > 0;
  }

  // 一批 memo 的聚合摘要：Map<uid, [{ type, count, mine }]>。一条 SQL（GROUP BY），不按条查。
  function summaries(uids, viewerId = null) {
    const out = new Map();
    if (uids.length === 0) return out;
    const marks = uids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT content_id, reaction_type, count(*) AS n, min(id) AS first_id,
                                    max(CASE WHEN creator_id = ? THEN 1 ELSE 0 END) AS mine
                             FROM reaction WHERE content_id IN (${marks})
                             GROUP BY content_id, reaction_type ORDER BY first_id ASC`).all(viewerId ?? -1, ...uids.map(contentIdOf));
    for (const r of rows) {
      const uid = r.content_id.slice('memos/'.length);
      if (!out.has(uid)) out.set(uid, []);
      out.get(uid).push({ type: r.reaction_type, count: r.n, mine: r.mine === 1 });
    }
    return out;
  }

  // 一条 memo 的明细：按表情分组，每组带最近 RECENT_USERS 个人（显示名、头像），最新的在前。两条 SQL。
  function detail(uid, viewerId = null) {
    const groups = summaries([uid], viewerId).get(uid) ?? [];
    if (groups.length === 0) return [];
    const rows = db.prepare(`SELECT reaction_type, creator_id, username, nickname, avatar_url FROM (
                               SELECT r.reaction_type, r.creator_id, u.username, u.nickname, u.avatar_url,
                                      row_number() OVER (PARTITION BY r.reaction_type ORDER BY r.id DESC) AS rn
                               FROM reaction r LEFT JOIN user u ON u.id = r.creator_id WHERE r.content_id = ?)
                             WHERE rn <= ? ORDER BY reaction_type, rn`).all(contentIdOf(uid), RECENT_USERS);
    const users = new Map();
    for (const r of rows) {
      if (!users.has(r.reaction_type)) users.set(r.reaction_type, []);
      users.get(r.reaction_type).push({ id: r.creator_id, displayName: r.nickname || r.username || null, avatarUrl: r.avatar_url || '' });
    }
    return groups.map((g) => ({ ...g, users: users.get(g.type) ?? [] }));
  }

  // 在调用方的写事务里删一批 memo 的全部 reaction（删动态 / 评论的级联）。
  function deleteForUidsInTx(uids) {
    if (uids.length === 0) return;
    const marks = uids.map(() => '?').join(',');
    db.prepare(`DELETE FROM reaction WHERE content_id IN (${marks})`).run(...uids.map(contentIdOf));
  }

  return { set, summaries, detail, deleteForUidsInTx };
}
