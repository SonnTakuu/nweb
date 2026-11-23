import { AppError } from '../errors.mjs';
import { makeSteps, workflowV1 } from './workflow-v1.mjs';
import { iso, badField } from './views.mjs';
import { object, text, array, oneOf, scanSecrets, look } from './validate.mjs';

const transitionError = () => new AppError(409, 'bad_transition', '当前状态不能执行这个动作');
const stringify = JSON.stringify;
const own = (b, k) => Object.hasOwn(b, k);

export function createCollabWriter({ store, service, chat, chatStore, ownerId, cardPush }) {
  const { db, now } = store;
  const channels = () => service.channels().map(c => c.key);
  function audit(kind, id, action, detail = null) {
    db.prepare("INSERT INTO nweb_collab_event(at_ms,actor,actor_ref,obj_kind,obj_id,action,detail) VALUES (?,'pm',?,?,?,?,?)")
      .run(now(), store.actorRef ?? null, kind, id, action, detail ? stringify(detail) : null);
  }
  function changed(kind, id, reason, detail = null) {
    const version = store.bumpVersion();
    audit(kind.slice(0, -1), id, reason, detail);
    if (!store.silent) service.publish(version, reason, kind, id);
    return version;
  }
  function revision(row, body, current) {
    if (body.ifRev != null && body.ifRev !== row.rev) throw new AppError(409, 'rev_conflict', '对象已改变', undefined, { current });
  }
  function update(table, id, fields) {
    const entries = Object.entries(fields);
    if (!entries.length) return;
    db.prepare(`UPDATE nweb_collab_${table} SET ${entries.map(([key]) => `${key}=?`).join(',')} WHERE id=?`).run(...entries.map(([, value]) => value), id);
  }
  function project(id, b, create = false) {
    object(b); scanSecrets(b);
    if (create && !/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) throw badField('id');
    if (create && db.prepare('SELECT 1 FROM nweb_collab_project WHERE id=?').get(id)) throw new AppError(409, 'id_taken', '编号已存在');
    const r = create ? null : service.row('project', id);
    const name = text(b.name ?? r?.name, 'name', 80, true);
    const note = own(b, 'note') ? text(b.note, 'note') : r?.note ?? null;
    const sort = b.sort ?? r?.sort ?? 0;
    if (!Number.isSafeInteger(sort) || Math.abs(sort) > 1_000_000) throw badField('sort');
    if (own(b, 'archived') && typeof b.archived !== 'boolean') throw badField('archived');
    const convUid = own(b, 'convUid') ? b.convUid : r?.conv_uid ?? null;
    if (convUid != null) {
      const conv = chatStore?.getConv(convUid);
      if (!conv || conv.agent_bot !== chat.projectBot() || !chatStore.member(conv.id, ownerId)) throw badField('convUid');
      const other = db.prepare('SELECT id FROM nweb_collab_project WHERE conv_uid=? AND id!=?').get(convUid, id);
      if (other) throw badField('convUid', '会话已绑定项目');
    }
    if (create) db.prepare('INSERT INTO nweb_collab_project(id,name,note,sort,conv_uid,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?)').run(id, name, note, sort, convUid, now(), now());
    else update('project', id, { name, note, sort, conv_uid: convUid, archived_ms: own(b, 'archived') ? b.archived ? now() : null : r.archived_ms, updated_ms: now() });
    return { project: service.projects({ archived: true }).find(p => p.id === id), version: changed('projects', id, 'project_changed'), warnings: [] };
  }
  function saveSteps(id, steps) {
    db.prepare('DELETE FROM nweb_collab_step WHERE ticket_id=?').run(id);
    const stmt = db.prepare('INSERT INTO nweb_collab_step(ticket_id,pos,key,name,owners,state,done_ms,done_by,summary,artifact) VALUES(?,?,?,?,?,?,?,?,?,?)');
    steps.forEach((s, pos) => stmt.run(id, pos, s.key, s.name, stringify(s.owners), s.state, s.doneAt ? Date.parse(s.doneAt) : null, s.doneBy ?? null, s.summary ?? null, s.artifact ? stringify(s.artifact) : null));
  }
  function shift(id, to, { done = false, artifact = null, summary = null, by = 'pm' } = {}) {
    const t = service.ticketView(id, { detail: true, pm: true });
    const steps = t.steps;
    const current = steps.find(s => s.key === t.step);
    if (done && current) Object.assign(current, { state: 'done', doneAt: iso(now()), doneBy: by, artifact, summary });
    const cleared = [];
    if (to) {
      const i = steps.findIndex(s => s.key === to);
      if (i < 0) throw badField('to', '这张工单没有这一步');
      steps.forEach((s, pos) => {
        if (pos > i && s.state === 'done') cleared.push({ ...s });
        if (pos === i) s.state = 'cur';
        else if (pos > i && s.state !== 'skipped') Object.assign(s, { state: 'todo', doneAt: null, doneBy: null, artifact: null, summary: null });
        else if (s.state === 'cur') s.state = 'todo';
      });
    }
    const target = steps.find(s => s.key === (to ?? t.step));
    saveSteps(id, steps);
    update('ticket', id, { step_key: target?.key ?? null, step_since_ms: now(), waiting: stringify({ who: target?.owners[0] ?? 'pm', note: null, since: iso(now()) }), updated_ms: now(), rev: t.rev + 1 });
    return cleared;
  }
  function next(id, key, opts) {
    const t = service.ticketView(id, { detail: true, pm: true });
    const i = t.steps.findIndex(s => s.key === key);
    const target = t.steps.slice(i + 1).find(s => s.state !== 'skipped');
    shift(id, target?.key ?? null, { done: true, ...opts });
  }
  // The ticket's list of asks (BT1): {n, text, state: open|done|dropped, note, at}. note = the result (done) or the reason (dropped).
  // Created as plain strings (open); askMark settles one as done or dropped, with a note. Settled asks are not reopened (drop + add instead).
  const askText = (v, field) => text(v, field, 200, true);
  function askList(current, b, closing) {
    const asks = current.map(a => ({ ...a }));
    if (own(b, 'askAdd')) {
      const add = array(b.askAdd, 'askAdd', 20);
      if (add.length && closing) throw closePending();
      add.forEach((v, i) => asks.push({ n: asks.reduce((m, x) => Math.max(m, x.n), 0) + 1, text: askText(v, `askAdd[${i}]`), state: 'open', note: null, at: null }));
    }
    if (own(b, 'askMark')) for (const [i, m] of array(b.askMark, 'askMark', 20).entries()) {
      object(m, `askMark[${i}]`);
      const a = asks.find(x => x.n === m.n);
      if (!a) throw badField(`askMark[${i}].n`, '这张工单没有这一条');
      Object.assign(a, { state: oneOf(m.state, ['done', 'dropped'], `askMark[${i}].state`), note: text(m.note, `askMark[${i}].note`, 200, true), at: iso(now()) });
    }
    if (asks.length > 20) throw badField('asks', '最多 20 条');
    return asks;
  }
  // While a close card waits for the Owner, the PM may not make the close incomplete again (S2): adding an ask is refused.
  const closePending = () => new AppError(409, 'close_pending', '这张工单有一张《结单 卡》在等他批：先收回那张卡，再加新的事');
  const hasCloseCard = id => Boolean(db.prepare("SELECT 1 FROM nweb_collab_card WHERE ticket_id=? AND kind='close' AND state='pending'").get(id));
  // Closing (PM direct close, or issuing the close card) needs the one-sentence result and every ask done or dropped (BT1).
  function closeReady(id) {
    const r = service.row('ticket', id);
    const openAsks = JSON.parse(r.asks ?? '[]').filter(a => a.state === 'open').map(a => a.n);
    const needResult = !r.result?.trim();
    if (needResult || openAsks.length) throw new AppError(409, 'close_incomplete', '结单前要写一句结果，清单里每条都要做完或写明不做的原因', undefined, { needResult, openAsks });
  }
  function ticket(id, b, create = false) {
    object(b); scanSecrets(b);
    const r = create ? null : service.row('ticket', id);
    if (r) revision(r, b, service.ticketView(id, { pm: true }));
    const projectId = b.project ?? r?.project_id;
    service.project(projectId);
    const title = text(b.title ?? r?.title, 'title', 80, true);
    const type = oneOf(b.type ?? r?.type ?? 'feature', workflowV1.types.map(t => t.key), 'type');
    const state = b.state !== undefined ? oneOf(b.state, ['queue', 'run', 'dropped'], 'state') : r?.state ?? 'run';
    const strings = (v, field) => array(v, field, 20).map((s, i) => text(s, `${field}[${i}]`, field === 'added' ? 200 : 2000, true));
    const said = own(b, 'said') ? strings(b.said, 'said') : r ? JSON.parse(r.said) : [];
    const added = own(b, 'added') ? strings(b.added, 'added') : r ? JSON.parse(r.added) : [];
    const understanding = own(b, 'understanding') ? text(b.understanding, 'understanding') : r?.understanding ?? '';
    const asks = create ? array(b.asks ?? [], 'asks', 20).map((v, i) => ({ n: i + 1, text: askText(v, `asks[${i}]`), state: 'open', note: null, at: null }))
      : askList(JSON.parse(r.asks ?? '[]'), b, hasCloseCard(id));
    const result = own(b, 'result') ? text(b.result, 'result', 200, true) : r?.result ?? null;   // can be rewritten, never cleared
    if (create) {
      const flow = oneOf(b.flow ?? workflowV1.types.find(t => t.key === type).flow, Object.keys(workflowV1.flows), 'flow');
      const fromIdea = b.fromIdea ?? null;
      if (fromIdea) service.row('idea', fromIdea);
      if (b.fromInbox != null) array(b.fromInbox, 'fromInbox', 100).forEach(seq => {
        if (!Number.isSafeInteger(seq) || !db.prepare('SELECT 1 FROM nweb_collab_inbox WHERE seq=?').get(seq)) throw badField('fromInbox');
      });
      const number = store.nextId('T'); id = number.id;
      const steps = makeSteps(flow);
      if (steps[0]?.key === 'ask') Object.assign(steps[0], { doneAt: iso(now()), doneBy: 'owner' });
      const current = steps.find(s => s.state === 'cur');
      db.prepare(`INSERT INTO nweb_collab_ticket(id,num,project_id,type,flow,title,said,understanding,added,state,step_key,step_since_ms,waiting,depends,from_idea,reach,lanes,rev,created_ms,updated_ms,started_ms,asks,result)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?)`).run(id, number.num, projectId, type, flow, title, stringify(said), understanding ?? '', stringify(added), state, current.key, now(),
        stringify({ who: current.owners[0], note: null, since: iso(now()) }), '[]', fromIdea, '{}', '[]', now(), now(), state === 'run' ? now() : null, stringify(asks), result);
      saveSteps(id, steps);
      if (b.fromInbox) audit('ticket', id, 'from_inbox', { seqs: b.fromInbox });
    } else {
      const fields = { project_id: projectId, title, type, state, said: stringify(said), added: stringify(added), understanding: understanding ?? '', asks: stringify(asks), result, updated_ms: now(), rev: r.rev + 1 };
      if (own(b, 'nextNote')) fields.next_note = text(b.nextNote, 'nextNote');
      if (b.waitingOn) {
        object(b.waitingOn, 'waitingOn');
        oneOf(b.waitingOn.who, ['owner', 'pm', 'dev', 'ops', 'review', 'ticket', 'external'], 'waitingOn.who');
        fields.waiting = stringify({ who: b.waitingOn.who, note: text(b.waitingOn.note, 'waitingOn.note', 200), since: iso(now()) });
      }
      if (b.dependsOn) fields.depends = stringify(array(b.dependsOn, 'dependsOn', 100).map(t => { service.row('ticket', t); if (t === id) throw badField('dependsOn'); return t; }));
      update('ticket', id, fields);
      if (projectId !== r.project_id) {
        db.prepare('UPDATE nweb_collab_card SET project_id=? WHERE ticket_id=?').run(projectId, id);
        db.prepare('UPDATE nweb_collab_message SET project_id=? WHERE ticket_id=?').run(projectId, id);
      }
      if (state === 'dropped') db.prepare("UPDATE nweb_collab_card SET state='withdrawn',withdrawn_ms=?,withdraw_reason='工单已取消' WHERE ticket_id=? AND state='pending'").run(now(), id);
    }
    const version = changed('tickets', id, create ? 'ticket_created' : 'ticket_changed');
    return { ticket: service.ticketView(id, { pm: true }), version, warnings: [] };
  }
  function step(id, b) {
    object(b); scanSecrets(b);
    const t = service.ticketView(id, { detail: true, pm: true });
    if (['done', 'dropped'].includes(t.state)) throw transitionError();
    revision(service.row('ticket', id), b, t);
    if (b.close === true) closeReady(id);
    const steps = t.steps;
    for (const action of ['skip', 'unskip']) if (b[action]) {
      for (const key of array(b[action], action, 100)) {
        const s = steps.find(s => s.key === key);
        if (!s) throw badField(action);
        if (action === 'skip' && ['done', 'cur'].includes(s.state)) throw transitionError();
        if (action === 'skip' || s.state === 'skipped') s.state = action === 'skip' ? 'skipped' : 'todo';
      }
    }
    saveSteps(id, steps);
    if (b.done) {
      object(b.done, 'done');
      const key = b.done.key ?? t.step;
      const s = steps.find(s => s.key === key);
      if (!s) throw badField('done.key');
      const by = oneOf(b.done.by ?? 'pm', ['pm', 'dev', 'ops', 'review', 'owner'], 'done.by');
      if (key === t.step) next(id, key, { by, summary: text(b.done.summary, 'done.summary') });
      else {
        Object.assign(s, { state: 'done', doneAt: iso(now()), doneBy: by, summary: text(b.done.summary, 'done.summary') });
        saveSteps(id, steps);
      }
    }
    const cleared = b.to != null ? shift(id, text(b.to, 'to', 64, true)) : [];
    if (b.close === true) {
      const finalSteps = service.ticketView(id, { detail: true, pm: true }).steps;
      finalSteps.forEach(s => { if (s.state !== 'skipped') Object.assign(s, { state: 'done', doneAt: iso(now()), doneBy: 'pm' }); });
      saveSteps(id, finalSteps);
      update('ticket', id, { state: 'done', closed_ms: now(), waiting: null });
      db.prepare("UPDATE nweb_collab_card SET state='withdrawn',withdrawn_ms=?,withdraw_reason='工单已结单' WHERE ticket_id=? AND state='pending'").run(now(), id);
      audit('ticket', id, 'pm_direct_close');
    }
    db.prepare('UPDATE nweb_collab_ticket SET rev=rev+1,updated_ms=? WHERE id=?').run(now(), id);
    const version = changed('tickets', id, b.close ? 'ticket_closed' : 'ticket_moved', cleared.length ? { clearedSteps: cleared } : null);
    return { ticket: service.ticketView(id, { pm: true }), version, warnings: [] };
  }
  function replaceSteps(id, b) {
    object(b); scanSecrets(b);
    const t = service.ticketView(id, { detail: true, pm: true });
    if (['done', 'dropped'].includes(t.state)) throw transitionError();
    const keys = new Set();
    const steps = array(b.steps, 'steps', 100).map((s, i) => {
      object(s, `steps[${i}]`);
      const existing = t.steps.find(e => e.key === s.key);
      if (!existing && !/^x-[a-z0-9-]{1,50}$/.test(s.key)) throw badField(`steps[${i}].key`);
      if (keys.has(s.key)) throw badField('steps', '步骤不能重复');
      keys.add(s.key);
      const name = text(s.name ?? existing?.name, `steps[${i}].name`, 80, true);
      const owners = array(s.owners ?? existing?.owners ?? ['pm'], `steps[${i}].owners`, 7).map(o => oneOf(o, ['owner', 'pm', 'dev', 'ops', 'review', 'ticket', 'external'], 'owners'));
      if (!owners.length) throw badField('owners');
      if (existing?.state === 'done' && (name !== existing.name || stringify(owners) !== stringify(existing.owners))) throw transitionError();
      return existing ? { ...existing, name, owners } : { key: s.key, name, owners, state: 'todo' };
    });
    if (!keys.has(t.step) || t.steps.some(s => s.state === 'done' && !keys.has(s.key))) throw transitionError();
    saveSteps(id, steps);
    db.prepare('UPDATE nweb_collab_ticket SET rev=rev+1,updated_ms=? WHERE id=?').run(now(), id);
    return { ticket: service.ticketView(id, { pm: true }), version: changed('tickets', id, 'ticket_changed'), warnings: [] };
  }
  function trySteps(value, field) {
    return array(value ?? [], field, 12).map((s, i) => {
      object(s, `${field}[${i}]`);
      return { do: text(s.do, `${field}[${i}].do`, 200, true), expect: text(s.expect, `${field}[${i}].expect`, 200, true) };
    });
  }
  function cardBody(b, kind) {
    const todo = text(b.todo, 'todo', 200, true), ifNot = text(b.ifNot, 'ifNot', 200, true);
    const see = look(b.see ?? {}, 'see', channels());
    for (const f of see.images) if (!db.prepare('SELECT 1 FROM nweb_collab_file WHERE id=?').get(f.fileId)) throw badField('see.images');
    const trial = object(b.try, 'try');
    const steps = trySteps(trial.steps, 'try.steps');
    const none = text(trial.none, 'try.none');
    if (Boolean(steps.length) === Boolean(none?.trim())) throw badField('try', 'steps 和 none 必须选择一个');
    const reply = structuredClone(b.reply ?? { mode: workflowV1.cardKinds.find(k => k.key === kind).mode });
    object(reply, 'reply');
    oneOf(reply.mode, ['pass', 'yesno', 'choice', 'approve', 'done', 'close'], 'reply.mode');
    if (reply.mode === 'yesno') {
      reply.items = array(reply.items, 'reply.items', 8).map((item, i) => ({ key: text(item.key ?? String(i + 1), `reply.items[${i}].key`, 32, true),
        q: text(item.q, `reply.items[${i}].q`, 200, true), rec: oneOf(item.rec ?? null, [null, true, false], 'rec') }));
      if (!reply.items.length || new Set(reply.items.map(i => i.key)).size !== reply.items.length) throw badField('reply.items');
    }
    if (reply.mode === 'choice') {
      reply.options = array(reply.options, 'reply.options', 6).map((o, i) => ({ key: text(o.key, `reply.options[${i}].key`, 32, true), title: text(o.title, `reply.options[${i}].title`, 200, true), sub: text(o.sub, 'sub'), rec: oneOf(o.rec ?? false, [true, false], 'rec') }));
      if (!reply.options.length || new Set(reply.options.map(o => o.key)).size !== reply.options.length || reply.options.filter(o => o.rec).length > 1) throw badField('reply.options');
    }
    const more = array(b.more ?? [], 'more', 6).map((pair, i) => {
      if (!Array.isArray(pair) || pair.length !== 2) throw badField(`more[${i}]`);
      return [text(pair[0], `more[${i}][0]`, 200, true), text(pair[1], `more[${i}][1]`, 2000, true)];
    });
    if (b.after != null) {
      object(b.after, 'after');
      for (const key of Object.keys(b.after)) {
        if (!['ok', 'fix'].includes(key)) throw badField('after');
        object(b.after[key], `after.${key}`);
        if (b.after[key].step != null) text(b.after[key].step, `after.${key}.step`, 64, true);
      }
    }
    return { todo, ifNot, see, try: { steps, none }, reply, more, after: b.after ?? null };
  }
  function card(id, b, create = false) {
    object(b); scanSecrets(b);
    const r = create ? null : service.row('card', id);
    if (r && r.state !== 'pending') throw new AppError(409, 'card_not_pending', '卡不在待批状态');
    if (r) revision(r, b, service.cardView(r));
    const ticketId = r?.ticket_id ?? b.ticket;
    const t = service.ticketView(ticketId, { pm: true });
    if (['done', 'dropped'].includes(t.state)) throw transitionError();
    const kind = oneOf(r?.kind ?? b.kind, workflowV1.cardKinds.map(c => c.key), 'kind');
    if (create && kind === 'close' && !store.silent) closeReady(ticketId);
    const content = cardBody(r ? { ...JSON.parse(r.body), ...b } : b, kind);
    if (content.after) for (const v of Object.values(content.after)) if (v.step != null && !t.steps.some(s => s.key === v.step)) throw badField('after');
    const warnings = [];
    if (create) {
      const n = store.nextId('C'); id = n.id;
      const notify = oneOf(b.notify ?? 'default', ['default', 'silent'], 'notify');
      db.prepare("INSERT INTO nweb_collab_card(id,num,ticket_id,project_id,kind,body,state,rev,notify,issued_ms,push_handled_ms) VALUES(?,?,?,?,?,?,'pending',1,?,?,?)").run(id, n.num, ticketId, t.project, kind, stringify(content), notify, now(), store.silent || notify === 'silent' ? now() : null);
      const def = workflowV1.cardKinds.find(c => c.key === kind);
      if (b.advance !== false && def.opensStep) {
        if (kind === 'close') shift(ticketId, 'close');
        else if (t.step === def.producerStep) shift(ticketId, def.opensStep, { done: true, artifact: { type: 'card', id, kind } });
        else warnings.push(`当前步是 ${t.step}，不是 ${def.producerStep}；没有自动推进`);
      }
      // A ticket can have only one current "waiting for Owner" card.  Keep
      // older pending cards in history, but withdraw them atomically before
      // the new card becomes visible.  The PM CLI uses this same writer path.
      // Imports use this writer in silent mode to reconstruct the exact
      // historical card set; do not apply the live replacement policy there.
      if (!store.silent) {
        const replaced = db.prepare("SELECT id FROM nweb_collab_card WHERE ticket_id=? AND state='pending' AND id<>? ORDER BY issued_ms,id").all(ticketId, id);
        if (replaced.length) {
          const at = now();
          const reason = '同一工单的新等待 Owner 卡已替代旧卡';
          db.prepare("UPDATE nweb_collab_card SET state='withdrawn',withdrawn_ms=?,withdraw_reason=? WHERE ticket_id=? AND state='pending' AND id<>?").run(at, reason, ticketId, id);
          for (const old of replaced) audit('card', old.id, 'card_withdrawn', { reason, replacedBy: id });
        }
      }
    } else update('card', id, { body: stringify(content), rev: r.rev + 1 });
    db.prepare('UPDATE nweb_collab_ticket SET rev=rev+1,updated_ms=? WHERE id=?').run(now(), ticketId);
    const version = changed('cards', id, create ? 'card_issued' : 'card_revised');
    if (create && !store.silent && b.notify !== 'silent') {
      const card = { id, ticket: ticketId, kind, title: t.title, todo: content.todo, ts: now() };
      store.afterCommit(() => cardPush?.(card));
    }
    return { card: service.cardView(service.row('card', id)), ticket: service.ticketView(ticketId, { pm: true }), version, warnings };
  }
  function withdraw(id, b) {
    object(b); scanSecrets(b);
    const r = service.row('card', id);
    if (r.state !== 'pending') throw new AppError(409, 'card_not_pending', '卡不在待批状态');
    update('card', id, { state: 'withdrawn', withdrawn_ms: now(), withdraw_reason: text(b.reason, 'reason', 2000, true) });
    db.prepare('UPDATE nweb_collab_ticket SET rev=rev+1,updated_ms=? WHERE id=?').run(now(), r.ticket_id);
    return { card: service.cardView(service.row('card', id)), ticket: service.ticketView(r.ticket_id, { pm: true }), version: changed('cards', id, 'card_withdrawn'), warnings: [] };
  }
  function message(b) {
    object(b); scanSecrets(b);
    const kind = oneOf(b.kind, workflowV1.messageKinds.map(k => k.key), 'kind');
    const body = text(b.text, 'text', 2000, true);
    const t = b.ticket ? service.ticketView(b.ticket, { pm: true }) : null;
    const project = t?.project ?? b.project ?? null;
    if (project) service.project(project);
    const n = store.nextId('M');
    db.prepare('INSERT INTO nweb_collab_message(id,num,kind,ticket_id,project_id,text,created_ms) VALUES(?,?,?,?,?,?,?)').run(n.id, n.num, kind, t?.id ?? null, project, body, now());
    const complete = workflowV1.messageKinds.find(k => k.key === kind).completes;
    const warnings = [];
    if (t && complete && b.advance !== false) {
      if (t.step === complete) next(t.id, complete, { artifact: { type: 'message', id: n.id, kind } });
      else warnings.push(`当前步是 ${t.step}，不是 ${complete}；没有自动推进`);
    }
    const version = changed('messages', n.id, 'message_posted');
    return { message: service.messageView(service.row('message', n.id)), ...(t ? { ticket: service.ticketView(t.id, { pm: true }) } : {}), version, warnings };
  }
  function idea(id, b, create = false) {
    object(b); scanSecrets(b);
    const r = create ? null : service.row('idea', id);
    if (r) revision(r, b, service.getIdea(id));
    const title = text(b.title ?? r?.title, 'title', 80, true);
    const body = text(b.text ?? r?.text, 'text', 2000, true);
    const projectId = own(b, 'project') ? b.project : r?.project_id ?? null;
    if (projectId != null) service.project(projectId);
    const said = own(b, 'said') ? array(b.said, 'said', 20).map((v, i) => text(v, `said[${i}]`, 2000, true)) : r ? JSON.parse(r.said) : [];
    const state = create ? 'open' : own(b, 'state')
      ? oneOf(b.state, ['open', 'talking', 'dropped'], 'state')
      : r.state === 'raw' ? 'open' : r.state;
    if (create) {
      const n = store.nextId('I'); id = n.id;
      db.prepare("INSERT INTO nweb_collab_idea(id,num,project_id,title,text,said,state,created_by,rev,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,'pm',1,?,?)")
        .run(id, n.num, projectId, title, body, stringify(said), state, now(), now());
    } else update('idea', id, { project_id: projectId, title, text: body, said: stringify(said), state, rev: r.rev + 1, updated_ms: now() });
    return { idea: service.getIdea(id), version: changed('ideas', id, create ? 'idea_created' : 'idea_changed'), warnings: [] };
  }
  function convert(id, b) {
    object(b); scanSecrets(b);
    const i = service.getIdea(id);
    if (['converted', 'dropped'].includes(i.state)) throw transitionError();
    const requests = array(b.tickets, 'tickets', 20);
    if (!requests.length) throw badField('tickets');
    const tickets = requests.map(t => ticket(null, { ...t, fromIdea: id, said: t.said ?? i.said }, true).ticket);
    const row = service.row('idea', id);
    update('idea', id, { state: 'converted', rev: row.rev + 1, updated_ms: now() });
    return { idea: service.getIdea(id), tickets, version: changed('ideas', id, 'idea_converted'), warnings: [] };
  }
  function reach(id, channel, b) {
    object(b); scanSecrets(b);
    oneOf(channel, channels(), 'channel');
    const r = service.row('ticket', id), value = JSON.parse(r.reach);
    const state = oneOf(b.state, ['on', 'partial', 'off'], 'state');
    if (state === 'off') delete value[channel];
    else {
      const lock = text(b.lock, 'lock', 2000, state === 'partial');
      value[channel] = { state, version: text(b.version, 'version', 80), at: iso(now()), look: b.look == null ? null : look(b.look, 'look', channels()), howto: trySteps(b.howto, 'howto'), lock };
    }
    update('ticket', id, { reach: stringify(value), rev: r.rev + 1, updated_ms: now() });
    return { ticket: service.ticketView(id, { pm: true }), version: changed('tickets', id, 'reach_changed'), warnings: [] };
  }
  function lane(id, laneId, b, remove = false) {
    if (!/^L[1-9]\d{0,5}$/.test(laneId)) throw badField('laneId');
    object(b); scanSecrets(b);
    const r = service.row('ticket', id);
    const rows = JSON.parse(r.lanes).filter(l => l.id !== laneId);
    if (!remove) rows.push({ id: laneId, kind: oneOf(b.kind, ['hermes', 'claude', 'ops', 'other'], 'kind'), ref: text(b.ref, 'ref', 200),
      title: text(b.title, 'title', 80, true), assignee: text(b.assignee, 'assignee', 200), state: oneOf(b.state, ['todo', 'doing', 'review', 'done', 'blocked', 'dropped'], 'state'),
      note: text(b.note, 'note'), deliverable: text(b.deliverable, 'deliverable', 200), updatedAt: iso(now()), syncedAt: null });
    if (rows.length > 20) throw badField('lanes', '最多20条');
    update('ticket', id, { lanes: stringify(rows), rev: r.rev + 1, updated_ms: now() });
    return { ticket: service.ticketView(id, { pm: true }), version: changed('tickets', id, 'ticket_changed'), warnings: [] };
  }
  function channel(key, b) {
    object(b); scanSecrets(b);
    const list = service.channels();
    const c = list.find(c => c.key === key);
    if (!c) throw badField('channel');
    for (const k of ['name', 'what', 'note', 'empty']) if (own(b, k)) c[k] = text(b[k], k, k === 'name' ? 80 : 2000, k === 'name');
    if (own(b, 'base')) {
      if (b.base != null) look({ link: { url: b.base } }, 'base', channels());
      c.base = b.base;
    }
    if (own(b, 'addr')) c.addr = array(b.addr, 'addr', 20).map(a => text(a, 'addr', 200, true));
    store.setState('channels', list);
    return { channel: c, version: changed('projects', key, 'project_changed'), warnings: [] };
  }
  function retract(id) {
    service.row('message', id);
    update('message', id, { retracted_ms: now() });
    return { version: changed('messages', id, 'message_retracted'), warnings: [] };
  }
  return { project, ticket, step, replaceSteps, card, withdraw, message, idea, convert, reach, lane, channel, retract, update, saveSteps, audit, changed, shift, trySteps };
}
