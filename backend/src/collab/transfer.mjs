import { AppError } from '../errors.mjs';
import { object, array, scanSecrets } from './validate.mjs';
import { badField, iso } from './views.mjs';

const TYPES = ['projects', 'ideas', 'tickets', 'cards', 'messages'];
export function createTransfer({ store, service, writer: w, hub, ownerId }) {
  const { db, now } = store;
  function exportData() {
    const projects = service.projects({ archived: true }).map(({ counts, ...p }) => p);
    const ideas = db.prepare('SELECT * FROM nweb_collab_idea ORDER BY num LIMIT 10001').all().map(service.ideaView);
    const tickets = db.prepare('SELECT id FROM nweb_collab_ticket ORDER BY num LIMIT 10001').all().map(r => {
      const t = service.ticketView(r.id, { detail: true, pm: true });
      return { ...t, doneSteps: t.steps.filter(s => s.state === 'done').map(s => ({ key: s.key, at: s.doneAt, by: s.doneBy, summary: s.summary })), steps: t.steps };
    });
    const cards = db.prepare('SELECT * FROM nweb_collab_card ORDER BY num LIMIT 10001').all().map(r => ({ ...service.cardView(r), after: JSON.parse(r.body).after ?? null }));
    const messages = db.prepare('SELECT * FROM nweb_collab_message WHERE retracted_ms IS NULL ORDER BY num LIMIT 10001').all().map(service.messageView);
    for (const [key, values] of Object.entries({ projects, ideas, tickets, cards, messages })) if (values.length > 10000) throw new AppError(413, 'too_large', `${key} 超过单次导出上限`);
    return { projects, ideas, tickets, cards, messages };
  }
  function date(value, field, fallback = now()) {
    if (value == null) return fallback;
    const n = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(n)) throw badField(field, '须为 ISO 时间');
    return n;
  }
  function importData(body) {
    object(body); scanSecrets(body);
    if (db.prepare('SELECT 1 FROM nweb_collab_ticket LIMIT 1').get()) {
      throw new AppError(409, 'bad_transition', '只能向没有工单的空间导入');
    }
    const batches = Object.fromEntries(TYPES.map(k => [k, array(body[k] ?? [], k, 1000)]));
    const created = Object.fromEntries(TYPES.map(k => [k, 0]));
    const changed = Object.fromEntries(TYPES.map(k => [k, []]));
    const problems = [];
    const finalStates = [];
    const oldSilent = store.silent;
    db.exec('SAVEPOINT collab_import');
    store.silent = true;
    try {
      for (const kind of TYPES) for (let index = 0; index < batches[kind].length; index++) {
        db.exec('SAVEPOINT collab_import_item');
        try {
          const b = object(batches[kind][index], `${kind}[${index}]`);
          let id = b.id;
          const singular = kind === 'ideas' ? 'idea' : kind.slice(0, -1);
          if (id != null && db.prepare(`SELECT 1 FROM nweb_collab_${singular} WHERE id=?`).get(id)) throw new AppError(409, 'id_taken', '编号已存在');
          const prefix = { ideas: 'I', tickets: 'T', cards: 'C', messages: 'M' }[kind];
          let previous;
          if (prefix && id != null) {
            if (!new RegExp(`^${prefix}-\\d{3,}$`).test(id) || !Number.isSafeInteger(Number(id.slice(2))) || Number(id.slice(2)) < 1) throw badField('id');
            if (`${prefix}-${String(Number(id.slice(2))).padStart(3, '0')}` !== id) throw badField('id', '编号须为标准补零格式');
            previous = store.getState(`counter:${prefix}`) ?? 0;
            store.setState(`counter:${prefix}`, Number(id.slice(2)) - 1);
          }
          if (kind === 'projects') {
            w.project(id, b, true);
            if (b.archived) finalStates.push(() => w.update('project', id, { archived_ms: now() }));
          } else if (kind === 'ideas') {
            const result = w.idea(null, b, true).idea;
            id = result.id;
            if (b.state) {
              if (!['raw', 'open', 'talking', 'asked', 'converted', 'dropped'].includes(b.state)) throw badField('state');
              w.update('idea', id, { state: b.state, created_by: b.createdBy === 'owner' ? 'owner' : 'pm' });
            }
          } else if (kind === 'tickets') {
            // BT1: exported asks are objects ({text, state, note}); create takes plain strings, then the settled ones are marked.
            const { asks: exportedAsks, result: exportedResult, ...rest } = b;
            const asks = exportedAsks == null ? undefined : array(exportedAsks, 'asks', 20);
            const result = w.ticket(null, { ...rest, ...(asks ? { asks: asks.map(a => typeof a === 'string' ? a : object(a, 'asks').text) } : {}),
              ...(exportedResult != null ? { result: exportedResult } : {}), state: ['done', 'dropped'].includes(b.state) ? 'run' : b.state }, true).ticket;
            id = result.id;
            const marks = (asks ?? []).map((a, i) => ({ n: i + 1, state: a?.state, note: a?.note })).filter(m => ['done', 'dropped'].includes(m.state));
            if (marks.length) w.ticket(id, { askMark: marks });
            if (b.steps) {
              w.replaceSteps(id, b);
              const steps = service.ticketView(id, { detail: true, pm: true }).steps;
              for (const s of b.steps) {
                const t = steps.find(x => x.key === s.key);
                if (s.state === 'skipped') t.state = 'skipped';
              }
              w.saveSteps(id, steps);
            }
            if (b.step) w.shift(id, b.step);
            if (b.doneSteps) {
              const steps = service.ticketView(id, { detail: true, pm: true }).steps;
              for (const entry of array(b.doneSteps, 'doneSteps', 100)) {
                const key = typeof entry === 'string' ? entry : entry.key;
                const step = steps.find(s => s.key === key);
                if (!step) throw badField('doneSteps');
                Object.assign(step, { state: 'done', doneAt: typeof entry === 'object' && entry.at ? iso(date(entry.at, 'doneSteps.at')) : null, doneBy: typeof entry === 'object' ? entry.by ?? 'pm' : 'pm', summary: typeof entry === 'object' ? entry.summary ?? null : null });
              }
              w.saveSteps(id, steps);
            }
            if (b.reach) for (const [key, value] of Object.entries(object(b.reach, 'reach'))) w.reach(id, key, value);
            if (b.lanes) for (const lane of array(b.lanes, 'lanes', 20)) w.lane(id, lane.id, lane);
            if (b.state === 'done') finalStates.push(() => w.update('ticket', id, { state: 'done', closed_ms: date(b.closedAt, 'closedAt') }));
            if (b.state === 'dropped') finalStates.push(() => w.update('ticket', id, { state: 'dropped' }));
          } else if (kind === 'cards') {
            const result = w.card(null, { ...b, advance: false }, true).card;
            id = result.id;
            w.update('card', id, { issued_ms: date(b.issuedAt ?? b.createdAt, 'issuedAt') });
            if (b.answer) {
              object(b.answer, 'answer');
              if (typeof b.answer.ok !== 'boolean') throw badField('answer.ok');
              const at = date(b.answer.at, 'answer.at');
              const { receipt, ...answer } = b.answer;
              w.update('card', id, { state: 'answered', answer: JSON.stringify({ ...answer, imported: true }), answered_ms: at });
              w.audit('card', id, 'imported_answer');
            } else if (b.state === 'withdrawn') w.update('card', id, { state: 'withdrawn', withdrawn_ms: now(), withdraw_reason: b.withdrawReason ?? '历史收回' });
          } else {
            const result = w.message({ ...b, advance: false }).message;
            id = result.id;
            w.update('message', id, { created_ms: date(b.at, 'at'), read_ms: b.unread === true ? null : date(b.readAt ?? b.at, 'readAt') });
          }
          if (!['projects', 'cards', 'messages'].includes(kind) && b.createdAt) w.update(singular, id, { created_ms: date(b.createdAt, 'createdAt') });
          if (kind === 'projects' && b.createdAt) w.update('project', id, { created_ms: date(b.createdAt, 'createdAt') });
          if (prefix) store.setState(`counter:${prefix}`, Math.max(previous ?? 0, store.getState(`counter:${prefix}`) ?? 0));
          created[kind]++;
          changed[kind].push(id);
          db.exec('RELEASE collab_import_item');
        } catch (error) {
          db.exec('ROLLBACK TO collab_import_item');
          db.exec('RELEASE collab_import_item');
          if (!(error instanceof AppError)) throw error;
          problems.push({ kind, index, code: error.code, field: error.extra?.field ?? null, message: error.message });
        }
      }
      if (!problems.length) for (const fn of finalStates) fn();
      if (body.dryRun || problems.length) db.exec('ROLLBACK TO collab_import');
      db.exec('RELEASE collab_import');
    } catch (error) {
      db.exec('ROLLBACK TO collab_import'); db.exec('RELEASE collab_import'); throw error;
    } finally { store.silent = oldSilent; }
    if (problems.length) return { ok: false, created: Object.fromEntries(TYPES.map(k => [k, 0])), problems };
    if (!body.dryRun) {
      const version = store.bumpVersion();
      const event = { version, reasons: ['import'], changed, counts: service.counts() };
      store.afterCommit(() => hub?.publish([ownerId], 'collab.update', event));
    }
    return { ok: true, created, problems: [] };
  }
  return { exportData, importData };
}
