// 「四块」的口径——唯一的一份（docs/18 §3.3、hermes-governance/DRAFT-v2.md 第三、四节）。制度草案还没生效、口径可能还会变：要改只改这个文件。
// PM 日报第一行的数字应当和这里的 counts.waiting 用同一个算法（第 1 期只算 ❓ 卡；Vikunja 项目 6、Sora 待定的事在第 2 期并进来）。
//
//   等你回（waiting）  标题以「❓问示例管理员」开头、还没关（不是 done / archived）的卡。每条带：当初问他的原话、PM 的推荐、直达入口、不回答会怎样、等了多久。
//   你回了（answered） 同类、已完成的卡：PM 写下的「你的决定（复述）」和时间。最近 recentDays 天的列出来，更早的只给条数（older）。
//   做完了（done）     已完成的业务卡（不算巡查卡、审查卡、故障卡、❓ 卡）：结果一句话、「去哪里看」的链接。最近 recentDays 天，更早的只给条数。
//   没做完（notDone）  其余没关的卡（故障卡也算）：每张写明在等谁 / 等什么、从什么时候开始等；执行中的带「谁在做、做了多久、最近一次心跳」。
//                      别的角色挂起、原因以「要问示例管理员」开头的卡也在这里（PM 还没转成 ❓ 卡），写明「等示例管理员回答（PM 还没转成问题卡）」。
//   归档（archived）的卡哪一块都不算。
//
// 输入是 normalize.mjs 整理过的卡（时间是毫秒）；输出是 NWEB 收的快照形状（work/board.mjs cleanSnapshot）。这里不做文字过滤（detail.mjs / 推送前统一过滤）。

export const RULES = Object.freeze({
  questionPrefix: '❓问示例管理员',
  askOwnerReasonPrefix: '要问示例管理员',
  patrolPrefixes: Object.freeze(['停滞巡查']),
  reviewPrefixes: Object.freeze(['独立验收', '独立审查', '独立核验', '独立评审', '评审：', '评审:']),
  faultPrefixes: Object.freeze(['故障：', '故障:']),
  faultTenants: Object.freeze(['fault']),
  recentDays: 7,
});

export const STATUS_TEXT = Object.freeze({
  triage: '待分流', todo: '待做', ready: '就绪', running: '执行中', blocked: '挂起', review: '审查中', scheduled: '定时', done: '完成', archived: '归档',
});
const OPEN_ORDER = ['running', 'review', 'blocked', 'ready', 'todo', 'triage', 'scheduled'];

const startsWithAny = (s, list) => list.some((p) => s.startsWith(p));
const isoOf = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
const firstLine = (s, max = 300) => {
  const l = String(s ?? '').split('\n').map((x) => x.trim()).find(Boolean) ?? '';
  return [...l].length > max ? `${[...l].slice(0, max - 1).join('')}…` : l;
};
const lastEvent = (card, kinds) => { for (let i = card.events.length - 1; i >= 0; i--) if (kinds.includes(card.events[i].kind)) return card.events[i]; return null; };

export function kindOf(card, rules = RULES) {
  const t = String(card.title ?? '').trim();
  if (t.startsWith(rules.questionPrefix)) return 'question';
  if (startsWithAny(t, rules.patrolPrefixes)) return 'patrol';
  if (startsWithAny(t, rules.reviewPrefixes)) return 'review';
  if (startsWithAny(t, rules.faultPrefixes) || rules.faultTenants.includes(card.tenant)) return 'fault';
  return 'work';
}

// 一张卡落在哪一块：waiting | answered | done | notDone | null（不显示：归档；已完成的巡查 / 审查 / 故障卡）。
export function blockOf(card, rules = RULES) {
  if (card.status === 'archived') return null;
  const kind = kindOf(card, rules);
  const closed = card.status === 'done';
  if (kind === 'question') return closed ? 'answered' : 'waiting';
  if (closed) return kind === 'work' ? 'done' : null;
  return 'notDone';
}

// ❓ 卡的正文：找「原话 / 推荐 / 直达入口 / 不回答会怎样」几段（标题行、加粗、【】、「X：」开头都认）；找不到「原话」就整段正文当原话。
const LABELS = [
  ['question', /^(?:发给示例管理员的原话|问示例管理员的原话|原话)/],
  ['recommendation', /^(?:PM\s*的推荐|我的推荐|推荐)/],
  ['entry', /^(?:直达入口|入口|链接)/],
  ['ifNoAnswer', /^(?:不回答会怎样|不回答的后果|不回答)/],
];
export function parseQuestionBody(body) {
  const out = { question: null, recommendation: null, entry: null, ifNoAnswer: null };
  const lines = String(body ?? '').split('\n');
  let cur = null;
  const buf = {};
  for (const raw of lines) {
    const stripped = raw.replace(/^\s*(?:#{1,6}\s*|[-*]\s+)?(?:\*\*|【)?\s*/, '');
    let hit = null;
    for (const [key, re] of LABELS) {
      const m = re.exec(stripped);
      if (m) {
        const rest = stripped.slice(m[0].length).replace(/^\s*(?:\*\*|】)?\s*(?:（[^）]{0,40}）)?\s*[:：]?\s*(?:\*\*)?\s*/, '');
        hit = { key, rest };
        break;
      }
    }
    if (hit) { cur = hit.key; buf[cur] = buf[cur] ?? []; if (hit.rest) buf[cur].push(hit.rest); continue; }
    if (cur) buf[cur].push(raw);
  }
  for (const [k, v] of Object.entries(buf)) { const t = v.join('\n').trim(); if (t) out[k] = t; }
  if (!out.question) out.question = String(body ?? '').trim() || null;
  return out;
}
// 标题「❓问示例管理员｜产品｜一句话问题」→ 「一句话问题」（分隔符全角｜或半角|）。
export function questionTitle(title, rules = RULES) {
  const rest = String(title ?? '').trim().slice(rules.questionPrefix.length).replace(/^\s*[｜|]\s*/, '');
  const parts = rest.split(/\s*[｜|]\s*/).filter(Boolean);
  return (parts.length > 1 ? parts.slice(1).join('｜') : parts[0]) || String(title ?? '');
}

const URL_RE = /https:\/\/[^\s<>"'`）)\]，。；]+/g;
export const linksIn = (...texts) => [...new Set(texts.flatMap((t) => String(t ?? '').match(URL_RE) ?? []))].slice(0, 5);

const resultOf = (card) => lastEvent(card, ['completed'])?.payload?.summary ?? card.summary ?? card.result ?? null;

// 「没做完」里这张卡在等谁 / 等什么、从什么时候开始等。byId：其他卡（判断前置卡是否完成）。
export function waitingOf(card, byId, rules = RULES) {
  const openParents = (card.parents ?? []).filter((p) => byId.get(p)?.status !== 'done');
  const since = (lastEvent(card, ['blocked', 'claimed', 'review_requested', 'unblocked', 'promoted', 'scheduled', 'dependency_wait', 'created'])?.at) ?? card.createdAt;
  switch (card.status) {
    case 'triage': return { waitingOn: '等 PM 分流', since };
    case 'todo': return { waitingOn: openParents.length ? `等前置卡：${openParents.join('、')}` : '等派工', since };
    case 'ready': return { waitingOn: '就绪，等派工', since };
    case 'running': return { waitingOn: `${card.currentRun?.profile ?? card.assignee ?? '执行者'} 在做`, since: card.currentRun?.startedAt ?? card.startedAt ?? since };
    case 'review': {
      const r = lastEvent(card, ['review_requested'])?.payload?.reviewer;
      return { waitingOn: r ? `等 ${r} 审查` : '等审查', since };
    }
    case 'scheduled': return { waitingOn: '定时开始', since };
    case 'blocked': {
      const reason = String(lastEvent(card, ['blocked'])?.payload?.reason ?? '').trim();
      if (reason.startsWith(rules.askOwnerReasonPrefix)) return { waitingOn: '等示例管理员回答（PM 还没转成问题卡）', since };
      if (openParents.length) return { waitingOn: `等前置卡：${openParents.join('、')}`, since };
      return { waitingOn: reason ? `挂起：${firstLine(reason, 200)}` : `挂起，等 ${card.assignee ?? 'PM'} 处理`, since };
    }
    default: return { waitingOn: STATUS_TEXT[card.status] ?? card.status, since };
  }
}

// 一个项目的快照。cards：这个项目的卡（数组）；byId：全部卡（看前置卡状态用）。
export function computeBoard(cards, { byId = new Map(cards.map((c) => [c.id, c])), now = Date.now(), rules = RULES } = {}) {
  const cutoff = now - rules.recentDays * 86_400_000;
  const waiting = []; const answered = []; const done = []; const notDone = [];
  let answeredOlder = 0; let doneOlder = 0; let running = 0;
  for (const c of cards) {
    const block = blockOf(c, rules);
    if (block === 'waiting') {
      const q = parseQuestionBody(c.body);
      const blockedAt = lastEvent(c, ['blocked'])?.at ?? c.createdAt;
      waiting.push({ id: c.id, title: questionTitle(c.title, rules), question: q.question ?? '', recommendation: q.recommendation, entry: q.entry, ifNoAnswer: q.ifNoAnswer,
        askedAt: isoOf(c.createdAt), waitingSince: isoOf(blockedAt), status: c.status, _sort: blockedAt ?? 0 });
    } else if (block === 'answered') {
      if ((c.completedAt ?? 0) < cutoff) { answeredOlder++; continue; }
      const lastPm = [...(c.comments ?? [])].reverse().find((m) => m.author === c.assignee || m.author === 'default');
      answered.push({ id: c.id, title: questionTitle(c.title, rules), decision: resultOf(c) ?? lastPm?.body ?? null, answeredAt: isoOf(c.completedAt), _sort: c.completedAt ?? 0 });
    } else if (block === 'done') {
      if ((c.completedAt ?? 0) < cutoff) { doneOlder++; continue; }
      const r = resultOf(c);
      done.push({ id: c.id, title: c.title, assignee: c.assignee ?? null, result: r ? firstLine(r, 300) : null, links: linksIn(r, c.summary), completedAt: isoOf(c.completedAt), kind: kindOf(c, rules), _sort: c.completedAt ?? 0 });
    } else if (block === 'notDone') {
      const w = waitingOf(c, byId, rules);
      if (c.status === 'running') running++;
      const hb = lastEvent(c, ['heartbeat'])?.at ?? null;
      notDone.push({ id: c.id, title: c.title, status: c.status, statusText: STATUS_TEXT[c.status] ?? c.status, assignee: c.assignee ?? null, waitingOn: w.waitingOn,
        since: isoOf(w.since), kind: kindOf(c, rules),
        running: c.status === 'running' ? { by: c.currentRun?.profile ?? c.assignee ?? null, startedAt: isoOf(c.currentRun?.startedAt ?? c.startedAt), lastHeartbeatAt: isoOf(hb) } : null,
        _sort: OPEN_ORDER.indexOf(c.status) * 1e15 + (w.since ?? 0) });
    }
  }
  const strip = (list) => list.map(({ _sort, ...x }) => x);
  waiting.sort((a, b) => a._sort - b._sort);
  answered.sort((a, b) => b._sort - a._sort);
  done.sort((a, b) => b._sort - a._sort);
  notDone.sort((a, b) => a._sort - b._sort);
  const shown = [...waiting, ...answered, ...done, ...notDone].map((x) => x.id);
  return {
    generatedAt: isoOf(now),
    counts: { waiting: waiting.length, answered: answered.length, done: done.length, notDone: notDone.length, running },
    blocks: { waiting: strip(waiting), answered: { items: strip(answered), older: answeredOlder }, done: { items: strip(done), older: doneOlder }, notDone: strip(notDone) },
    cardIds: shown,
  };
}
