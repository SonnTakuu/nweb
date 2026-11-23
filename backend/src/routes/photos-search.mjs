// BI2 搜索。上游路径与字段由 Immich 适配器处理，所有读取使用当前成员身份。
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mediaAuth } from './media.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { bucketRowFromAsset } from '../media/immich.mjs';
import { encodeCursor, decodeCursor } from '../media/util.mjs';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const bad = () => new MediaError(400,'bad_request','搜索参数不正确');
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
const textFields = {country:'country',state:'state',city:'city',make:'make',model:'model',lens:'lensModel'};
const SEARCH_UPSTREAM_ERROR = Object.freeze({ code: 'immich_search_unavailable', message: '照片服务暂时搜不了，稍后再试' });
function filtersOf(f = {}) {
  if (!object(f) || Object.keys(f).some(k => !['kind','fav','takenAfter','takenBefore','albumIds','personIds','tagIds','notInAlbum','partners',...Object.keys(textFields)].includes(k))) throw bad();
  const out = {visibility:{eq:'timeline'},trashedAt:{eq:null}};
  if (f.kind !== undefined) {if (!['photo','video'].includes(f.kind)) throw bad(); out.type={eq:f.kind === 'photo'?'IMAGE':'VIDEO'};}
  for (const k of ['fav','notInAlbum','partners']) if (f[k] !== undefined && typeof f[k] !== 'boolean') throw bad();
  if (f.fav !== undefined) out.isFavorite={eq:f.fav};
  if (f.notInAlbum !== undefined) out.hasAlbums={eq:!f.notInAlbum};
  for (const [k,up] of Object.entries(textFields)) if (f[k] !== undefined) {
    if (typeof f[k] !== 'string' || !f[k] || f[k].length>500) throw bad(); out[up]={eq:f[k]};
  }
  for (const [k,op] of [['takenAfter','gte'],['takenBefore','lte']]) if (f[k] !== undefined) {
    if (typeof f[k] !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(f[k]) || !Number.isFinite(Date.parse(f[k]))) throw bad();
    (out.takenAt ??= {})[op]=new Date(f[k]).toISOString();
  }
  if (f.takenAfter && f.takenBefore && Date.parse(f.takenAfter)>Date.parse(f.takenBefore)) throw bad();
  for (const key of ['albumIds', 'personIds', 'tagIds']) {
    const ids = f[key];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(uuid)) throw bad();
    out[key] = { any: [...new Set(ids)] };
  }
  return out;
}
// 0.6.16 合并：候选值是把同条件的元数据搜索一页页攒起来的（官方 suggestions 接口不能按相册 / 日期缩小）。以前翻到底才停，
// 十几万张的库一次要请求上百页；现在最多翻 maxPages 页（按拍摄时间倒序，覆盖最近的 pageSize × maxPages 张），没翻完时回 partial:true。
// 导出成可改的对象只是给单测缩小用。
export const SUGGEST_LIMITS = { pageSize: 1000, maxPages: 20 };
export function photosSearchRoutes(deps) {
  const r = new Hono(), im = deps.media.immich;
  r.use('*', mediaAuth(deps).login);
  const handle = fn => async (c,next) => {
    try {
      if (!im.active()) {if (c.req.path.endsWith('/folders')) return next(); throw im.ERR.featureUnavailable();}
      return await fn(c,im.viewer(c.get('userId')));
    }
    catch(e) {
      if (e instanceof MediaError) return apiError(c,e.status,e.code,e.message,e.headers,e.extra);
      if (e instanceof SourceError) {
        const upstreamFailure = e.status >= 500 && e.status < 600;
        return apiError(c, 502, upstreamFailure ? SEARCH_UPSTREAM_ERROR.code : 'immich_error', upstreamFailure ? SEARCH_UPSTREAM_ERROR.message : 'Immich 出错了，请稍后再试');
      }
      throw e;
    }
  };
  // 路由处理本次搜索的范围；照片服务统一判断原生伙伴和 NWEB 额外授权。
  const partnerFilter = (f) => f.partners !== false && im.photosSetting().withPartners !== false;
  const serviceVisible = (v, it) => typeof im.canViewAsset === 'function'
    ? im.canViewAsset(v, it)
    : !it?.trashed && !it?.locked && ['photo', 'video'].includes(it?.kind);
  const filterVisible = (v, items) => typeof im.filterVisibleAssetsAsync === 'function'
    ? im.filterVisibleAssetsAsync(v, items)
    : items.filter((it) => serviceVisible(v, it));
  const allowed = (v, f, it) => !!it?.ownerId && it.visibility === 'timeline' &&
    (it.ownerId === v.me || partnerFilter(f));
  const searchAllowed = (v, f, it) => !!it?.ownerId && !it.trashed &&
    (it.ownerId === v.me
      ? ['timeline', 'archive'].includes(it.visibility)
      : it.visibility === 'timeline' && partnerFilter(f));
  r.post('/search',handle(async (c,v) => {
    const b = await c.req.json().catch(()=>null);
    if (!object(b) || Object.keys(b).some(k=>!['q','mode','filters','limit','cursor'].includes(k))) throw bad();
    const f=b.filters ?? {}, filter=filtersOf(f), mode=b.mode ?? 'smart', limit=b.limit ?? 100;
    filter.visibility = {in:['timeline','archive']};
    if (!['smart','filename','description','ocr'].includes(mode) || !Number.isInteger(limit) || limit<1 || limit>250 || (b.q !== undefined && (typeof b.q !== 'string' || b.q.length>2000))) throw bad();
    const q=(b.q ?? '').trim(), smart=mode === 'smart' && !!q;
    if ((smart && !im.features().search.smart) || (q && mode === 'ocr' && !im.features().search.ocr)) throw im.ERR.featureUnavailable(409);
    if (q && !smart) filter[mode === 'filename'?'originalFileName':mode === 'description'?'description':'ocr']= mode === 'ocr'?{matches:q}:{like:`%${q.replace(/[\\%_]/g,'\\$&')}%`};
    const sig=createHash('sha256').update(JSON.stringify([v.key,v.serverId,q,mode,f,limit])).digest('base64url');
    const cur=decodeCursor(b.cursor);
    if ((smart && Object.hasOwn(b, 'cursor')) || cur === undefined || (cur && (cur.sig !== sig || typeof cur.next !== 'string'))) throw im.ERR.badCursor();
    const request = { filter, size: limit, withExif: true };
    if (cur && !smart) request.cursor = cur.next;
    const search = () => smart
      ? v.src.smartSearch(v.cred, { ...request, query: q, language: deps.settings.getAll(v.userId).lang })
      : v.src.metadataSearch(v.cred, { ...request, orderBy: { field: 'fileCreatedAt', direction: 'desc' } });
    const result = await im.call(search, { viewer: v, upstreamError: SEARCH_UPSTREAM_ERROR });
    const candidates = result.items.filter((it) => searchAllowed(v, f, it));
    const visible = await filterVisible(v, candidates);
    const rows=im.visibleOnly(v,visible).map(bucketRowFromAsset), next=result.nextCursor;
    return c.json({items:await im.gridItems(v,rows),nextCursor:next ? encodeCursor({sig,next}):null,mode});
  }));
  r.get('/search/suggest',handle(async(c,v)=>{
    const q=c.req.query(), type=q.type;
    if (!Object.hasOwn(textFields,type) || Object.keys(q).some(k=>!['type','albumId','albumIds',...Object.keys(textFields),'takenAfter','takenBefore','partners'].includes(k))) throw bad();
    const f={};
    for (const k of [...Object.keys(textFields),'takenAfter','takenBefore']) if(q[k] !== undefined) f[k]=q[k];
    if(q.partners !== undefined) {if(!['0','1','true','false'].includes(q.partners)) throw bad();f.partners=['1','true'].includes(q.partners);}
    if(q.albumId) f.albumIds=[q.albumId];
    if(q.albumIds) {try{f.albumIds=JSON.parse(q.albumIds);}catch{throw bad();}}
    const filter=filtersOf(f), values=new Set(); let cursor, pages=0;
    const seen=new Set();
    do {
      if(pages>=SUGGEST_LIMITS.maxPages) break;
      pages++;
      const result=await im.call(()=>v.src.metadataSearch(v.cred,{filter,size:SUGGEST_LIMITS.pageSize,withExif:true,orderBy:{field:'fileCreatedAt',direction:'desc'},...(cursor?{cursor}:{})}),{viewer:v});
      const visible = await filterVisible(v, result.items.filter((it) => allowed(v, f, it)));
      for(const it of visible) {
        const value=type === 'lens'?it.camera?.lens:['make','model'].includes(type)?it.camera?.[type]:it.place?.[type];
        if(typeof value === 'string' && value) values.add(value);
      }
      cursor=result.nextCursor;
      if(cursor && seen.has(cursor)) throw new SourceError('upstream');
      if(cursor) seen.add(cursor);
    }while(cursor);
    return c.json({items:[...values].sort((a,b)=>a.localeCompare(b)),...(cursor?{partial:true}:{})});
  }));
  r.get('/folders',handle(async(c,v)=>{
    const raw=c.req.query('path') ?? '', path=raw.split('/').filter(Boolean).join('/');
    if(raw.length>4096 || path.split('/').some(s=>s === '.' || s === '..' || /[\u0000-\u001f\u007f]/.test(s) || s.length>255)) throw bad();
    const kind=c.req.query('kind') ?? 'all', limit=Number(c.req.query('limit') ?? 100), cur=decodeCursor(c.req.query('cursor'));
    if(!['all','photo','video'].includes(kind) || !Number.isInteger(limit) || limit<1 || limit>200) throw bad();
    if(cur === undefined || (cur && (cur.path !== path || cur.kind !== kind || !Number.isSafeInteger(cur.o) || cur.o<0))) throw im.ERR.badCursor();
    const tree=await im.folderIndex(v), node=tree.get(path);
    if(!node) throw new MediaError(404,'folder_not_found','没有这个相册');
    const assets=node.raw ? await im.call(()=>v.src.folderAssets(v.cred,node.raw),{viewer:v}):[];
    const folderCandidates=assets.filter(it=>!it.trashed && it.visibility === 'timeline' && (kind === 'all' || it.kind === kind));
    const folderVisible=await filterVisible(v,folderCandidates);
    const visibleIds=new Set(folderVisible.map((it)=>it.id));
    const rows=im.visibleOnly(v,folderCandidates.filter((it)=>visibleIds.has(it.id))).sort((a,b)=>(b.takenAt ?? '').localeCompare(a.takenAt ?? '') || a.id.localeCompare(b.takenAt ?? '')).map(bucketRowFromAsset);
    const offset=cur?.o ?? 0, next=offset+limit<rows.length ? encodeCursor({path,kind,o:offset+limit}):null;
    const out={path,id:path,parent:path.includes('/')?path.slice(0,path.lastIndexOf('/')):path?'':null,items:await im.gridItems(v,rows.slice(offset,offset+limit)),nextCursor:next};
    if(!offset) {
      out.folders=[...node.children].sort().map(p=>({id:p,name:p.split('/').at(-1),path:p,covers:[]}));
      const queue=out.folders.slice(0,200);
      const worker=async()=>{while(queue.length) {const f=queue.shift();f.covers=await im.folderCovers(v,tree.get(f.path).raw);}};
      await Promise.all(Array.from({length:Math.min(6,queue.length)},worker));
      out.coversPartial=out.folders.length>200;
    }
    return c.json(out);
  }));
  return r;
}
