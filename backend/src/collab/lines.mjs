import { redactText } from '../work/redact.mjs';
import { AppError } from '../errors.mjs';

// Process-local chat hooks. Integration must validate membership and conversation type.
export function createCollabLines({ store, config }) {
  const { db, now } = store;
  const view = (r) => ({
    msgUid: r.msg_uid,
    convUid: r.conv_uid,
    who: r.who,
    ctx: { kind: r.ctx_kind, ...(r.ctx_id ? { id: r.ctx_id } : {}) },
    project: r.project_id,
    input: r.input,
    text: r.text,
    at: new Date(r.created_ms).toISOString(),
    recalled: r.recalled_ms != null,
    inboxSeq: r.inbox_seq,
  });
  function created(
    {
      msgUid,
      convUid,
      ctx = { kind: 'none' },
      project = null,
      input = 'text',
      text = null,
      who = 'owner',
      intent = null,
      files = [],
      voice = null,
      replyTo = null,
    },
  ) {
    return store.tx(() => {
      const existing = db.prepare(
        'SELECT * FROM nweb_collab_line WHERE msg_uid=?',
      ).get(msgUid);
      if (existing) return view(existing);
      const clean = text == null ? null : who === 'owner'
        ? redactText(text, { max: 2000 }) : [...text].slice(0, 2000).join('');
      let seq = null;
      if (who === 'owner' && config.collab.intake === 'inbox') {
        let contextRow = null;
        if (ctx.kind === 'project') {
          contextRow = db.prepare('SELECT id AS project, name AS title FROM nweb_collab_project WHERE id=?').get(ctx.id);
        } else if (ctx.kind === 'ticket') {
          contextRow = db.prepare('SELECT project_id AS project, title FROM nweb_collab_ticket WHERE id=?').get(ctx.id);
        } else if (ctx.kind === 'idea') {
          contextRow = db.prepare('SELECT project_id AS project, title FROM nweb_collab_idea WHERE id=?').get(ctx.id);
        } else if (ctx.kind === 'card') {
          contextRow = db.prepare('SELECT t.project_id AS project, t.title FROM nweb_collab_card c JOIN nweb_collab_ticket t ON t.id=c.ticket_id WHERE c.id=?').get(ctx.id);
        }
        seq = store.enqueue({
          kind: 'say',
          dedupe: `say:${msgUid}`,
          ctx: { ...ctx, project: contextRow?.project ?? null, title: contextRow?.title == null ? null : redactText(contextRow.title) },
          payload: {
            say: {
              msgUid,
              convUid,
              input,
              text: clean,
              intent,
              voice,
              files,
              replyTo,
            },
          },
        }).seq;
      }
      db.prepare(
        'INSERT INTO nweb_collab_line (msg_uid,conv_uid,who,ctx_kind,ctx_id,project_id,input,text,created_ms,inbox_seq) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
        .run(
          msgUid,
          convUid,
          who,
          ctx.kind,
          ctx.id ?? null,
          project,
          input,
          clean,
          now(),
          seq,
        );
      return view(
        db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?').get(
          msgUid,
        ),
      );
    });
  }
  function edited(msgUid, text, changeId) {
    return store.tx(() => {
      const row = db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?')
        .get(msgUid);
      if (!row) throw new AppError(404, 'not_found', '没有这条对话');
      const clean = redactText(text, { max: 2000 });
      db.prepare('UPDATE nweb_collab_line SET text=? WHERE msg_uid=?').run(
        clean,
        msgUid,
      );
      if (row.who === 'owner' && row.inbox_seq != null) {
        store.enqueue({
          kind: 'say_edit',
          dedupe: `say_edit:${msgUid}:${changeId}`,
          ctx: { kind: row.ctx_kind, id: row.ctx_id },
          payload: {
            of: row.inbox_seq,
            say: {
              ...JSON.parse(
                db.prepare('SELECT payload FROM nweb_collab_inbox WHERE seq=?')
                  .get(row.inbox_seq)?.payload ?? '{}',
              ).say,
              msgUid,
              convUid: row.conv_uid,
              input: row.input,
              text: clean,
              ...(row.input === 'voice'
                ? {
                  voice: {
                    durationMs: JSON.parse(
                      db.prepare(
                        'SELECT payload FROM nweb_collab_inbox WHERE seq=?',
                      ).get(row.inbox_seq)?.payload ?? '{}',
                    ).say?.voice?.durationMs,
                    transcript: clean ? 'done' : 'empty',
                  },
                }
                : {}),
            },
          },
        });
      }
      return view(
        db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?').get(
          msgUid,
        ),
      );
    });
  }
  function recalled(msgUid, changeId) {
    return store.tx(() => {
      const row = db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?')
        .get(msgUid);
      if (!row) throw new AppError(404, 'not_found', '没有这条对话');
      db.prepare('UPDATE nweb_collab_line SET recalled_ms=? WHERE msg_uid=?')
        .run(now(), msgUid);
      if (row.who === 'owner' && row.inbox_seq != null) {
        store.enqueue({
          kind: 'say_recall',
          dedupe: `say_recall:${msgUid}:${changeId}`,
          ctx: { kind: row.ctx_kind, id: row.ctx_id },
          payload: { of: row.inbox_seq },
        });
      }
      return view(
        db.prepare('SELECT * FROM nweb_collab_line WHERE msg_uid=?').get(
          msgUid,
        ),
      );
    });
  }
  function list({ kind, id, before = null, limit = 50 }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, 'bad_field', 'limit 不合规');
    }
    const beforeMs = before == null
      ? Number.MAX_SAFE_INTEGER
      : Date.parse(before);
    if (!Number.isFinite(beforeMs)) {
      throw new AppError(400, 'bad_field', 'before 不合规');
    }
    const rows = db.prepare(
      'SELECT * FROM nweb_collab_line WHERE ctx_kind=? AND ctx_id IS ? AND created_ms<? ORDER BY created_ms DESC,msg_uid DESC LIMIT ?',
    ).all(kind, id, beforeMs, limit + 1);
    return { lines: rows.slice(0, limit).map(view), more: rows.length > limit };
  }
  return { created, edited, recalled, list };
}
