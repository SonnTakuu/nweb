import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { createHash } from 'node:crypto';
import { mediaAuth } from './media.mjs';
import { requireSession } from './auth.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { apiError } from '../errors.mjs';
import { requestInfo, proxyResponse, requireItemId, etagMatches } from '../media/http.mjs';
const handle=fn=>async (c,next)=>{try{return await fn(c,next);}catch(e){if(e instanceof MediaError)return apiError(c,e.status,e.code,e.message);if(e instanceof SourceError)return apiError(c,502,'immich_error','照片服务暂不可用，请查看操作状态');throw e;}};
export function photoEditRoutes(deps){
 const r=new Hono(),s=deps.media.photoEdit;
 r.use('*',mediaAuth(deps).login);r.use('*',requireSession());
 const args=c=>[c.get('userId'),createHash('sha256').update(getCookie(c,'nweb_sid')??'').digest('hex')];
 const body=async c=>{const length=Number(c.req.header('content-length'));if(length>20000)throw new MediaError(413,'edit_limit','请求过大');const rd=c.req.raw.body?.getReader(),chunks=[];let size=0;if(rd){try{for(;;){const{done,value}=await rd.read();if(done)break;size+=value.byteLength;if(size>20000)throw new MediaError(413,'edit_limit','请求过大');chunks.push(value);}}finally{await rd.cancel().catch(()=>{});rd.releaseLock();}}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new MediaError(400,'bad_request','参数不合法');}};
 r.use('*',async(c,next)=>{c.header('Cache-Control','private, no-store');return next();});
 r.get('/photos/:id',handle(async c=>c.json(await s.context(...args(c),requireItemId(c.req.param('id'))))));
 r.get('/photos/:id/baseline', handle(async c => {
  const response = await s.currentBaseline(...args(c), requireItemId(c.req.param('id')),
   c.req.query('revision'), c.req.query('baselineTag'), requestInfo(c), c.req.query('role') || c.req.query('part') || 'still');
  return proxyResponse(response, {cache: 'private, no-store'});
 }));
 r.post('/photos/:id/operations',handle(async c=>c.json(await s.open(...args(c),requireItemId(c.req.param('id')),await body(c)))));
 r.get('/admin/operations',handle(async c=>c.json(await s.pending(...args(c)))));
 r.post('/operations/:id/abandon',handle(async c=>{await body(c);return c.json(await s.abandon(...args(c),c.req.param('id')));}));
 r.get('/operations/:id',handle(async c=>c.json(await s.status(...args(c),c.req.param('id')))));
 r.delete('/operations/:id',handle(async c=>c.json(await s.cancel(...args(c),c.req.param('id')))));
 r.post('/operations/:id/retry-people',handle(async c=>{await body(c);return c.json(await s.retryPeople(...args(c),c.req.param('id')));}));
 r.post('/operations/:id/render',handle(async c=>{
  const payload=await body(c);
  const role=payload?.role??payload?.part??'still';
  if (!['still','motion','video'].includes(role)) throw new MediaError(400,'bad_request','编辑资源类型不合法');
  const signal=AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(15*60_000)]);
  return c.json(await s.render(...args(c),c.req.param('id'),{role,signal}));
 }));
 r.post('/operations/:id/commit',handle(async c=>{await body(c);return c.json(await s.commit(...args(c),c.req.param('id')));}));
 const uploadOutput=async c=>c.json(await s.upload(...args(c),c.req.param('id'),{stream:c.req.raw.body,size:Number(c.req.header('content-length')),type:(c.req.header('content-type')??'').split(';')[0],filename:c.req.query('filename'),role:c.req.param('role')||c.req.query('role')||c.req.query('part')||undefined,signal:c.req.raw.signal}));
 r.put('/operations/:id/output',handle(uploadOutput));
 // Live/video renderers may upload their motion member explicitly.  The
 // query form remains compatible with the original single-file route.
 r.put('/operations/:id/output/:role',handle(uploadOutput));
 r.get('/operations/:id/baseline',handle(async c=>proxyResponse(await s.baseline(...args(c),c.req.param('id'),requestInfo(c)),{cache:'private, no-store'})));
 return r;
}
// Registered only while enabled, before the legacy immutable image route.
export function photoEditMediaRoutes(deps){
 const r=new Hono(),im=deps.media.immich,s=deps.media.photoEdit;
 const args=c=>[c.get('userId'),createHash('sha256').update(getCookie(c,'nweb_sid')??'').digest('hex')];
 r.use('*',mediaAuth(deps).login);
 r.get('/:id/image',handle(async (c,next)=>{
  if(deps.media.photosSource?.()!=='immich')return next();
  const v=im.viewer(c.get('userId')),id=requireItemId(c.req.param('id')),p=s.identities.find(v.serverId,id);
  if(!(p?.revision>0))return next();
  const size=c.req.query('size')??'thumb';if(!['thumb','preview','full','original'].includes(size))throw new MediaError(400,'bad_request','图片尺寸不合法');
  const it=await im.visibleItem(v,id,{fresh:true});if(it.visibility==='hidden')throw im.ERR.notFound();
  const etag=`"${p.id}-r${p.revision}-${size}"`;
  try {
   const response=await im.image(v,id,size,requestInfo(c));
   if(etagMatches(c,etag)){await response.body?.cancel().catch(()=>{});return new Response(null,{status:304,headers:{etag,'cache-control':'private, no-store'}});}
   return proxyResponse(response,{cache:'private, no-store',etag});
  } catch (error) {
   // A newly published Immich asset can be readable by metadata/original before
   // its generated thumb/preview exists.  Keep the edited logical photo useful
   // across reloads by serving the same asset's original as a short-lived,
   // explicitly marked processing response.  Permission and upstream failures
   // must continue through the normal error path.
   if (!(error instanceof MediaError) || error.code !== 'media_not_found' || !['thumb','preview'].includes(size)) throw error;
   // Only the owner may enqueue a generation job. Partners retain read-only
   // fallback access and never gain an editor permission through this route.
   if(it.ownerId===v.me)await s.repairThumbnail(...args(c),id);
   // The current edited asset is already permission-checked by visibleItem;
   // use its original bytes while derivatives are pending so a refresh never
   // regresses the owner to the retained pre-edit image.
   const original=proxyResponse(await im.image(v,id,'original',requestInfo(c)),{cache:'private, no-store'});
   original.headers.delete('etag');
   original.headers.set('x-nweb-photo-processing','1');
   return original;
  }
 }));
 return r;
}
