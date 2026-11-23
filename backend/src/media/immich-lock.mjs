// Immich locked-folder service (v3.4.1).
//
// The ordinary photo service deliberately treats visibility=locked as not
// found.  This module is the only NWeb path that can read a locked asset.  It
// adds a second, NWeb-session grant on top of Immich's native auth/session
// endpoints; the grant is keyed by the NWeb session hash, never by user id
// alone.  It is process memory only, so a restart closes every local grant.

import { MediaError } from './service.mjs';
import { SourceError } from './source.mjs';
import { isBucketKey } from './immich.mjs';

export const LOCK_TTL_MS = 15 * 60 * 1000;
export const LOCK_RENEW_BEFORE_MS = 5 * 60 * 1000;
export const LOCK_MAX_ASSETS = 500;
const PIN = /^\d{6}$/;

const errors = {
  sessionRequired: () => new MediaError(403, 'locked_session_required', '请在当前登录会话里解锁上锁文件夹'),
  notUnlocked: () => new MediaError(403, 'locked_session_required', '上锁文件夹已锁定，请先解锁'),
  pinRequired: () => new MediaError(409, 'locked_pin_required', '请先设置上锁文件夹 PIN'),
  pinExists: () => new MediaError(409, 'locked_pin_exists', '上锁文件夹 PIN 已设置，请改 PIN'),
  pinInvalid: () => new MediaError(400, 'locked_pin_invalid', 'PIN 不对或格式不正确'),
  badRequest: () => new MediaError(400, 'bad_request', '上锁文件夹参数不正确'),
  notFound: () => new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它'),
  notOwner: () => new MediaError(403, 'not_owner', '这张不是你的照片，不能这样做'),
};

const isSessionHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
const isAssetId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const ownObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertPin(pinCode) {
  if (typeof pinCode !== 'string' || !PIN.test(pinCode)) throw errors.pinInvalid();
  return pinCode;
}

function assertCredential(body, { newPin = false } = {}) {
  if (!ownObject(body)) throw errors.badRequest();
  const pinCode = body.pinCode;
  const password = body.password;
  if (pinCode !== undefined) assertPin(pinCode);
  if (password !== undefined && (typeof password !== 'string' || !password || password.length > 1024)) throw errors.badRequest();
  if (newPin) assertPin(body.newPinCode);
  if (pinCode === undefined && password === undefined) throw errors.pinInvalid();
  const unknown = Object.keys(body).find((key) => !['pinCode', 'password', 'newPinCode'].includes(key));
  if (unknown) throw errors.badRequest();
  return body;
}

export function createImmichLockService({ immich, store, now = () => Date.now() }) {
  if (!immich || typeof immich.viewer !== 'function' || typeof immich.call !== 'function') throw new TypeError('immich service required');
  const grants = new Map();

  function grantKey(userId, sessionHash) {
    if (!Number.isSafeInteger(userId) || userId < 1 || !isSessionHash(sessionHash)) throw errors.sessionRequired();
    return `${userId}:${sessionHash}`;
  }

  function prune() {
    const t = now();
    for (const [key, grant] of grants) {
      if (grant.sessionExpiresAt <= t) {
        grants.delete(key);
        void closeGrant(grant);
      }
    }
  }

  function sessionGrant(userId, sessionHash) {
    const key = grantKey(userId, sessionHash);
    prune();
    const grant = grants.get(key);
    if (!grant || grant.sessionExpiresAt <= now()) {
      grants.delete(key);
      throw errors.notUnlocked();
    }
    return grant;
  }

  function clearGrant(userId, sessionHash) {
    grants.delete(grantKey(userId, sessionHash));
  }

  function clearUserGrants(userId) {
    const prefix = `${userId}:`;
    for (const key of grants.keys()) if (key.startsWith(prefix)) grants.delete(key);
  }

  async function closeGrant(grant) {
    if (!grant?.bearer || !grant.src) return;
    await grant.src.lockSession({ bearer: grant.bearer }).catch(() => {});
    await grant.src.logout(grant.bearer).catch(() => {});
  }

  async function revokeUserGrants(userId, v) {
    const prefix = `${userId}:`;
    const active = [...grants.entries()].filter(([key]) => key.startsWith(prefix));
    clearUserGrants(userId);
    for (const [, grant] of active) await closeGrant({ ...grant, src: grant.src ?? v.src });
  }

  async function viewer(userId) {
    return immich.viewer(userId);
  }

  async function upstream(v, fn, options = {}) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'bad_request' && options.badCode) {
        throw new MediaError(400, options.badCode, options.badMessage ?? '上锁文件夹操作失败');
      }
      if (options.bearer && err instanceof SourceError && err.kind === 'unauthorized') {
        throw new MediaError(403, 'locked_reauth_required', '照片服务会话已失效，请重新验证 Immich 密码');
      }
      return immich.call(() => { throw err; }, {
        viewer: v,
        requiredPermissions: options.permission ? [options.permission] : [],
      });
    }
  }

  // Immich 3.4.1 requires `all` for GET /auth/status when the caller is an
  // API key.  A member binding deliberately has a scoped key, so this method
  // is only ever called with the short-lived bearer session created after the
  // member verifies their Immich password.
  async function sessionStatus(v, bearer) {
    return upstream(v, () => v.src.authStatus({ bearer }), { bearer: true });
  }

  async function loginGrant(v, userId, sessionHash, password) {
    if (typeof password !== 'string' || !password || password.length > 1024) throw new MediaError(409, 'locked_reauth_required', '首次解锁需要验证 Immich 密码');
    const binding = immich.binding?.summary?.(userId);
    const email = binding?.email;
    if (typeof email !== 'string' || !email) throw new MediaError(403, 'immich_not_bound', '请先绑定 Immich 账号');
    let session;
    try {
      session = await v.src.login(email, password);
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'bad_credentials') throw new MediaError(400, 'locked_reauth_failed', 'Immich 密码不对');
      throw err;
    }
    if (!session?.accessToken || session.userId !== v.me) {
      if (session?.accessToken) await v.src.logout(session.accessToken).catch(() => {});
      throw new MediaError(409, 'account_changed', 'Immich 账号已变化，请重新绑定');
    }
    let remote;
    try {
      remote = await sessionStatus(v, session.accessToken);
    } catch (err) {
      await v.src.logout(session.accessToken).catch(() => {});
      throw err;
    }
    const expires = Date.parse(remote.expiresAt);
    return {
      bearer: session.accessToken,
      src: v.src,
      immichUserId: v.me,
      serverId: v.serverId,
      sessionExpiresAt: Number.isFinite(expires) && expires > now() ? expires : now() + LOCK_TTL_MS,
      pinExpiresAt: 0,
      pinConfigured: remote.pinCode === true,
    };
  }

  async function grantFor(v, userId, sessionHash) {
    const grant = sessionGrant(userId, sessionHash);
    if (grant.immichUserId !== v.me || grant.serverId !== v.serverId || !grant.bearer) {
      grants.delete(grantKey(userId, sessionHash));
      void closeGrant(grant);
      throw errors.notUnlocked();
    }
    let remote;
    try {
      remote = await sessionStatus(v, grant.bearer);
    } catch (err) {
      if (err instanceof MediaError && err.code === 'locked_reauth_required') {
        grants.delete(grantKey(userId, sessionHash));
        await closeGrant(grant);
      }
      throw err;
    }
    const sessionExpires = Date.parse(remote.expiresAt);
    if (Number.isFinite(sessionExpires) && sessionExpires > now()) grant.sessionExpiresAt = sessionExpires;
    if (remote.isElevated !== true) {
      grant.pinExpiresAt = 0;
      throw errors.notUnlocked();
    }
    const pinExpires = Date.parse(remote.pinExpiresAt);
    if (Number.isFinite(pinExpires)) grant.pinExpiresAt = pinExpires;
    if (grant.pinExpiresAt <= now()) throw errors.notUnlocked();
    // Immich's validateSession renews its native pin expiry when within five
    // minutes. The local mirror never invents an expiry beyond that upstream
    // response, so a stale/unelevated response cannot create a grace window.
    return grant;
  }

  async function status(userId, sessionHash) {
    const v = await viewer(userId);
    prune();
    const grant = grants.get(grantKey(userId, sessionHash));
    let remote;
    let active = grant && grant.sessionExpiresAt > now() && grant.immichUserId === v.me && grant.serverId === v.serverId && !!grant.bearer;
    if (grant && !active) {
      grants.delete(grantKey(userId, sessionHash));
      await closeGrant(grant);
    }
    if (active) {
      try {
        remote = await sessionStatus(v, grant.bearer);
      } catch (err) {
        if (err instanceof MediaError && err.code === 'locked_reauth_required') {
          grants.delete(grantKey(userId, sessionHash));
          await closeGrant(grant);
          active = false;
        } else throw err;
      }
    }
    // Without a bearer session the scoped member key cannot answer
    // /auth/status. Do not probe it: the UI must ask for the Immich password
    // first, and only then can it learn whether a PIN exists.
    if (!remote) {
      return {
        pinConfigured: null,
        needsPassword: true,
        unlocked: false,
        expiresAt: null,
        faceId: false,
      };
    }
    if (active && remote.pinExpiresAt) {
      const remoteExpiry = Date.parse(remote.pinExpiresAt);
      if (Number.isFinite(remoteExpiry)) grant.pinExpiresAt = remoteExpiry;
    }
    if (active && remote.isElevated !== true) grant.pinExpiresAt = 0;
    const unlocked = !!active && remote.isElevated === true && grant.pinExpiresAt > now();
    return {
      pinConfigured: remote.pinCode === true,
      needsPassword: false,
      unlocked,
      expiresAt: unlocked ? new Date(grant.pinExpiresAt).toISOString() : null,
      // Face ID is exposed only by a dedicated native security bridge.  The
      // current bridge has no such operation, so the web UI must use PIN.
      faceId: false,
    };
  }

  async function setupPin(userId, sessionHash, pinCode, password) {
    assertPin(pinCode);
    const v = await viewer(userId);
    let grant = null;
    try {
      grant = sessionGrant(userId, sessionHash);
      if (grant.immichUserId !== v.me || grant.serverId !== v.serverId || !grant.bearer) {
        grants.delete(grantKey(userId, sessionHash));
        await closeGrant(grant);
        grant = null;
      }
    } catch (err) {
      if (!(err instanceof MediaError) || err.code !== 'locked_session_required') throw err;
    }
    let fresh = false;
    if (!grant && password !== undefined) {
      grant = await loginGrant(v, userId, sessionHash, password);
      fresh = true;
      grants.set(grantKey(userId, sessionHash), grant);
    }
    let remote = null;
    if (grant) {
      try {
        remote = await sessionStatus(v, grant.bearer);
      } catch (err) {
        if (fresh) await closeGrant(grant);
        throw err;
      }
      if (remote.pinCode) {
        if (fresh) {
          grants.delete(grantKey(userId, sessionHash));
          await closeGrant(grant);
        }
        throw errors.pinExists();
      }
    }
    const auth = grant ? { bearer: grant.bearer } : v.cred;
    try {
      await upstream(v, () => v.src.setupPinCode(auth, pinCode), {
        bearer: !!grant,
        badCode: 'locked_pin_invalid',
        badMessage: 'PIN 设置失败，请检查 PIN',
      });
    } catch (err) {
      if (fresh) {
        grants.delete(grantKey(userId, sessionHash));
        await closeGrant(grant);
      }
      throw err;
    }
    await revokeUserGrants(userId, v);
    return { pinConfigured: true, unlocked: false, expiresAt: null, faceId: false };
  }

  async function changePin(userId, sessionHash, body) {
    const input = assertCredential(body, { newPin: true });
    const v = await viewer(userId);
    await upstream(v, () => v.src.changePinCode(v.cred, {
      newPinCode: input.newPinCode,
      ...(input.pinCode !== undefined ? { pinCode: input.pinCode } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
    }), { badCode: 'locked_pin_invalid', badMessage: '旧 PIN 或密码不对，PIN 没有修改' });
    await revokeUserGrants(userId, v);
    return { pinConfigured: true, unlocked: false, expiresAt: null, faceId: false };
  }

  async function resetPin(userId, sessionHash, body) {
    const input = assertCredential(body);
    const v = await viewer(userId);
    await upstream(v, () => v.src.resetPinCode(v.cred, {
      ...(input.pinCode !== undefined ? { pinCode: input.pinCode } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
    }), { badCode: 'locked_pin_invalid', badMessage: '旧 PIN 或密码不对，PIN 没有重置' });
    await revokeUserGrants(userId, v);
    return { pinConfigured: false, unlocked: false, expiresAt: null, faceId: false };
  }

  async function unlock(userId, sessionHash, body) {
    if (!ownObject(body) || Object.keys(body).some((key) => !['pinCode', 'password'].includes(key))) throw errors.badRequest();
    const input = body;
    const hasPin = input.pinCode !== undefined;
    if (hasPin) assertPin(input.pinCode);
    if (input.password !== undefined && (typeof input.password !== 'string' || !input.password || input.password.length > 1024)) throw errors.badRequest();
    if (!hasPin && input.password === undefined) throw errors.pinInvalid();
    const v = await viewer(userId);
    let grant;
    let fresh = false;
    try {
      grant = sessionGrant(userId, sessionHash);
      if (grant.immichUserId !== v.me || grant.serverId !== v.serverId || !grant.bearer) {
        grants.delete(grantKey(userId, sessionHash));
        await closeGrant(grant);
        throw errors.notUnlocked();
      }
    } catch (err) {
      if (!(err instanceof MediaError) || err.code !== 'locked_session_required') throw err;
      grant = await loginGrant(v, userId, sessionHash, input.password);
      fresh = true;
    }
    let remote;
    try {
      remote = await sessionStatus(v, grant.bearer);
    } catch (err) {
      if (fresh) await closeGrant(grant);
      throw err;
    }
    if (!hasPin) {
      // Password-only verification is the first step for a fresh browser
      // session. It returns the real PIN state without requiring the user to
      // invent a PIN value, and keeps the verified bearer for the next form.
      grants.set(grantKey(userId, sessionHash), grant);
      return { pinConfigured: remote.pinCode === true, needsPassword: false, unlocked: false, expiresAt: null, faceId: false };
    }
    if (remote.pinCode !== true) {
      // Keep the verified bearer session for the immediate setup request. The
      // browser can now switch from the unknown status to the setup form
      // without asking for the password a second time.
      grants.set(grantKey(userId, sessionHash), grant);
      throw errors.pinRequired();
    }
    const unlockUpstream = () => upstream(v, () => grant.src.unlockSession({ bearer: grant.bearer }, { pinCode: input.pinCode }), {
      bearer: true,
      badCode: 'locked_pin_invalid',
      badMessage: 'PIN 不对',
    });
    try {
      await unlockUpstream();
    } catch (err) {
      if (!fresh && err instanceof MediaError && err.code === 'locked_reauth_required' && input.password) {
        grants.delete(grantKey(userId, sessionHash));
        await closeGrant(grant);
        grant = await loginGrant(v, userId, sessionHash, input.password);
        fresh = true;
        try { await unlockUpstream(); } catch (retryError) { await closeGrant(grant); throw retryError; }
      } else {
        if (fresh) await closeGrant(grant);
        throw err;
      }
    }
    grant.pinExpiresAt = now() + LOCK_TTL_MS;
    grant.pinConfigured = true;
    grants.set(grantKey(userId, sessionHash), grant);
    return { pinConfigured: true, unlocked: true, expiresAt: new Date(grant.pinExpiresAt).toISOString(), faceId: false };
  }

  async function lock(userId, sessionHash) {
    const v = await viewer(userId);
    const grant = grants.get(grantKey(userId, sessionHash));
    try {
      if (grant?.bearer) {
        const source = grant.src ?? v.src;
        await upstream(v, () => source.lockSession({ bearer: grant.bearer }), { bearer: true });
      }
    } finally {
      if (grant) grant.pinExpiresAt = 0;
    }
    return { pinConfigured: null, unlocked: false, expiresAt: null, faceId: false };
  }

  function lockedUrls(id) {
    const base = `/api/photos/locked/item/${encodeURIComponent(id)}/image`;
    return {
      thumb: `${base}?size=thumb`,
      preview: `${base}?size=preview`,
      full: `${base}?size=full`,
      original: `${base}?size=original`,
    };
  }

  function gridItem(row, v) {
    const ratio = Number.isFinite(row.ratio) && row.ratio > 0 ? row.ratio : 1;
    const urls = lockedUrls(row.id);
    return {
      id: row.id,
      kind: row.kind === 'video' ? 'video' : 'photo',
      ratio,
      w: row.w ?? Math.max(1, Math.round(ratio * 1000)),
      h: row.h ?? 1000,
      takenAt: row.takenAt ?? null,
      tzOffsetHours: row.tzOffsetHours ?? 0,
      thumb: urls.thumb,
      preview: urls.preview,
      full: urls.full,
      original: urls.original,
      thumbhash: row.thumbhash ?? null,
      read: false,
      fav: row.fav === true,
      live: !!row.livePhotoVideoId,
      stack: null,
      mine: row.ownerId === v.me,
      locked: true,
      visibility: 'locked',
      city: row.city ?? null,
      ...(typeof row.lat === 'number' && typeof row.lng === 'number' ? { lat: row.lat, lng: row.lng } : {}),
      ...(row.kind === 'video' ? { duration: row.durationSec ?? null } : {}),
    };
  }

  async function requireUnlocked(userId, sessionHash) {
    const v = await viewer(userId);
    const grant = await grantFor(v, userId, sessionHash);
    return { v, auth: { bearer: grant.bearer } };
  }

  async function buckets(userId, sessionHash) {
    const { v, auth } = await requireUnlocked(userId, sessionHash);
    const rows = await upstream(v, () => v.src.lockedBuckets(auth), { bearer: true });
    const items = (Array.isArray(rows) ? rows : []).filter((row) => row && row.count > 0);
    return { buckets: items, total: items.reduce((sum, row) => sum + row.count, 0) };
  }

  async function bucket(userId, sessionHash, key) {
    if (!isBucketKey(key)) throw errors.badRequest();
    const { v, auth } = await requireUnlocked(userId, sessionHash);
    const rows = await upstream(v, () => v.src.lockedBucket(auth, key), { bearer: true });
    const own = (Array.isArray(rows) ? rows : []).filter((row) => row?.ownerId === v.me && row.visibility === 'locked' && !row.trashed && ['photo', 'video'].includes(row.kind));
    return { key, items: own.map((row) => gridItem(row, v)) };
  }

  async function lockedItem(userId, sessionHash, id) {
    if (!isAssetId(id)) throw errors.notFound();
    const { v, auth } = await requireUnlocked(userId, sessionHash);
    const item = await upstream(v, () => v.src.lockedAsset(auth, id), { bearer: true });
    if (!item || item.ownerId !== v.me || item.visibility !== 'locked' || item.trashed || !['photo', 'video'].includes(item.kind)) throw errors.notFound();
    return { item, v, auth };
  }

  function detailShape(item) {
    const urls = lockedUrls(item.id);
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      fileName: item.fileName || item.name,
      path: null,
      w: item.w,
      h: item.h,
      takenAt: item.takenAt,
      createdAt: item.createdAt,
      camera: item.camera,
      read: false,
      fav: item.user?.fav === true,
      thumb: urls.thumb,
      preview: urls.preview,
      full: urls.full,
      original: urls.original,
      mime: item.mime,
      size: item.size,
      description: item.description || '',
      place: item.place,
      tz: item.tz,
      owner: null,
      albums: [],
      locked: true,
      visibility: 'locked',
      can: { fav: false, edit: false, album: false, share: false, delete: false, archive: false, read: false },
      ...(item.kind === 'video' ? {
        video: {
          durationSec: item.durationSec,
          w: item.w,
          h: item.h,
          playback: {
            auto: `/api/photos/locked/item/${encodeURIComponent(item.id)}/stream`,
            direct: `/api/photos/locked/item/${encodeURIComponent(item.id)}/stream`,
            hls: null,
            directPlayable: true,
          },
        },
      } : {}),
    };
  }

  async function detail(userId, sessionHash, id) {
    const { item } = await lockedItem(userId, sessionHash, id);
    return detailShape(item);
  }

  async function image(userId, sessionHash, id, size, req) {
    const { item, v, auth } = await lockedItem(userId, sessionHash, id);
    if (!['thumb', 'preview', 'full', 'original'].includes(size)) throw errors.badRequest();
    if (size === 'original') return upstream(v, () => v.src.lockedOriginal(auth, id, req), { bearer: true });
    return upstream(v, () => v.src.lockedImage(auth, id, { thumb: 'thumbnail', preview: 'preview', full: 'fullsize' }[size], req), { bearer: true });
  }

  async function stream(userId, sessionHash, id, req) {
    const { item, v, auth } = await lockedItem(userId, sessionHash, id);
    if (item.kind !== 'video') throw errors.notFound();
    return upstream(v, () => v.src.lockedVideo(auth, id, req), { bearer: true });
  }

  async function move(userId, sessionHash, ids, locked) {
    if (!Array.isArray(ids) || !ids.length || ids.length > LOCK_MAX_ASSETS || ids.some((id) => !isAssetId(id))) throw errors.badRequest();
    const unique = [...new Set(ids)];
    const v = await viewer(userId);
    if (locked !== true && locked !== false) throw errors.badRequest();
    const grant = await grantFor(v, userId, sessionHash);
    const auth = { bearer: grant.bearer };
    if (locked) {
      const remote = await sessionStatus(v, grant.bearer);
      if (!remote.pinCode) throw errors.pinRequired();
    }
    const writable = [];
    const skipped = [];
    for (const id of unique) {
      const item = await upstream(v, () => v.src.lockedAsset(auth, id), { bearer: !locked });
      if (!item || item.trashed || item.ownerId !== v.me || !['photo', 'video'].includes(item.kind)) {
        skipped.push({ id, reason: item && item.ownerId !== v.me ? 'not_owner' : 'not_found' });
        continue;
      }
      if (locked ? item.visibility === 'locked' : item.visibility !== 'locked') {
        skipped.push({ id, reason: locked ? 'already_locked' : 'not_locked' });
        continue;
      }
      writable.push(id);
    }
    if (locked && writable.length && store) {
      const posts = store.photoProtect.referencedBy('immich', v.serverId, writable);
      const refs = store.mediaRefs.referencedAmong('immich', v.serverId, writable);
      if (writable.some(id => posts.has(id) || refs.has(id))) {
        throw new MediaError(409, 'used_in_post', '请先移除动态对这张照片的引用');
      }
    }
    if (writable.length) {
      await upstream(v, () => v.src.updateLockedAssets(auth, writable, locked), { bearer: !locked });
      // Invalidate ordinary timeline/detail/index/sets caches immediately.
      // The ordinary service continues to reject locked assets on every read.
      immich.clearCaches?.();
    }
    return { updated: writable, skipped };
  }

  return {
    status,
    setupPin,
    changePin,
    resetPin,
    unlock,
    lock,
    buckets,
    bucket,
    detail,
    image,
    stream,
    move,
    clearSession: clearGrant,
    _grants: grants,
  };
}



