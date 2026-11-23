// 看板快照的形状（连接器 → NWEB，docs/18b「快照格式 v1」）与收进来时的整理：只留认识的字段、文字再过滤一遍（redact.mjs）、截长度。
// 「四块」怎么算不在这里：连接器的 connector/lib/blocks.mjs 是唯一的一份（制度口径可能还会变，只改那一处）。NWEB 只收、存、给。

import { createHash } from 'node:crypto';
import { redactText, redactLine } from './redact.mjs';

export const BOARD_SCHEMA = 1;
export const STATUSES = Object.freeze(['triage', 'todo', 'ready', 'running', 'blocked', 'review', 'scheduled', 'done', 'archived']);
export const CARD_KINDS = Object.freeze(['question', 'work', 'review', 'patrol', 'fault']);
export const LIMITS = Object.freeze({ items: 500, cardIds: 2000, comments: 50, events: 100, links: 5, relations: 50 });

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const id = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);
const iso = (v) => {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : 0);
const line = (v, max = 300) => (typeof v === 'string' ? redactLine(v, { max }) : '');
const text = (v, max = 4000) => (typeof v === 'string' ? redactText(v, { max }) : '');
const optLine = (v, max) => (typeof v === 'string' && v.trim() ? line(v, max) : null);
const optText = (v, max) => (typeof v === 'string' && v.trim() ? text(v, max) : null);
const status = (v) => (STATUSES.includes(v) ? v : null);
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const httpsLink = (v) => {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? redactLine(u.href, { max: 2000 }) : null; } catch { return null; }
};
const ids = (v, max) => [...new Set(arr(v, max).map(id).filter(Boolean))];

function waitingItem(x) {
  return { id: id(x?.id), title: line(x?.title), question: text(x?.question, 4000), recommendation: optText(x?.recommendation, 2000), entry: optLine(x?.entry, 500),
    ifNoAnswer: optText(x?.ifNoAnswer, 1000), askedAt: iso(x?.askedAt), waitingSince: iso(x?.waitingSince), status: status(x?.status) };
}
const answeredItem = (x) => ({ id: id(x?.id), title: line(x?.title), decision: optText(x?.decision, 2000), answeredAt: iso(x?.answeredAt) });
const doneItem = (x) => ({ id: id(x?.id), title: line(x?.title), assignee: optLine(x?.assignee, 64), result: optText(x?.result, 1000),
  links: arr(x?.links, LIMITS.links).map(httpsLink).filter(Boolean), completedAt: iso(x?.completedAt), kind: CARD_KINDS.includes(x?.kind) ? x.kind : 'work' });
function notDoneItem(x) {
  const r = x?.running && typeof x.running === 'object' ? { by: optLine(x.running.by, 64), startedAt: iso(x.running.startedAt), lastHeartbeatAt: iso(x.running.lastHeartbeatAt) } : null;
  return { id: id(x?.id), title: line(x?.title), status: status(x?.status), statusText: line(x?.statusText, 40), assignee: optLine(x?.assignee, 64),
    waitingOn: optLine(x?.waitingOn, 300), since: iso(x?.since), kind: CARD_KINDS.includes(x?.kind) ? x.kind : 'work', running: r };
}
const items = (v, fn) => arr(v, LIMITS.items).map(fn).filter((i) => i.id);
const folded = (v, fn) => ({ items: items(v?.items, fn), older: count(v?.older) });

// 一个项目的快照。不合格（不是对象）→ null。
export function cleanSnapshot(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const b = x.blocks && typeof x.blocks === 'object' ? x.blocks : {};
  const c = x.counts && typeof x.counts === 'object' ? x.counts : {};
  return {
    schema: BOARD_SCHEMA,
    generatedAt: iso(x.generatedAt),
    counts: { waiting: count(c.waiting), answered: count(c.answered), done: count(c.done), notDone: count(c.notDone), running: count(c.running) },
    blocks: { waiting: items(b.waiting, waitingItem), answered: folded(b.answered, answeredItem), done: folded(b.done, doneItem), notDone: items(b.notDone, notDoneItem) },
    cardIds: ids(x.cardIds, LIMITS.cardIds),
  };
}

const rel = (x) => ({ id: id(x?.id), title: line(x?.title), status: status(x?.status) });
// 一张卡的只读详情。不合格 → null。
export function cleanCard(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x) || !id(x.id)) return null;
  return {
    id: x.id, title: line(x.title), body: text(x.body, 20_000), status: status(x.status), statusText: line(x.statusText, 40),
    kind: CARD_KINDS.includes(x.kind) ? x.kind : 'work', assignee: optLine(x.assignee, 64), createdBy: optLine(x.createdBy, 64),
    createdAt: iso(x.createdAt), startedAt: iso(x.startedAt), completedAt: iso(x.completedAt), summary: optText(x.summary, 4000),
    parents: arr(x.parents, LIMITS.relations).map(rel).filter((r) => r.id), children: arr(x.children, LIMITS.relations).map(rel).filter((r) => r.id),
    comments: arr(x.comments, LIMITS.comments).map((m) => ({ author: optLine(m?.author, 64), body: text(m?.body, 4000), at: iso(m?.at) })),
    events: arr(x.events, LIMITS.events).map((e) => ({ kind: typeof e?.kind === 'string' && /^[a-z_]{1,40}$/.test(e.kind) ? e.kind : 'other', at: iso(e?.at), actor: optLine(e?.actor, 64), text: optText(e?.text, 1000) })),
  };
}

// 内容摘要（判断变没变；不含 generatedAt，否则每次推都算变了）。
export function hashOf(x) {
  const { generatedAt: _, ...rest } = x ?? {};
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}
