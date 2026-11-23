// Immich 作照片来源时的接口（13-Immich接入-架构与接口约定.md §3.3、§6.1–6.4）。业务在 media/immich-service.mjs，这里只做参数校验和响应头。
//
// 成员（需登录；个人访问令牌不能调 /api/immich/*，同 /api/emby/binding）：
//   GET    /api/immich/binding           绑定状态
//   PUT    /api/immich/binding           {email, password} 或 {apiKey}
//   POST   /api/immich/binding/rotate    更新密钥
//   DELETE /api/immich/binding           解绑
// 管理员（挂在 /api/admin/media 下、排在原有的媒体管理路由前面）：
//   POST   /api/admin/media/immich/test                 {url} 只探测不保存
//   PUT    /api/admin/media/immich                      {url} 探测并保存
//   DELETE /api/admin/media/immich                      断开 = 清干净
//   DELETE /api/admin/media/immich/bindings/:userId     强制解绑某成员
//   PUT    /api/admin/media/photos                      {source:"immich", withPartners?, readState?} | {source:"emby", libraryId, public?} | {source:null}
//                                                       （请求体里没有 source 的旧写法 {libraryId, public} 落到原有的处理函数，行为不变）
// 照片（挂在 /api/photos，排在原有的 Emby 照片路由前面；照片来源不是 Immich 时每个处理函数都让路给后面的 Emby 版，
//       只有 Immich 才有的新接口在别的来源下回 404 feature_unavailable）：
//   GET /api/photos/timeline?kind=&fav=1&albumId=&order=&partners=0|1     （新）按月的桶，带弱 ETag
//   GET /api/photos/timeline/:key                                         （新）一桶的全部条目；带 limit/cursor 时为最多 200 条的游标页
//   GET /api/photos?view=grid|fav&cursor=&limit=&kind=                    旧的游标式网格（游标里是「桶 + 桶内偏移」）
//   GET /api/photos/:id                                                   详情
//   GET /api/photos/:id/image?size=thumb|preview|full|original&v=
//   GET /api/photos/:id/stream?mode=auto|direct                           视频（Range 透传）
//   GET /api/photos/:id/live                                              （新）实况照片动的那一半
//   PUT /api/photos/:id/fav {fav}、PUT /api/photos/:id/read {read}
//   PUT /api/photos/batch {ids:[≤500], fav?, read?}                       （新）→ {updated:[id], skipped:[{id, reason:not_owner|not_found}]}
//   POST /api/photos/:id/progress                                         恒 204（Immich 没有「正在播放」）
//   GET /api/photos/:id/hls/:player/*、DELETE /api/photos/:id/hls/:player 原生 HLS 清单、分片和释放

import { Hono } from 'hono';
import { satisfies } from '../pat.mjs';
import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { normalizeShareOrigin } from '../media/immich-service.mjs';
import { mediaAuth, adminMediaView } from './media.mjs';
import { requireSession } from './auth.mjs';
import { inm } from './sets.mjs';
import { requireItemId, isValidItemId, isValidTag, parseLimit, proxyResponse, requestInfo, etagMatches, imageCacheHeader } from '../media/http.mjs';
import { createImmichPeopleModule } from '../media/immich-people.mjs';
import { decodeCursor } from '../media/util.mjs';
import { isBucketKey } from '../media/immich.mjs';
import { PHOTO_MARK_SCHEMES } from '../media/photo-marks.mjs';

const PAGE = 100;
const gzipAsync = promisify(gzip);
const MAX_PAGE = 200;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// MediaError → { error: { code, message, …extra } }（extra：例如 immich_key_insufficient 的 missing）。
function handle(fn) {
  return async (c, next) => {
    try {
      return await fn(c, next);
    } catch (err) {
      if (err instanceof MediaError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      if (err instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw err;
    }
  };
}

const bad = (message) => new MediaError(400, 'bad_request', message);
const badField = (field, message = '参数不合法') => new MediaError(400, 'bad_request', message, undefined, { field });

function validCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validZone(zone) {
  return zone === 'Z' || (Number(zone.slice(1, 3)) < 24 && Number(zone.slice(4)) < 60);
}

function zonedDate(value, field) {
  if (value === undefined) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) throw badField(field);
  const [, day, hour, minute, second = '00', zone] = match;
  if (!validCalendarDate(day) || Number(hour) >= 24 || Number(minute) >= 60 || Number(second) >= 60 || !validZone(zone)) throw badField(field);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw badField(field);
  return new Date(timestamp).toISOString();
}

function validBirthDate(value) {
  if (value === null) return true;
  if (!validCalendarDate(value)) return false;
  const today = new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10);
  return value >= '1900-01-01' && value <= today;
}

function acceptsGzip(header = '') {
  return header.split(',').some((entry) => {
    const match = /^\s*gzip\s*(?:;\s*q=(\d(?:\.\d+)?))?\s*$/i.exec(entry);
    return match !== null && (match[1] === undefined || Number(match[1]) > 0);
  });
}

export function immichBindingRoutes(deps) {
  const { media } = deps;
  const im = media.immich;
  const r = new Hono();
  r.use('*', mediaAuth(deps).login);
  r.use('*', requireSession());

  r.get('/binding', handle(async (c) => c.json(await im.binding.status(c.get('userId'), { live: true }))));

  r.put('/binding', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) throw bad('请提交 Immich 邮箱和密码，或者一把 API 密钥');
    if (body.reconnect !== undefined && typeof body.reconnect !== 'boolean') throw bad('reconnect 只能是 true 或 false');
    const reconnect = body.reconnect === true;
    const userId = c.get('userId');
    if (body.apiKey !== undefined) {
      if (typeof body.apiKey !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(body.apiKey.trim()) || body.email !== undefined || body.password !== undefined) throw bad('请粘贴一把 API 密钥');
      await im.binding.bindWithKey(userId, body.apiKey.trim(), { reconnect });
    } else {
      const { email, password } = body;
      if (typeof email !== 'string' || !email.trim() || email.length > 320) throw bad('请输入 Immich 邮箱');
      if (typeof password !== 'string' || !password || password.length > 1024) throw bad('请输入 Immich 密码');
      await im.binding.bindWithPassword(userId, email.trim(), password, { reconnect });
    }
    return c.json(await im.binding.status(userId, { live: true }));
  }));

  r.post('/binding/rotate', handle(async (c) => {
    await im.binding.rotate(c.get('userId'));
    return c.json(await im.binding.status(c.get('userId'), { live: true }));
  }));

  r.delete('/binding', handle(async (c) => {
    await im.binding.unbind(c.get('userId'));
    return c.json(await im.binding.status(c.get('userId')));
  }));

  return r;
}

export function adminImmichRoutes(deps) {
  const { media, store } = deps;
  const im = media.immich;
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);
  r.use('*', auth.admin);

  const urlOf = async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || typeof body.url !== 'string' || !body.url.trim() || body.url.length > 2048) throw new MediaError(400, 'bad_media_url', '请填写 Immich 地址');
    return body.url.trim();
  };

  r.post('/immich/test', handle(async (c) => c.json(await im.testConnection(await urlOf(c)))));

  r.put('/immich', handle(async (c) => {
    const { warnings } = await im.connect(await urlOf(c), c.get('userId'));
    return c.json({ ...(await adminMediaView(deps)), warnings });
  }));

  r.delete('/immich', handle(async (c) => {
    im.disconnect();
    return c.json(await adminMediaView(deps, { live: false }));
  }));

  // 原生 Immich /share 入口的 NWeb 保护开关。默认关闭；打开时必须显式给一个
  // 只含 HTTPS origin 的公开域名，避免生成指向内网地址的匿名链接。
  r.get('/share-links', handle(async (c) => {
    const cfg = im.shareLinksConfig();
    return c.json({ enabled: cfg.enabled, publicOrigin: cfg.publicOrigin });
  }));

  r.put('/share-links', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || Object.keys(body).some((key) => !['enabled', 'publicOrigin'].includes(key)) ||
        typeof body.enabled !== 'boolean' || !Object.hasOwn(body, 'publicOrigin')) {
      throw bad('请提交 enabled 和 publicOrigin');
    }
    if (body.publicOrigin !== null && typeof body.publicOrigin !== 'string') throw bad('publicOrigin 必须是 HTTPS 地址或 null');
    const publicOrigin = normalizeShareOrigin(body.publicOrigin, deps.config.privateShareHostPattern);
    if (body.publicOrigin !== null && !publicOrigin) throw bad('publicOrigin 必须是只含 HTTPS origin 的公开域名');
    const internalOrigins = [deps.config.publicOrigin, im.immichConfig()?.url]
      .map((origin) => normalizeShareOrigin(origin)).filter(Boolean);
    if (publicOrigin && internalOrigins.includes(publicOrigin)) throw bad('publicOrigin 不能是 NWeb 或 Immich 的内部入口');
    if (body.enabled && !publicOrigin) throw bad('打开分享链接前必须配置 HTTPS 公开域名');
    const cfg = im.setShareLinksConfig({ enabled: body.enabled, publicOrigin }, c.get('userId'));
    return c.json({ enabled: cfg.enabled, publicOrigin: cfg.publicOrigin });
  }));

  r.delete('/immich/bindings/:userId', handle(async (c) => {
    const raw = c.req.param('userId');
    if (!/^[1-9]\d{0,15}$/.test(raw) || !store.users.getById(Number(raw))) throw new MediaError(404, 'user_not_found', '没有这个用户');
    await im.binding.forceUnbind(Number(raw));
    return c.json(await adminMediaView(deps, { live: false }));
  }));

  // 照片来源。请求体里有 source 才归这里；旧写法（只有 libraryId / public）让给后面原有的处理函数。
  r.put('/photos', handle(async (c, next) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || !Object.hasOwn(body, 'source')) return next();
    const adminId = c.get('userId');
    if (body.source === 'immich') {
      if (Object.keys(body).some((k) => !['source', 'withPartners', 'readState', 'allowTrash'].includes(k))) throw bad('只能设置 source、withPartners、readState 和 allowTrash');
      if (body.withPartners !== undefined && typeof body.withPartners !== 'boolean') throw bad('withPartners 只能是 true 或 false');
      if (body.readState !== undefined && !PHOTO_MARK_SCHEMES.includes(body.readState)) throw bad(`readState 只能是 ${PHOTO_MARK_SCHEMES.join('、')}`);
      if (body.allowTrash !== undefined && typeof body.allowTrash !== 'boolean') throw bad('allowTrash 只能是 true 或 false');
      im.setPhotosSource({ withPartners: body.withPartners, readState: body.readState, allowTrash: body.allowTrash }, adminId);
    } else if (body.source === 'emby') {
      if (Object.keys(body).some((k) => !['source', 'libraryId', 'public'].includes(k))) throw bad('只能设置 source、libraryId 和 public');
      if (typeof body.libraryId !== 'string' || !isValidItemId(body.libraryId)) throw new MediaError(400, 'library_not_found', '没有这个库');
      if (body.public !== undefined && typeof body.public !== 'boolean') throw bad('public 只能是 true 或 false');
      if (!media.embyConfig()) throw new MediaError(503, 'media_not_configured', '管理员还没有连接 Emby');
      media.setPhotos(body.libraryId, await media.allLibraries(), adminId, { public: body.public === true });
      im.clearCaches();
    } else if (body.source === null) {
      media.setPhotos(null, [], adminId);
      im.clearCaches();
    } else {
      throw bad('source 只能是 immich、emby 或 null');
    }
    return c.json(await adminMediaView(deps, { live: false }));
  }));

  return r;
}

export function immichPhotoRoutes(deps) {
  const { media } = deps;
  const im = media.immich;
  const people = createImmichPeopleModule({immich: im});
  const r = new Hono();
  r.use('*', mediaAuth(deps).login);

  const active = () => im.active();
  // 来源不是 Immich：旧接口让给后面的 Emby 版；只有 Immich 才有的新接口回 404 feature_unavailable。
  const shared = (fn) => handle(async (c, next) => (active() ? fn(c) : next()));
  const only = (fn) => handle(async (c) => { if (!active()) throw im.ERR.featureUnavailable(); return fn(c); });

  const viewer = (c) => im.viewer(c.get('userId'));

  function queryOf(c) {
    const k = c.req.query('kind') ?? 'all';
    if (!['all', '', 'photo', 'video'].includes(k)) throw badField('kind', 'kind 只能是 all、photo 或 video');
    const order = c.req.query('order') ?? 'desc';
    if (order !== 'desc' && order !== 'asc') throw badField('order', 'order 只能是 desc 或 asc');
    const orderByRaw = c.req.query('orderBy');
    const orderBy = orderByRaw === undefined || orderByRaw === '' ? 'takenAt' : orderByRaw;
    if (!['takenAt', 'createdAt', 'taken', 'added'].includes(orderBy)) throw badField('orderBy', 'orderBy 只能是 takenAt 或 createdAt');
    const favRaw = c.req.query('fav');
    if (favRaw !== undefined && !['1', '0', 'true', 'false', ''].includes(favRaw)) throw badField('fav', 'fav 只能是 1 或 0');
    const pRaw = c.req.query('partners');
    if (pRaw !== undefined && !['1', '0', 'true', 'false', ''].includes(pRaw)) throw badField('partners', 'partners 只能是 1 或 0');
    const albumId = c.req.query('albumId');
    if (albumId !== undefined && albumId !== '' && !isValidItemId(albumId)) throw new MediaError(404, 'album_not_found', '没有这个相册');
    const personId = c.req.query('personId');
    const bbox = c.req.query('bbox');
    if (personId !== undefined && !isValidItemId(personId)) throw badField('personId');
    if (bbox !== undefined) {
      const parts = bbox.split(',');
      const values = parts.map(Number);
      if (parts.length !== 4 || parts.some((x) => !x.trim()) || values.some((x) => !Number.isFinite(x))) throw badField('bbox');
      const [w, s, e, n] = values;
      if (w < -180 || e > 180 || s < -90 || n > 90 || w > e || s > n || e - w > 90 || n - s > 90) throw badField('bbox');
    }
    if ((personId && bbox) || (albumId && (personId || bbox))) throw badField(albumId ? 'albumId' : 'bbox');
    return {
      kind: k === 'photo' || k === 'video' ? k : undefined, order,
      orderBy: orderBy === 'added' ? 'createdAt' : orderBy === 'taken' ? 'takenAt' : orderBy,
      fav: favRaw === '1' || favRaw === 'true',
      partners: pRaw === undefined || pRaw === '' ? undefined : pRaw === '1' || pRaw === 'true', albumId: albumId || undefined, personId, bbox,
    };
  }

  const jsonWithEtag = (c, value) => {
    const body = JSON.stringify(value);
    const etag = `W/"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
    const headers = { etag, 'cache-control': 'private, no-cache' };
    if (inm(c.req.header('if-none-match'), etag)) return new Response(null, { status: 304, headers });
    return new Response(body, { status: 200, headers: { ...headers, 'content-type': 'application/json; charset=UTF-8' } });
  };

  const restViewer = (c, access = 'read') => {
    const who = c.get('viewer');
    if (who?.via === 'token' && !satisfies(who.scopes ?? [], {kind:'scope',module:'photos',access})) {
      throw new MediaError(403,'token_scope','这个访问令牌没有所需的照片权限');
    }
    return viewer(c);
  };
  const bodyWith = async (c, field) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body,field)) throw badField(field);
    return body[field];
  };

  function sharedLinkDate(value, field) {
    if (value === null || value === undefined) return value;
    return zonedDate(value, field);
  }

  function sharedLinkBody(body, create = false) {
    if (!isPlainObject(body)) throw bad('分享链接参数必须是一个对象');
    const allowed = create
      ? ['type', 'assetIds', 'albumId', 'description', 'password', 'slug', 'expiresAt', 'allowDownload', 'allowUpload', 'showMetadata']
      : ['description', 'password', 'slug', 'expiresAt', 'allowDownload', 'allowUpload', 'showMetadata'];
    const unknown = Object.keys(body).find((key) => !allowed.includes(key));
    if (unknown) throw badField(unknown);
    const out = {};
    if (create) {
      if (body.type !== 'INDIVIDUAL' && body.type !== 'ALBUM') throw badField('type', 'type 只能是 INDIVIDUAL 或 ALBUM');
      out.type = body.type;
      if (body.type === 'INDIVIDUAL') {
        if (!Array.isArray(body.assetIds) || body.assetIds.length < 1 || body.assetIds.length > 500 ||
            body.assetIds.some((id) => typeof id !== 'string' || !isValidItemId(id)) ||
            new Set(body.assetIds).size !== body.assetIds.length || body.albumId !== undefined) throw badField('assetIds');
        out.assetIds = [...body.assetIds];
      } else {
        if (typeof body.albumId !== 'string' || !isValidItemId(body.albumId) || body.assetIds !== undefined) throw badField('albumId');
        out.albumId = body.albumId;
      }
    }
    if (body.description !== undefined) {
      if (body.description !== null && (typeof body.description !== 'string' || body.description.length > 2000 || /[\u0000-\u001f\u007f]/.test(body.description))) throw badField('description');
      out.description = body.description;
    }
    if (body.password !== undefined) {
      if (body.password !== null && (typeof body.password !== 'string' || body.password.length < 1 || body.password.length > 1024 || /[\u0000-\u001f\u007f]/.test(body.password))) throw badField('password');
      out.password = body.password;
    }
    if (body.slug !== undefined) {
      if (body.slug !== null && (typeof body.slug !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(body.slug))) throw badField('slug');
      out.slug = body.slug;
    }
    if (body.expiresAt !== undefined) out.expiresAt = sharedLinkDate(body.expiresAt, 'expiresAt');
    for (const field of ['allowDownload', 'allowUpload', 'showMetadata']) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'boolean') throw badField(field);
        out[field] = body[field];
      }
    }
    if (!create && !Object.keys(out).length) throw bad('请提交要修改的分享链接设置');
    return out;
  }

  const sharedLinkId = (id) => {
    if (!isValidItemId(id)) throw new MediaError(404, 'shared_link_not_found', '没有这个分享链接');
    return id;
  };

  // 9.2：使用 Immich 原生 /shared-links。关闭匿名入口后保留列表和撤销，
  // 但不允许继续创建/编辑会延长暴露面的链接。
  r.get('/shared-links', only(async (c) => {
    const items = await im.listSharedLinks(restViewer(c));
    c.header('cache-control', 'private, no-store');
    return c.json({ items });
  }));
  r.post('/shared-links', only(async (c) => {
    const body = sharedLinkBody(await c.req.json().catch(() => null), true);
    const item = await im.createSharedLink(restViewer(c, 'write'), body);
    c.header('cache-control', 'private, no-store');
    return c.json(item, 201);
  }));
  r.patch('/shared-links/:id', only(async (c) => {
    const body = sharedLinkBody(await c.req.json().catch(() => null));
    const item = await im.updateSharedLink(restViewer(c, 'write'), sharedLinkId(c.req.param('id')), body);
    c.header('cache-control', 'private, no-store');
    return c.json(item);
  }));
  r.delete('/shared-links/:id', only(async (c) => {
    const result = await im.deleteSharedLink(restViewer(c, 'write'), sharedLinkId(c.req.param('id')));
    c.header('cache-control', 'private, no-store');
    return c.json(result);
  }));

  const metadataPatch = async (c, { batch = false } = {}) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) throw badField('body');
    const allowed = new Set(['description', 'dateTimeOriginal', 'dateTimeRelative', 'timeZone', 'latitude', 'longitude', 'rating']);
    if (Object.keys(body).some((key) => !allowed.has(key) && !(batch && key === 'ids'))) throw badField('body');
    const patch = {};
    if (batch) {
      if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500 || body.ids.some((id) => !isValidItemId(id))) throw badField('ids');
      patch.ids = [...new Set(body.ids.map((id) => id.toLowerCase()))];
    }
    if (Object.hasOwn(body, 'description')) {
      if (typeof body.description !== 'string' || [...body.description].length > 5000) throw badField('description');
      patch.description = body.description;
    }
    if (Object.hasOwn(body, 'dateTimeOriginal')) {
      if (typeof body.dateTimeOriginal !== 'string' || body.dateTimeOriginal.length > 128 || !Number.isFinite(Date.parse(body.dateTimeOriginal))) throw badField('dateTimeOriginal');
      patch.dateTimeOriginal = body.dateTimeOriginal;
    }
    if (Object.hasOwn(body, 'dateTimeRelative')) {
      if (!Number.isSafeInteger(body.dateTimeRelative) || body.dateTimeRelative < -Number.MAX_SAFE_INTEGER || body.dateTimeRelative > Number.MAX_SAFE_INTEGER) throw badField('dateTimeRelative');
      patch.dateTimeRelative = body.dateTimeRelative;
    }
    if (Object.hasOwn(body, 'timeZone')) {
      if (typeof body.timeZone !== 'string' || body.timeZone.length > 128 || !/^[A-Za-z0-9._+\/-]+$/.test(body.timeZone)) throw badField('timeZone');
      patch.timeZone = body.timeZone;
    }
    const hasLat = Object.hasOwn(body, 'latitude');
    const hasLng = Object.hasOwn(body, 'longitude');
    if (hasLat !== hasLng) throw badField(hasLat ? 'longitude' : 'latitude');
    if (hasLat) {
      if (typeof body.latitude !== 'number' || !Number.isFinite(body.latitude) || body.latitude < -90 || body.latitude > 90 ||
          typeof body.longitude !== 'number' || !Number.isFinite(body.longitude) || body.longitude < -180 || body.longitude > 180) throw badField('latitude');
      patch.latitude = body.latitude;
      patch.longitude = body.longitude;
    }
    if (Object.hasOwn(body, 'rating')) {
      // The current Immich contract is unrated (null) or 1–5 stars.  -1 was
      // NWEB's retired "reject" value; old assets are read as unrated, but a
      // new write must never send that value back to Immich.
      if (body.rating !== null && (!Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5)) throw badField('rating');
      patch.rating = body.rating;
    }
    if (!Object.keys(patch).some((key) => key !== 'ids')) throw badField('body');
    return patch;
  };
  const validateAssetIdsBody = (body, { allowAlbum = false } = {}) => {
    if (!isPlainObject(body)) throw badField('body');
    const allowed = allowAlbum ? ['ids', 'albumId', 'archiveName', 'edited'] : ['ids', 'archiveName', 'edited'];
    if (Object.keys(body).some((key) => !allowed.includes(key))) throw badField('body');
    if (body.albumId !== undefined && (!allowAlbum || !isValidItemId(body.albumId))) throw badField('albumId');
    if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 5000 || body.ids.some((id) => !isValidItemId(id)))) throw badField('ids');
    if (body.albumId === undefined && (!Array.isArray(body.ids) || body.ids.length < 1)) throw badField('ids');
    if (body.archiveName !== undefined && (typeof body.archiveName !== 'string' || body.archiveName.length > 200 || !body.archiveName.trim())) throw badField('archiveName');
    if (body.edited !== undefined && typeof body.edited !== 'boolean') throw badField('edited');
    return { ...body, ...(body.ids ? { ids: [...new Set(body.ids.map((id) => id.toLowerCase()))] } : {}) };
  };
  const assetIdsBody = async (c, options = {}) => validateAssetIdsBody(await c.req.json().catch(() => null), options);
  r.get('/archive', only(async c => jsonWithEtag(c,await im.archive(restViewer(c),queryOf(c)))));
  r.get('/archive/:key', only(async c => {
    const key = c.req.param('key');
    if (!isBucketKey(key)) throw badField('key');
    return jsonWithEtag(c,await im.archive(restViewer(c),queryOf(c),key));
  }));
  r.put('/:id/archive', only(async c => {
    const v = restViewer(c,'write');
    const archived = await bodyWith(c,'archived');
    if (typeof archived !== 'boolean') throw badField('archived');
    return c.json(await im.setArchive(v,requireItemId(c.req.param('id')),archived));
  }));
  r.get('/:id/stack', only(async c => c.json(await im.getStack(restViewer(c),requireItemId(c.req.param('id'))))));
  r.post('/stacks', only(async c => {
    const v = restViewer(c,'write');
    const ids = await bodyWith(c,'ids');
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 500 || ids.some(id => !isValidItemId(id)) || new Set(ids.map(id => id.toLowerCase())).size !== ids.length) throw badField('ids');
    return c.json(await im.changeStack(v,'build',{ids:ids.map(id=>id.toLowerCase())}),201);
  }));
  r.patch('/stacks/:id', only(async c => {
    const v = restViewer(c,'write');
    const primaryId = await bodyWith(c,'primaryId');
    if (!isValidItemId(primaryId)) throw badField('primaryId');
    return c.json(await im.changeStack(v,'primary',{id:requireItemId(c.req.param('id')),primaryId:primaryId.toLowerCase()}));
  }));
  r.delete('/stacks/:id', only(async c => c.json(await im.changeStack(restViewer(c,'write'),'dissolve',{id:requireItemId(c.req.param('id'))}))));
  for (const row of ['people','places']) r.get(`/search/${row}`, only(async c => {
    const query = c.req.query();
    const {partners,limit='20'} = query;
    if (Object.keys(query).some(k=>!['partners','limit'].includes(k)) || (partners !== undefined && !['0','1'].includes(partners))) throw badField('partners');
    if (!/^[1-9]\d*$/.test(limit) || Number(limit)>100) throw badField('limit');
    return jsonWithEtag(c,await im.searchLanding(restViewer(c),row,{partners:partners===undefined?undefined:partners==='1',limit:Number(limit)}));
  }));
  // 编辑器的地名候选与发现页的 /search/places 分开，避免把「已有城市」列表
  // 当成地理编码结果；上游仍严格走 Immich v3.4.1 的 GET /search/places。
  r.get('/places', only(async (c) => {
    const name = c.req.query('name');
    if (typeof name !== 'string' || !name.trim() || [...name].length > 200 || Object.keys(c.req.query()).some((key) => key !== 'name')) throw badField('name');
    return c.json(await im.searchPlaces(restViewer(c, 'read'), name.trim()));
  }));

  // ---- 时间线（新） ----
  r.get('/map/markers', only(async (c) => {
    const bool = (key, fallback) => {
      const value = c.req.query(key);
      if (value === undefined) return fallback;
      if (value !== '0' && value !== '1') throw badField(key);
      return value === '1';
    };
    const takenAfter = zonedDate(c.req.query('takenAfter'), 'takenAfter');
    const takenBefore = zonedDate(c.req.query('takenBefore'), 'takenBefore');
    if (takenAfter && takenBefore && Date.parse(takenAfter) > Date.parse(takenBefore)) throw badField('takenBefore');
    const query = { fav: bool('fav', false), partners: bool('partners', undefined), sharedAlbums: bool('sharedAlbums', false), takenAfter, takenBefore };
    const response = jsonWithEtag(c, await im.markers(viewer(c), query));
    response.headers.set('vary', 'Accept-Encoding');
    if (response.status !== 200 || !acceptsGzip(c.req.header('accept-encoding'))) return response;
    const compressed = await gzipAsync(Buffer.from(await response.arrayBuffer()));
    response.headers.set('content-encoding', 'gzip');
    return new Response(compressed, { status: 200, headers: response.headers });
  }));
  r.get('/people', only(async (c) => {
    const hidden = c.req.query('hidden') ?? 'exclude';
    const rawLimit = c.req.query('limit');
    if (!['exclude', 'include', 'only'].includes(hidden)) throw badField('hidden');
    if (rawLimit !== undefined && (!/^[1-9]\d*$/.test(rawLimit) || Number(rawLimit) > 100)) throw badField('limit');
    return c.json(await im.people(viewer(c), { hidden, limit: rawLimit === undefined ? 60 : Number(rawLimit), cursor: c.req.query('cursor') }));
  }));
  r.get('/people/:id/thumb', only(async (c) => {
    const v = viewer(c);
    if (!im.features(v.userId).people) throw im.ERR.featureUnavailable();
    const tag = c.req.query('v');
    if (!isValidTag(tag)) throw badField('v');
    const etag = tag ? `"${tag}"` : null;
    if (etag && etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': imageCacheHeader(tag) } });
    const res = await im.personThumb(v, c.req.param('id'), requestInfo(c));
    if (!/^image\//i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      throw new MediaError(502, 'immich_error', 'Immich 出错了，请稍后再试');
    }
    return proxyResponse(res, { cache: imageCacheHeader(tag), ...(etag ? { etag } : {}) });
  }));
  r.get('/people/:id', only(async (c) => c.json(await im.personDetail(viewer(c), c.req.param('id')))));
  r.patch('/people/:id', only(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || !Object.keys(body).length) throw badField('body');
    const unknown = Object.keys(body).find((k) => !['name', 'birthDate', 'hidden', 'fav', 'featureFaceAssetId'].includes(k));
    if (unknown) throw badField(unknown);
    const patch = {};
    if (Object.hasOwn(body, 'name')) {
      if (typeof body.name !== 'string' || [...body.name.trim()].length > 100) throw badField('name');
      patch.name = body.name.trim();
    }
    if (Object.hasOwn(body, 'birthDate')) {
      const d = body.birthDate;
      if (!validBirthDate(d)) throw badField('birthDate');
      patch.birthDate = d;
    }
    for (const [field, target] of [['hidden', 'isHidden'], ['fav', 'isFavorite']]) {
      if (Object.hasOwn(body, field)) {
        if (typeof body[field] !== 'boolean') throw badField(field);
        patch[target] = body[field];
      }
    }
    if (Object.hasOwn(body, 'featureFaceAssetId')) {
      patch.featureFaceAssetId = requireItemId(body.featureFaceAssetId);
    }
    return c.json(await people.update(viewer(c), c.req.param('id'), patch));
  }));
  r.post('/people/merge', only(async c => {
    const body = await c.req.json().catch(() => null);
    return c.json(await people.merge(viewer(c), body?.ids));
  }));
  r.post('/:id/faces', only(async c => {
    const id = requireItemId(c.req.param('id'));
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || (body.assetId !== undefined && body.assetId !== id)) throw badField('assetId');
    return c.json(await people.createFace(viewer(c), {...body, assetId: id}), 201);
  }));
  r.put('/:id/faces/:faceId', only(async c => {
    const body = await c.req.json().catch(() => null);
    return c.json(await people.reassignFace(viewer(c), c.req.param('id'), c.req.param('faceId'), body?.personId));
  }));
  r.delete('/:id/faces/:faceId', only(async c =>
    c.json(await people.deleteFace(viewer(c), c.req.param('id'), c.req.param('faceId')))));
  r.get('/timeline', only(async (c) => {
    const v = viewer(c); const q = queryOf(c);
    if (q.personId) await im.getPerson(v, q.personId);
    if (q.bbox && !im.features(v.userId).map) throw im.ERR.featureUnavailable();
    return jsonWithEtag(c, await im.timeline(v, q));
  }));

  r.get('/timeline/:key', only(async (c) => {
    const key = c.req.param('key');
    if (!isBucketKey(key)) throw badField('key', '桶的写法是那个月的第一天，例如 2026-11-01');
    const v = viewer(c); const q = queryOf(c);
    if (q.personId) await im.getPerson(v, q.personId);
    if (q.bbox && !im.features(v.userId).map) throw im.ERR.featureUnavailable();
    const rawLimit = c.req.query('limit');
    const rawCursor = c.req.query('cursor');
    if (rawLimit !== undefined || rawCursor !== undefined) {
      const limit = parseLimit(rawLimit, 200, MAX_PAGE);
      if (rawCursor !== undefined && rawCursor !== '') {
        const decoded = decodeCursor(rawCursor);
        if (!decoded || decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0) throw badField('cursor', '游标不对');
      }
      return c.json(await im.bucketPage(v, key, q, { limit, cursor: rawCursor || null }));
    }
    return jsonWithEtag(c, await im.bucket(v, key, q));
  }));

  // ---- 元数据、相似、下载、头像 ----
  r.patch('/batch', only(async (c) => {
    const patch = await metadataPatch(c, { batch: true });
    const { ids, ...changes } = patch;
    return c.json(await im.batchMetadata(restViewer(c, 'write'), ids, changes));
  }));
  r.patch('/:id/metadata', only(async (c) => {
    const patch = await metadataPatch(c);
    return c.json(await im.updateMetadata(restViewer(c, 'write'), requireItemId(c.req.param('id')), patch));
  }));
  const similarRequest = async (c, id) => {
    const raw = c.req.query('limit');
    const limit = raw === undefined ? 24 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badField('limit');
    return c.json(await im.similar(restViewer(c, 'read'), requireItemId(id), limit));
  };
  r.get('/:id/similar', only(async (c) => similarRequest(c, c.req.param('id'))));
  r.post('/download/info', only(async (c) => {
    const body = await assetIdsBody(c, { allowAlbum: true });
    return c.json(await im.downloadInfo(restViewer(c, 'read'), { assetIds: body.ids, albumId: body.albumId }));
  }));
  const archiveBody = async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    if (contentType.toLowerCase().startsWith('application/x-www-form-urlencoded') || contentType.toLowerCase().startsWith('multipart/form-data')) {
      const form = await c.req.formData();
      const json = form.get('json');
      if (typeof json === 'string' && json.trim()) {
        try { return validateAssetIdsBody(JSON.parse(json), { allowAlbum: false }); } catch (err) { if (err instanceof MediaError) throw err; throw badField('json'); }
      }
      let ids = form.getAll('ids').filter((value) => typeof value === 'string');
      if (ids.length === 1 && ids[0].trim().startsWith('[')) {
        try { ids = JSON.parse(ids[0]); } catch { throw badField('ids'); }
      }
      const edited = form.get('edited');
      return validateAssetIdsBody({ ids, archiveName: form.get('archiveName') ?? undefined, edited: edited === null ? undefined : edited === 'true' }, { allowAlbum: false });
    }
    return assetIdsBody(c, { allowAlbum: false });
  };
  r.post('/download/archive', only(async (c) => {
    const body = await archiveBody(c);
    const response = await im.downloadArchive(restViewer(c, 'read'), {
      assetIds: body.ids, archiveName: body.archiveName, edited: body.edited,
    }, requestInfo(c));
    const output = proxyResponse(response, { cache: 'private, no-store' });
    output.headers.set('content-disposition', "attachment; filename=\"photos.zip\"; filename*=UTF-8''photos.zip");
    return output;
  }));
  const profileId = async (c, id) => c.json(await im.setProfileImage(restViewer(c, 'write'), requireItemId(id)));
  r.post('/:id/profile-image', only(async (c) => profileId(c, c.req.param('id'))));

  // ---- 旧的游标式网格 ----
  r.get('/', shared(async (c) => {
    const view = c.req.query('view') ?? 'grid';
    if (view !== 'grid' && view !== 'fav') throw bad('view 只能是 grid 或 fav');
    for (const field of ['personId', 'bbox']) if (c.req.query(field) !== undefined) throw badField(field);
    const q = queryOf(c);
    const limit = parseLimit(c.req.query('limit'), PAGE, MAX_PAGE);
    return c.json(await im.grid(viewer(c), { query: { ...q, fav: view === 'fav' || q.fav }, cursor: c.req.query('cursor'), limit }));
  }));

  // BI2 的 /folders 在 photos-search.mjs 中先于本路由挂载。

  // ---- 详情 ----
  r.get('/:id/faces', only(async (c) => c.json(await im.faces(viewer(c), requireItemId(c.req.param('id'))))));
  r.get('/:id/ocr', only(async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await im.ocr(viewer(c), requireItemId(c.req.param('id'))));
  }));
  r.get('/:id', shared(async (c) => c.json(await im.detail(viewer(c), requireItemId(c.req.param('id'))))));

  // A photo can become private without changing its thumbnail version.
  // Keep validators, but re-check visibility before the browser reuses stored media.
  r.get('/:id/image', shared(async (c) => {
    const id = requireItemId(c.req.param('id'));
    const size = c.req.query('size') ?? 'thumb';
    const tag = c.req.query('v');
    if (!['thumb', 'preview', 'full', 'original'].includes(size) || !isValidTag(tag)) throw bad('图片尺寸只能是 thumb、preview、full 或 original');
    const v = viewer(c);
    const it = await im.visibleItem(v, id, {fresh: !!c.req.header('if-none-match')});
    const own = it.ownerId === v.me;
    const cache = own ? 'private, no-cache' : 'private, no-store';
    if (size === 'original') {
      const res = await im.image(v, id, 'original', requestInfo(c));
      const out = proxyResponse(res, { cache });
      // 原件一律当下载给（文件名不带出去：浏览器用地址里的条目号）。
      if (!out.headers.has('content-disposition')) out.headers.set('content-disposition', 'attachment');
      return out;
    }
    const etag = `"${id}.${size}.${tag || '0'}"`;
    if (own && etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': cache } });
    const res = await im.image(v, id, size, requestInfo(c));
    return proxyResponse(res, { cache, ...(own ? { etag } : {}) });
  }));

  // ---- 视频 ----
  r.get('/:id/stream', shared(async (c) => {
    const id = requireItemId(c.req.param('id'));
    const mode = c.req.query('mode') ?? 'auto';
    if (mode !== 'auto' && mode !== 'direct') throw bad('mode 只能是 auto 或 direct');
    const v = viewer(c);
    const it = await im.visibleItem(v, id, {fresh: !!c.req.header('if-none-match')});
    const res = await im.video(v, id, mode, requestInfo(c));
    return proxyResponse(res, { cache: it.ownerId === v.me && !it.revision ? 'private, max-age=3600' : 'private, no-store' });
  }));

  r.get('/:id/live', only(async (c) => {
    const id = requireItemId(c.req.param('id'));
    const v = viewer(c);
    const it = await im.visibleItem(v, id, {fresh: !!c.req.header('if-none-match')});
    const res = await im.live(v, id, requestInfo(c));
    return proxyResponse(res, { cache: it.ownerId === v.me && !it.revision ? 'private, max-age=3600' : 'private, no-store' });
  }));

  r.get('/:id/hls/:player/*', shared(async (c) => {
    const { id, player } = c.req.param();
    const file = c.req.path.split('/hls/')[1]?.split('/').slice(1).join('/');
    const res = await im.videoHls(viewer(c), requireItemId(id), player, file, requestInfo(c));
    return proxyResponse(res, { cache: 'private, no-store' });
  }));
  r.delete('/:id/hls/:player', shared(async (c) => {
    const { id, player } = c.req.param();
    await im.videoHls(viewer(c), requireItemId(id), player, null, requestInfo(c));
    return c.body(null, 204);
  }));
  r.get('/:id/hls/*', shared(async () => { throw im.ERR.featureUnavailable(); }));

  // Immich 没有「正在播放」：不转发，恒 204。
  r.post('/:id/progress', shared(async (c) => { viewer(c); requireItemId(c.req.param('id')); return c.body(null, 204); }));

  r.delete('/', only(async(c)=>{
    const body=await c.req.json().catch(()=>null);
    if(!isPlainObject(body) || Object.keys(body).some(k=>k !== 'ids' && !(deps.config.phoneSync===true&&k==='phoneCleanupConfirmations')) || !Array.isArray(body.ids) || !body.ids.length || body.ids.length>500 || body.ids.some(id=>typeof id !== 'string' || !isValidItemId(id))) throw bad('ids 是 1 到 500 个条目号，不支持强制或永久删除');
    if(body.phoneCleanupConfirmations!==undefined&&(!isPlainObject(body.phoneCleanupConfirmations)||Object.entries(body.phoneCleanupConfirmations).some(([id,value])=>!body.ids.includes(id)||typeof value!=='string'||!/^[0-9a-f]{64}$/.test(value))))throw bad('手机清理确认无效');
    return c.json(await im.trash(viewer(c),[...new Set(body.ids)],{phoneCleanupConfirmations:body.phoneCleanupConfirmations}));
  }));

  // ---- 批量（新） ----
  r.put('/batch', only(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) throw bad('请求体必须是一个对象');
    if (Object.keys(body).some((k) => !['ids', 'fav', 'read', 'archived'].includes(k))) throw bad('只能设置 ids、fav、read、archived');
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || ids.some((x) => typeof x !== 'string' || !isValidItemId(x))) throw bad('ids 是 1 到 500 个条目号');
    if (body.fav === undefined && body.read === undefined && body.archived === undefined) throw bad('请说明要改收藏还是已读');
    if (body.fav !== undefined && typeof body.fav !== 'boolean') throw bad('fav 只能是 true 或 false');
    if (body.read !== undefined && typeof body.read !== 'boolean') throw bad('read 只能是 true 或 false');
    if (body.archived !== undefined && typeof body.archived !== 'boolean') throw bad('archived 只能是 true 或 false');
    return c.json(await im.batch(body.archived === undefined ? viewer(c) : restViewer(c,'write'), { ids: [...new Set(ids)], fav: body.fav, read: body.read, archived: body.archived }));
  }));

  // ---- 收藏、已读 ----
  r.put('/:id/fav', shared(async (c) => {
    const id = requireItemId(c.req.param('id'));
    const body = await c.req.json().catch(() => null);
    if (typeof body?.fav !== 'boolean') throw bad('请说明是收藏还是取消收藏');
    return c.json({ id, fav: await im.setFav(viewer(c), id, body.fav) });
  }));

  r.put('/:id/read', shared(async (c) => {
    const id = requireItemId(c.req.param('id'));
    const body = await c.req.json().catch(() => null);
    if (typeof body?.read !== 'boolean') throw bad('请说明是已读还是未读');
    return c.json({ id, read: await im.setRead(viewer(c), id, body.read) });
  }));

  return r;
}
