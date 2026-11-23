import { createHash } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { object, scanSecrets } from './validate.mjs';

const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
export function createOperations({ store }) {
  const { db, now } = store;
  function run(route, body, status, token, fn, { scan = true } = {}) {
    object(body);
    if (typeof body.opId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.opId)) throw new AppError(400, 'bad_op_id', 'opId 不合规');
    const hash = createHash('sha256').update(JSON.stringify(canonical({ route, body }))).digest('hex');
    return store.tx(() => {
      db.prepare('DELETE FROM nweb_collab_op WHERE created_ms<?').run(now() - 30 * 86400_000);
      db.prepare('DELETE FROM nweb_collab_client_op WHERE created_ms<?').run(now() - 7 * 86400_000);
      const old = db.prepare('SELECT * FROM nweb_collab_op WHERE op_id=?').get(body.opId);
      if (old) {
        if (old.body_hash !== hash || old.route !== route) throw new AppError(409, 'op_id_reused', 'opId 已用于不同内容');
        return { body: JSON.parse(old.response), status: old.status, replayed: true };
      }
      if (scan) scanSecrets(body);
      store.actorRef = token?.id == null ? 'env' : String(token.id);
      let value;
      try { value = fn(); }
      finally { store.actorRef = null; }
      const result = { ok: true, version: store.version(), ...value, warnings: value?.warnings ?? [] };
      db.prepare('INSERT INTO nweb_collab_op(op_id,route,body_hash,status,response,created_ms) VALUES(?,?,?,?,?,?)').run(body.opId, route, hash, status, JSON.stringify(result), now());
      return { body: result, status, replayed: false };
    });
  }
  const sweep = () => {
    db.prepare('DELETE FROM nweb_collab_op WHERE created_ms<?').run(now() - 30 * 86400_000);
    db.prepare('DELETE FROM nweb_collab_client_op WHERE created_ms<?').run(now() - 7 * 86400_000);
  };
  return { run, sweep };
}
