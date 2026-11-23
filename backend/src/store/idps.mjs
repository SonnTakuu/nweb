// SSO 身份提供方（第四批）：Memos 的 idp 表（0.26.2 结构：id, name, type, identifier_filter, config）+ NWeb 的账号绑定 nweb_idp_binding（v43）。
//
// idp 行的编码照 0.26.2（store/idp.go）：type 写枚举名 'OAUTH2'；config 是 OAuth2Config 的 protojson
//   {"clientId","clientSecret","authUrl","tokenUrl","userInfoUrl","scopes":[…],"fieldMapping":{"identifier","displayName","email","avatarUrl"}}
// NWeb 在 config 里多一个 nweb 子消息（停用、issuer、jwksUrl、是否校验 id_token、是否关掉 PKCE；0.26.2 读时丢掉）。
// clientSecret 写密文（secret-box.mjs；路由层加解密，这里只存取原样的字符串）。

import { writeTx } from '../db.mjs';
import { encodeProto, decodeProto, nowSec } from './codec.mjs';
import { AppError } from '../errors.mjs';

const decodeRow = (r) => (r ? { id: r.id, name: r.name, type: r.type, identifierFilter: r.identifier_filter ?? '', config: decodeProto('OAuth2Config', r.config) } : null);

export function createIdps(db) {
  const list = () => db.prepare('SELECT id, name, type, identifier_filter, config FROM idp ORDER BY id').all().map(decodeRow);
  const get = (id) => decodeRow(db.prepare('SELECT id, name, type, identifier_filter, config FROM idp WHERE id = ?').get(id));

  // config 可以是函数 (id) => config（新建时密钥的 aad 要用到新行的 id）：同一个事务里先插行再写 config。
  function insert({ name, identifierFilter = '', config }) {
    return writeTx(db, () => {
      const r = db.prepare(`INSERT INTO idp (name, type, identifier_filter, config) VALUES (?, 'OAUTH2', ?, '{}')`).run(name, identifierFilter);
      const id = Number(r.lastInsertRowid);
      const cfg = typeof config === 'function' ? config(id) : config;
      db.prepare('UPDATE idp SET config = ? WHERE id = ?').run(encodeProto('OAuth2Config', cfg), id);
      return id;
    });
  }

  function update(id, { name, identifierFilter, config }) {
    writeTx(db, () => {
      db.prepare('UPDATE idp SET name = ?, identifier_filter = ?, config = ? WHERE id = ?').run(name, identifierFilter, encodeProto('OAuth2Config', config), id);
    });
  }

  // 删提供方连同它的全部绑定。
  function remove(id) {
    return writeTx(db, () => {
      db.prepare('DELETE FROM nweb_idp_binding WHERE idp_id = ?').run(id);
      return db.prepare('DELETE FROM idp WHERE id = ?').run(id).changes > 0;
    });
  }

  // ---- 绑定 ----
  const BCOLS = 'b.idp_id, b.subject, b.user_id, b.created_at, b.created_by, b.last_login_at';
  const bview = (r) => ({ idpId: r.idp_id, subject: r.subject, userId: r.user_id, createdAt: r.created_at, createdBy: r.created_by ?? null, lastLoginAt: r.last_login_at ?? null });
  const bindingsFor = (idpId) => db.prepare(`SELECT ${BCOLS} FROM nweb_idp_binding b WHERE b.idp_id = ? ORDER BY b.user_id`).all(idpId).map(bview);
  const bindingsOfUser = (userId) => db.prepare(`SELECT ${BCOLS} FROM nweb_idp_binding b WHERE b.user_id = ? ORDER BY b.idp_id`).all(userId).map(bview);
  const findBySubject = (idpId, subject) => { const r = db.prepare(`SELECT ${BCOLS} FROM nweb_idp_binding b WHERE b.idp_id = ? AND b.subject = ?`).get(idpId, subject); return r ? bview(r) : null; };
  const countFor = (idpId) => db.prepare('SELECT count(*) AS n FROM nweb_idp_binding WHERE idp_id = ?').get(idpId).n;

  // 绑定一个主体标识到本地用户。replace：管理员覆盖这个用户在这个提供方上原来的绑定。冲突抛 409。
  function bind(idpId, subject, userId, createdBy, { replace = false } = {}) {
    writeTx(db, () => {
      const taken = db.prepare('SELECT user_id FROM nweb_idp_binding WHERE idp_id = ? AND subject = ?').get(idpId, subject);
      if (taken && taken.user_id !== userId) throw new AppError(409, 'sso_subject_taken', '这个身份提供方账号已经绑定了别的用户');
      if (taken) return;
      const mine = db.prepare('SELECT id FROM nweb_idp_binding WHERE idp_id = ? AND user_id = ?').get(idpId, userId);
      if (mine && !replace) throw new AppError(409, 'sso_already_bound', '这个用户在这个身份提供方上已经绑定了一个账号，请先解绑');
      if (mine) db.prepare('DELETE FROM nweb_idp_binding WHERE id = ?').run(mine.id);
      db.prepare('INSERT INTO nweb_idp_binding (idp_id, subject, user_id, created_at, created_by) VALUES (?, ?, ?, ?, ?)').run(idpId, subject, userId, nowSec(), createdBy);
    });
  }
  const unbind = (idpId, userId) => writeTx(db, () => db.prepare('DELETE FROM nweb_idp_binding WHERE idp_id = ? AND user_id = ?').run(idpId, userId).changes > 0);
  const touchLogin = (idpId, subject) => writeTx(db, () => db.prepare('UPDATE nweb_idp_binding SET last_login_at = ? WHERE idp_id = ? AND subject = ?').run(nowSec(), idpId, subject));

  // 能经这些提供方登录的、启用中的管理员人数。
  function adminsBoundTo(idpIds) {
    if (idpIds.length === 0) return 0;
    const marks = idpIds.map(() => '?').join(',');
    return db.prepare(`SELECT count(DISTINCT u.id) AS n FROM nweb_idp_binding b JOIN user u ON u.id = b.user_id
                       WHERE b.idp_id IN (${marks}) AND u.role IN ('ADMIN','HOST') AND u.row_status = 'NORMAL'`).get(...idpIds).n;
  }

  return { list, get, insert, update, remove, bindingsFor, bindingsOfUser, findBySubject, countFor, bind, unbind, touchLogin, adminsBoundTo };
}
