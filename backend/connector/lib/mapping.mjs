// 卡 → 项目（docs/18 §3.3「这张卡属于哪个项目」）。一张卡可以属于多个项目；另有内置的「全部」（all）= 看板上所有没归档的卡。
//
// 一个项目（= NWEB 里一条和 PM 的项目会话，id = 会话 uid）包含：
//   ① 根卡：在这条会话里建的卡——Hermes 在网关会话里 kanban_create 时自动订阅了这条会话：notify-list 里 platform = nweb、chat_id = 会话 uid（或 conv:<uid>）；
//   ② 根卡：标题里带这个项目关键词的卡（NWEB 上的项目设置；默认关键词 = 会话标题，例如「NWEB」），不分大小写；
//   ③ 根卡的全部后代（子卡、子卡的子卡……；父子关系从两头都认：自己的 children，和别的卡的 parents）；
//   ④ 上面这些卡的「❓问示例管理员」父卡（等答案的卡以 ❓ 卡为父卡——问题卡本身不是后代，要单独拉进来）。
// 归档的卡不算。

const QUESTION_PREFIX = '❓问示例管理员';
export const ALL = 'all';

export function chatIdMatches(chatId, projectId) {
  const c = String(chatId ?? '');
  return c === projectId || c === `conv:${projectId}`;
}

// projects: [{ id, title, keywords: [...] }]；subscriptions: notify-list 的行；cards: Map<id, 内部卡>。→ Map<项目 id, Set<卡 id>>（含 'all'）
export function mapProjects({ projects, subscriptions, cards, includeAll = true }) {
  const live = new Map([...cards].filter(([, c]) => c.status !== 'archived'));
  const kids = new Map();
  const addKid = (p, c) => { if (!kids.has(p)) kids.set(p, new Set()); kids.get(p).add(c); };
  for (const c of live.values()) {
    for (const ch of c.children ?? []) addKid(c.id, ch);
    for (const p of c.parents ?? []) addKid(p, c.id);
  }
  const subsByChat = new Map();
  for (const s of subscriptions ?? []) {
    if (!s || s.platform !== 'nweb' || typeof s.task_id !== 'string') continue;
    const key = String(s.chat_id ?? '').replace(/^conv:/, '');
    if (!subsByChat.has(key)) subsByChat.set(key, new Set());
    subsByChat.get(key).add(s.task_id);
  }
  const out = new Map();
  for (const p of projects ?? []) {
    const roots = new Set(subsByChat.get(p.id) ?? []);
    const kws = (p.keywords ?? []).map((k) => String(k).toLowerCase()).filter((k) => k.length >= 2);
    if (kws.length) for (const c of live.values()) { const t = String(c.title ?? '').toLowerCase(); if (kws.some((k) => t.includes(k))) roots.add(c.id); }
    const members = new Set();
    const queue = [...roots].filter((id) => live.has(id));
    while (queue.length) {
      const id = queue.pop();
      if (members.has(id)) continue;
      members.add(id);
      for (const k of kids.get(id) ?? []) if (live.has(k) && !members.has(k)) queue.push(k);
    }
    for (const id of [...members]) {
      for (const par of live.get(id)?.parents ?? []) {
        const pc = live.get(par);
        if (pc && String(pc.title ?? '').trim().startsWith(QUESTION_PREFIX)) members.add(par);
      }
    }
    out.set(p.id, members);
  }
  if (includeAll) out.set(ALL, new Set(live.keys()));
  return out;
}

// 为了算归属还缺哪些卡的详情（父子关系只在 show 里）：已拿过详情的卡的父卡里，在 list 里有、但还没拿过详情的。
// 每轮补一层，几轮之后整条祖先链都有了（老的已完成卡默认不拿详情，只有当它是某张卡的祖先时才拿）。
export function missingAncestors(cards) {
  const need = new Set();
  for (const c of cards.values()) {
    if (!c.detailed) continue;
    for (const p of c.parents ?? []) { const pc = cards.get(p); if (pc && !pc.detailed) need.add(p); }
  }
  return need;
}
