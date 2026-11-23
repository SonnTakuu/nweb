import { AppError } from '../errors.mjs';
import { workflowV1 } from './workflow-v1.mjs';

export const iso = n => n == null ? null : new Date(n).toISOString();
export const missing = () => new AppError(404, 'not_found', '没有这个对象');
export const badField = (field, reason = '字段不合规') => new AppError(400, 'bad_field', '字段不合规', undefined, { field, reason });
export const CHANNELS = [
  { key: 'proto', name: 'Proto', what: '原型通道：演示数据，不用登录。', base: 'https://proto.example.com/nweb', addr: ['proto.example.com'], note: null, empty: null },
  { key: 'canary', name: 'Canary', what: '接真实数据，最快体验刚写好的功能；可能不稳。', base: 'https://canary.example.com/nweb', addr: [], note: null, empty: '暂无新东西。' },
  { key: 'dev', name: 'Dev', what: '稳定测试 / 发布候选，正式服务从这一版衍生。', base: 'https://dev.example.com/nweb', addr: ['dev.example.com', 'dev6.example.com'], note: null, empty: null },
  { key: 'prod', name: '正式服务（Example）', what: '家人日常用的。', base: null, addr: [], note: null, empty: '还没衍生。' },
];

export function createViews({ store }) {
  const { db, now } = store;
  function rows(sql, ...args) {
    const result = db.prepare(`${sql} LIMIT 10001`).all(...args);
    if (result.length > 10000) throw new AppError(413, 'too_large', '协作视图超过单次一万条上限，请归档后再取');
    return result;
  }
  const channels = () => store.getState('channels') ?? structuredClone(CHANNELS);
  const row = (table, id) => {
    const r = db.prepare(`SELECT * FROM nweb_collab_${table} WHERE id=?`).get(id);
    if (!r) throw missing();
    return r;
  };
  const project = id => {
    const p = row('project', id);
    if (p.archived_ms != null) throw missing();
    return p;
  };
  function cardView(r) {
    if (!r) throw missing();
    const answer = r.answer ? JSON.parse(r.answer) : null;
    if (answer && !answer.imported) {
      const item = db.prepare("SELECT state FROM nweb_collab_inbox WHERE kind='card_reply' AND json_extract(ctx,'$.id')=? AND dedupe=?").get(r.id, `reply:${r.id}:${r.reply_client_id}`);
      answer.receipt = item?.state === 'done' ? 'handled' : item?.state === 'taken' ? 'seen' : 'queued';
    }
    const body = JSON.parse(r.body);
    const t = row('ticket', r.ticket_id);
    const steps = rows('SELECT key,state FROM nweb_collab_step WHERE ticket_id=? ORDER BY pos', r.ticket_id);
    const current = steps.findIndex(s => s.key === t.step_key);
    const advances = ({ plan: 'plan', proto: 'trial', canary: 'canary' }[r.kind]) === t.step_key;
    const ok = advances ? steps.slice(current + 1).find(s => s.state !== 'skipped')?.key ?? null : null;
    const fix = ({ plan: 'research', proto: 'proto', canary: 'build', close: 'build' })[r.kind] ?? null;
    const effective = step => steps.some(s => s.key === step) ? step : null;
    const after = { ok: body.after?.ok ?? { step: effective(ok) }, fix: body.after?.fix ?? { step: effective(fix) } };
    return { id: r.id, ticket: r.ticket_id, project: r.project_id, kind: r.kind, state: r.state, rev: r.rev, notify: r.notify,
      issuedAt: iso(r.issued_ms), seenAt: iso(r.seen_ms), ...body, after, answer,
      ...(r.withdrawn_ms != null ? { withdrawReason: r.withdraw_reason } : {}) };
  }
  const messageView = r => ({ id: r.id, kind: r.kind, ticket: r.ticket_id, project: r.project_id, text: r.text,
    at: iso(r.created_ms), unread: r.read_ms == null, readAt: iso(r.read_ms) });
  function ideaView(r) {
    if (!r) throw missing();
    const latest = db.prepare("SELECT state FROM nweb_collab_inbox WHERE json_extract(ctx,'$.id')=? ORDER BY seq DESC LIMIT 1").get(r.id);
    return { id: r.id, project: r.project_id, title: r.title, text: r.text, said: JSON.parse(r.said), state: r.state,
      receipt: latest ? ({ new: 'queued', taken: 'seen', done: 'handled' }[latest.state]) : null,
      tickets: rows('SELECT id FROM nweb_collab_ticket WHERE from_idea=? ORDER BY num', r.id).map(t => t.id),
      unread: db.prepare("SELECT count(*) n FROM nweb_collab_line WHERE ctx_kind='idea' AND ctx_id=? AND who='pm' AND created_ms>?").get(r.id, store.getState(`read:${r.id}`) ?? 0).n,
      createdBy: r.created_by, createdAt: iso(r.created_ms), updatedAt: iso(r.updated_ms), rev: r.rev };
  }
  // PM lines about a ticket (or one of its cards) after the Owner last opened its window (read:T-…, set by O10 read {ticket}).
  // newLinesAll = the same for every ticket in ONE query (board / lists); newLines(id) = one ticket (detail, read).
  const NEW_LINES = `SELECT t.id id, count(l.msg_uid) n FROM nweb_collab_ticket t
    LEFT JOIN nweb_collab_state s ON s.key='read:'||t.id
    JOIN nweb_collab_line l ON l.who='pm' AND l.recalled_ms IS NULL AND l.created_ms>coalesce(CAST(s.value AS INTEGER),0)
      AND (l.ctx_kind='ticket' AND l.ctx_id=t.id OR l.ctx_kind='card' AND l.ctx_id IN (SELECT id FROM nweb_collab_card WHERE ticket_id=t.id))`;
  const newLinesAll = () => new Map(db.prepare(`${NEW_LINES} GROUP BY t.id`).all().map(r => [r.id, r.n]));
  const newLines = id => db.prepare(`${NEW_LINES} WHERE t.id=? GROUP BY t.id`).get(id)?.n ?? 0;
  function ticketView(id, { detail = false, pm = false, lines } = {}) {
    const r = row('ticket', id);
    const steps = rows('SELECT * FROM nweb_collab_step WHERE ticket_id=? ORDER BY pos', id);
    const pending = rows("SELECT id,kind FROM nweb_collab_card WHERE ticket_id=? AND state='pending' ORDER BY issued_ms,id", id);
    const lastUnblock = db.prepare("SELECT json_extract(answer,'$.ok') ok FROM nweb_collab_card WHERE ticket_id=? AND kind='unblock' AND state='answered' ORDER BY answered_ms DESC,num DESC LIMIT 1").get(id);
    const failedUnblock = lastUnblock?.ok === 0;
    const messages = rows('SELECT * FROM nweb_collab_message WHERE ticket_id=? AND retracted_ms IS NULL ORDER BY created_ms DESC,num DESC', id);
    const lanes = JSON.parse(r.lanes);
    return { id: r.id, project: r.project_id, title: r.title, type: r.type, flow: r.flow,
      said: JSON.parse(r.said), understanding: r.understanding, added: JSON.parse(r.added),
      state: r.state, column: pending.length ? 'wait' : r.state, step: r.step_key, stepSince: iso(r.step_since_ms),
      stepIndex: steps.findIndex(s => s.key === r.step_key) + 1, stepCount: steps.length,
      steps: steps.map(s => detail ? { key: s.key, name: s.name, owners: JSON.parse(s.owners), state: s.state,
        doneAt: iso(s.done_ms), doneBy: s.done_by, artifact: s.artifact ? JSON.parse(s.artifact) : null,
        ...(!pm && ['build', 'review', 'merge'].includes(s.key) ? {} : { summary: s.summary }) } : { key: s.key, state: s.state }),
      waitingOn: r.waiting ? JSON.parse(r.waiting) : null, blocked: pending.some(c => c.kind === 'unblock') || Boolean(failedUnblock),
      dependsOn: JSON.parse(r.depends), nextNote: r.next_note, fromIdea: r.from_idea, reach: JSON.parse(r.reach),
      lanes: pm ? lanes : lanes.map(l => ({ title: l.title, assignee: l.assignee, state: l.state })),
      pendingCards: pending.map(c => c.id), unread: messages.filter(m => m.read_ms == null).length,
      asks: JSON.parse(r.asks ?? '[]'), result: r.result ?? null, newLines: lines === false ? 0 : lines instanceof Map ? lines.get(id) ?? 0 : newLines(id),
      lastMessage: messages[0] ? messageView(messages[0]) : null,
      createdAt: iso(r.created_ms), updatedAt: iso(r.updated_ms), startedAt: iso(r.started_ms), closedAt: iso(r.closed_ms), rev: r.rev };
  }
  function scope(q = {}) {
    const p = q.project || 'all';
    if (p !== 'all') project(p);
    if (q.channel && !channels().some(c => c.key === q.channel)) throw badField('channel');
    return { project: p, channel: q.channel || null };
  }
  function selected(q = {}, pm = false, { withLines = false } = {}) {
    const lines = withLines ? newLinesAll() : false;
    const s = scope(q);
    const archived = new Set(rows('SELECT id FROM nweb_collab_project WHERE archived_ms IS NOT NULL').map(p => p.id));
    const belongs = r => (s.project === 'all' || r.project_id === s.project) && !archived.has(r.project_id);
    const tickets = rows("SELECT * FROM nweb_collab_ticket WHERE state!='dropped' ORDER BY closed_ms DESC,num DESC")
      .filter(belongs).map(r => ticketView(r.id, { lines })).filter(t => !s.channel || Object.hasOwn(t.reach, s.channel));
    const ids = new Set(tickets.map(t => t.id));
    const ideas = rows("SELECT * FROM nweb_collab_idea WHERE state IN ('raw','open','talking','asked') ORDER BY num DESC").filter(belongs).map(ideaView);
    const cards = rows("SELECT * FROM nweb_collab_card WHERE state IN ('pending','answered') ORDER BY answered_ms DESC,issued_ms DESC,num DESC").filter(r => ids.has(r.ticket_id)).map(cardView);
    const messages = rows('SELECT * FROM nweb_collab_message WHERE retracted_ms IS NULL ORDER BY created_ms DESC,num DESC')
      .filter(r => belongs(r) && (r.ticket_id == null || ids.has(r.ticket_id))).map(messageView);
    return { s, tickets, ideas, cards, messages };
  }
  function counts(q = {}, pm = false) {
    const { tickets, ideas, cards, messages } = selected(q, pm);
    const c = { idea: ideas.length, queue: 0, run: 0, wait: 0, done: 0, cards: cards.filter(x => x.state === 'pending').length,
      unread: messages.filter(m => m.unread).length, look: Object.fromEntries(channels().map(c => [c.key, 0])) };
    for (const t of tickets) {
      if (Object.hasOwn(c, t.column)) c[t.column]++;
      if (t.state !== 'done') for (const key of Object.keys(c.look)) if (t.reach[key]) c.look[key]++;
    }
    return c;
  }
  function pmStatus() {
    const last = store.getState('pmLastSeen');
    const r = db.prepare("SELECT count(*) n,min(created_ms) oldest FROM nweb_collab_inbox WHERE state='new'").get();
    return { listening: last != null && now() - last <= 90_000, lastSeenAt: iso(last), inboxPending: r.n, oldestPendingAt: iso(r.oldest) };
  }
  function projects({ archived = false, pm = false } = {}) {
    return rows('SELECT * FROM nweb_collab_project ORDER BY sort,id').filter(p => archived || p.archived_ms == null)
      .map(p => ({ id: p.id, name: p.name, note: p.note, convUid: p.conv_uid, archived: p.archived_ms != null,
        sort: p.sort, createdAt: iso(p.created_ms), counts: p.archived_ms == null ? counts({ project: p.id }, pm) : null }));
  }
  function board(q = {}, pm = false) {
    const { s, tickets, ideas, cards, messages } = selected(q, pm, { withLines: true });
    const done = tickets.filter(t => t.state === 'done');
    const answered = cards.filter(c => c.state === 'answered');
    const global = messages.filter(m => m.ticket == null).slice(0, 20);
    const keep = new Set(global.map(m => m.id));
    return { version: store.version(), generatedAt: iso(now()), scope: s, pm: pmStatus(), counts: counts(q, pm), ideas,
      tickets: tickets.filter(t => t.state !== 'done').concat(done.slice(0, 20)), doneMore: Math.max(0, done.length - 20),
      cards: cards.filter(c => c.state === 'pending').concat(answered.slice(0, 20)), answeredMore: Math.max(0, answered.length - 20),
      messages: messages.filter(m => m.unread || keep.has(m.id)) };
  }
  function list(kind, q = {}, pm = false) {
    const limit = q.limit == null ? 20 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > (kind === 'lines' ? 100 : 50)) throw badField('limit');
    const before = q.before ? Date.parse(q.before) : Infinity;
    if (Number.isNaN(before)) throw badField('before');
    if (q.project && q.project !== 'all') project(q.project);
    let items;
    if (kind === 'tickets') {
      const lines = newLinesAll();
      items = rows('SELECT id FROM nweb_collab_ticket ORDER BY coalesce(closed_ms,created_ms) DESC,num DESC').map(r => ticketView(r.id, { pm, lines }));
      items = items.filter(t => (!q.project || q.project === 'all' || t.project === q.project) && (!q.state || t.state === q.state) &&
        (!q.column || t.column === q.column) && (!q.step || t.step === q.step) && (!q.q || t.title.includes(q.q) || t.id.includes(q.q)) && Date.parse(t.closedAt ?? t.createdAt) < before);
    } else if (kind === 'cards') {
      items = rows('SELECT * FROM nweb_collab_card ORDER BY coalesce(answered_ms,issued_ms) DESC,num DESC').map(cardView)
        .filter(c => (!q.state || c.state === q.state) && (!q.ticket || c.ticket === q.ticket) && (!q.project || q.project === 'all' || c.project === q.project) && Date.parse(c.answer?.at ?? c.issuedAt) < before);
    } else if (kind === 'ideas') {
      items = rows('SELECT * FROM nweb_collab_idea ORDER BY updated_ms DESC,num DESC').map(ideaView)
        .filter(i => (!q.state || i.state === q.state) && Date.parse(i.updatedAt) < before);
    } else if (kind === 'messages') {
      items = rows('SELECT * FROM nweb_collab_message WHERE retracted_ms IS NULL ORDER BY created_ms DESC,num DESC').map(messageView)
        .filter(m => (!q.ticket || m.ticket === q.ticket) && Date.parse(m.at) < before);
    } else throw badField('kind');
    return { [kind]: items.slice(0, limit), more: items.length > limit };
  }
  return { row, project, channels, workflow: workflowV1, cardView, messageView, ideaView, ticketView, scope, counts, pmStatus, projects, board, list };
}
