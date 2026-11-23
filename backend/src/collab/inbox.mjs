import { badField, missing, iso } from './views.mjs';
import { object, array, scanSecrets } from './validate.mjs';

export function createInbox({ store, config, hub }) {
  const { db, now } = store;
  let listener = null;
  let offlineTimer = null;
  const cfg = config.collab ?? {};
  const integer = (v, name, min, max, fallback) => {
    if (v == null) return fallback;
    if (!/^\d+$/.test(String(v)) || !Number.isSafeInteger(Number(v)) || Number(v) < min || Number(v) > max) throw badField(name);
    return Number(v);
  };
  const view = r => ({ seq: r.seq, kind: r.kind, state: r.state, attempts: r.attempts, at: iso(r.created_ms), deliverAt: iso(r.deliver_ms),
    ctx: JSON.parse(r.ctx), ...JSON.parse(r.payload), takenAt: iso(r.taken_ms), takenBy: r.taken_by, leaseUntil: iso(r.lease_until_ms), doneAt: iso(r.done_ms), result: r.result ? JSON.parse(r.result) : null });
  function receipt(r, state) {
    const payload = JSON.parse(r.payload), ctx = JSON.parse(r.ctx);
    const ref = ['say', 'say_edit', 'say_recall'].includes(r.kind) ? { kind: 'line', msgUid: payload.say?.msgUid ?? (payload.of ? JSON.parse(db.prepare('SELECT payload FROM nweb_collab_inbox WHERE seq=?').get(payload.of)?.payload ?? '{}').say?.msgUid : null) } : { kind: ctx.kind, id: ctx.id };
    store.bumpVersion();
    if (ref.kind === 'card') store.onCardReceipt?.(ref.id);
    const event = { seq: r.seq, state, ref, at: iso(now()) };
    store.afterCommit(() => hub?.publish([cfg.ownerId], 'collab.receipt', event));
  }
  function expire() {
    db.prepare("UPDATE nweb_collab_inbox SET state='new',attempts=attempts+1,taken_ms=NULL,taken_by=NULL,lease_until_ms=NULL WHERE state='taken' AND lease_until_ms<=?").run(now());
  }
  function get(seq) {
    const n = integer(seq, 'seq', 1, Number.MAX_SAFE_INTEGER);
    expire();
    const r = db.prepare('SELECT * FROM nweb_collab_inbox WHERE seq=?').get(n);
    if (!r) throw missing();
    return { item: view(r) };
  }
  function options(q) {
    const state = q.state ?? 'new';
    if (!['new', 'taken', 'done', 'all'].includes(state)) throw badField('state');
    const consumer = q.consumer ?? 'pm';
    if (!/^[A-Za-z0-9-]{1,32}$/.test(consumer)) throw badField('consumer');
    return { state, consumer, wait: integer(q.wait, 'wait', 0, 50, 0), take: integer(q.take, 'take', 0, 1, 0),
      limit: integer(q.limit, 'limit', 1, 100, 20), lease: integer(q.lease, 'lease', 60, 3600, cfg.leaseSec ?? 600),
      after: integer(q.after, 'after', 0, Number.MAX_SAFE_INTEGER, 0), before: integer(q.before, 'before', 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) };
  }
  function available(o) {
    return store.tx(() => {
      expire();
      const condition = o.state === 'all' ? '1' : 'state=?';
      const args = o.state === 'all' ? [] : [o.state];
      const rows = db.prepare(`SELECT * FROM nweb_collab_inbox WHERE ${condition} AND seq>? AND seq<? ORDER BY seq LIMIT ?`)
        .all(...args, o.after, o.before, o.limit);
      const total = db.prepare(`SELECT count(*) n FROM nweb_collab_inbox WHERE ${condition} AND seq>? AND seq<?`).get(...args, o.after, o.before).n;
      if (o.take && o.state === 'new') for (const row of rows) {
        db.prepare("UPDATE nweb_collab_inbox SET state='taken',taken_ms=?,taken_by=?,lease_until_ms=? WHERE seq=? AND state='new'").run(now(), o.consumer, now() + o.lease * 1000, row.seq);
        Object.assign(row, { state: 'taken', taken_ms: now(), taken_by: o.consumer, lease_until_ms: now() + o.lease * 1000 });
      }
      const result = { items: rows.map(view), pending: Math.max(0, total - rows.length), nextDeliverAt: null, closed: null };
      if (o.take && o.state === 'new') for (const row of rows) receipt(row, 'seen');
      return result;
    });
  }
  function online() {
    store.setState('pmLastSeen', now());
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(() => {
      if (listener) return;
      hub?.publish([cfg.ownerId], 'collab.pm', { listening: false, lastSeenAt: iso(store.getState('pmLastSeen')), inboxPending: db.prepare("SELECT count(*) n FROM nweb_collab_inbox WHERE state='new'").get().n }, { durable: false });
    }, 90001);
    offlineTimer.unref?.();
    const inboxPending = db.prepare("SELECT count(*) n FROM nweb_collab_inbox WHERE state='new'").get().n;
    hub?.publish([cfg.ownerId], 'collab.pm', { listening: true, lastSeenAt: iso(now()), inboxPending }, { durable: false });
  }
  async function poll(q = {}, signal) {
    const o = options(q);
    if (o.wait && o.state === 'new' && listener) listener.finish({ items: [], pending: 0, nextDeliverAt: null, closed: 'superseded', supersededBy: { consumer: o.consumer, at: iso(now()) } });
    online();
    const immediate = available(o);
    if (immediate.items.length || !o.wait || o.state !== 'new') return immediate;
    if (signal?.aborted) return { ...immediate, closed: 'aborted' };
    return new Promise(resolve => {
      const end = Date.now() + o.wait * 1000;
      let timer;
      const abort = () => finish({ items: [], pending: 0, nextDeliverAt: null, closed: 'aborted' });
      const finish = value => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (listener?.finish === finish) listener = null;
        resolve(value);
      };
      const check = () => {
        clearTimeout(timer);
        const r = available(o);
        if (r.items.length || Date.now() >= end) return finish(r);
        const lease = db.prepare("SELECT min(lease_until_ms) t FROM nweb_collab_inbox WHERE state='taken'").get().t;
        const due = Math.min(r.nextDeliverAt ? Date.parse(r.nextDeliverAt) : Infinity, lease ?? Infinity);
        timer = setTimeout(check, Math.min(Math.max(1, due - now()), Math.max(1, end - Date.now())));
      };
      listener = { finish, check };
      signal?.addEventListener('abort', abort, { once: true });
      check();
    });
  }
  const wake = () => { listener?.check(); };
  store.onEnqueue = wake;
  function seqs(b) {
    object(b); scanSecrets(b);
    return [...new Set(array(b.seqs, 'seqs', 100).map(v => integer(v, 'seqs', 1, Number.MAX_SAFE_INTEGER)))];
  }
  // "Where it went" (BT1): numbers must exist, the note is one sentence; the Owner sees this under what he said.
  const RESULT_KINDS = { tickets: ['ticket', /^T-\d{3,}$/], ideas: ['idea', /^I-\d{3,}$/], cards: ['card', /^C-\d{3,}$/], messages: ['message', /^M-\d{3,}$/] };
  function cleanResult(v) {
    if (v == null) return null;
    object(v, 'result');
    const out = {};
    for (const [key, [table, re]] of Object.entries(RESULT_KINDS)) {
      if (v[key] == null) continue;
      const list = [...new Set(array(v[key], `result.${key}`, 20))];
      list.forEach((id, i) => {
        if (typeof id !== 'string' || !re.test(id) || !db.prepare(`SELECT 1 FROM nweb_collab_${table} WHERE id=?`).get(id)) throw badField(`result.${key}[${i}]`, '没有这个编号');
      });
      if (list.length) out[key] = list;
    }
    if (v.note != null) {
      if (typeof v.note !== 'string' || [...v.note].length > 200) throw badField('result.note', '长度须为 0–200');
      if (v.note.trim()) out.note = v.note;
    }
    return Object.keys(out).length ? out : null;
  }
  function ack(b) {
    const ids = seqs(b);
    const clean = cleanResult(b.result);
    return store.tx(() => {
      const result = { ok: true, acked: [], already: [], unknown: [] };
      if (!clean && ids.some(id => db.prepare("SELECT 1 FROM nweb_collab_inbox WHERE seq=? AND kind='say' AND state!='done'").get(id))) {
        throw badField('result', '他说的话要写去处：变成了哪张工单 / 灵感，或一句备注');
      }
      for (const id of ids) {
        const r = db.prepare('SELECT * FROM nweb_collab_inbox WHERE seq=?').get(id);
        if (!r) { result.unknown.push(id); continue; }
        if (r.state === 'done') { result.already.push(id); continue; }
        db.prepare("UPDATE nweb_collab_inbox SET state='done',done_ms=?,result=?,lease_until_ms=NULL WHERE seq=?").run(now(), clean ? JSON.stringify(clean) : null, id);
        result.acked.push(id);
        receipt(r, 'handled');
      }
      return result;
    });
  }
  function release(b) {
    const ids = seqs(b);
    const released = store.tx(() => ids.filter(id => db.prepare("UPDATE nweb_collab_inbox SET state='new',taken_ms=NULL,taken_by=NULL,lease_until_ms=NULL WHERE seq=? AND state='taken'").run(id).changes));
    wake();
    return { ok: true, released };
  }
  function reopen(seq) {
    const r = get(seq).item;
    if (r.state === 'done') db.prepare("UPDATE nweb_collab_inbox SET state='new',taken_ms=NULL,taken_by=NULL,lease_until_ms=NULL,done_ms=NULL,result=NULL WHERE seq=?").run(r.seq);
    wake();
    return { ok: true };
  }
  function stop() {
    clearTimeout(offlineTimer);
    listener?.finish({ items: [], pending: 0, nextDeliverAt: null, closed: 'stopped' });
    store.onEnqueue = null;
  }
  return { poll, get, ack, release, reopen, wake, stop, expire };
}
