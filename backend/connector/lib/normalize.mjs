// 把 hermes kanban list / show --json 的输出整理成连接器内部用的卡（只留用得到的字段），以及推给 NWEB 的卡详情。
//
// 结构上直接丢掉的（不进内部卡、更不出 Mac）：workspace_kind / workspace_path、branch_name、skills、model_override / provider_override、
//   max_runtime_seconds / max_retries、completion_contract、last_failure_error（日志性质）、session_id、project_id、workflow_*、
//   runs 里的 summary / error / metadata / worker_pid（只留 profile、状态、开始结束时间），
//   事件 payload 里除下面白名单之外的全部字段（pid、lock、claim_lock、db、birth、request_id、session_id、last_output、exit_code、workspace_path……）。
// 留下来的文字（标题、正文、评论、挂起原因、交审 / 完成说明）推送前再经 redact.mjs 过滤。时间：Hermes 给的是秒，这里统一成毫秒。

import { redactText, redactLine } from './redact.mjs';
import { STATUS_TEXT, kindOf } from './blocks.mjs';

const ms = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? Math.round(Number(s) * 1000) : null);
const str = (v) => (typeof v === 'string' ? v : null);
const PROFILE = /^[A-Za-z0-9._@-]{1,64}$/;
const profile = (v) => (typeof v === 'string' && PROFILE.test(v) ? v : null);
const TASK_ID = /^t_[0-9a-f]{4,32}$/;
const taskId = (v) => (typeof v === 'string' && TASK_ID.test(v) ? v : null);

// 事件 payload 的白名单：kind → 留哪些键（值只收字符串 / 字符串数组）。
export const EVENT_FIELDS = Object.freeze({
  created: ['assignee', 'status', 'parents'],
  blocked: ['reason', 'actor'],
  review_requested: ['reviewer', 'implementer', 'summary'],
  completed: ['summary'],
  commented: ['author'],
  linked: ['parent', 'child'],
  edited: ['fields'],
  dependency_wait: ['parent'],
  scheduled: ['reason'],
  assigned: ['assignee'],
  reassigned: ['assignee'],
});
// 时间线里不显示的（执行器内部的动静）。heartbeat 仍保留在内部卡里（算「最近一次心跳」），只是不进详情的时间线。
export const TIMELINE_SKIP = Object.freeze(new Set(['heartbeat', 'spawned', 'worker_bound', 'owner_admitted', 'worker_result', 'tip_scratch_workspace', 'terminal_worker_reaped', 'rate_limited', 'respawn_guarded']));

function cleanPayload(kind, payload) {
  const keys = EVENT_FIELDS[kind];
  if (!keys || !payload || typeof payload !== 'object') return {};
  const out = {};
  for (const k of keys) {
    const v = payload[k];
    if (typeof v === 'string') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string').slice(0, 50);
  }
  return out;
}

// list 的一行 → 内部卡（没有父子、评论、事件；show 之后由 mergeDetail 补上）。
export function fromListRow(row) {
  if (!row || typeof row !== 'object' || !taskId(row.id)) return null;
  return {
    id: row.id, title: str(row.title) ?? '', body: str(row.body) ?? '', status: str(row.status) ?? 'todo', assignee: profile(row.assignee), createdBy: profile(row.created_by),
    tenant: str(row.tenant), createdAt: ms(row.created_at), startedAt: ms(row.started_at), completedAt: ms(row.completed_at), result: str(row.result),
    parents: [], children: [], comments: [], events: [], summary: null, currentRun: null, detailed: false,
  };
}

// 变化指纹：list 里看得到的字段（评论、事件只能靠 show / watch 发现）。
export const fingerprint = (row) => JSON.stringify([row.status, row.title, row.body, row.assignee, row.started_at, row.completed_at, row.priority, row.tenant, row.result, Boolean(row.last_failure_error)]);

// show 的输出 → 补到内部卡上。
export function mergeDetail(card, show) {
  const t = show?.task ?? {};
  const base = fromListRow({ ...t, id: card.id }) ?? card;
  const events = (Array.isArray(show?.events) ? show.events : []).filter((e) => e && typeof e.kind === 'string' && /^[a-z_]{1,40}$/.test(e.kind))
    .map((e) => ({ kind: e.kind, at: ms(e.created_at), payload: cleanPayload(e.kind, e.payload) }));
  const runs = Array.isArray(show?.runs) ? show.runs : [];
  const open = [...runs].reverse().find((r) => r && !r.ended_at && (r.status === 'running' || r.status === 'claimed' || r.status === null || r.status === undefined));
  return {
    ...base,
    parents: (show?.parents ?? []).map(taskId).filter(Boolean),
    children: (show?.children ?? []).map(taskId).filter(Boolean),
    comments: (Array.isArray(show?.comments) ? show.comments : []).map((m) => ({ author: profile(m?.author) ?? str(m?.author), body: str(m?.body) ?? '', at: ms(m?.created_at) })),
    events,
    summary: str(show?.latest_summary),
    currentRun: open ? { profile: profile(open.profile), startedAt: ms(open.started_at) } : null,
    detailed: true,
  };
}

const iso = (v) => (v ? new Date(v).toISOString() : null);
const clipLine = (s, max = 300) => redactLine(String(s ?? ''), { max });

// 时间线的一条：人话。只用白名单里的字段。
export function eventText(e) {
  const p = e.payload ?? {};
  switch (e.kind) {
    case 'created': return `建卡${p.assignee ? `（负责人 ${p.assignee}）` : ''}`;
    case 'claimed': return '开工';
    case 'blocked': return `挂起${p.reason ? `：${clipLine(p.reason, 500)}` : ''}`;
    case 'unblocked': return '解除挂起';
    case 'promoted': return '转为就绪';
    case 'review_requested': return `交审${p.reviewer ? `（审查：${p.reviewer}）` : ''}${p.summary ? `：${clipLine(p.summary, 500)}` : ''}`;
    case 'completed': return `完成${p.summary ? `：${clipLine(p.summary, 500)}` : ''}`;
    case 'commented': return `${p.author ?? '有人'} 写了评论`;
    case 'linked': return `关联：${p.parent ?? '?'} → ${p.child ?? '?'}`;
    case 'edited': return `改了 ${(p.fields ?? []).join('、') || '内容'}`;
    case 'dependency_wait': return `等前置卡${p.parent ? ` ${p.parent}` : ''}`;
    case 'scheduled': return `定时${p.reason ? `：${clipLine(p.reason, 200)}` : ''}`;
    case 'assigned': case 'reassigned': return `改派${p.assignee ? `给 ${p.assignee}` : ''}`;
    case 'archived': return '归档';
    case 'gave_up': case 'crashed': case 'timed_out': return `执行没成功（${e.kind}）`;
    case 'block_loop_detected': return '反复挂起，已被检测到';
    case 'attached': return '加了附件';
    case 'specified': return '补全了说明';
    case 'changes_requested': return '审查要求返工';
    case 'worker_lost': return '执行者失联';
    default: return null;
  }
}

// 推给 NWEB 的卡详情（work/board.mjs cleanCard 的形状）。byId：查父子卡的标题和状态。文字全部过滤。
export function toDetail(card, byId) {
  const rel = (id) => { const c = byId.get(id); return { id, title: c ? redactLine(c.title, { max: 300 }) : '', status: c?.status ?? null }; };
  const events = card.events.filter((e) => !TIMELINE_SKIP.has(e.kind)).slice(-100).map((e) => ({
    kind: e.kind, at: iso(e.at), actor: profile(e.payload?.actor) ?? profile(e.payload?.author) ?? null, text: eventText(e),
  }));
  return {
    id: card.id, title: redactLine(card.title, { max: 300 }), body: redactText(card.body, { max: 20_000 }), status: card.status, statusText: STATUS_TEXT[card.status] ?? card.status,
    kind: kindOf(card), assignee: card.assignee, createdBy: card.createdBy, createdAt: iso(card.createdAt), startedAt: iso(card.startedAt), completedAt: iso(card.completedAt),
    summary: card.summary ? redactText(card.summary, { max: 4000 }) : null,
    parents: card.parents.slice(0, 50).map(rel), children: card.children.slice(0, 50).map(rel),
    comments: card.comments.slice(-50).map((m) => ({ author: m.author ? redactLine(m.author, { max: 64 }) : null, body: redactText(m.body, { max: 4000 }), at: iso(m.at) })),
    events,
  };
}
