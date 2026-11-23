import { AppError } from '../errors.mjs';
import { createCollabStore } from './store.mjs';
import { createCollabAccess } from './access.mjs';
import { createCollabService } from './service.mjs';
import { createCollabLines } from './lines.mjs';
import { createInbox } from './inbox.mjs';
import { createCollabWriter } from './writer.mjs';
import { createOperations } from './operations.mjs';
import { createTransfer } from './transfer.mjs';
import { createCollabFiles } from './files.mjs';
import { createHash } from 'node:crypto';
import { text, scanSecrets } from './validate.mjs';
import { redactText, redactLine } from '../work/redact.mjs';
import { appUrl } from '../app-url.mjs';
import { workflowV1 } from './workflow-v1.mjs';
import { iso, missing, badField } from './views.mjs';

export function createCollab({ db, config, workAccess, chat, chatStore, hub, push, now = Date.now, log = () => {} }) {
  const store = createCollabStore({ db, now });
  const access = createCollabAccess({ config, store, workAccess });
  const service = createCollabService({ store, config, hub });
  const lines = createCollabLines({ store, config });
  const cfg = () => config.collab ?? {};
  const active = (id, conv) => access.allowed(id) && conv?.type === 'assistant' && Boolean(conv.agent_bot) && conv.agent_bot === chat.projectBot();
  function validateRef(ref) {
    const bad = () => new AppError(400, 'bad_collab_ref', '协作引用不对');
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).some(k => !['kind', 'id', 'intent'].includes(k)) ||
        !['none', 'project', 'ticket', 'card', 'idea'].includes(ref.kind) || (ref.intent != null && !['ticket', 'idea'].includes(ref.intent))) throw bad();
    if (ref.kind === 'none') {
      if (ref.id != null) throw bad();
    } else {
      if (typeof ref.id !== 'string') throw bad();
      try { ref.kind === 'project' ? service.project(ref.id) : service.row(ref.kind, ref.id); } catch { throw bad(); }
    }
    return { kind: ref.kind, ...(ref.id != null ? { id: ref.id } : {}), ...(ref.intent ? { intent: ref.intent } : {}) };
  }
  function context(ref = { kind: 'none' }) {
    const ctx = validateRef(ref);
    let project = null;
    if (ctx.kind === 'project') project = ctx.id;
    else if (ctx.kind !== 'none') {
      const r = service.row(ctx.kind, ctx.id);
      project = r.project_id;
      // Keep public references limited to kind/id/intent.
    }
    return { ctx, project };
  }
  function home() {
    const id = store.getState('homeConvUid');
    const r = id && chatStore.getConv(id);
    if (r && chatStore.member(r.id, cfg().ownerId)?.hidden === 0) return id;
    const res = chat.createAssistantConv(cfg().ownerId, { title: config.work?.pm?.names?.zh ?? 'PM', bot: chat.projectBot(), suppressCollab: true });
    store.setState('homeConvUid', res.conversation.id);
    return res.conversation.id;
  }
  function convView(uid) {
    const p = db.prepare('SELECT id FROM nweb_collab_project WHERE conv_uid=? AND archived_ms IS NULL').get(uid);
    const c = service.counts({ project: p?.id ?? 'all' });
    return { home: uid === store.getState('homeConvUid'), project: p?.id ?? null, waiting: c.cards, running: c.run, ideas: c.idea, unread: c.unread, version: store.version() };
  }
  function bootstrap() {
    const homeConvUid = home();
    return { enabled: true, version: store.version(), owner: { id: cfg().ownerId }, homeConvUid, pmName: config.work?.pm?.names?.zh ?? 'PM',
      intake: cfg().intake ?? 'inbox', pm: service.pmStatus(), projects: service.projects(), counts: service.counts(), channels: service.channels(), workflow: service.workflow };
  }
  function detail(id, pm = false) {
    const ticket = service.ticketView(id, { detail: true, pm });
    const cards = db.prepare('SELECT * FROM nweb_collab_card WHERE ticket_id=? ORDER BY issued_ms DESC,num DESC').all(id).map(service.cardView);
    const messages = db.prepare('SELECT * FROM nweb_collab_message WHERE ticket_id=? AND retracted_ms IS NULL ORDER BY created_ms DESC,num DESC').all(id).map(service.messageView);
    const result = { version: store.version(), ticket, cards, messages, lines: listLines({ ticket: id, limit: 50 }).lines,
      idea: ticket.fromIdea ? service.getIdea(ticket.fromIdea) : null };
    if (pm) result.events = db.prepare(`
      SELECT e.at_ms,e.actor,e.actor_ref,e.obj_kind,e.obj_id,e.action,e.detail
      FROM nweb_collab_event e
      WHERE (e.obj_id=? OR (e.obj_kind='card' AND e.obj_id IN
        (SELECT id FROM nweb_collab_card WHERE ticket_id=?)))
      ORDER BY e.id DESC LIMIT 500`).all(id, id)
      .map(e => ({ at: iso(e.at_ms), actor: e.actor, actorRef: e.actor_ref, kind: e.obj_kind, id: e.obj_id, action: e.action, detail: e.detail ? JSON.parse(e.detail) : null }));
    return result;
  }
  function listLines(q) {
    if (q.msgs != null) {
      // BT1: his own lines by chat message id (the chat bubble asks for receipt + where it went after a reload).
      const ids = [...new Set(String(q.msgs).split(',').filter(Boolean))];
      if (!ids.length || ids.length > 100 || ids.some(x => x.length > 64)) throw badField('msgs');
      if (['ticket', 'card', 'idea', 'project'].some(k => q[k] != null)) throw badField('context');
      const rows = ids.map(id => db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?').get(id)).filter(Boolean);
      return { lines: rows.map(lineView), more: false };
    }
    const keys = ['ticket', 'card', 'idea', 'project'].filter(k => q[k] != null);
    if (keys.length !== 1) throw badField('context');
    const kind = keys[0], id = q[kind];
    kind === 'project' ? service.project(id) : service.row(kind, id);
    const limit = q.limit == null ? 50 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badField('limit');
    const before = q.before ? Date.parse(q.before) : Number.MAX_SAFE_INTEGER;
    if (!Number.isFinite(before)) throw badField('before');
    const where = kind === 'ticket' ? "(ctx_kind='ticket' AND ctx_id=? OR ctx_kind='card' AND ctx_id IN (SELECT id FROM nweb_collab_card WHERE ticket_id=?))" : kind === 'project' ? '(project_id=?)' : '(ctx_kind=? AND ctx_id=?)';
    const args = kind === 'ticket' ? [id, id] : kind === 'project' ? [id] : [kind, id];
    const rows = db.prepare(`SELECT * FROM nweb_collab_line WHERE ${where} AND created_ms<? ORDER BY created_ms DESC,msg_uid DESC LIMIT ?`).all(...args, before, limit + 1);
    return { lines: rows.slice(0, limit).map(lineView), more: rows.length > limit };
  }
  function lineView(r) {
    const i = r.inbox_seq == null ? null : db.prepare('SELECT state,result,done_ms FROM nweb_collab_inbox WHERE seq=?').get(r.inbox_seq);
    return { msgUid: r.msg_uid, convUid: r.conv_uid, who: r.who, ctx: { kind: r.ctx_kind, ...(r.ctx_id ? { id: r.ctx_id } : {}) }, project: r.project_id,
      input: r.input, text: r.text, at: iso(r.created_ms), recalled: r.recalled_ms != null, receipt: i ? ({ new: 'queued', taken: 'seen', done: 'handled' }[i.state]) : null,
      result: shownResult(i), inboxSeq: r.inbox_seq };
  }
  // BT1: where the PM said it went, for acks made after v60 only (older results were internal notes); always arrays of ids + a string note.
  function shownResult(i) {
    if (i?.state !== 'done' || !i.result || i.done_ms == null || i.done_ms < (store.getState('resultsShownFrom') ?? 0)) return null;
    let v;
    try { v = JSON.parse(i.result); } catch { return null; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out = {};
    for (const k of ['tickets', 'ideas', 'cards', 'messages']) if (Array.isArray(v[k])) {
      const ids = v[k].filter(x => typeof x === 'string' && /^[TICM]-\d{3,}$/.test(x));
      if (ids.length) out[k] = ids;
    }
    if (typeof v.note === 'string' && v.note.trim()) out.note = v.note;
    return Object.keys(out).length ? out : null;
  }
  function ideaDetail(id) {
    const idea = service.getIdea(id);
    return { version: store.version(), idea, lines: listLines({ idea: id }).lines, tickets: idea.tickets.map(t => service.ticketView(t)) };
  }
  function read(body) {
    const keys = ['ticket', 'idea', 'messages', 'scope'].filter(k => Object.hasOwn(body, k));
    if (keys.length !== 1) throw badField('read');
    const result = store.tx(() => {
      let count = 0;
      if (body.ticket) {
        service.row('ticket', body.ticket);
        count += db.prepare('UPDATE nweb_collab_message SET read_ms=? WHERE ticket_id=? AND read_ms IS NULL AND retracted_ms IS NULL').run(now(), body.ticket).changes;
        count += db.prepare("UPDATE nweb_collab_card SET seen_ms=? WHERE ticket_id=? AND state='pending' AND seen_ms IS NULL").run(now(), body.ticket).changes;
        count += service.ticketView(body.ticket).newLines;
        store.setState(`read:${body.ticket}`, now());
      } else if (body.idea) {
        const idea = service.getIdea(body.idea);
        count = idea.unread;
        store.setState(`read:${body.idea}`, now());
      } else if (body.messages) {
        if (!Array.isArray(body.messages) || body.messages.length > 100) throw badField('messages');
        for (const id of body.messages) {
          service.row('message', id);
          count += db.prepare('UPDATE nweb_collab_message SET read_ms=? WHERE id=? AND read_ms IS NULL AND retracted_ms IS NULL').run(now(), id).changes;
        }
      } else {
        if (body.scope !== 'project') throw badField('scope');
        if (body.project != null) service.project(body.project);
        count += db.prepare('UPDATE nweb_collab_message SET read_ms=? WHERE project_id IS ? AND ticket_id IS NULL AND read_ms IS NULL AND retracted_ms IS NULL').run(now(), body.project ?? null).changes;
      }
      return { version: count ? store.bumpVersion() : store.version(), counts: service.counts(), read: count };
    });
    if (result.read) hub.publish([cfg().ownerId], 'collab.update', { version: result.version, reasons: ['read'], changed: { projects: [], ideas: body.idea ? [body.idea] : [], tickets: body.ticket ? [body.ticket] : [], cards: [], messages: body.messages ?? [] }, counts: result.counts });
    return result;
  }
  const voiceTimers = new Map();
  function pendingCard(ctx) {
    // The UI binds the composer to an explicit card reference while a card
    // window is open.  A plain ticket reference is intentionally not enough:
    // a new card may have superseded the card the Owner meant to discuss.
    if (!ctx || ctx.kind !== 'card') return null;
    const ticketId = db.prepare('SELECT ticket_id FROM nweb_collab_card WHERE id=?').get(ctx.id)?.ticket_id;
    if (!ticketId) return null;
    const ticket = db.prepare('SELECT state FROM nweb_collab_ticket WHERE id=?').get(ticketId);
    if (!ticket || ['done', 'dropped'].includes(ticket.state)) return null;
    return db.prepare("SELECT * FROM nweb_collab_card WHERE id=? AND ticket_id=? AND state='pending'")
      .get(ctx.id, ticketId) ?? null;
  }
  function rejectCardFromMessage(ctx, msg, messageText) {
    if (!['text', 'voice', 'image'].includes(msg.kind)) return;
    const card = pendingCard(ctx);
    if (!card) return;
    const fallback = msg.kind === 'voice' ? '［语音］' : msg.kind === 'image' ? '［图片］' : '［文字］';
    const text = redactText(messageText || fallback, { max: 600 }) || fallback;
    const clientId = `auto-${createHash('sha256').update(`${card.id}:${msg.uid}`).digest('hex').slice(0, 48)}`;
    service.replyCard(card.id, { clientId, rev: card.rev, ok: false, text });
  }
  function record({ conv, msg, ref }, timeout = false) {
    const meta = msg.meta ? JSON.parse(msg.meta) : {};
    const { ctx, project } = context(ref ?? meta.collabRef ?? { kind: 'none' });
    const f = msg.file_id != null ? db.prepare('SELECT * FROM nweb_chat_file WHERE id=?').get(msg.file_id) : null;
    const files = f ? [{ n: 0, kind: msg.kind, name: redactText(f.filename), size: f.size, type: f.mime }] : [];
    let text = msg.kind === 'text' ? msg.body : msg.kind === 'voice' ? msg.transcript || null : `［${msg.kind === 'image' ? '图片' : '文件'}］${f?.filename ?? ''}`;
    const voiceState = msg.stt_state === 'done' ? (text ? 'done' : 'empty') : msg.stt_state === 'failed' ? 'failed' : timeout ? 'timeout' : 'off';
    const prior = db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?').get(msg.uid);
    // The first Owner message beneath a pending Owner card is its negative
    // reply.  Later messages (and late voice transcription edits) remain
    // ordinary supplements; the card's state makes this atomic under races.
    if (!prior) rejectCardFromMessage(ctx, msg, text);
    const line = prior ? lines.edited(msg.uid, text ?? '', `${msg.stt_state}:${msg.edited_ms ?? now()}`) : lines.created({ msgUid: msg.uid, convUid: conv.uid, ctx, project, input: msg.kind,
      text, intent: ctx.intent ?? null, files, voice: msg.kind === 'voice' ? { durationMs: msg.voice_ms, transcript: voiceState } : null,
      replyTo: msg.reply_to_id ? chatStore.getMsgById(msg.reply_to_id)?.uid ?? null : null });
    if (ctx.kind === 'idea') db.prepare("UPDATE nweb_collab_idea SET state='talking',rev=rev+1,updated_ms=? WHERE id=? AND state='open'").run(now(), ctx.id);
    if (!prior || prior.text !== line.text) lineChanged(ctx);
    return line;
  }
  function lineChanged(ctx) {
    if (ctx.kind === 'none') { store.bumpVersion(); return; }
    const kind = { project: 'projects', ticket: 'tickets', card: 'cards', idea: 'ideas' }[ctx.kind];
    service.publish(store.bumpVersion(), ctx.kind === 'idea' ? 'idea_changed' : ctx.kind === 'project' ? 'project_changed' : 'ticket_changed', kind, ctx.id);
  }
  function scheduleVoice(args, due) {
    clearTimeout(voiceTimers.get(args.msg.uid));
    const timer = setTimeout(() => {
      voiceTimers.delete(args.msg.uid);
      const msg = chatStore.getMsgByUid(args.msg.uid);
      store.tx(() => {
        if (msg && msg.recalled_ms == null && access.enabled()) record({ ...args, msg }, true);
        db.prepare('DELETE FROM nweb_collab_state WHERE key=?').run(`voice:${args.msg.uid}`);
      });
    }, Math.max(1, due - now()));
    timer.unref?.();
    voiceTimers.set(args.msg.uid, timer);
  }
  function created(args) {
    if (args.msg.kind === 'voice' && ['pending', 'running'].includes(args.msg.stt_state)) {
      const meta = args.msg.meta ? JSON.parse(args.msg.meta) : {};
      const { ctx } = context(args.ref ?? meta.collabRef ?? { kind: 'none' });
      // Reject immediately on message creation.  STT is only needed for the
      // searchable line/inbox copy and must not delay the card transition.
      rejectCardFromMessage(ctx, args.msg, args.msg.transcript || null);
      if (!store.getState(`voice:${args.msg.uid}`) && db.prepare("SELECT count(*) n FROM nweb_collab_state WHERE key LIKE 'voice:%'").get().n >= 1000) throw new AppError(429, 'rate_limited', '语音等待队列已满');
      const due = store.getState(`voice:${args.msg.uid}`) ?? now() + 90_000;
      store.setState(`voice:${args.msg.uid}`, due);
      store.afterCommit(() => scheduleVoice(args, due));
    } else record(args);
  }
  function transcribed({ conv, msg }) {
    if (!active(msg.sender_id, conv)) return;
    store.tx(() => {
      record({ conv, msg });
      db.prepare('DELETE FROM nweb_collab_state WHERE key=?').run(`voice:${msg.uid}`);
      store.afterCommit(() => { clearTimeout(voiceTimers.get(msg.uid)); voiceTimers.delete(msg.uid); });
    });
  }
  function recoverVoices() {
    const rows = db.prepare("SELECT key,value FROM nweb_collab_state WHERE key LIKE 'voice:%' ORDER BY key LIMIT 1000").all();
    for (const r of rows) {
      const msg = chatStore.getMsgByUid(r.key.slice(6));
      const conv = msg && chatStore.getConvById(msg.conv_id);
      if (!msg || msg.recalled_ms != null || !active(msg.sender_id, conv)) continue;
      if (!['pending', 'running'].includes(msg.stt_state)) transcribed({ conv, msg });
      else if (JSON.parse(r.value) <= now()) {
        store.tx(() => {
          record({ conv, msg }, true);
          db.prepare('DELETE FROM nweb_collab_state WHERE key=?').run(r.key);
        });
      } else scheduleVoice({ conv, msg }, JSON.parse(r.value));
    }
  }
  function conversation({ action, conv }) {
    store.tx(() => {
      const p = db.prepare('SELECT * FROM nweb_collab_project WHERE conv_uid=?').get(conv.uid);
      if (action === 'create') {
        const id = `project-${store.getState('projectCounter') ?? 1}`;
        store.setState('projectCounter', (store.getState('projectCounter') ?? 1) + 1);
        db.prepare('INSERT INTO nweb_collab_project (id,name,conv_uid,sort,created_ms,updated_ms) VALUES (?,?,?,0,?,?)').run(id, conv.title || '项目', conv.uid, now(), now());
        store.enqueue({ kind: 'project_new', dedupe: `project:${conv.uid}`, ctx: { kind: 'project', id }, payload: { project: { id, name: redactText(conv.title || '项目'), convUid: conv.uid } } });
        service.publish(store.bumpVersion(), 'project_changed', 'projects', id);
      } else if (p) {
        if (action === 'rename') db.prepare('UPDATE nweb_collab_project SET name=?,updated_ms=? WHERE id=?').run(conv.title, now(), p.id);
        else db.prepare('UPDATE nweb_collab_project SET conv_uid=NULL,updated_ms=? WHERE id=?').run(now(), p.id);
        service.publish(store.bumpVersion(), 'project_changed', 'projects', p.id);
      }
      if (action === 'delete' && store.getState('homeConvUid') === conv.uid) store.setState('homeConvUid', null);
    });
  }
  if (cfg().enabled) chat.setCollab({ tx: store.tx, afterCommit: store.afterCommit, active, view: convView, validateRef, intake: cfg().intake, created, transcribed,
    edited: ({ msg }) => { if (db.prepare('SELECT 1 FROM nweb_collab_line WHERE msg_uid=?').get(msg.uid)) { const line = lines.edited(msg.uid, msg.body, msg.edited_ms); lineChanged(line.ctx); } },
    recalled: ({ msg }) => { db.prepare('DELETE FROM nweb_collab_state WHERE key=?').run(`voice:${msg.uid}`); clearTimeout(voiceTimers.get(msg.uid)); voiceTimers.delete(msg.uid); if (db.prepare('SELECT 1 FROM nweb_collab_line WHERE msg_uid=?').get(msg.uid)) { const line = lines.recalled(msg.uid, msg.recalled_ms); lineChanged(line.ctx); } }, conversation });
  store.onCardReceipt = id => service.publish(store.version(), 'card_answered', 'cards', id);
  const inbox = createInbox({ store, config, hub });
  let cardTimer = null, cardBatch = null;
  function sendCardBatch(batch) {
    if (!push?.enabled) return;
    const pending = store.tx(() => batch.filter(card => db.prepare("UPDATE nweb_collab_card SET push_handled_ms=? WHERE id=? AND state='pending' AND notify<>'silent' AND push_handled_ms IS NULL").run(now(), card.id).changes > 0));
    if (!pending.length) return;
    const card = pending[0];
    const query = pending.length === 1 ? `collab=card&card=${encodeURIComponent(card.id)}&ticket=${encodeURIComponent(card.ticket)}` : 'collab=cards';
    const text = pending.length === 1 ? `${card.kind} · ${card.title} · ${card.todo}` : `有 ${pending.length} 张卡等你`;
    push.background(() => push.notify(cfg().ownerId, 'collab.card', { text,
      url: `${appUrl(config.slugs, 'chat', 'list')}?${query}`, tag: 'collab:cards', ts: card.ts }));
  }
  function pushCardView(card) {
    return { ...card,
      kind: redactLine(workflowV1.cardKinds.find(k => k.key === card.kind)?.name ?? '', { max: 40 }),
      title: redactLine(card.title, { max: 80 }), todo: redactLine(card.todo, { max: 120 }) };
  }
  function cardPush(card) {
    if (!push?.enabled) return;
    const item = pushCardView(card);
    if (cardBatch) { cardBatch.push(item); return; }
    cardBatch = [item];
    cardTimer = setTimeout(() => {
      const batch = cardBatch;
      cardTimer = null; cardBatch = null;
      sendCardBatch(batch);
    }, (cfg().pushMergeSec ?? 60) * 1000);
    cardTimer.unref?.();
  }
  const writer = createCollabWriter({ store, service, chat, chatStore, ownerId: cfg().ownerId, cardPush });
  const operations = createOperations({ store });
  const files = createCollabFiles({ store, config, inbox, chatStore });
  const transfer = createTransfer({ store, service, writer, hub, ownerId: cfg().ownerId });
  function say(body) {
    scanSecrets(body);
    text(body.text, 'text', 4000, true);
    const reply = body.replyTo == null ? null : inbox.get(body.replyTo).item;
    if (reply && reply.kind !== 'say') throw missing();
    const replyRef = reply ? { kind: reply.ctx.kind, ...(reply.ctx.id ? { id: reply.ctx.id } : {}), ...(reply.ctx.intent ? { intent: reply.ctx.intent } : {}) } : null;
    const { ctx, project } = context(body.ctx ?? replyRef ?? { kind: 'none' });
    const p = project ? service.row('project', project) : null;
    const convUid = reply?.say?.convUid ?? p?.conv_uid ?? home();
    const clientId = `cb-${createHash('sha256').update(body.opId).digest('hex').slice(0, 48)}`;
    const result = chat.agentFor(chat.projectBot()).send({ conversationId: convUid, type: 'text', text: body.text, clientId,
      replyToMessageId: reply?.say?.msgUid, collabRef: ctx });
    const msgUid = result.message.id;
    const line = lines.created({ msgUid, convUid, who: 'pm', ctx, project, text: body.text, input: 'text' });
    writer.audit('line', msgUid, 'pm_say');
    lineChanged(ctx);
    return { line };
  }
  const maintenance = cfg().enabled ? setInterval(() => {
    try { files.sweep(); operations.sweep(); }
    catch { log('collab maintenance failed'); }
  }, 3600_000) : null;
  maintenance?.unref?.();
  const stop = () => { clearInterval(maintenance); clearTimeout(cardTimer); cardTimer = null; cardBatch = null; inbox.stop(); for (const t of voiceTimers.values()) clearTimeout(t); voiceTimers.clear(); };
  function recoverCardPushes() {
    if (!push?.enabled) return;
    const batch = db.prepare(`SELECT c.*,t.title FROM nweb_collab_card c
      JOIN nweb_collab_ticket t ON t.id=c.ticket_id
      WHERE c.state='pending' AND c.notify<>'silent' AND c.push_handled_ms IS NULL
      ORDER BY c.issued_ms,c.num`).all().map(c => pushCardView({ id: c.id, ticket: c.ticket_id,
        kind: c.kind, title: c.title, todo: JSON.parse(c.body).todo, ts: c.issued_ms }));
    sendCardBatch(batch);
  }
  if (access.enabled()) { recoverVoices(); recoverCardPushes(); }
  return { store, access, service, lines, inbox, writer, operations, files, transfer, say, home, context, bootstrap, detail, listLines, ideaDetail, read, lineView, recoverVoices, stop };
}
