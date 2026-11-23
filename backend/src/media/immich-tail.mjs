// Immich 长尾（线 2）：实时刷新、相册通知、Immich 登录设备、管理员页、同步状态与日志。
//
// 实时刷新为什么不是 socket：Immich 3.4.1 的 /api/socket.io 用 API Key 握手时要求 Key 带 `all` 权限
// （services/auth.service.js authenticate：metadata.permission 缺省 = Permission.All；实测 "Missing required permission: all"）。
// NWEB 给成员建的 Key 是分项权限、不带 all，也不保存 Immich 密码，所以不能连 socket。改为后端轻量轮询：
//   - 只对「此刻有网页连着 SSE 的成员」每 PHOTOS_MS 问一次时间线分月数量（GET /timeline/buckets，一个很小的响应）；
//     数量变了 = 别处上传 / 删除 / 回收 / 恢复了 → 清后端缓存 → 经聊天那条 SSE 发 photos.changed，网页重取。
//   - 相册通知对所有已绑定成员每 ALBUMS_MS 问一次共享相册（GET /albums?shared=true），和上次快照比：
//     新出现且不是我建的 = 邀请；相册里不是我的照片变多了 = 有新照片。快照存在实例设置里（nweb_instance_setting）。
// 前端 SSE 断线自己重连，且前台重取（visibilitychange / 下拉）一直保留，所以这里挂了也只是回到原来的行为。
//
// 只读 Immich（除管理员页里明确的队列暂停 / 继续 / 重跑、外部库扫描、撤销会话）。Key 和密码不进日志、不进返回值。

import { createHash } from 'node:crypto';
import { MediaError } from './service.mjs';
import { SourceError } from './source.mjs';
import { appUrl } from '../app-url.mjs';

export const PHOTOS_MS = 5_000;
export const ALBUMS_MS = 60_000;
const RING_MAX = 60;
const isId = (v) => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v);
const SNAP_KEY = (userId) => `immich.albums.${userId}`;

export const ADMIN_PERMS = Object.freeze({
  queues: ['queue.read'], queueUpdate: ['queue.update'], jobStart: ['job.create'],
  users: ['adminUser.read'], libraries: ['library.read'], libraryScan: ['library.update'],
});

export function createImmichTail({ im, store, hub, push, settings, config, log = () => {}, now = Date.now, setTimer = setInterval, clearTimer = clearInterval, photosMs = PHOTOS_MS, albumsMs = ALBUMS_MS }) {
  const state = new Map(); // userId → { sig, lastCheckAt, lastChangeAt, lastError, ring: [] , albumsAt, albumsError}
  const st = (userId) => { let s = state.get(userId); if (!s) { s = { sig: null, lastCheckAt: 0, lastChangeAt: 0, lastError: null, albumsAt: 0, albumsError: null, ring: [] }; state.set(userId, s); } return s; };
  const note = (userId, kind, extra = {}) => { const s = st(userId); s.ring.unshift({ at: now(), kind, ...extra }); if (s.ring.length > RING_MAX) s.ring.length = RING_MAX; };
  let timers = [];
  let busyP = false; let busyA = false;

  // ---------- 时间线变化 → SSE ----------
  async function checkTimeline(userId) {
    const s = st(userId);
    const v = im.viewer(userId); // 没绑定 / Key 失效：抛，外面吞掉
    let list;
    try {
      list = await v.src.timelineBuckets(v.cred, { withPartners: true });
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      s.lastCheckAt = now(); s.lastError = err.kind;
      if (err.kind === 'unauthorized') im.binding.markInvalid(userId);
      note(userId, 'error', { code: `timeline_${err.kind}` });
      return false;
    }
    s.lastCheckAt = now(); s.lastError = null;
    const sig = createHash('sha1').update(JSON.stringify(list)).digest('hex');
    const changed = s.sig !== null && s.sig !== sig;
    s.sig = sig;
    if (changed) {
      s.lastChangeAt = now();
      note(userId, 'timeline');
      im.clearCaches();
      hub.publish([userId], 'photos.changed', { reason: 'timeline' }, { durable: false });
    }
    return changed;
  }

  async function tickPhotos() {
    if (busyP) return;
    busyP = true;
    try {
      for (const userId of hub.connectedUsers()) {
        try { await checkTimeline(userId); } catch { /* 没绑定 Immich 的成员：略过 */ }
      }
    } finally { busyP = false; }
  }

  // ---------- 共享相册通知 ----------
  const snapOf = (userId) => store.instanceSettings.get(SNAP_KEY(userId))?.value ?? null;
  const saveSnap = (userId, snap) => store.instanceSettings.set(SNAP_KEY(userId), snap, null);

  // 相册里不是我的照片数。Immich 3.4.1 的相册详情不带资产列表，共享相册带 contributorCounts（每人贡献几张）；
  // 老替身 / 小版本若还带资产列表就按列表数。拿不到 → null（本轮不判断「新照片」）。
  async function othersIn(v, id) {
    try {
      const a = await v.src.getAlbum(v.cred, id);
      if (Array.isArray(a?.contributorCounts)) return a.contributorCounts.filter((x) => x?.userId !== v.me).reduce((n, x) => n + (Number.isFinite(x?.assetCount) ? x.assetCount : 0), 0);
      if (Array.isArray(a?.assets) && a.assets.length) return a.assets.filter((x) => x?.ownerId && x.ownerId !== v.me).length;
      return Array.isArray(a?.albumUsers) && a.albumUsers.length > 1 && !(a.assetCount > 0) ? 0 : null; // 共享的空相册：别人贡献 0 张
    } catch { return null; }
  }

  // 3.4.1 的相册没有 ownerId，主人是 albumUsers 里 role=owner 的那位（替身 / 老版本给 ownerId）。
  const ownerOf = (a) => a.ownerId ?? a.albumUsers?.find((u) => u?.role === 'owner')?.user?.id ?? null;

  function notice(userId, kind, album, count = 0) {
    const key = kind === 'album_invite' ? 'photos.album.invite' : 'photos.album.new';
    const meta = settingsOn(userId, key);
    note(userId, kind, { album: album.albumName, count, delivered: meta });
    if (!meta) return;
    const name = String(album.albumName ?? '').slice(0, 80);
    store.inbox.insertSystem({ receiverId: userId, kind, ref: count ? `${album.id}#${count}` : album.id, title: name });
    push?.notify(userId, key, {
      url: appUrl(config.slugs, 'photos'),
      tag: `album:${album.id}`, senderName: album.owner?.name ?? '', text: name,
    }).catch(() => {});
  }
  const settingsOn = (userId, key) => settings?.getAll?.(userId)?.[`push.${key}`] !== false;

  async function checkAlbums(userId) {
    const s = st(userId);
    const v = im.viewer(userId);
    let list;
    try {
      list = await v.src.listAlbums(v.cred, { shared: true });
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      s.albumsAt = now(); s.albumsError = err.kind;
      if (err.kind === 'unauthorized') im.binding.markInvalid(userId);
      note(userId, 'error', { code: `albums_${err.kind}` });
      return;
    }
    s.albumsAt = now(); s.albumsError = null;
    if (!Array.isArray(list)) return;
    list = list.filter((a) => isId(a?.id));
    const snap = snapOf(userId);
    const seed = !snap || snap.me !== v.me;
    const prev = seed ? {} : snap.albums;
    const next = {};
    let changed = false;
    for (const a of list) {
      const n = Number.isFinite(a.assetCount) ? a.assetCount : 0;
      const old = prev[a.id];
      const mine = ownerOf(a) === v.me;
      if (old && old.n === n) { next[a.id] = old; continue; }
      const o = await othersIn(v, a.id);
      next[a.id] = { n, o };
      if (seed) continue;
      if (!old) { if (!mine) { notice(userId, 'album_invite', a); changed = true; } continue; }
      const before = old.o ?? (old.n === 0 ? 0 : null);
      if (o !== null && before !== null && o > before) { notice(userId, 'album_photos', a, o - old.o); changed = true; }
      else changed = true; // 自己改的也让相册页刷新
    }
    if (!seed) for (const id of Object.keys(prev)) if (!next[id]) changed = true;
    saveSnap(userId, { me: v.me, at: now(), albums: next });
    if (changed) hub.publish([userId], 'photos.changed', { reason: 'albums' }, { durable: false });
  }

  async function tickAlbums() {
    if (busyA) return;
    busyA = true;
    try {
      for (const b of store.immichBindings.all()) {
        if (b.status !== 'ok') continue;
        try { await checkAlbums(b.userId); } catch { /* 没配置 / 失效：略过 */ }
      }
    } finally { busyA = false; }
  }

  function start() {
    stop();
    timers = [setTimer(() => { tickPhotos().catch(() => {}); }, photosMs), setTimer(() => { tickAlbums().catch(() => {}); }, albumsMs)];
    for (const t of timers) t.unref?.();
    setTimeout(() => tickAlbums().catch(() => {}), 3000).unref?.(); // 启动后先建一次快照
  }
  function stop() { for (const t of timers) clearTimer(t); timers = []; }

  // ---------- Immich 侧调用（成员自己的 Key） ----------
  // 把 MediaError 变成页面能直接显示的状态：key = 这把 Key 缺权限；admin = 需要 Immich 管理员；error = 其他。
  async function guarded(userId, fn, requiredPermissions) {
    let v;
    try { v = im.viewer(userId); } catch (err) { if (err instanceof MediaError) return { state: 'unbound', code: err.code }; throw err; }
    try {
      return { state: 'ok', value: await im.call(() => fn(v), { viewer: v, requiredPermissions }) };
    } catch (err) {
      if (!(err instanceof MediaError)) throw err;
      if (err.code === 'immich_key_insufficient') return { state: 'key', missing: err.extra?.missing ?? requiredPermissions };
      if (err.code === 'media_forbidden') return { state: 'admin' };
      return { state: 'error', code: err.code };
    }
  }
  const strip = (r, map) => (r.state === 'ok' ? { state: 'ok', items: map(r.value) } : r);
  const arr = (x) => (Array.isArray(x) ? x : []);
  const num = (x) => (Number.isFinite(x) ? x : null);

  const queueRow = (q) => ({
    name: String(q?.name ?? ''), paused: q?.isPaused === true,
    active: num(q?.statistics?.active) ?? 0, waiting: num(q?.statistics?.waiting) ?? 0, failed: num(q?.statistics?.failed) ?? 0,
    delayed: num(q?.statistics?.delayed) ?? 0, completed: num(q?.statistics?.completed) ?? 0,
  });
  const userRow = (u) => ({
    id: String(u?.id ?? ''), name: String(u?.name ?? ''), email: String(u?.email ?? ''), admin: u?.isAdmin === true, status: String(u?.status ?? ''),
    quotaBytes: num(u?.quotaSizeInBytes), usedBytes: num(u?.quotaUsageInBytes),
  });
  const libRow = (l) => ({
    id: String(l?.id ?? ''), name: String(l?.name ?? ''), assets: num(l?.assetCount), paths: arr(l?.importPaths).length, refreshedAt: typeof l?.refreshedAt === 'string' ? l.refreshedAt : null,
  });

  const admin = {
    async overview(userId) {
      const [queues, users, libraries] = await Promise.all([
        guarded(userId, (v) => v.src.raw(v.cred, 'GET', '/queues'), ADMIN_PERMS.queues),
        guarded(userId, (v) => v.src.raw(v.cred, 'GET', '/admin/users'), ADMIN_PERMS.users),
        guarded(userId, (v) => v.src.raw(v.cred, 'GET', '/libraries'), ADMIN_PERMS.libraries),
      ]);
      return { queues: strip(queues, (x) => arr(x).map(queueRow)), users: strip(users, (x) => arr(x).map(userRow)), libraries: strip(libraries, (x) => arr(x).map(libRow)) };
    },
    // command：pause | resume | start（只补没处理过的）| rerun（全部重跑，force）。pause / resume 走 PUT /queues/:name；start / rerun 走 3.4.1 仍保留的 PUT /jobs/:name。
    async queueCommand(userId, name, command) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name)) throw new MediaError(400, 'bad_request', '任务名不对');
      if (command === 'pause' || command === 'resume') {
        return guarded(userId, (v) => v.src.raw(v.cred, 'PUT', `/queues/${name}`, { body: { isPaused: command === 'pause' } }), ADMIN_PERMS.queueUpdate);
      }
      if (command === 'start' || command === 'rerun') {
        return guarded(userId, (v) => v.src.raw(v.cred, 'PUT', `/jobs/${name}`, { body: { command: 'start', force: command === 'rerun' } }), ADMIN_PERMS.jobStart);
      }
      throw new MediaError(400, 'bad_request', '命令只能是 pause、resume、start、rerun');
    },
    async scanLibrary(userId, id) {
      if (!isId(id)) throw new MediaError(400, 'bad_request', '外部库 id 不对');
      return guarded(userId, (v) => v.src.raw(v.cred, 'POST', `/libraries/${id}/scan`), ADMIN_PERMS.libraryScan);
    },
  };

  // ---------- Immich 自己的登录会话（Key 带 session.read / session.delete 才有） ----------
  const sessionRow = (x) => ({ id: String(x?.id ?? ''), current: x?.current === true, device: String(x?.deviceType ?? ''), os: String(x?.deviceOS ?? ''), createdAt: x?.createdAt ?? null, updatedAt: x?.updatedAt ?? null });
  const sessions = {
    async list(userId) { return strip(await guarded(userId, (v) => v.src.raw(v.cred, 'GET', '/sessions'), ['session.read']), (x) => arr(x).map(sessionRow)); },
    async revoke(userId, id) {
      if (!isId(id)) throw new MediaError(400, 'bad_request', '会话 id 不对');
      return guarded(userId, (v) => v.src.raw(v.cred, 'DELETE', `/sessions/${id}`), ['session.delete']);
    },
  };

  // ---------- 同步状态与日志 ----------
  async function syncStatus(userId, { backupReports = [], backupDevices = 0 } = {}) {
    const cfg = im.immichConfig();
    const out = { configured: !!cfg, server: null, binding: null, watch: null, backup: { devices: backupDevices, reports: backupReports }, events: [] };
    if (!cfg) return out;
    try {
      const info = await im.sourceFor(cfg.url).probe();
      out.server = { connected: true, version: info.version };
    } catch (err) { out.server = { connected: false, version: cfg.version ?? null, error: err instanceof SourceError ? err.kind : 'error' }; }
    const b = await im.binding.status(userId).catch(() => null);
    out.binding = b ? { bound: b.bound, status: b.status, boundAt: b.boundAt, source: b.source } : { bound: false };
    const s = state.get(userId);
    out.watch = {
      live: hub.count(userId) > 0, intervalSec: Math.round(photosMs / 1000),
      lastCheckAt: s?.lastCheckAt ? new Date(s.lastCheckAt).toISOString() : null,
      lastChangeAt: s?.lastChangeAt ? new Date(s.lastChangeAt).toISOString() : null, lastError: s?.lastError ?? null,
      albumsCheckedAt: s?.albumsAt ? new Date(s.albumsAt).toISOString() : null, albumsError: s?.albumsError ?? null,
    };
    out.events = (s?.ring ?? []).map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
    return out;
  }

  return { start, stop, tickPhotos, tickAlbums, checkTimeline, checkAlbums, admin, sessions, syncStatus, state };
}
