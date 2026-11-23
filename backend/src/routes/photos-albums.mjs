// BI2 相册：只使用当前成员的 Immich 身份；不返回上游错误正文。
import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { satisfies } from '../pat.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { normAsset, versionTag } from '../media/immich.mjs';
import { proxyResponse, requestInfo } from '../media/http.mjs';
const isValidItemId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

const bad = () => new MediaError(400, 'bad_request', '相册参数不正确');
const missing = () => new MediaError(404, 'album_not_found', '没有这个相册');
const forbidden = () => new MediaError(403, 'album_forbidden', '没有权限修改这个相册');
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const idsOf = ids => {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(x => typeof x !== 'string' || !isValidItemId(x))) throw bad();
  return [...new Set(ids)];
};
// Some album summaries contain assets: [] alongside a non-zero assetCount.
// Only treat an empty array as the contents when Immich also reports an empty album.
function hasAlbumContents(album) {
  return Array.isArray(album.assets) && (album.assets.length > 0 || album.assetCount === 0);
}
async function readableAssets(album, v, im, fromList) {
  if (fromList && album.assetCount !== 0) {
    album = await im.call(() => v.src.getAlbum(v.cred, album.id), { viewer: v });
  }
  if (hasAlbumContents(album)) {
    return im.albumVisibleRows(v, album, album.assets.map(normAsset));
  }

  // Album membership comes from the member's album timeline when detail omits assets.
  const query = { albumId: album.id, partners: false };
  const timeline = await im.timeline(v, query);
  const assets = [];
  for (const bucket of timeline.buckets) {
    const page = await im.bucket(v, bucket.key, query);
    for (const item of page.items) assets.push(item);
  }
  return assets;
}

async function project(a, v, im, fromList = false, photoEdit = null) {
  const owner = a?.albumUsers?.[0];
  const member = a?.albumUsers?.find(x => x.user?.id === v.me);
  if (!owner?.user?.id || !member || !['owner','editor','viewer'].includes(member.role)) throw missing();
  let assets;
  try {
    assets = await readableAssets(a, v, im, fromList);
  } catch (e) {
    if (!(e instanceof MediaError) || !['media_forbidden', 'immich_key_insufficient', 'media_not_found'].includes(e.code)) throw e;
    assets = [];
  }
  // Album and timeline readers already project each member to its logical ID.
  // Only Immich's stored cover pointer can still name a physical alias.
  const physicalCover = a.albumThumbnailAssetId;
  const requestedCover = physicalCover && (photoEdit?.identities.find(v.serverId, physicalCover)?.id ?? physicalCover);
  const item = assets.find((asset) => asset.id === requestedCover) ?? assets[0];
  let cover = null;
  if (item) {
    const tag = item.revision > 0 ? `edit-r${item.revision}` : versionTag(item.thumbhash);
    cover = { id: item.id, thumb: item.thumb ?? `/api/photos/${item.id}/image?size=thumb${tag ? '&v=' + tag : ''}` };
  }
  const dates = assets.map((item) => item.takenAt).filter((value) => typeof value === 'string' && Number.isFinite(Date.parse(value))).sort();
  const members = (a.albumUsers ?? [])
    .filter((entry) => entry?.user?.id && ['owner', 'editor', 'viewer'].includes(entry.role))
    .map((entry) => ({ id: entry.user.id, name: typeof entry.user.name === 'string' ? entry.user.name : '', role: entry.role }));
  const activityEnabled = a.isActivityEnabled === true;
  return { id:a.id, name:a.albumName, description:a.description ?? '', count:assets.length, cover,
    startAt:dates[0] ?? null, endAt:dates.at(-1) ?? null, updatedAt:a.updatedAt ?? null, shared:a.shared === true, role:member.role,
    owner:member.role === 'owner' ? null : {id:owner.user.id,name:owner.user.name}, order:a.order === 'asc' ? 'asc' : 'desc',
    members, isActivityEnabled: activityEnabled, activityEnabled };
}
function patchBody(body, create = false) {
  if (!object(body) || Object.keys(body).some(k => !(create ? ['name','description','ids'] : ['name','description','coverId','order','isActivityEnabled']).includes(k))) throw bad();
  const out = {};
  if (create || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 200) throw bad();
    out.albumName = body.name.trim();
  }
  if (body.description !== undefined) { if (typeof body.description !== 'string' || body.description.length > 2000) throw bad(); out.description = body.description || null; }
  if (body.ids !== undefined) out.assetIds = idsOf(body.ids);
  if (body.coverId !== undefined) { if (typeof body.coverId !== 'string' || !isValidItemId(body.coverId)) throw bad(); out.albumThumbnailAssetId = body.coverId; }
  if (body.order !== undefined) { if (!['asc','desc'].includes(body.order)) throw bad(); out.order=body.order; }
  if (body.isActivityEnabled !== undefined) { if (typeof body.isActivityEnabled !== 'boolean') throw bad(); out.isActivityEnabled = body.isActivityEnabled; }
  if (!Object.keys(out).length) throw bad();
  return out;
}
export function photosAlbumRoutes(deps) {
  const r = new Hono(), im = deps.media.immich, photoEdit = deps.media.photoEdit ?? null;
  r.use('*', mediaAuth(deps).login);
  const handle = fn => async c => {
    try { if (!im.active()) throw im.ERR.featureUnavailable(); return await fn(c,im.viewer(c.get('userId'))); }
    catch (e) { if (e instanceof MediaError) return apiError(c,e.status,e.code,e.message,e.headers,e.extra); if (e instanceof SourceError) return apiError(c,502,'immich_error','Immich 出错了，请稍后再试'); throw e; }
  };
  const call = (v,fn) => im.call(fn,{viewer:v});
  const userParam = (id) => id === 'me' || isValidItemId(id);
  function albumUsersBody(body) {
    if (!object(body) || Object.keys(body).some((key) => key !== 'albumUsers') || !Array.isArray(body.albumUsers) ||
        body.albumUsers.length < 1 || body.albumUsers.length > 100) throw bad();
    const albumUsers = body.albumUsers.map((entry) => {
      if (!object(entry) || Object.keys(entry).some((key) => !['userId', 'role'].includes(key)) ||
          !isValidItemId(entry.userId) || !['editor', 'viewer'].includes(entry.role ?? 'editor')) throw bad();
      return { userId: entry.userId, role: entry.role ?? 'editor' };
    });
    return { albumUsers };
  }
  const readViewer = (c, fallback) => {
    const who = c.get('viewer');
    if (who?.via === 'token' && !satisfies(who.scopes ?? [], { kind: 'scope', module: 'photos', access: 'read' })) {
      throw new MediaError(403, 'token_scope', '访问令牌权限不足');
    }
    return fallback;
  };
  async function get(v,id) {
    if (!isValidItemId(id)) throw missing();
    const a = await call(v,async () => { try { return await v.src.getAlbum(v.cred,id); } catch(e) { if (e instanceof SourceError && ['bad_request','not_found','forbidden'].includes(e.kind)) throw missing(); throw e; } });
    return project(a,v,im,false,photoEdit);
  }
  r.get('/',handle(async (c,v) => {
    const scope = c.req.query('scope') ?? 'all', q = c.req.query('q') ?? '';
    if (!['all','mine','shared'].includes(scope) || q.length > 200) throw bad();
    const rows = await call(v,() => v.src.listAlbums(v.cred));
    if (!Array.isArray(rows)) throw new SourceError('upstream');
    const items = (await Promise.all(rows.map(a => project(a,v,im,true,photoEdit)))).filter(a => (scope === 'all' || (scope === 'mine' ? a.role === 'owner' : a.shared)) && a.name.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
    return c.json({items});
  }));
  r.post('/',handle(async (c,v) => {
    const body=patchBody(await c.req.json().catch(() => null),true);
    if (body.assetIds?.length) await Promise.all(body.assetIds.map((id) => im.visibleItem(v, id)));
    return c.json(await project(await call(v,() => v.src.createAlbum(v.cred,body)),v,im,false,photoEdit),201);
  }));
  const changeItems = remove => handle(async (c,v) => {
    const id=c.req.param('id'), body=await c.req.json().catch(() => null);
    if (!object(body) || Object.keys(body).some(k => k !== 'ids')) throw bad();
    const ids=idsOf(body.ids), album=await get(v,id);
    if (!['owner','editor'].includes(album.role)) throw forbidden();
    // 添加前按当前成员的统一照片可见性检查；不能借相册写接口把陌生人的
    // 条目变成可见封面或后续直链。不可见项沿用相册批量接口的 skipped 形状，
    // 不让其中一张坏项把同批可加入的照片整批变成 404。移除不要求照片仍可见。
    const preSkipped = [];
    let writable = ids;
    if (!remove) {
      writable = [];
      for (const assetId of ids) {
        try { await im.visibleItem(v, assetId); writable.push(assetId); }
        catch (e) {
          if (e instanceof MediaError && e.code === 'media_not_found') preSkipped.push({ id: assetId, reason: 'not_found' });
          else throw e;
        }
      }
      if (!writable.length) return c.json({ added: [], skipped: preSkipped });
    }
    // 跟随手机相册：移出编辑过的照片时，原片和当前版一起移出（加入只加给的那一张）。
    const all=remove && deps.media.phoneSync ? deps.media.phoneSync.pairs.members(v.serverId,ids) : writable;
    const result=await call(v,() => v.src.albumAssets(v.cred,id,all,remove));
    if (!Array.isArray(result) || result.length !== all.length || new Set(result.map(x => x?.id)).size !== all.length || result.some(x => !all.includes(x?.id) || typeof x.success !== 'boolean')) throw new SourceError('upstream');
    im.clearCaches();
    if (remove) return c.json({removed:ids.filter(id => result.find(x => x.id === id).success)});
    const skipped = [...preSkipped, ...writable.filter(id => !result.find(x => x.id === id).success)
      .map(id => ({id,reason:result.find(x => x.id === id).error === 'duplicate' ? 'duplicate' : 'not_found'}))];
    skipped.sort((a,b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    return c.json({added:writable.filter(id => result.find(x => x.id === id).success), skipped});
  });
  r.put('/:id/items',changeItems(false));
  r.delete('/:id/items',changeItems(true));
  r.get('/:id/map-markers', handle(async (c,v) => {
    const id = c.req.param('id');
    if (!isValidItemId(id)) throw missing();
    const album = await im.call(() => v.src.getAlbum(v.cred, id), { viewer: v, requiredPermissions: ['album.read'] });
    const owner = album?.albumUsers?.[0];
    const member = album?.albumUsers?.find((entry) => entry.user?.id === v.me);
    if (!owner?.user?.id || !member || !['owner', 'editor', 'viewer'].includes(member.role)) throw missing();
    let assets;
    try {
      assets = await readableAssets(album, v, im, false);
    } catch (error) {
      if (!(error instanceof MediaError) || !['media_forbidden', 'immich_key_insufficient', 'media_not_found'].includes(error.code)) throw error;
      assets = [];
    }
    const visibleIds = new Set(assets.map((asset) => asset.id));
    const markers = await im.call(() => v.src.albumMapMarkers(v.cred, id), { viewer: v, requiredPermissions: ['album.read'] });
    return c.json(markers.filter((marker) => visibleIds.has(marker.id)));
  }));
  r.put('/:id/users', handle(async (c,v) => {
    const id = c.req.param('id');
    if (!isValidItemId(id)) throw missing();
    const { albumUsers } = albumUsersBody(await c.req.json().catch(() => null));
    const album = await call(v, () => v.src.addAlbumUsers(v.cred, id, albumUsers));
    im.clearCaches();
    return c.json(await project(album, v, im, false, photoEdit));
  }));
  r.put('/:id/user/:userId', handle(async (c,v) => {
    const id = c.req.param('id'), userId = c.req.param('userId'), body = await c.req.json().catch(() => null);
    if (!isValidItemId(id) || !userParam(userId) || !object(body) || Object.keys(body).length !== 1 ||
        !['editor', 'viewer'].includes(body.role)) throw bad();
    await call(v, () => v.src.updateAlbumUser(v.cred, id, userId, body.role));
    im.clearCaches();
    return new Response(null, { status: 204 });
  }));
  r.delete('/:id/user/:userId', handle(async (c,v) => {
    const id = c.req.param('id'), userId = c.req.param('userId');
    if (!isValidItemId(id) || !userParam(userId)) throw bad();
    await call(v, () => v.src.removeAlbumUser(v.cred, id, userId));
    im.clearCaches();
    return new Response(null, { status: 204 });
  }));
  // Immich 的整册下载仍由上游打 ZIP；NWeb 只做相册成员校验和流式转发。
  r.post('/:id/download/info', handle(async (c, v) => {
    const id = c.req.param('id');
    await get(v, id);
    return c.json(await im.downloadInfo(readViewer(c, v), { albumId: id }));
  }));
  r.post('/:id/download', handle(async (c, v) => {
    const id = c.req.param('id');
    await get(v, id);
    const body = await c.req.json().catch(() => ({}));
    if (!object(body) || Object.keys(body).some((key) => !['archiveName', 'edited'].includes(key)) ||
        (body.archiveName !== undefined && (typeof body.archiveName !== 'string' || !body.archiveName.trim() || body.archiveName.length > 200)) ||
        (body.edited !== undefined && typeof body.edited !== 'boolean')) throw bad();
    const response = await im.downloadArchive(readViewer(c, v), { albumId: id, archiveName: body.archiveName, edited: body.edited }, requestInfo(c));
    const output = proxyResponse(response, { cache: 'private, no-store' });
    output.headers.set('content-disposition', "attachment; filename=\"photos.zip\"; filename*=UTF-8''photos.zip");
    return output;
  }));
  r.get('/:id',handle(async (c,v) => c.json(await get(v,c.req.param('id')))));
  r.patch('/:id',handle(async (c,v) => {
    const id=c.req.param('id'), body=patchBody(await c.req.json().catch(() => null));
    if ((await get(v,id)).role !== 'owner') throw forbidden();
    const album = await call(v,() => v.src.updateAlbum(v.cred,id,body));
    im.clearCaches();
    return c.json(await project(album,v,im,false,photoEdit));
  }));
  r.delete('/:id',handle(async (c,v) => {
    const id=c.req.param('id'); if ((await get(v,id)).role !== 'owner') throw forbidden();
    await call(v,() => v.src.deleteAlbum(v.cred,id)); im.clearCaches(); return c.json({id,deleted:true});
  }));
  return r;
}
