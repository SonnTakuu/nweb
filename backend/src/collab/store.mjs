import { writeTx } from '../db.mjs';

// All methods are synchronous; callers can compose them in one SQLite transaction.
export function createCollabStore({ db, now = Date.now }) {
  let effects = null;
  const afterCommit = (fn) => {
    if (effects) effects.push(fn);
    else fn();
  };
  const tx = (fn) => {
    if (effects || db.isTransaction) return fn();
    const pending = [];
    effects = pending;
    let result;
    try {
      result = writeTx(db, fn);
    } catch (error) {
      effects = null;
      throw error;
    }
    effects = null;
    for (const effect of pending) effect();
    return result;
  };
  const getState = (key) => {
    const row = db.prepare('SELECT value FROM nweb_collab_state WHERE key = ?')
      .get(key);
    return row ? JSON.parse(row.value) : null;
  };
  const setState = (key, value) =>
    db.prepare(`INSERT INTO nweb_collab_state (key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(
      key,
      JSON.stringify(value),
    );
  const version = () => getState('version') ?? 0;
  const bumpVersion = () => {
    const n = version() + 1;
    setState('version', n);
    return n;
  };
  function nextId(prefix) {
    if (!['T', 'I', 'C', 'M'].includes(prefix)) {
      throw new RangeError('invalid prefix');
    }
    const key = `counter:${prefix}`;
    const n = (getState(key) ?? 0) + 1;
    setState(key, n);
    return { id: `${prefix}-${String(n).padStart(3, '0')}`, num: n };
  }
  function enqueue({ kind, dedupe, ctx, payload }) {
    return tx(() => {
      const prior = db.prepare(
        'SELECT seq, deliver_ms FROM nweb_collab_inbox WHERE dedupe=?',
      ).get(dedupe);
      if (prior) return { seq: Number(prior.seq), deliverAt: prior.deliver_ms };
      const deliver = now();
      const row = db.prepare(
        `INSERT INTO nweb_collab_inbox (kind,dedupe,ctx,payload,created_ms,deliver_ms,state)
        VALUES (?,?,?,?,?,?,'new')`,
      ).run(
        kind,
        dedupe,
        JSON.stringify(ctx),
        JSON.stringify(payload),
        now(),
        deliver,
      );
      afterCommit(() => queueMicrotask(() => api.onEnqueue?.()));
      return { seq: Number(row.lastInsertRowid), deliverAt: deliver };
    });
  }
  const insertToken = ({ digest, label, createdBy }) =>
    Number(
      db.prepare(
        'INSERT INTO nweb_collab_token (digest,label,created_ms,created_by) VALUES (?,?,?,?)',
      ).run(digest, label, now(), createdBy).lastInsertRowid,
    );
  const activeTokenDigests = () =>
    db.prepare(
      'SELECT id,digest,label FROM nweb_collab_token WHERE revoked_ms IS NULL ORDER BY id',
    ).all();
  const listTokens = () =>
    db.prepare(
      'SELECT id,label,created_ms,created_by,last_used_ms,revoked_ms FROM nweb_collab_token ORDER BY id',
    ).all();
  const touchToken = (id) =>
    db.prepare(
      'UPDATE nweb_collab_token SET last_used_ms=? WHERE id=? AND revoked_ms IS NULL',
    ).run(now(), id);
  const revokeToken = (id) =>
    db.prepare(
      'UPDATE nweb_collab_token SET revoked_ms=? WHERE id=? AND revoked_ms IS NULL',
    ).run(now(), id).changes > 0;
  const api = {
    db,
    now,
    tx,
    afterCommit,
    getState,
    setState,
    version,
    bumpVersion,
    nextId,
    enqueue,
    insertToken,
    activeTokenDigests,
    listTokens,
    touchToken,
    revokeToken,
  };
  return api;
}
