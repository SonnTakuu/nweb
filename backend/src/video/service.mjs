// 视频上传、快速截取、吸附、拍摄（0.6.11）。接口形状见 10-视频与嵌入-接口契约.md，设计见 09-视频上传截取与拍摄-设计稿.md。
//
// 一条通道：NWEB 把文件写进管理员指定的库文件夹 → 告诉 Emby 扫描 → 等 Emby 认出条目 → 经 Emby 的接口写元数据。
//   - 没发布的上传、编码中的临时文件放在库文件夹下的 .nweb-pending/（里面有 .ignore，Emby 不扫）：和目标在同一个盘，发布时只是改名。
//   - 删除 = 移到库文件夹下的 .nweb-trash/（同样有 .ignore）；真正清除只有管理员手动做，后端不自动清。
//   - Emby 里登记的库文件夹路径和 NWEB 容器里看到的路径默认相同；不同就用 NWEB_MEDIA_PATH_MAP 对应（见 11-视频功能-部署与运维要点.md）。
// ffmpeg 经 ff（video/ffmpeg.mjs 的 createFfmpeg，单测注入假的）；Emby 经 media（服务账号做扫描 / 元数据，用户自己的身份做可见性检查）。

import { randomBytes } from 'node:crypto';
import { join, dirname, basename, posix } from 'node:path';
import { existsSync, statSync, accessSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, statfsSync, readdirSync, constants as fsConst } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { installPostFiles } from './post-files.mjs';
import { AppError } from '../errors.mjs';
import { VIDEO_LIBRARY_TYPES } from '../media/source.mjs';
import { planEncode, chooseSnap } from './ffmpeg.mjs';
export { parsePathMap } from './path-map.mjs';
import { fmtTime, watchUrl, mdLink, sourceTitle, safeFileBase, extOf, VIDEO_EXTS, ITEM_ID } from './links.mjs';

export const UPLOAD_KEY = 'media.upload';
export const CHUNK_SIZE = 8 * 1024 * 1024;
export const RESUME_HOURS = 24;
export const CAPSULE_SEC = 3;
export const TRASH_DAYS = 30;
const PENDING_DIR = '.nweb-pending';
const TRASH_DIR = '.nweb-trash';
const MAX_UPLOADING = 3;
const MAX_ACTIVE_JOBS = 5;
const MAX_CLIP_SEC = 30 * 60;
const SNAP_WINDOW = 3;
const CAPTURES_PER_MIN = 20;
const MAX_CAPTURE_BYTES = 30 * 1024 * 1024;
const MAX_COVER_BYTES = 20 * 1024 * 1024;
const FRAME_WIDTHS = [160, 320, 640, 1280];
const VIDEO_KINDS = ['video', 'movie', 'episode'];
const VISIBILITIES = ['private', 'workspace', 'public'];

const err = (status, code, message, extra) => new AppError(status, code, message, undefined, extra);
const newId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });

// 图片类型（看文件头）：只收 JPEG / PNG / WebP。
export function imageType(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length > 12 && Buffer.from(bytes.subarray(0, 4)).toString('latin1') === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
const IMG_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

// 元数据：只认 Emby ItemUpdateService 的可编辑字段（契约 §2.2）。返回清洗后的对象；不合格抛 400 bad_meta。
const text = (v, max, name) => { if (typeof v !== 'string' || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) throw err(400, 'bad_meta', `「${name}」要是不超过 ${max} 个字的文字`); return v.trim(); };
const textList = (v, maxItems, max, name) => { if (!Array.isArray(v) || v.length > maxItems) throw err(400, 'bad_meta', `「${name}」要是数组，最多 ${maxItems} 项`); return [...new Set(v.map((x) => text(x, max, name)).filter(Boolean))]; };
const numberOrNull = (v, min, max, name) => {
  if (v === null || v === '') return null;
  if (!Number.isFinite(v) || v < min || v > max) throw err(400, 'bad_meta', `「${name}」的数值不对`);
  return v;
};
const integerOrNull = (v, min, max, name) => {
  if (v === null || v === '') return null;
  if (!Number.isInteger(v) || v < min || v > max) throw err(400, 'bad_meta', `「${name}」的整数不对`);
  return v;
};
const DAY_NAMES = new Set(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const personTypes = new Set(['Actor', 'Director', 'Writer', 'Producer', 'GuestStar', 'Composer', 'Conductor', 'Lyricist']);
const urlList = (v, maxItems, name) => {
  if (!Array.isArray(v) || v.length > maxItems) throw err(400, 'bad_meta', `「${name}」要是数组，最多 ${maxItems} 项`);
  return v.map((item) => {
    if (!isObj(item)) throw err(400, 'bad_meta', `「${name}」的每一项要有 url`);
    const url = text(item.url, 2_000, `${name}.url`);
    try { if (!/^https?:$/i.test(new URL(url).protocol)) throw new Error(); } catch { throw err(400, 'bad_meta', `「${name}.url」要是 http(s) 地址`); }
    return { name: text(item.name ?? '', 200, `${name}.name`), url };
  }).filter((item) => item.url);
};
export function cleanMeta(body) {
  if (!isObj(body)) throw err(400, 'bad_meta', '元数据的格式不对');
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'title') out.title = text(v, 200, k);
    else if (k === 'overview') out.overview = text(v, 10_000, k);
    else if (k === 'originalTitle') out.originalTitle = text(v, 200, k);
    else if (k === 'sortName' || k === 'forcedSortName') out[k] = text(v, 200, k);
    else if (k === 'rating') out.rating = text(v, 40, k);
    else if (k === 'customRating') out.customRating = text(v, 40, k);
    else if (k === 'collection') out.collection = text(v, 200, k);
    else if (k === 'year') { if (v !== null && (!Number.isInteger(v) || v < 1800 || v > 2200)) throw err(400, 'bad_meta', '「year」要是年份'); out.year = v; }
    else if (k === 'premiereDate') { if (v !== null && v !== '' && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))) throw err(400, 'bad_meta', '「premiereDate」要写成 2026-08-01 这样'); out.premiereDate = v || null; }
    else if (k === 'dateCreated' || k === 'endDate') { if (v !== null && v !== '' && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))) throw err(400, 'bad_meta', `「${k}」要写成 2026-08-01 这样`); out[k] = v || null; }
    else if (k === 'communityRating' || k === 'criticRating') out[k] = numberOrNull(v, 0, 100, k);
    else if (k === 'genres' || k === 'tags' || k === 'taglines' || k === 'studios' || k === 'countries' || k === 'artists' || k === 'albumArtists') out[k] = textList(v, 50, 200, k);
    else if (k === 'productionLocations') out.productionLocations = textList(v, 50, 200, k);
    else if (k === 'people') {
      if (!Array.isArray(v) || v.length > 100) throw err(400, 'bad_meta', '「people」要是数组，最多 100 项');
      out.people = v.map((p) => {
        if (!isObj(p)) throw err(400, 'bad_meta', '「people」的每一项要有 name');
        const type = text(p.type ?? 'Actor', 40, 'people.type') || 'Actor';
        if (!personTypes.has(type)) throw err(400, 'bad_meta', '「people.type」不是 Emby 支持的演职员类型');
        return { name: text(p.name, 120, 'people.name'), role: text(p.role ?? '', 120, 'people.role'), type };
      }).filter((p) => p.name);
    } else if (k === 'providerIds') {
      if (!isObj(v) || Object.keys(v).length > 20) throw err(400, 'bad_meta', '「providerIds」的格式不对');
      out.providerIds = Object.fromEntries(Object.entries(v).map(([pk, pv]) => { if (!/^[A-Za-z0-9_-]{1,40}$/.test(pk)) throw err(400, 'bad_meta', '「providerIds」的键不对'); return [pk, text(pv, 200, 'providerIds')]; }));
    } else if (k === 'status' || k === 'airTime' || k === 'number' || k === 'displayOrder' || k === 'album' || k === 'preferredMetadataLanguage' || k === 'preferredMetadataCountryCode') {
      out[k] = text(v, 120, k);
      if (k === 'status' && out[k] && !['Continuing', 'Ended'].includes(out[k])) throw err(400, 'bad_meta', '「status」只能是 Continuing 或 Ended');
    }
    else if (k === 'airDays') {
      out.airDays = textList(v, 7, 20, k);
      if (out.airDays.some((day) => !DAY_NAMES.has(day))) throw err(400, 'bad_meta', '「airDays」的星期不对');
    } else if (k === 'indexNumber' || k === 'indexNumberEnd' || k === 'parentIndexNumber' || k === 'airsAfterSeasonNumber' || k === 'airsBeforeEpisodeNumber' || k === 'airsBeforeSeasonNumber') out[k] = integerOrNull(v, 0, 100_000, k);
    else if (k === 'aspectRatio') out.aspectRatio = numberOrNull(v, 0.01, 100, k);
    else if (k === 'video3DFormat') {
      const formats = new Set(['HalfSideBySide', 'FullSideBySide', 'FullTopAndBottom', 'HalfTopAndBottom', 'MVC']);
      if (v !== null && v !== '' && (typeof v !== 'string' || !formats.has(v))) throw err(400, 'bad_meta', '「video3DFormat」不对');
      out.video3DFormat = v || null;
    }
    else if (k === 'remoteTrailers' || k === 'externalUrls') out[k] = urlList(v, 20, k);
    else if (k === 'lockData') { if (typeof v !== 'boolean') throw err(400, 'bad_meta', '「lockData」要是布尔值'); out.lockData = v; }
    else if (k === 'lockedFields') out.lockedFields = textList(v, 50, 80, k);
    else throw err(400, 'bad_meta', `没有「${String(k).slice(0, 40)}」这一项元数据`);
  }
  return out;
}

export function createVideoService({ store, config, media, settings, push = null, hub = null, chat = null, imaging = null, ff, log = () => {}, now = () => Date.now(), opts = {} }) {
  const vs = store.video;
  const instance = store.instanceSettings;
  const captureDelayMs = opts.captureDelayMs ?? (CAPSULE_SEC + 1) * 1000;
  const importPollMs = opts.importPollMs ?? 3000;
  const importTimeoutMs = opts.importTimeoutMs ?? 10 * 60_000;
  const maxEncodes = opts.maxEncodes ?? 2; // example host 实测两路同时仍快于原速
  const pathMap = config.videoEnv?.pathMap ?? [];
  const captureDir = join(config.dataDir, 'video-captures');
  const coverDir = join(config.dataDir, 'video-covers');
  // 已发布视频的自定义封面（按 nweb_video_file.id 存）：回收后恢复时 Emby 条目号会变，靠它把封面写回新条目。
  const keptCoverDir = join(config.dataDir, 'video-kept-covers');
  const keepCover = (fileId, bytes) => { mkdirSync(keptCoverDir, { recursive: true }); writeFileSync(join(keptCoverDir, fileId), bytes); };
  const liveSettings = () => ({ clipMode: config.video?.clipMode ?? 'auto', clipCodec: config.video?.clipCodec ?? 'auto' });

  let ffOk = false;
  const ffReady = Promise.resolve().then(() => ff.available()).then((v) => { ffOk = v === true; }, () => { ffOk = false; });
  const ready = () => ffReady;

  const notify = (userId, type, data) => { try { hub?.publish([userId], type, data, { durable: false }); } catch {} };

  // ---- 路径与挂载 ----
  function localPath(embyPath) {
    for (const m of pathMap) if (embyPath === m.from || embyPath.startsWith(`${m.from}/`)) return m.to + embyPath.slice(m.from.length);
    return embyPath;
  }
  const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
  const canWrite = (p) => { try { accessSync(p, fsConst.W_OK); return true; } catch { return false; } };
  function locationState(path) {
    const local = localPath(path);
    const mounted = isDir(local);
    return { path, mounted, writable: mounted && canWrite(local) };
  }
  // 库文件夹下的隐藏工作目录（带 .ignore，Emby 不扫）。
  function hiddenDir(location, name) {
    const dir = join(localPath(location), name);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const ign = join(dir, '.ignore');
    if (!existsSync(ign)) writeFileSync(ign, '');
    return dir;
  }
  function uniquePath(dir, base, ext) {
    for (let i = 1; i < 1000; i++) {
      const name = `${base}${i === 1 ? '' : ` (${i})`}${ext ? `.${ext}` : ''}`;
      if (!existsSync(join(dir, name))) return name;
    }
    return `${base}-${randomBytes(4).toString('hex')}${ext ? `.${ext}` : ''}`;
  }
  const rm = (p) => { try { rmSync(p, { recursive: true, force: true }); } catch {} };

  // ---- 管理员设置：可上传的库、片段库、动态视频库 ----
  function uploadConfig() {
    const v = instance.get(UPLOAD_KEY)?.value;
    const emby = media.embyConfig();
    const empty = { libraries: [], clips: null, posts: null };
    if (!v || !emby || (v.serverId && v.serverId !== emby.serverId)) return empty;
    return { libraries: Array.isArray(v.libraries) ? v.libraries : [], clips: v.clips ?? null, posts: v.posts ?? null };
  }
  installPostFiles({ store, targetFor: () => uploadConfig().posts, localPath, writable: location => locationState(location).writable,
    notify: (path, lib) => track(tellEmby(path, 'Created', lib)), log });
  const libLocations = (lib) => (lib?.locations ?? []).map(locationState);

  function pickLocation(lib, wanted, what) {
    const states = libLocations(lib);
    const st = wanted === undefined || wanted === null || wanted === '' ? states.find((s) => s.writable) ?? states.find((s) => s.mounted) ?? states[0] : states.find((s) => s.path === wanted);
    if (!st) throw err(400, 'location_not_mounted', `「${lib.name}」${what}的文件夹没有挂进 NWEB，不能选`);
    if (!st.mounted) throw err(400, 'location_not_mounted', `「${lib.name}」的文件夹没有挂进 NWEB，不能选`);
    if (!st.writable) throw err(400, 'location_not_writable', `「${lib.name}」的文件夹是只读的，不能选`);
    return st.path;
  }
  function targetOf(raw, libs, what) {
    if (raw === null || raw === undefined) return null;
    if (!isObj(raw) || typeof raw.libraryId !== 'string') throw err(400, 'bad_request', `请给${what}选一个库`);
    const lib = libs.find((l) => l.id === raw.libraryId);
    if (!lib) throw err(400, 'library_not_found', '没有这个库');
    if (!VIDEO_LIBRARY_TYPES.includes(lib.type)) throw err(400, 'bad_library_type', '只能选影片、剧集、混合内容或家庭照片与视频类型的库');
    const folder = raw.folder ?? '';
    if (typeof folder !== 'string' || folder.length > 64 || /[\\/\u0000-\u001f]/.test(folder) || folder.startsWith('.') || folder !== folder.trim()) {
      throw err(400, 'bad_folder', '文件夹名最多 64 个字，不能有 / \\，不能以点或空格开头');
    }
    return { libraryId: lib.id, location: pickLocation(lib, raw.location, what), folder };
  }
  async function setUploadConfig(body, adminId) {
    if (!isObj(body) || !Array.isArray(body.libraries) || body.libraries.length > 20) throw err(400, 'bad_request', '请提交 {libraries, clips, posts}');
    if (Object.keys(body).some((k) => !['libraries', 'clips', 'posts'].includes(k))) throw err(400, 'bad_request', '只能设置 libraries、clips、posts');
    const libs = await media.allLibraries();
    const seen = new Set();
    const libraries = body.libraries.map((e) => {
      const entry = typeof e === 'string' ? { id: e } : e;
      if (!isObj(entry) || typeof entry.id !== 'string' || seen.has(entry.id)) throw err(400, 'bad_request', '可上传的库列表不对');
      seen.add(entry.id);
      const lib = libs.find((l) => l.id === entry.id);
      if (!lib) throw err(400, 'library_not_found', '没有这个库');
      if (!VIDEO_LIBRARY_TYPES.includes(lib.type)) throw err(400, 'bad_library_type', '只能选影片、剧集、混合内容或家庭照片与视频类型的库');
      return { id: lib.id, location: pickLocation(lib, entry.location, '') };
    });
    const value = { serverId: media.embyConfig()?.serverId ?? null, libraries, clips: targetOf(body.clips, libs, '片段'), posts: targetOf(body.posts, libs, '动态里的视频') };
    instance.set(UPLOAD_KEY, value, adminId);
    media.clearCaches();
    chat?.configChanged?.(['media']);
    return uploadConfig();
  }

  const clipsTarget = () => { const c = uploadConfig().clips; return c && locationState(c.location).writable ? c : null; };
  const uploadTargets = () => uploadConfig().libraries.filter((l) => locationState(l.location).writable);

  // 免登录的开关（/api/config）。
  function publicFlags() {
    const embed = Boolean(media.embyConfig()) && media.videosConfig().libraries.length > 0;
    return {
      upload: { enabled: uploadTargets().length > 0 },
      clip: { enabled: ffOk && Boolean(clipsTarget()) },
      capture: { enabled: embed, capsuleSec: CAPSULE_SEC },
      embed: { enabled: embed },
    };
  }
  // 登录用户的（/api/media/config 的 videos.upload / clip / capture）。v = null 表示没绑定 Emby。
  async function userConfig(v) {
    const flags = publicFlags();
    let libraries = [];
    if (v) {
      const targets = uploadTargets();
      if (targets.length) {
        const [visible, all] = await Promise.all([media.visibleLibraryIds(v), media.allLibraries().catch(() => [])]);
        const byId = new Map(all.map((l) => [l.id, l]));
        libraries = targets.filter((t) => visible.has(t.id) && byId.has(t.id)).map((t) => ({ id: t.id, name: byId.get(t.id).name, type: byId.get(t.id).type }));
      }
    }
    return {
      upload: { enabled: libraries.length > 0, chunkSize: CHUNK_SIZE, resumeHours: RESUME_HOURS, libraries },
      clip: { enabled: Boolean(v) && flags.clip.enabled },
      capture: { enabled: Boolean(v) && flags.capture.enabled, capsuleSec: CAPSULE_SEC, delaySec: Math.round(captureDelayMs / 1000) },
    };
  }

  // ---- 条目：这个人能不能看、原文件 NWEB 读不读得到 ----
  // 允许的库 = 管理员激活的视频库 ∪ 片段库（片段库不一定被激活成一栏），再按这个人在 Emby 里的可见性过滤。
  async function allowedLibraryIds(v) {
    const ids = new Set((await media.videoLibraries(v)).map((l) => l.id));
    const clips = uploadConfig().clips;
    if (clips && !ids.has(clips.libraryId) && (await media.visibleLibraryIds(v)).has(clips.libraryId)) ids.add(clips.libraryId);
    return [...ids];
  }
  async function itemFor(v, id) {
    if (typeof id !== 'string' || !ITEM_ID.test(id)) throw media.ERR.notFound();
    const libId = await media.libraryOf(v, id, await allowedLibraryIds(v));
    if (!libId) throw media.ERR.notFound();
    const item = await media.browseCache.wrap(`item|${v.key}|${id}`, async () => {
      const it = await media.call(() => v.src.getItem(v.cred, id, { detail: true }), { viewer: v });
      if (!it) throw media.ERR.notFound();
      return it;
    }, 10 * 60_000);
    if (!VIDEO_KINDS.includes(item.kind)) throw err(404, 'media_not_found', '这不是视频');
    return { item, libraryId: libId };
  }
  function sourceFile(item) {
    const path = item.path ? localPath(item.path) : null;
    if (!path || !isFile(path)) return null;
    try {
      accessSync(path, fsConst.R_OK);
      return path;
    } catch {
      return null;
    }
  }

  function actionsFor({ userId, isAdmin }, item) {
    const hasFile = ffOk && Boolean(sourceFile(item));
    const file = vs.files.byItem(item.id);
    return {
      clip: hasFile && Boolean(clipsTarget()), snap: hasFile, capture: true, serverFrame: hasFile,
      manage: Boolean(file && (file.ownerId === userId || isAdmin)),
    };
  }

  // ====================================================================================================
  // 上传
  // ====================================================================================================
  const totalChunks = (u) => Math.max(1, Math.ceil(u.size / u.chunkSize));
  const uploadDir = (u) => join(hiddenDir(u.location, PENDING_DIR), u.id);
  const uploadFile = (u) => join(uploadDir(u), u.fileName);
  function uploadView(u) {
    const received = [...(u.received ?? [])].sort((a, b) => a - b);
    const chunks = totalChunks(u);
    const receivedBytes = received.reduce((n, i) => n + (i === chunks - 1 ? u.size - u.chunkSize * (chunks - 1) : u.chunkSize), 0);
    return {
      id: u.id, status: u.status, fileName: u.fileName, size: u.size, libraryId: u.libraryId, chunkSize: u.chunkSize, totalChunks: chunks,
      received, receivedBytes, expiresAt: u.status === 'uploading' ? iso(u.expiresAt) : null, createdAt: iso(u.createdAt),
      meta: u.meta ?? {}, trim: u.trim ?? null, cover: u.cover ?? null,
      durationSec: u.probe?.durationSec ?? null, w: u.probe?.video?.w ?? null, h: u.probe?.video?.h ?? null,
      itemId: u.itemId ?? null, error: u.error ?? null,
    };
  }
  function sweepUploads() {
    for (const u of vs.uploads.listExpired(now())) {
      try { rm(uploadDir(u)); } catch {}
      vs.uploads.update(u.id, { status: 'expired', updatedAt: now() });
    }
  }
  function ownUpload(userId, id) {
    const u = typeof id === 'string' ? vs.uploads.get(id) : null;
    if (!u || u.userId !== userId) throw err(404, 'upload_not_found', '没有这个上传');
    if (u.status === 'uploading' && u.expiresAt <= now()) throw err(410, 'upload_expired', '这个上传超过 24 小时没传完，已经作废，请重新开始');
    return u;
  }
  async function uploadLibrary(v, libraryId) {
    const target = uploadConfig().libraries.find((l) => l.id === libraryId);
    if (!target || !(await media.visibleLibraryIds(v)).has(libraryId)) throw err(403, 'upload_not_allowed', '不能往这个库上传');
    if (!locationState(target.location).writable) throw err(503, 'upload_unavailable', '这个库的文件夹现在不可写，请联系管理员');
    return target;
  }

  async function createUpload(v, body) {
    sweepUploads();
    if (!isObj(body)) throw err(400, 'bad_request', '请提交 {fileName, size, libraryId}');
    const { fileName, size, libraryId, lastModified = null } = body;
    if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 || /[\\/\u0000-\u001f]/.test(fileName) || fileName.startsWith('.')) throw err(400, 'bad_file_name', '文件名不对');
    if (!VIDEO_EXTS.includes(extOf(fileName))) throw err(400, 'unsupported_type', `只能上传视频文件（${VIDEO_EXTS.join('、')}）`);
    if (!Number.isSafeInteger(size) || size < 1) throw err(400, 'bad_request', '文件大小不对');
    if (lastModified !== null && !Number.isSafeInteger(lastModified)) throw err(400, 'bad_request', 'lastModified 不对');
    if (typeof libraryId !== 'string') throw err(400, 'bad_request', '请选择所属库');
    const target = await uploadLibrary(v, libraryId);
    const name = `${safeFileBase(fileName.slice(0, fileName.lastIndexOf('.')))}.${extOf(fileName)}`;
    const existing = vs.uploads.findResumable(v.userId, { fileName: name, size, lastModified, libraryId }, now());
    if (existing && isFile(uploadFile(existing))) return { upload: uploadView(existing), created: false };
    if (vs.uploads.countUploading(v.userId, now()) >= MAX_UPLOADING) throw err(429, 'too_many_uploads', `同时最多 ${MAX_UPLOADING} 个没传完的上传`);
    try {
      const fsInfo = statfsSync(localPath(target.location));
      if (Number(fsInfo.bavail) * Number(fsInfo.bsize) < size) throw err(507, 'no_space', '磁盘剩余空间不够');
    } catch (e) { if (e instanceof AppError) throw e; }
    const t = now();
    const u = vs.uploads.insert({
      id: newId('u'), userId: v.userId, status: 'uploading', fileName: name, size, lastModified, libraryId, location: target.location, chunkSize: CHUNK_SIZE,
      received: [], meta: { title: safeFileBase(fileName.slice(0, fileName.lastIndexOf('.')), 200) }, createdAt: t, updatedAt: t, expiresAt: t + RESUME_HOURS * 3600_000,
    });
    mkdirSync(uploadDir(u), { recursive: true });
    writeFileSync(uploadFile(u), '');
    return { upload: uploadView(u), created: true };
  }

  async function putChunk(userId, id, index, bytes) {
    const u = ownUpload(userId, id);
    if (u.status !== 'uploading') throw err(409, 'upload_closed', '这个上传已经不在接收分片了');
    const chunks = totalChunks(u);
    const expected = index === chunks - 1 ? u.size - u.chunkSize * (chunks - 1) : u.chunkSize;
    if (!Number.isInteger(index) || index < 0 || index >= chunks || bytes.length !== expected) throw err(400, 'bad_chunk', '分片的序号或长度不对');
    const fh = await openFile(uploadFile(u), 'r+');
    try { await fh.write(bytes, 0, bytes.length, index * u.chunkSize); } finally { await fh.close(); }
    // 写完再记（同步的一小段，不会和别的分片交错）。
    const cur = vs.uploads.get(id);
    const received = cur.received.includes(index) ? cur.received : [...cur.received, index];
    vs.uploads.update(id, { received, updatedAt: now() });
    const view = uploadView({ ...cur, received });
    return { received: received.length, receivedBytes: view.receivedBytes, totalChunks: chunks, complete: received.length === chunks };
  }

  async function completeUpload(userId, id) {
    const u = ownUpload(userId, id);
    if (u.status !== 'uploading') return { upload: uploadView(u) };
    const chunks = totalChunks(u);
    const have = new Set(u.received);
    const missing = Array.from({ length: chunks }, (_, i) => i).filter((i) => !have.has(i));
    if (missing.length) throw err(409, 'upload_incomplete', '还有分片没传完', { missing: missing.slice(0, 1000) });
    let size = -1;
    try { size = statSync(uploadFile(u)).size; } catch {}
    if (size !== u.size) throw err(409, 'upload_incomplete', '文件长度对不上，请重新上传', { missing: [] });
    await ready();
    const probe = ffOk ? await ff.probe(uploadFile(u)) : null;
    return { upload: uploadView(vs.uploads.update(id, { status: 'pending', probe, updatedAt: now() })) };
  }

  function listUploads(userId) { sweepUploads(); return vs.uploads.listOpen(userId).map(uploadView); }
  const getUpload = (userId, id) => uploadView(ownUpload(userId, id));

  function cancelUpload(userId, id) {
    const u = ownUpload(userId, id);
    if (!['uploading', 'pending', 'failed'].includes(u.status)) throw err(409, 'upload_closed', '这个上传已经发布或正在发布，不能取消');
    rm(uploadDir(u));
    rm(join(coverDir, u.id));
    vs.uploads.remove(id);
  }

  // 草稿的改动（meta / libraryId / trim / cover）。返回要写库的补丁。
  async function draftPatch(v, u, body) {
    if (!isObj(body)) throw err(400, 'bad_request', '请提交要修改的内容');
    const patch = {};
    for (const [k, val] of Object.entries(body)) {
      if (k === 'meta') patch.meta = { ...(u.meta ?? {}), ...cleanMeta(val) };
      else if (k === 'libraryId') {
        if (val !== u.libraryId) {
          const target = await uploadLibrary(v, val);
          // 换库 = 换盘的可能：只有还在同一个库文件夹时才允许（否则要整文件搬运，这一版不做）。
          if (target.location !== u.location) throw err(400, 'bad_request', '文件已经传到原来的库了，换库请取消后重新上传');
          patch.libraryId = val;
        }
      } else if (k === 'trim') {
        if (val === null) patch.trim = null;
        else {
          const dur = u.probe?.durationSec ?? null;
          if (!isObj(val) || !Number.isFinite(val.startSec) || !Number.isFinite(val.endSec) || val.startSec < 0 || val.endSec - val.startSec < 1 || (dur !== null && val.endSec > dur + 0.5)) throw err(400, 'bad_range', '裁剪的起止时间不对（至少留 1 秒，不能超出视频长度）');
          patch.trim = { startSec: val.startSec, endSec: val.endSec };
        }
      } else if (k === 'cover') {
        if (val === null) { patch.cover = null; rm(join(coverDir, u.id)); }
        else if (isObj(val) && Number.isFinite(val.atSec) && val.atSec >= 0) { patch.cover = { atSec: val.atSec }; rm(join(coverDir, u.id)); }
        else if (isObj(val) && val.uploaded === true && existsSync(join(coverDir, u.id))) patch.cover = { uploaded: true };
        else throw err(400, 'bad_request', '封面的写法不对');
      } else throw err(400, 'bad_request', `不能改「${String(k).slice(0, 40)}」`);
    }
    return patch;
  }
  async function patchUpload(v, id, body) {
    const u = ownUpload(v.userId, id);
    if (!['uploading', 'pending', 'failed'].includes(u.status)) throw err(409, 'upload_closed', '这个上传已经发布或正在发布，不能再改');
    if (u.status === 'uploading' && Object.keys(body ?? {}).some((k) => k !== 'meta')) throw err(409, 'upload_not_ready', '文件还没传完，现在只能先填元数据');
    const patch = await draftPatch(v, u, body);
    return { upload: uploadView(vs.uploads.update(id, { ...patch, updatedAt: now() })) };
  }

  function draftFile(userId, id) {
    const u = ownUpload(userId, id);
    if (!['pending', 'failed'].includes(u.status)) throw err(409, 'upload_not_ready', '文件还没传完，或者已经发布了');
    return { upload: u, path: uploadFile(u) };
  }
  async function uploadFrame(userId, id, atSec, width) {
    const { path } = draftFile(userId, id);
    await ready();
    if (!ffOk) throw err(503, 'ffmpeg_unavailable', '服务器上没有 ffmpeg，不能取帧');
    if (!Number.isFinite(atSec) || atSec < 0) throw err(400, 'bad_request', '时间点不对');
    const w = width === 0 ? 0 : (FRAME_WIDTHS.find((x) => x >= (width || 640)) ?? FRAME_WIDTHS.at(-1));
    const bytes = await ff.frame(path, atSec, { width: w });
    if (!bytes) throw err(400, 'bad_request', '这个时间点取不到画面');
    return bytes;
  }
  function putUploadCover(userId, id, bytes) {
    const u = ownUpload(userId, id);
    if (!['uploading', 'pending', 'failed'].includes(u.status)) throw err(409, 'upload_closed', '这个上传已经发布或正在发布，不能再改');
    if (bytes.length > MAX_COVER_BYTES) throw err(413, 'too_large', '封面图片不能超过 20 MB');
    if (!imageType(bytes)) throw err(400, 'bad_request', '封面只能是 JPEG、PNG 或 WebP 图片');
    mkdirSync(coverDir, { recursive: true });
    writeFileSync(join(coverDir, u.id), bytes);
    return { upload: uploadView(vs.uploads.update(id, { cover: { uploaded: true }, updatedAt: now() })) };
  }

  async function publishUpload(v, id, body) {
    let u = ownUpload(v.userId, id);
    if (u.status === 'uploading') throw err(409, 'upload_not_ready', '文件还没传完');
    if (!['pending', 'failed'].includes(u.status)) throw err(409, 'upload_closed', '这个上传已经发布或正在发布');
    if (body && Object.keys(body).length) u = vs.uploads.update(id, { ...(await draftPatch(v, u, body)), updatedAt: now() });
    if (!u.meta?.title) throw err(400, 'title_required', '请填写标题');
    await uploadLibrary(v, u.libraryId);
    if (!isFile(uploadFile(u))) throw err(409, 'upload_not_ready', '上传的文件不见了，请重新上传');
    await ready();
    if (u.trim && !ffOk) throw err(503, 'ffmpeg_unavailable', '服务器上没有 ffmpeg，不能裁剪；请去掉裁剪后再发布');
    const t = now();
    const job = vs.jobs.insert({
      id: newId('j'), userId: v.userId, kind: 'publish', status: 'queued', progress: null, mode: null,
      source: { uploadId: u.id, title: u.meta.title }, request: { trim: u.trim ?? null }, state: {}, createdAt: t, updatedAt: t,
    });
    u = vs.uploads.update(id, { status: 'publishing', jobId: job.id, error: null, updatedAt: t });
    enqueue(job.id);
    return { upload: uploadView(u), job: jobView(job) };
  }

  // ====================================================================================================
  // 任务（截取 / 发布）
  // ====================================================================================================
  function jobView(j) {
    return { id: j.id, kind: j.kind, status: j.status, progress: j.progress ?? null, mode: j.mode ?? null, source: j.source, request: j.kind === 'clip' ? { startSec: j.request.startSec, endSec: j.request.endSec, name: j.request.name } : j.request,
      result: j.result ?? null, error: j.error ?? null, createdAt: iso(j.createdAt), updatedAt: iso(j.updatedAt) };
  }
  function setJob(id, patch) {
    const j = vs.jobs.update(id, { ...patch, updatedAt: now() });
    notify(j.userId, 'video.job', { job: jobView(j) });
    return j;
  }
  const queue = [];
  const tasks = new Set();
  const controllers = new Map();
  let encoding = 0;
  function track(p) { tasks.add(p); p.finally(() => tasks.delete(p)); return p; }
  function enqueue(id) { queue.push(id); pump(); }
  function pump() {
    while (encoding < maxEncodes && queue.length) {
      const id = queue.shift();
      encoding += 1;
      track(runJob(id).catch((e) => failJob(id, e)).finally(() => { encoding -= 1; pump(); }));
    }
  }
  // 给测试和关机用：等所有在跑的任务、拍摄定时器落定。
  async function idle() { while (tasks.size) await Promise.allSettled([...tasks]); }

  function failJob(id, e) {
    const j = vs.jobs.get(id);
    if (!j) return;
    // 临时目录无论如何都清掉（取消的任务也走到这里）。
    try { rm(join(hiddenDir(j.state.location ?? stateLocation(j), PENDING_DIR), j.id)); } catch {}
    if (['done', 'canceled', 'failed'].includes(j.status)) return;
    const known = e instanceof AppError;
    if (!known) log(`[video] 任务失败：kind=${j.kind} ${String(e?.message ?? e).slice(0, 200)}`);
    const error = { code: known ? e.code : 'internal', message: known ? e.message : '处理失败了，请稍后再试' };
    setJob(id, { status: 'failed', error });
    if (j.kind === 'publish') vs.uploads.update(j.source.uploadId, { status: 'failed', error, updatedAt: now() });
  }
  const stateLocation = (j) => (j.kind === 'publish' ? vs.uploads.get(j.source.uploadId)?.location : uploadConfig().clips?.location) ?? config.dataDir;

  // 截一段：先按设置试硬件重新编码，失败就自动改成直接截取。返回 { mode, actualStartSec, ext }。
  async function cut(job, { input, outBase, startSec, endSec }) {
    const durationSec = endSec - startSec;
    const ctl = new AbortController();
    controllers.set(job.id, ctl);
    const onProgress = (() => { let last = 0; return (p) => { const t = Date.now(); if (t - last >= 1000 || p >= 1) { last = t; setJob(job.id, { progress: Math.round(p * 1000) / 1000 }); } }; })();
    try {
      const probe = await ff.probe(input);
      if (!probe?.video) throw err(500, 'ffmpeg_failed', '读不出这个视频的信息');
      const s = liveSettings();
      const plan = s.clipMode === 'auto' ? planEncode(probe, { clipCodec: s.clipCodec }) : null;
      if (plan) {
        setJob(job.id, { mode: 'encode' });
        const out = `${outBase}.mp4`;
        const r = await ff.cut({ mode: 'encode', input, output: out, startSec, durationSec, plan, onProgress, signal: ctl.signal });
        if (ctl.signal.aborted) throw err(499, 'canceled', '已取消');
        if (r.ok) return { mode: 'encode', actualStartSec: startSec, output: out, ext: 'mp4' };
        rm(out);
        log(`[video] 硬件重新编码失败，改为直接截取（不重新编码）：${r.detail ?? ''}`);
      }
      setJob(job.id, { mode: 'copy', progress: 0 });
      const ext = extOf(input) || 'mp4';
      const out = `${outBase}.${ext}`;
      const r = await ff.cut({ mode: 'copy', input, output: out, startSec, durationSec, onProgress, signal: ctl.signal });
      if (ctl.signal.aborted) throw err(499, 'canceled', '已取消');
      if (!r.ok) { log(`[video] 直接截取失败：${r.detail ?? ''}`); throw err(500, 'ffmpeg_failed', '截取失败了'); }
      const key = await ff.keyframeBefore(input, startSec);
      return { mode: 'copy', actualStartSec: key ?? startSec, output: out, ext };
    } finally {
      controllers.delete(job.id);
    }
  }

  async function runJob(id) {
    let job = vs.jobs.get(id);
    if (!job || job.status !== 'queued') return;
    job = setJob(id, { status: 'running', progress: 0 });
    const location = stateLocation(job);
    const work = join(hiddenDir(location, PENDING_DIR), job.id);
    rm(work);
    mkdirSync(work, { recursive: true });
    let finalEmbyPath, libraryId, title, result;
    if (job.kind === 'clip') {
      const target = clipsTarget();
      if (!target) throw err(503, 'clip_unavailable', '片段文件夹现在不可用');
      const input = job.state.input;
      if (!isFile(input)) throw err(410, 'source_gone', '原片找不到了');
      const r = await cut(job, { input, outBase: join(work, 'out'), startSec: job.request.startSec, endSec: job.request.endSec });
      const dir = target.folder ? join(localPath(target.location), target.folder) : localPath(target.location);
      mkdirSync(dir, { recursive: true });
      const name = uniquePath(dir, job.state.fileBase, r.ext);
      renameSync(r.output, join(dir, name));
      finalEmbyPath = posix.join(target.location, target.folder, name);
      libraryId = target.libraryId; title = job.state.title;
      result = { mode: r.mode, actualStartSec: r.actualStartSec, actualEndSec: job.request.endSec, fileName: name };
    } else {
      const u = vs.uploads.get(job.source.uploadId);
      if (!u) throw err(410, 'source_gone', '上传的文件找不到了');
      let src = uploadFile(u);
      let ext = extOf(u.fileName);
      let mode = 'none';
      if (u.trim) {
        const r = await cut(job, { input: src, outBase: join(work, 'out'), startSec: u.trim.startSec, endSec: u.trim.endSec });
        src = r.output; ext = r.ext; mode = r.mode;
      }
      const dir = localPath(u.location);
      const name = uniquePath(dir, safeFileBase(u.meta.title), ext);
      renameSync(src, join(dir, name));
      rm(uploadDir(u));
      finalEmbyPath = posix.join(u.location, name);
      libraryId = u.libraryId; title = u.meta.title;
      result = { mode };
    }
    rm(work);
    let size = 0;
    try { size = statSync(localPath(finalEmbyPath)).size; } catch {}
    const file = vs.files.insert({ id: newId('f'), ownerId: job.userId, kind: job.kind === 'clip' ? 'clip' : 'upload', libraryId, location, path: finalEmbyPath, title, size, createdAt: now() });
    setJob(id, { status: 'importing', progress: null, mode: result.mode === 'none' ? null : result.mode, state: { ...job.state, location, fileId: file.id, libraryId, path: finalEmbyPath, result } });
    track(importJob(id).catch((e) => failJob(id, e)));
  }

  // 请 Emby 扫这个文件，然后等它认出来。
  async function tellEmby(path, type, libraryId) {
    try {
      const { cred, src } = media.requireService();
      await src.notifyPaths(cred, [{ path, type }], { libraryId });
    } catch (e) { log(`[video] 通知 Emby 扫描失败（${type}）：${e?.code ?? e?.kind ?? 'error'}`); }
  }
  async function findByPath(libraryId, path) {
    const { cred, src } = media.requireService();
    const r = await src.listItems(cred, { parentId: libraryId, recursive: true, kinds: ['video', 'movie', 'episode'], sort: 'added', order: 'desc', limit: 100, withPath: true });
    return r.items.find((it) => it.path === path) ?? null;
  }
  async function awaitItem(libraryId, path, ready = () => true) {
    await tellEmby(path, 'Created', libraryId);
    const deadline = Date.now() + importTimeoutMs;
    for (;;) {
      try { const it = await findByPath(libraryId, path); if (it && ready(it)) return it; } catch {}
      if (Date.now() >= deadline) return null;
      await sleep(importPollMs);
    }
  }
  async function importJob(id) {
    const job = vs.jobs.get(id);
    if (!job || job.status !== 'importing') return;
    const { fileId, libraryId, path, result } = job.state;
    // 上传的标题、简介、封面要等 Emby 首扫探测出时长后再写：写在占位条目上会被首扫的默认值覆盖。
    const item = await awaitItem(libraryId, path, job.kind === 'clip' ? undefined : (it) => it.durationSec > 0);
    if (!item) throw err(504, 'emby_import_timeout', '文件已经放进库文件夹，但 Emby 还没有认出它；可以稍后重试');
    vs.files.update(fileId, { itemId: item.id });
    media.clearCaches();
    if (job.kind === 'clip') {
      const req = job.request;
      const body = buildClipContent({ title: job.state.title, name: req.name, sourceId: job.source.itemId, startSec: result.actualStartSec, content: req.content, tags: req.tags, clipId: item.id });
      const post = store.memos.create({ creatorId: job.userId, content: body, visibility: req.visibility });
      pushPost(job.userId, post);
      setJob(id, { status: 'done', result: { postId: post.id, itemId: item.id, fileName: result.fileName, mode: result.mode, actualStartSec: result.actualStartSec, actualEndSec: result.actualEndSec } });
      // 片段的名字：Emby 默认用文件名，这里改成「影片名 - 片段名」原样（文件名里的冒号被换掉了）。失败不要紧。
      try { const { cred, src } = media.requireService(); await src.updateMeta(cred, item.id, { title: `${job.state.title} - ${req.name}` }); } catch {}
    } else {
      const u = vs.uploads.get(job.source.uploadId);
      try {
        const { cred, src } = media.requireService();
        const { collection, ...meta } = u.meta ?? {};
        await src.updateMeta(cred, item.id, meta);
        if (collection) await src.addToCollection(cred, collection, item.id);
        let cover = null;
        if (u.cover?.uploaded && existsSync(join(coverDir, u.id))) cover = readFileSync(join(coverDir, u.id));
        else if (u.cover && Number.isFinite(u.cover.atSec) && ffOk) cover = await ff.frame(localPath(path), Math.max(0, u.cover.atSec - (result.mode === 'none' ? 0 : (u.trim?.startSec ?? 0))), { width: 0 });
        if (cover) { await src.setPrimaryImage(cred, item.id, cover, imageType(cover) ?? 'image/jpeg'); keepCover(fileId, cover); }
      } catch (e) { log(`[video] 写元数据或封面失败（文件已入库）：${e?.code ?? e?.kind ?? 'error'}`); }
      rm(join(coverDir, u.id));
      vs.uploads.update(u.id, { status: 'published', itemId: item.id, error: null, updatedAt: now() });
      setJob(id, { status: 'done', result: { itemId: item.id, mode: result.mode } });
    }
  }

  function pushPost(authorId, post) {
    if (push?.enabled && post.visibility !== 'private') {
      push.background(() => push.postCreated({ authorId, ctx: {}, post: { id: post.id, content: post.content, visibility: post.visibility, authorId: post.authorId } }));
    }
  }

  function buildClipContent({ title, name, sourceId, startSec, content, tags, clipId }) {
    const label = `${title} - ${name}`;
    const parts = [mdLink(label, watchUrl(config.slugs, sourceId, { t: startSec }))];
    if (content) parts.push(content);
    if (tags?.length) parts.push(tags.map((t) => `#${t}`).join(' '));
    parts.push(mdLink(label, watchUrl(config.slugs, clipId, { card: true })));
    return parts.join('\n\n');
  }

  async function createClip(v, itemId, body) {
    await ready();
    if (!isObj(body)) throw err(400, 'bad_request', '请提交 {startSec, endSec}');
    const { item } = await itemFor(v, itemId);
    const { startSec, endSec } = body;
    const dur = item.durationSec ?? null;
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec - startSec < 1 || endSec - startSec > MAX_CLIP_SEC || (dur !== null && endSec > dur + 0.5)) {
      throw err(400, 'bad_range', '起止时间不对（片段长度 1 秒到 30 分钟，不能超出影片）');
    }
    let name = body.name ?? '';
    if (typeof name !== 'string' || name.length > 80 || /[\\/:*?"<>|\r\n\u0000-\u001f]/.test(name)) throw err(400, 'bad_name', '片段名最多 80 个字，不能有 / \\ : * ? " < > | 和换行');
    name = name.trim() || fmtTime(startSec);
    const content = body.content === undefined ? '' : body.content;
    if (typeof content !== 'string') throw err(400, 'bad_request', '正文格式不对');
    const tags = body.tags ?? [];
    if (!Array.isArray(tags) || tags.length > 20 || tags.some((t) => typeof t !== 'string' || !t.trim() || t.length > 50 || /[\s#]/.test(t))) throw err(400, 'bad_request', '标签最多 20 个，每个不超过 50 个字、不含空格和 #');
    const visibility = body.visibility ?? settings.getAll(v.userId).post_visibility;
    if (!VISIBILITIES.includes(visibility)) throw err(400, 'bad_visibility', '可见范围只能是 private、workspace 或 public');
    if (!clipsTarget()) throw err(503, 'clip_unavailable', '管理员还没有设置好片段文件夹');
    if (!ffOk) throw err(503, 'ffmpeg_unavailable', '服务器上没有 ffmpeg，不能截取');
    const input = sourceFile(item);
    if (!input) throw err(503, 'source_not_mounted', '这部影片所在的库没有挂进 NWEB，不能截取');
    if (vs.jobs.countActive(v.userId) >= MAX_ACTIVE_JOBS) throw err(429, 'too_many_jobs', `同时最多 ${MAX_ACTIVE_JOBS} 个任务，请等前面的做完`);
    const title = sourceTitle(item);
    // 发动态要过的校验（正文长度、可见范围是否被禁）现在就做，不等编码完。
    store.memos.checkContent(buildClipContent({ title, name, sourceId: item.id, startSec, content: content.trim(), tags, clipId: 'x'.repeat(64) }), visibility);
    const t = now();
    const job = vs.jobs.insert({
      id: newId('j'), userId: v.userId, kind: 'clip', status: 'queued', progress: null, mode: null,
      source: { itemId: item.id, title }, request: { startSec, endSec, name, content: content.trim(), tags, visibility },
      state: { input, title, fileBase: safeFileBase(`${title} - ${name}`) }, createdAt: t, updatedAt: t,
    });
    enqueue(job.id);
    return jobView(job);
  }

  function ownJob(userId, id) {
    const j = typeof id === 'string' ? vs.jobs.get(id) : null;
    if (!j || j.userId !== userId) throw err(404, 'job_not_found', '没有这个任务');
    return j;
  }
  const getJob = (userId, id) => jobView(ownJob(userId, id));
  const listJobs = (userId, { active }) => vs.jobs.listFor(userId, { active, since: now() - 24 * 3600_000 }).map(jobView);
  function cancelJob(userId, id) {
    const j = ownJob(userId, id);
    if (!['queued', 'running'].includes(j.status)) throw err(409, 'job_not_cancelable', '这个任务已经不能取消了');
    const i = queue.indexOf(id);
    if (i >= 0) queue.splice(i, 1);
    const out = setJob(id, { status: 'canceled' });
    controllers.get(id)?.abort();
    if (j.kind === 'publish') vs.uploads.update(j.source.uploadId, { status: 'pending', jobId: null, updatedAt: now() });
    return jobView(out);
  }
  function retryJob(userId, id) {
    const j = ownJob(userId, id);
    if (j.status !== 'failed' || j.error?.code !== 'emby_import_timeout') throw err(409, 'job_not_retryable', '这个任务不能重试');
    const out = setJob(id, { status: 'importing', error: null });
    if (j.kind === 'publish') vs.uploads.update(j.source.uploadId, { status: 'publishing', error: null, updatedAt: now() });
    track(importJob(id).catch((e) => failJob(id, e)));
    return jobView(out);
  }

  // ====================================================================================================
  // 吸附
  // ====================================================================================================
  async function snap(v, itemId, body) {
    await ready();
    if (!isObj(body) || (body.startSec === undefined && body.endSec === undefined)) throw err(400, 'bad_range', '请给出起点或止点');
    for (const k of ['startSec', 'endSec']) if (body[k] !== undefined && (!Number.isFinite(body[k]) || body[k] < 0)) throw err(400, 'bad_range', '时间点不对');
    const { item } = await itemFor(v, itemId);
    const input = sourceFile(item);
    if (!ffOk || !input) throw err(503, 'snap_unavailable', '这部影片现在不能做吸附分析');
    const ctl = new AbortController();
    const work = (async () => {
      const probe = await ff.probe(input);
      const fps = probe?.video?.fps ?? 30;
      const one = async (t, role) => {
        if (t === undefined) return undefined;
        const from = Math.max(0, t - SNAP_WINDOW);
        const analysis = await ff.analyze(input, { fromSec: from, durationSec: t + SNAP_WINDOW - from, signal: ctl.signal });
        return chooseSnap(analysis ?? { black: [], white: [], scenes: [] }, t, { windowSec: SNAP_WINDOW, role, fps });
      };
      const [start, end] = await Promise.all([one(body.startSec, 'start'), one(body.endSec, 'end')]);
      return { windowSec: SNAP_WINDOW, ...(start ? { start } : {}), ...(end ? { end } : {}) };
    })();
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { ctl.abort(); rej(err(504, 'snap_timeout', '分析超时了，请再试一次')); }, opts.snapTimeoutMs ?? 20_000); });
    try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
  }

  // ====================================================================================================
  // 镜头切点（12-01）：截取一打开就在后台算当前片段附近的切点，修剪条用它做刻线和吸附。
  // 只算局部（请求的窗口，最长 120 秒）、画面缩小后分析、结果按影片缓存（同一文件、同一段不重算）；算不出来返回空表，不报错。
  // ====================================================================================================
  const cutCache = new Map();   // itemId -> { key, spans: [[from,to]], marks: [{t,kind}] }，最多 200 部
  const cutBusy = new Map();    // itemId|from|to -> Promise
  async function cuts(v, itemId, q = {}) {
    await ready();
    const { item } = await itemFor(v, itemId);
    const input = sourceFile(item);
    let from = Number(q.from), to = Number(q.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from < 0) throw err(400, 'bad_range', '时间段不对');
    if (to - from > 120) to = from + 120;
    const t0 = now();
    if (!ffOk || !input) return { fromSec: from, toSec: to, cuts: [], available: false, cached: false, elapsedMs: 0 };
    let key = input; try { const st = statSync(input); key = `${input}|${st.size}|${st.mtimeMs}`; } catch {}
    let c = cutCache.get(itemId);
    if (!c || c.key !== key) { c = { key, spans: [], marks: [] }; cutCache.set(itemId, c); if (cutCache.size > 200) cutCache.delete(cutCache.keys().next().value); }
    const covered = c.spans.some(([a, b]) => a <= from + 0.01 && b >= to - 0.01);
    if (!covered) {
      const k = `${itemId}|${Math.floor(from)}|${Math.ceil(to)}`;
      let p = cutBusy.get(k);
      if (!p) {
        p = (async () => {
          const a = await ff.analyze(input, { fromSec: from, durationSec: to - from, timeoutMs: opts.cutsTimeoutMs ?? 90_000 });
          if (!a) return false;
          const marks = [];
          for (const seg of a.black) marks.push({ t: Math.round((seg.start + seg.end) / 2 * 1000) / 1000, kind: 'black' });
          for (const seg of a.white) marks.push({ t: Math.round((seg.start + seg.end) / 2 * 1000) / 1000, kind: 'white' });
          for (const t of a.scenes) marks.push({ t, kind: 'scene' });
          for (const m of a.sounds ?? []) marks.push({ t: m.t, kind: m.kind });
          const keep = c.marks.filter((m) => m.t < from || m.t > to);
          c.marks = keep.concat(marks).sort((x, y) => x.t - y.t);
          c.spans.push([from, to]);
          return true;
        })().finally(() => cutBusy.delete(k));
        cutBusy.set(k, p);
      }
      const ok = await p.catch(() => false);
      if (!ok) return { fromSec: from, toSec: to, cuts: [], available: false, cached: false, elapsedMs: now() - t0 };
    }
    return { fromSec: from, toSec: to, cuts: c.marks.filter((m) => m.t >= from && m.t <= to), available: true, cached: covered, elapsedMs: now() - t0 };
  }

  // ====================================================================================================
  // 拍摄：帧交上来，服务端到点自己发（离开播放器也照常发出）
  // ====================================================================================================
  const captureFile = (c) => join(captureDir, `${c.id}.${IMG_EXT[c.imageType] ?? 'jpg'}`);
  function captureView(c) {
    return { id: c.id, status: c.status, sendAt: iso(c.sendAt), delaySec: Math.round(captureDelayMs / 1000), itemId: c.itemId, positionSec: c.positionSec, title: c.title,
      visibility: c.visibility, frameSource: c.frameSource, image: `/api/videos/captures/${c.id}/image`, postId: c.postUid ?? null };
  }
  const captureLink = (c) => mdLink(c.title, watchUrl(config.slugs, c.itemId, { t: c.positionSec }));
  function scheduleCapture(c) {
    const wait = Math.max(0, c.sendAt - now());
    const p = new Promise((resolve) => { setTimeout(resolve, wait).unref?.(); }).then(() => autoSend(c.id));
    track(p.catch((e) => log(`[video] 拍摄自动发送失败：${String(e?.code ?? e?.message ?? e).slice(0, 120)}`)));
  }
  async function autoSend(id) {
    const c = vs.captures.get(id);
    if (!c || c.status !== 'scheduled') return;
    await deliver(c, 'scheduled', { content: '', visibility: c.visibility });
  }
  // 抢占式：只有状态还是 from 时才发。发失败退回 held（帧还在，用户可以再发）。
  async function deliver(c, from, { content, visibility }) {
    const body = [captureLink(c), content].filter(Boolean).join('\n\n');
    store.memos.checkContent(body, visibility);
    if (!vs.captures.transition(c.id, from, 'sent', now())) return null;
    let att = null;
    try {
      const bytes = new Uint8Array(readFileSync(captureFile(c)));
      const { filepathTemplate: template, storageType } = store.instance.storage();
      const meta = imaging ? (await imaging.prepareUpload(bytes, c.imageType)).meta : null;
      att = store.attachments.create({ creatorId: c.userId, filename: `${safeFileBase(c.title, 80)}.${IMG_EXT[c.imageType]}`, type: c.imageType, bytes, template, meta: meta ?? null, storageType });
      const post = store.memos.create({ creatorId: c.userId, content: body, visibility, attachmentIds: [att.uid] });
      const done = vs.captures.update(c.id, { postUid: post.id, visibility, updatedAt: now() });
      rm(captureFile(c));
      pushPost(c.userId, post);
      notify(c.userId, 'video.capture', { capture: captureView(done) });
      return { capture: done, post };
    } catch (e) {
      if (att) { try { store.attachments.remove(att.uid); } catch {} }
      vs.captures.update(c.id, { status: 'held', updatedAt: now() });
      throw e;
    }
  }

  async function createCapture(v, itemId, { positionSec, image, visibility }) {
    await ready();
    if (!Number.isFinite(positionSec) || positionSec < 0 || positionSec > 1e6) throw err(400, 'bad_request', '请提交播放位置（秒）');
    const vis = visibility ?? settings.getAll(v.userId).post_visibility;
    if (!VISIBILITIES.includes(vis)) throw err(400, 'bad_visibility', '可见范围只能是 private、workspace 或 public');
    if (image && image.length > MAX_CAPTURE_BYTES) throw err(413, 'too_large', '截图不能超过 30 MB');
    if (image && !['image/jpeg', 'image/png'].includes(imageType(image))) throw err(400, 'bad_request', '截图只能是 JPEG 或 PNG');
    const { item } = await itemFor(v, itemId);
    if (vs.captures.countSince(v.userId, now() - 60_000) >= CAPTURES_PER_MIN) throw err(429, 'too_many_captures', '拍得太快了，请稍等一下');
    // 后端取得到原片就取原始分辨率的那一帧（限时，不能拖过自动发送的时间）；取不到用前端交来的。
    let bytes = null, frameSource = 'client';
    const input = ffOk ? sourceFile(item) : null;
    if (input) {
      const ctl = new AbortController();
      let timer;
      const limit = new Promise((resolve) => { timer = setTimeout(() => { ctl.abort(); resolve(null); }, opts.captureFrameMs ?? 3000); });
      try { bytes = await Promise.race([ff.frame(input, positionSec, { width: 0, signal: ctl.signal }).catch(() => null), limit]); } finally { clearTimeout(timer); }
      if (bytes && imageType(bytes)) frameSource = 'server'; else bytes = null;
    }
    if (!bytes) bytes = image ?? null;
    if (!bytes) throw err(422, 'frame_required', '请把当前画面一起交上来');
    const title = `${sourceTitle(item)} - ${fmtTime(positionSec)}`;
    store.memos.checkContent(mdLink(title, watchUrl(config.slugs, item.id, { t: positionSec })), vis);
    const t = now();
    const c = vs.captures.insert({ id: newId('c'), userId: v.userId, status: 'scheduled', itemId: item.id, positionSec: Math.floor(positionSec), title, visibility: vis,
      frameSource, imageType: imageType(bytes), sendAt: t + captureDelayMs, createdAt: t, updatedAt: t });
    mkdirSync(captureDir, { recursive: true });
    writeFileSync(captureFile(c), bytes);
    scheduleCapture(c);
    return captureView(c);
  }
  function ownCapture(userId, id) {
    const c = typeof id === 'string' ? vs.captures.get(id) : null;
    if (!c || c.userId !== userId) throw err(404, 'capture_not_found', '没有这次拍摄');
    return c;
  }
  const alreadySent = (c) => err(409, 'already_sent', '这张已经发出去了', { postId: vs.captures.get(c.id)?.postUid ?? null });
  const getCapture = (userId, id) => captureView(ownCapture(userId, id));
  function captureImage(userId, id) {
    const c = ownCapture(userId, id);
    if (!existsSync(captureFile(c))) throw err(404, 'capture_not_found', '这张截图已经不在了');
    return { bytes: readFileSync(captureFile(c)), type: c.imageType };
  }
  function holdCapture(userId, id) {
    const c = ownCapture(userId, id);
    if (c.status === 'held') return captureView(c);
    if (!vs.captures.transition(id, 'scheduled', 'held', now())) {
      if (vs.captures.get(id).status === 'sent') throw alreadySent(c);
      throw err(404, 'capture_not_found', '没有这次拍摄');
    }
    return captureView(vs.captures.get(id));
  }
  async function sendCapture(userId, id, body) {
    const c = ownCapture(userId, id);
    if (c.status === 'sent') throw alreadySent(c);
    if (c.status !== 'held') throw err(409, 'capture_not_held', '这张正等着自动发送；要自己写正文请先点胶囊');
    const content = body?.content === undefined ? '' : body.content;
    if (typeof content !== 'string') throw err(400, 'bad_request', '正文格式不对');
    const visibility = body?.visibility ?? c.visibility;
    if (!VISIBILITIES.includes(visibility)) throw err(400, 'bad_visibility', '可见范围只能是 private、workspace 或 public');
    const r = await deliver(c, 'held', { content: content.replace(/\r\n?/g, '\n').trim(), visibility });
    if (!r) throw alreadySent(c);
    return { capture: captureView(r.capture), postId: r.post.id };
  }
  function discardCapture(userId, id) {
    const c = ownCapture(userId, id);
    if (c.status === 'sent') throw alreadySent(c);
    if (!vs.captures.transition(id, c.status, 'discarded', now())) throw alreadySent(c);
    rm(captureFile(c));
  }

  // ====================================================================================================
  // 已入库的：我的、改元数据、删除（移到回收文件夹）、回收文件夹（管理员）
  // ====================================================================================================
  function managed({ userId, isAdmin }, itemId) {
    const f = typeof itemId === 'string' ? vs.files.byItem(itemId) : null;
    if (!f || !(f.ownerId === userId || isAdmin)) throw err(403, 'forbidden', '只有上传者本人或管理员能改这个视频');
    return f;
  }
  function listMine(userId, { before }) {
    const limit = 50;
    const rows = vs.files.listMine(userId, { before: before ?? undefined, limit: limit + 1 });
    const page = rows.slice(0, limit);
    return { items: page.map((f) => ({ itemId: f.itemId, title: f.title, kind: f.kind, libraryId: f.libraryId, createdAt: iso(f.createdAt) })), next: rows.length > limit ? page.at(-1).createdAt : null };
  }
  async function readMeta(who, itemId) {
    managed(who, itemId);
    const { cred, src } = media.requireService();
    return media.call(() => src.readMeta(cred, itemId), { service: true });
  }
  async function writeMeta(who, itemId, body) {
    const f = managed(who, itemId);
    if (!isObj(body) || !isObj(body.meta)) throw err(400, 'bad_meta', '请提交 {meta}');
    const { collection, ...meta } = cleanMeta(body.meta);
    if (meta.title !== undefined && !meta.title) throw err(400, 'title_required', '标题不能为空');
    const { cred, src } = media.requireService();
    const out = await media.call(() => src.updateMeta(cred, itemId, meta), { service: true });
    if (collection) await media.call(() => src.addToCollection(cred, collection, itemId), { service: true });
    if (meta.title) vs.files.update(f.id, { title: meta.title });
    media.browseCache.clear();
    return out;
  }
  async function writeCover(who, itemId, bytes) {
    const f = managed(who, itemId);
    if (bytes.length > MAX_COVER_BYTES) throw err(413, 'too_large', '封面图片不能超过 20 MB');
    const type = imageType(bytes);
    if (!type) throw err(400, 'bad_request', '封面只能是 JPEG、PNG 或 WebP 图片');
    const { cred, src } = media.requireService();
    await media.call(() => src.setPrimaryImage(cred, itemId, bytes, type), { service: true });
    keepCover(f.id, bytes);
    media.browseCache.clear();
  }
  async function trashItem(who, itemId) {
    const f = managed(who, itemId);
    const from = localPath(f.path);
    const dir = join(hiddenDir(f.location, TRASH_DIR), f.id);
    mkdirSync(dir, { recursive: true });
    const trashPath = join(dir, basename(from));
    if (isFile(from)) renameSync(from, trashPath);
    vs.files.update(f.id, { status: 'trashed', trashPath, deletedAt: now() });
    await tellEmby(f.path, 'Deleted', f.libraryId);
    media.clearCaches();
  }
  function listTrash() {
    return vs.files.listTrash().map((f) => {
      const owner = store.users.getById(f.ownerId);
      let size = f.size;
      try { size = statSync(f.trashPath).size; } catch {}
      return { id: f.id, title: f.title, fileName: basename(f.path), size, ownerId: f.ownerId, ownerName: owner?.displayName ?? owner?.username ?? null, kind: f.kind,
        deletedAt: iso(f.deletedAt), expired: now() - f.deletedAt > TRASH_DAYS * 86400_000 };
    });
  }
  function trashed(id) {
    const f = typeof id === 'string' ? vs.files.get(id) : null;
    if (!f || f.status !== 'trashed') throw err(404, 'not_found', '回收文件夹里没有这一项');
    return f;
  }
  function purgeTrash(id) {
    const f = trashed(id);
    rm(dirname(f.trashPath));
    rm(join(keptCoverDir, f.id));
    vs.files.remove(f.id);
  }
  async function restoreTrash(id) {
    const f = trashed(id);
    if (!isFile(f.trashPath)) throw err(404, 'not_found', '回收文件夹里的文件不见了');
    const dir = dirname(localPath(f.path));
    mkdirSync(dir, { recursive: true });
    const name = basename(f.path);
    const ext = extOf(name);
    const finalName = uniquePath(dir, ext ? name.slice(0, -(ext.length + 1)) : name, ext);
    renameSync(f.trashPath, join(dir, finalName));
    rm(dirname(f.trashPath));
    const path = posix.join(posix.dirname(f.path), finalName);
    vs.files.update(f.id, { status: 'active', path, itemId: null, trashPath: null, deletedAt: null });
    // 首扫先返回只有路径的占位条目，探测时长与默认标题、封面随后一起落库。
    // 在占位条目上写入即使返回 204 也会被覆盖，因此等到有视频时长再写。
    track(awaitItem(f.libraryId, path, (it) => it.durationSec > 0).then(async (it) => {
      if (!it) { log('[video] 恢复后未等到 Emby 识别视频时长'); return; }
      vs.files.update(f.id, { itemId: it.id });
      media.clearCaches();
      try {
        const { cred, src } = media.requireService();
        await src.updateMeta(cred, it.id, { title: f.title });
        const coverFile = join(keptCoverDir, f.id);
        if (existsSync(coverFile)) { const cover = readFileSync(coverFile); await src.setPrimaryImage(cred, it.id, cover, imageType(cover) ?? 'image/jpeg'); }
        const back = await src.readMeta(cred, it.id);
        if (back.title !== f.title) throw err(502, 'readback_mismatch', '读回的标题和写入的不一致');
      } catch (e) { log(`[video] 恢复后写回标题或封面失败：${e?.code ?? e?.kind ?? 'error'}`); }
      media.clearCaches();
    }).catch(() => {}));
  }

  // ---- 启动：把上次没做完的接着做 ----
  function start() {
    for (const j of vs.jobs.listUnfinished()) {
      if (j.status === 'importing') track(importJob(j.id).catch((e) => failJob(j.id, e)));
      else { vs.jobs.update(j.id, { status: 'queued', progress: null }); enqueue(j.id); }
    }
    for (const c of vs.captures.listScheduled()) scheduleCapture(c);
    // 点了胶囊却一直没发也没放弃的：24 小时后作废。
    for (const c of vs.captures.listStaleHeld(now() - 24 * 3600_000)) { vs.captures.update(c.id, { status: 'discarded', updatedAt: now() }); rm(captureFile(c)); }
    // 没人认领的临时目录不主动清（可能是别的进程的）；过期上传在下次有人上传时清。
    sweepUploads();
  }
  // 测试用：回收文件夹里现在有什么文件。
  const debugList = (location, name) => { try { return readdirSync(join(localPath(location), name)); } catch { return []; } };

  return {
    ready, start, idle, localPath, sourceFile, locationState, libLocations, debugList,
    uploadConfig, setUploadConfig, publicFlags, userConfig, actionsFor, itemFor, allowedLibraryIds, clipsTarget,
    createUpload, putChunk, completeUpload, listUploads, getUpload, cancelUpload, patchUpload, uploadFrame, putUploadCover, draftFile, publishUpload,
    createClip, getJob, listJobs, cancelJob, retryJob, snap, cuts,
    createCapture, getCapture, captureImage, holdCapture, sendCapture, discardCapture,
    listMine, readMeta, writeMeta, writeCover, trashItem, listTrash, purgeTrash, restoreTrash,
  };
}
