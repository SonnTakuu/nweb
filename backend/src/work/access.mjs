// 项目功能的「开关、谁能用、令牌」（docs/18 §3.6、docs/18b）。聊天模块（第二个 bot 的会话）和看板接口共用这一份判断。
//
// - 开关：config.work.pm（NWEB_PM_AGENT）没设 = 整体关闭。关闭时 PM 的会话、看板接口、看板事件、管理员接口一律当不存在（404）。
// - 谁能用：实例设置 chat.bots.pm.allow = 'admins' | [用户 id…]；库里没有值时用 NWEB_PM_ALLOW_USERS（默认空 = 没有任何人）。
//   不提供 'all'：项目会话背后是开发团队，只给 Owner（管理员也不自动有，要列进名单或选 admins）。
// - 令牌：两种用途分开——pm（PM 的适配器调 /api/agent/*）、connector（Mac 上的连接器推看板快照，只能碰 /api/work/connector/*）。
//   来源两处：环境变量（NWEB_PM_AGENT_TOKEN / NWEB_WORK_CONNECTOR_TOKEN）和管理员签发（库里只存 SHA-256 摘要，明文只在签发响应里出现一次）。
//   比对：每个候选都比一遍（恒定时间，不因为前面的对上了就提前返回）。令牌不进日志。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { DEFAULT_WORK_CONFIG } from './config.mjs';

export const PM_ALLOW_KEY = 'chat.bots.pm.allow';
export const TOKEN_KINDS = Object.freeze(['pm', 'connector']);
export const MINTED_PREFIX = Object.freeze({ pm: 'nwpm_', connector: 'nwcn_' });
const MAX_TOKENS_PER_KIND = 10;

const sha = (s) => createHash('sha256').update(String(s)).digest();
const bearer = (header) => {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1] : null;
};

export function createWorkAccess({ config, store, workStore, log = () => {} }) {
  const wcfg = () => config.work ?? DEFAULT_WORK_CONFIG;
  const enabled = () => Boolean(wcfg().pm);
  const pmBot = () => wcfg().pm?.agent ?? null;
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date().toISOString(), event, ...extra }));

  // ---- 谁能用 ----
  function allow() {
    const v = store.instanceSettings.get(PM_ALLOW_KEY)?.value;
    if (v === 'admins' || (Array.isArray(v) && v.every((x) => Number.isInteger(x) && x > 0))) return v;
    return [...(wcfg().pm?.allowDefault ?? [])];
  }
  function allowed(userId) {
    if (!enabled() || !Number.isInteger(userId)) return false;
    const u = store.users.getById(userId);
    if (!u || u.disabled) return false;
    const a = allow();
    return a === 'admins' ? u.role === 'admin' : a.includes(userId);
  }
  function setAllow(value, actorId = null) {
    const ok = value === 'admins' || (Array.isArray(value) && value.length <= 1000 && value.every((x) => Number.isInteger(x) && x > 0));
    if (!ok) throw new AppError(400, 'bad_setting', 'allow 只能是 admins 或用户 id 列表（项目会话不开放给所有人）');
    store.instanceSettings.set(PM_ALLOW_KEY, Array.isArray(value) ? [...new Set(value)] : value, actorId);
    logLine('work_pm_allow_changed', { actorId, mode: Array.isArray(value) ? 'list' : value, count: Array.isArray(value) ? new Set(value).size : null });
    return { allow: allow() };
  }
  // 现在有使用权限的启用用户（发看板事件用）。
  function allowedUserIds() {
    if (!enabled()) return [];
    const a = allow();
    const ids = a === 'admins'
      ? store.users.list().filter((u) => u.role === 'admin' && !u.disabled).map((u) => u.id)
      : a;
    return ids.filter((id) => allowed(id));
  }

  // ---- 令牌 ----
  const envTokens = (kind) => (kind === 'pm' ? wcfg().pm?.tokens ?? [] : wcfg().connectorTokens ?? []);
  const anyTokens = (kind) => enabled() && (envTokens(kind).length > 0 || workStore.activeTokenDigests(kind).length > 0);

  // header = Authorization 头。→ { ok, source: 'env'|'minted'|null }。每个候选都比一遍。
  function matchToken(kind, header) {
    if (!enabled()) return { ok: false, source: null };
    const got = bearer(header);
    if (!got) return { ok: false, source: null };
    const g = sha(got);
    let hit = null;
    for (const t of envTokens(kind)) { if (timingSafeEqual(g, sha(t)) && hit === null) hit = { source: 'env', id: null }; }
    for (const row of workStore.activeTokenDigests(kind)) {
      const d = Buffer.from(row.digest, 'hex');
      if (d.length === g.length && timingSafeEqual(g, d) && hit === null) hit = { source: 'minted', id: row.id };
    }
    if (!hit) return { ok: false, source: null };
    if (hit.id !== null) workStore.touchToken(hit.id);
    return { ok: true, source: hit.source };
  }

  // 管理员签发：明文只在这里返回一次。label：给人看的备注（例：「Mac 连接器」），1–40 个字。
  function mint(kind, label, actorId) {
    if (!enabled()) throw new AppError(404, 'not_found', '没有这个接口');
    if (!TOKEN_KINDS.includes(kind)) throw new AppError(400, 'bad_request', 'kind 只能是 pm 或 connector');
    const l = typeof label === 'string' ? label.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!l || [...l].length > 40) throw new AppError(400, 'bad_request', '请写一个 1–40 个字的备注（例：Mac 连接器）');
    if (workStore.activeTokenDigests(kind).length >= MAX_TOKENS_PER_KIND) throw new AppError(409, 'too_many_tokens', `同一种令牌最多同时有 ${MAX_TOKENS_PER_KIND} 个，请先作废不用的`);
    const token = `${MINTED_PREFIX[kind]}${randomBytes(32).toString('base64url')}`;
    const id = workStore.insertToken({ kind, digest: sha(token).toString('hex'), label: l, createdBy: actorId });
    logLine('work_token_minted', { id, kind, actorId }); // 审计：不含令牌
    return { id, kind, label: l, token };
  }
  const listTokens = () => workStore.listTokens().map((r) => ({
    id: r.id, kind: r.kind, label: r.label, createdAt: new Date(r.created_ms).toISOString(), createdBy: r.created_by,
    lastUsedAt: r.last_used_ms ? new Date(r.last_used_ms).toISOString() : null, revokedAt: r.revoked_ms ? new Date(r.revoked_ms).toISOString() : null,
  }));
  function revoke(id, actorId) {
    if (!Number.isInteger(id) || id <= 0 || !workStore.revokeToken(id)) throw new AppError(404, 'not_found', '没有这个令牌，或者已经作废了');
    logLine('work_token_revoked', { id, actorId });
    return { ok: true };
  }
  const envTokenCount = () => ({ pm: envTokens('pm').length, connector: envTokens('connector').length });

  return { enabled, pmBot, allow, allowed, setAllow, allowedUserIds, anyTokens, matchToken, mint, listTokens, revoke, envTokenCount };
}
