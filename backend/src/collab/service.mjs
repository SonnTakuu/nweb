import { AppError } from '../errors.mjs';
import { redactText } from '../work/redact.mjs';
import { createViews } from './views.mjs';

const missing = () => new AppError(404, 'not_found', '没有这个对象');
const bad = (field, reason) =>
  new AppError(400, 'bad_field', '字段不合规', undefined, { field, reason });
const iso = (n) => n == null ? null : new Date(n).toISOString();
const clientId = (value) => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(value)) {
    throw new AppError(400, 'bad_client_id', 'clientId 不合规');
  }
};

export function createCollabService({ store, config, hub }) {
  const { db, now } = store;
  const views = createViews({ store });
  const project = (id) =>
    db.prepare(
      'SELECT * FROM nweb_collab_project WHERE id=? AND archived_ms IS NULL',
    ).get(id);
  const { ideaView, cardView, ticketView } = views;
  const getIdea = (id) =>
    ideaView(db.prepare('SELECT * FROM nweb_collab_idea WHERE id=?').get(id));
  function publish(version, reason, kind, id) {
    const changed = {
      projects: [],
      ideas: [],
      tickets: [],
      cards: [],
      messages: [],
    };
    changed[kind].push(id);
    if (kind === 'cards' || kind === 'messages') {
      const c = kind === 'cards'
        ? db.prepare('SELECT ticket_id FROM nweb_collab_card WHERE id=?').get(
          id,
        )
        : db.prepare('SELECT ticket_id FROM nweb_collab_message WHERE id=?')
          .get(id);
      if (c?.ticket_id) changed.tickets.push(c.ticket_id);
    }
    const event = {
      version,
      reasons: [reason],
      changed,
      counts: views.counts(),
    };
    store.afterCommit(() =>
      hub?.publish([config.collab.ownerId], 'collab.update', event)
    );
  }
  function ownerOperation(route, id, fn) {
    clientId(id);
    let fresh = false;
    const result = store.tx(() => {
      const prior = db.prepare(
        'SELECT route,response FROM nweb_collab_client_op WHERE client_id=?',
      ).get(id);
      if (prior) {
        if (prior.route !== route) {
          throw new AppError(409, 'client_id_reused', 'clientId 已用于其他接口');
        }
        return JSON.parse(prior.response);
      }
      const value = fn();
      db.prepare(
        'INSERT INTO nweb_collab_client_op (client_id,route,status,response,created_ms) VALUES (?,?,?,?,?)',
      ).run(id, route, 200, JSON.stringify(value), now());
      fresh = true;
      return value;
    });
    if (fresh) {
      publish(
        result.version,
        result.reason,
        result.card ? 'cards' : 'ideas',
        (result.card ?? result.idea).id,
      );
    }
    const { reason, ...visible } = result;
    return visible;
  }
  function audit(id, action) {
    db.prepare(
      "INSERT INTO nweb_collab_event (at_ms,actor,obj_kind,obj_id,action) VALUES (?,'owner','idea',?,?)",
    ).run(now(), id, action);
  }
  function createIdea(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError(400, 'bad_request', '请求格式不对');
    }
    return ownerOperation('ideas.create', body.clientId, () => {
      if (
        typeof body.text !== 'string' || !body.text.trim() ||
        [...body.text].length > 2000
      ) throw bad('text', '长度须为 1–2000');
      if (body.project != null && !project(body.project)) throw missing();
      const { id, num } = store.nextId('I');
      const title = [...body.text.trim()].slice(0, 18).join('');
      const t = now();
      db.prepare(
        "INSERT INTO nweb_collab_idea (id,num,project_id,title,text,said,state,created_by,rev,created_ms,updated_ms) VALUES (?,?,?,?,?,?,'raw','owner',1,?,?)",
      ).run(
        id,
        num,
        body.project ?? null,
        title,
        body.text,
        JSON.stringify([body.text]),
        t,
        t,
      );
      store.enqueue({
        kind: 'idea_new',
        dedupe: `idea_new:${id}`,
        ctx: { kind: 'idea', id, project: body.project ?? null },
        payload: {
          idea: {
            id,
            text: redactText(body.text),
            project: body.project ?? null,
          },
        },
      });
      audit(id, 'created');
      return {
        version: store.bumpVersion(),
        idea: getIdea(id),
        reason: 'idea_created',
      };
    });
  }
  function ideaAction(id, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError(400, 'bad_request', '请求格式不对');
    }
    return ownerOperation(`ideas.${id}.action`, body.clientId, () => {
      const current = getIdea(id);
      const target = {
        make_ticket: 'asked',
        park: 'open',
        drop: 'dropped',
        restore: 'open',
      }[body.action];
      if (!target) throw bad('action', '不认识的动作');
      if (
        current.state === 'converted' ||
        (body.action === 'restore'
          ? current.state !== 'dropped'
          : current.state === 'dropped')
      ) throw new AppError(409, 'bad_transition', '不能执行这个动作');
      db.prepare(
        'UPDATE nweb_collab_idea SET state=?,rev=rev+1,updated_ms=? WHERE id=?',
      ).run(target, now(), id);
      if (body.action === 'park') store.setState(`read:${id}`, now());
      store.enqueue({
        kind: 'idea_action',
        dedupe: `idea_action:${body.clientId}`,
        ctx: { kind: 'idea', id, project: current.project },
        payload: {
          action: body.action,
          idea: { id, title: redactText(current.title) },
        },
      });
      audit(id, body.action);
      return {
        version: store.bumpVersion(),
        idea: getIdea(id),
        reason: 'idea_changed',
      };
    });
  }
  function replyCard(id, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError(400, 'bad_request', '请求格式不对');
    }
    return ownerOperation(`cards.${id}.reply`, body.clientId, () => {
      const row = db.prepare('SELECT * FROM nweb_collab_card WHERE id=?').get(
          id,
        ),
        card = cardView(row);
      if (row.state === 'answered') {
        throw new AppError(409, 'already_replied', '已经回复', undefined, {
          card,
        });
      }
      if (row.state !== 'pending') {
        throw new AppError(409, 'card_not_pending', '卡已收回', undefined, {
          card,
        });
      }
      if (body.rev !== row.rev) {
        throw new AppError(409, 'card_changed', '卡已改变', undefined, {
          card,
        });
      }
      if (typeof body.ok !== 'boolean') throw bad('ok', '必须为布尔值');
      if (
        body.text != null &&
        (typeof body.text !== 'string' || [...body.text].length > 600)
      ) throw bad('text', '长度不合规');
      if (!body.ok && !body.text?.trim()) throw bad('text', '请说明原因');
      const mode = card.reply?.mode;
      if (
        !['pass', 'approve', 'done', 'close', 'yesno', 'choice'].includes(mode)
      ) throw bad('reply.mode', '不认识的回法');
      if (body.ok && mode === 'yesno') {
        const keys = (card.reply.items ?? []).map((item) => item.key);
        if (
          !body.picks || typeof body.picks !== 'object' ||
          Array.isArray(body.picks) ||
          Object.keys(body.picks).length !== keys.length || keys.some((k) =>
            typeof body.picks[k] !== 'boolean'
          )
        ) throw bad('picks', '需要回答每一项');
      }
      if (
        body.ok && mode === 'choice' &&
        !(card.reply.options ?? []).some((o) => o.key === body.choice)
      ) throw bad('choice', '选项不存在');
      const ticket = db.prepare('SELECT * FROM nweb_collab_ticket WHERE id=?')
        .get(row.ticket_id);
      if (!ticket) throw missing();
      if (ticket.state === 'done' || ticket.state === 'dropped') {
        throw new AppError(409, 'card_not_pending', '工单已结束', undefined, { card });
      }
      const steps = db.prepare(
        'SELECT * FROM nweb_collab_step WHERE ticket_id=? ORDER BY pos',
      ).all(ticket.id);
      const before = ticketView(ticket.id),
        t = now();
      const overrides = JSON.parse(row.body).after?.[body.ok ? 'ok' : 'fix'];
      const defaultFix = {
        plan: 'research',
        proto: 'proto',
        canary: 'build',
        close: 'build',
      };
      let target = overrides && Object.hasOwn(overrides, 'step')
        ? overrides.step
        : (!body.ok ? defaultFix[row.kind] ?? null : null);
      if (
        body.ok &&
        ({ plan: 'plan', proto: 'trial', canary: 'canary' }[row.kind]) ===
          ticket.step_key &&
        !overrides
      ) {
        const pos = steps.findIndex((s) => s.key === ticket.step_key);
        target = steps.slice(pos + 1).find((s) => s.state !== 'skipped')?.key ??
          null;
      }
      if (target && !steps.some((s) => s.key === target)) target = null;
      if (target) {
        const pos = steps.findIndex((s) => s.key === target);
        for (const s of steps) {
          let state = s.state;
          if (s.pos === pos) state = 'cur';
          else if (s.key === ticket.step_key && body.ok) state = 'done';
          else if (s.pos > pos && state !== 'skipped') state = 'todo';
          db.prepare(
            'UPDATE nweb_collab_step SET state=? WHERE ticket_id=? AND pos=?',
          ).run(state, ticket.id, s.pos);
        }
      }
      const closed = row.kind === 'close' && body.ok;
      if (closed) {
        db.prepare(
          "UPDATE nweb_collab_step SET state='done',done_ms=coalesce(done_ms,?),done_by=coalesce(done_by,'owner') WHERE ticket_id=? AND state!='skipped'",
        ).run(t, ticket.id);
      }
      if (target && body.ok) {
        db.prepare(
          "UPDATE nweb_collab_step SET done_ms=?,done_by='owner',artifact=? WHERE ticket_id=? AND key=? AND state='done'",
        ).run(
          t,
          JSON.stringify({ type: 'card', id, kind: row.kind }),
          ticket.id,
          ticket.step_key,
        );
      }
      const who = closed
        ? null
        : target
        ? JSON.parse(steps.find((s) => s.key === target).owners)[0]
        : 'pm';
      db.prepare(
        'UPDATE nweb_collab_ticket SET step_key=?,step_since_ms=?,waiting=?,state=?,closed_ms=?,rev=rev+1,updated_ms=? WHERE id=?',
      )
        .run(
          target ?? ticket.step_key,
          target ? t : ticket.step_since_ms,
          JSON.stringify({ who, note: null, since: iso(t) }),
          closed ? 'done' : ticket.state,
          closed ? t : ticket.closed_ms,
          t,
          ticket.id,
        );
      const summary = body.ok
        ? (mode === 'yesno'
          ? Object.entries(body.picks).map(([k, v]) =>
            `${k} ${v ? '是' : '否'}`
          ).join('；')
          : mode === 'choice'
          ? body.choice
          : '通过')
        : body.text;
      const answer = {
        ok: body.ok,
        picks: body.picks ?? null,
        choice: body.choice ?? null,
        text: body.text ?? null,
        summary,
        at: iso(t),
      };
      db.prepare(
        "UPDATE nweb_collab_card SET state='answered',answer=?,answered_ms=?,reply_client_id=? WHERE id=?",
      )
        .run(
          JSON.stringify(answer),
          t,
          body.clientId,
          id,
        );
      const after = ticketView(ticket.id);
      answer.applied = {
        from: { step: before.step, column: before.column },
        to: {
          step: after.step,
          column: after.column,
          waitingOn: after.waitingOn?.who ?? null,
        },
      };
      db.prepare('UPDATE nweb_collab_card SET answer=? WHERE id=?').run(
        JSON.stringify(answer),
        id,
      );
      store.enqueue({
        kind: 'card_reply',
        dedupe: `reply:${id}:${body.clientId}`,
        ctx: {
          kind: 'card',
          id,
          cardKind: row.kind,
          ticket: ticket.id,
          project: ticket.project_id,
          title: ticket.title,
        },
        payload: {
          reply: {
            ok: body.ok,
            mode,
            picks: body.picks ?? null,
            choice: body.choice ?? null,
            text: body.text ? redactText(body.text) : null,
            summary: redactText(summary),
            cardRev: row.rev,
          },
          applied: answer.applied,
        },
      });
      db.prepare(
        "INSERT INTO nweb_collab_event (at_ms,actor,obj_kind,obj_id,action,detail) VALUES (?,'owner','card',?,'answered',?)",
      ).run(t, id, JSON.stringify({ clientId: body.clientId }));
      const next = db.prepare(
        "SELECT id,ticket_id FROM nweb_collab_card WHERE state='pending' ORDER BY issued_ms,id LIMIT 1",
      ).get();
      return {
        version: store.bumpVersion(),
        card: cardView(
          db.prepare('SELECT * FROM nweb_collab_card WHERE id=?').get(id),
        ),
        ticket: after,
        next: next
          ? {
            card: next.id,
            ticket: next.ticket_id,
            left: db.prepare(
              "SELECT count(*) n FROM nweb_collab_card WHERE state='pending'",
            ).get().n,
          }
          : null,
        reason: 'card_answered',
      };
    });
  }
  return {
    ...views,
    createIdea,
    ideaAction,
    getIdea,
    replyCard,
    publish,
  };
}
