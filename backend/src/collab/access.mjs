import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.mjs';

const digest = (s) => createHash('sha256').update(s).digest();
export function createCollabAccess({ config, store, workAccess }) {
  const cfg = () => config.collab ?? {};
  // workAccess validates the user, disabled status and the PM allow list.
  const enabled = () =>
    Boolean(
      cfg().enabled && Number.isInteger(cfg().ownerId) &&
        workAccess.allowed(cfg().ownerId),
    );
  const allowed = (id) => enabled() && id === cfg().ownerId;
  function matchToken(header) {
    if (!enabled()) return { ok: false, source: null };
    const token = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '')?.[1];
    if (!token) return { ok: false, source: null };
    const got = digest(token);
    let hit = null;
    for (const value of cfg().tokens ?? []) {
      if (timingSafeEqual(got, digest(value)) && !hit) {
        hit = { source: 'env', id: null, label: null };
      }
    }
    for (const row of store.activeTokenDigests()) {
      const candidate = Buffer.from(row.digest, 'hex');
      if (
        candidate.length === got.length && timingSafeEqual(got, candidate) &&
        !hit
      ) hit = { source: 'minted', id: row.id, label: row.label };
    }
    if (!hit) return { ok: false, source: null };
    if (hit.id !== null) store.touchToken(hit.id);
    return { ok: true, ...hit };
  }
  function mint(label, actorId) {
    if (!enabled()) throw new AppError(404, 'not_found', '没有这个接口');
    const clean = typeof label === 'string'
      ? label.replace(/[\u0000-\u001f\u007f]/g, '').trim()
      : '';
    if (!clean || [...clean].length > 40) {
      throw new AppError(400, 'bad_request', '备注须为 1–40 字');
    }
    return store.tx(() => {
      if (store.activeTokenDigests().length >= 10) {
        throw new AppError(409, 'too_many_tokens', '最多十个令牌');
      }
      const token = `nwcp_${randomBytes(32).toString('base64url')}`;
      const id = store.insertToken({
        digest: digest(token).toString('hex'),
        label: clean,
        createdBy: actorId,
      });
      return { id, label: clean, token };
    });
  }
  const iso = (n) => n == null ? null : new Date(n).toISOString();
  const listTokens = () =>
    store.listTokens().map((r) => ({
      id: r.id,
      label: r.label,
      createdAt: iso(r.created_ms),
      createdBy: r.created_by,
      lastUsedAt: iso(r.last_used_ms),
      revokedAt: iso(r.revoked_ms),
    }));
  function revoke(id) {
    if (!Number.isSafeInteger(id) || id <= 0 || !store.revokeToken(id)) {
      throw new AppError(404, 'not_found', '没有这个令牌');
    }
    return { ok: true };
  }
  return { enabled, allowed, matchToken, mint, listTokens, revoke };
}
