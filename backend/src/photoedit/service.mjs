import { createHash } from 'node:crypto';
import { mkdir, open as openFile, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { migrateNamedPeople } from './people.mjs';
import { createPhotoEditStore } from './store.mjs';
import { MediaError } from '../media/service.mjs';
import { missingPermissions, PHOTO_EDIT_PERMISSIONS } from '../media/immich.mjs';
import { SourceError } from '../media/source.mjs';
import { recoverPhotoEdits, PHOTO_EDIT_BOOT_ID } from './recovery.mjs';
import { createImmichPhotoEditAdapter } from '../media/immich-photoedit.mjs';
import { createImmichUploader } from '../media/immich-upload.mjs';
import { createTtlCache } from '../media/util.mjs';
import { PHOTO_EDIT_IMAGE_TYPES } from './validator.mjs';
const error=(status,code)=>new MediaError(status,code,'照片编辑未完成，请查看当前操作状态');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const raw=a=> /\.(dng|cr2|cr3|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|raw|3fr|erf|kdc|mos|mrw|x3f)$/i.test(a.originalFileName??'') || /raw|dng/i.test(a.originalMimeType??'');
const durationSeconds=value=>{if(typeof value==='number'&&Number.isFinite(value)&&value>=0)return value;if(typeof value!=='string')return null;const m=value.match(/^(\d+):(\d{1,2}):(\d+(?:\.\d+)?)$/);if(!m)return null;const n=Number(m[1])*3600+Number(m[2])*60+Number(m[3]);return Number.isFinite(n)?n:null;};
const MAX_BYTES=128*1024*1024;
const VIDEO_TYPES = new Set(['VIDEO']);
const STILL_TYPES = new Set(['IMAGE']);
const RECIPE_PARAMETER_KEYS = new Set(['auto','exp','hi','sh','con','sat','warm','vivid','brightness','black','vibrance','tint','sharp','vignette','straighten','filter','smooth','bright','off','rot','flip','crop','ar','port','live','tin','tout']);
function safeParameters(value){
 if(value===undefined)return undefined;
 if(Array.isArray(value)){
  if(value.length>32||value.some(n=>typeof n!=='number'||!Number.isFinite(n)))throw error(400,'bad_request');
  return value;
 }
 if(!value||typeof value!=='object')throw error(400,'bad_request');
 const out={};
 for(const [key,item] of Object.entries(value)){
  if(!RECIPE_PARAMETER_KEYS.has(key))throw error(400,'bad_request');
  if(key==='off'){
   if(!item||typeof item!=='object'||Array.isArray(item)||JSON.stringify(item).length>8192||Object.entries(item).some(([name,enabled])=>!RECIPE_PARAMETER_KEYS.has(name)||typeof enabled!=='boolean'))throw error(400,'bad_request');
   out[key]=item;continue;
  }
  if(key==='filter'||key==='ar'){
   if(typeof item!=='string'||item.length>80)throw error(400,'bad_request');
   out[key]=item;continue;
  }
  if(key==='crop'){
   if(!Array.isArray(item)||item.length!==4||item.some(n=>typeof n!=='number'||!Number.isFinite(n)))throw error(400,'bad_request');
   out[key]=[...item];continue;
  }
  if(key==='flip'||key==='port'||key==='live'){
   if(typeof item!=='boolean')throw error(400,'bad_request');
   out[key]=item;continue;
  }
  if(key==='tout'&&item===null){out[key]=null;continue;}
  if(typeof item!=='number'||!Number.isFinite(item))throw error(400,'bad_request');
  out[key]=item;
 }
 return out;
}
const snapshot=(a,edits,extra={})=>({id:a.id,checksum:a.checksum,ownerId:a.ownerId,visibility:a.visibility,namedPeople:new Set((a.people??[]).filter(p=>p.name?.trim()).map(p=>p.id)).size,edits,metadata:metadata(a),...extra});
function metadata(a){ const e=a.exifInfo??{};return {isFavorite:a.isFavorite===true,rating:e.rating??null,description:e.description??'',dateTimeOriginal:e.dateTimeOriginal??a.fileCreatedAt,latitude:e.latitude??null,longitude:e.longitude??null}; }
// Read DTOs represent absent GPS with null. UpdateAssetDto accepts only a pair of numbers.
function metadataPatch(asset) {
 const {latitude,longitude,...fields}=metadata(asset);
 if(latitude===null && longitude===null)return fields;
 if(latitude===null || longitude===null)throw metadataError('invalid');
 return {...fields,latitude,longitude};
}
function metadataError(reason) {
 const reasons={
  invalid:[422,'照片库无法保存这张照片的拍摄资料。'],
  processing:[503,'照片库还在处理这张照片，请稍后重试。'],
  failed:[502,'照片库没能复制或确认拍摄资料，请稍后重试。'],
 };
 return new MediaError(reasons[reason][0],'photo_edit_metadata_'+reason,reasons[reason][1]);
}
function candidateMatches(asset, op, targetId, checksum, visibility='hidden', type=null) {
 return asset?.id===targetId && asset.ownerId===op.ownerId && asset.checksum===checksum &&
  (!type || asset.type===type) && asset.visibility===visibility && !asset.isOffline;
}
// Retained versions are physical Immich assets.  Their availability can change
// outside NWEB (for example, a user can move one to or restore it from trash),
// so context must not advertise a revert action without reading the retained
// asset back.  Keep these stable, UI-facing reasons separate from the generic
// baseline_missing commit error.
async function retainedAsset(v,a,descriptor,prefix='revert_original') {
 if(!descriptor?.assetId)return {reason:`${prefix}_missing`};
 let target;
 try{target=await a.getAsset(v.cred,descriptor.assetId);}catch(e){
  return {reason:e instanceof SourceError && e.kind==='not_found' ? `${prefix}_missing` : `${prefix}_unavailable`};
 }
 if(!target?.id||target.ownerId!==v.me)return {reason:`${prefix}_missing`};
 if(target.isOffline)return {reason:`${prefix}_offline`};
 if(target.isTrashed)return {reason:`${prefix}_trashed`};
 if(target.checksum!==descriptor.checksum)return {reason:`${prefix}_changed`};
 if(target.visibility!=='hidden')return {reason:`${prefix}_visible`};
 return {target,reason:null};
}
const retainedReason=async(...args)=>(await retainedAsset(...args)).reason;
async function retainedPairReason(v,a,descriptorValue,prefix){
 if(!descriptorValue?.motionAssetId)return null;
 const still=await a.getAsset(v.cred,descriptorValue.assetId).catch(()=>null);
 if(!still||still.livePhotoVideoId!==descriptorValue.motionAssetId)return `${prefix}_changed`;
 const motion=await a.getAsset(v.cred,descriptorValue.motionAssetId).catch(e=>null);
 if(!motion||motion.ownerId!==v.me||motion.type!=='VIDEO')return `${prefix}_missing`;
 if(motion.isOffline)return `${prefix}_offline`;
 if(motion.isTrashed)return `${prefix}_trashed`;
 if(motion.checksum!==descriptorValue.motionChecksum)return `${prefix}_changed`;
 if(motion.visibility!=='hidden')return `${prefix}_visible`;
 return null;
}
const signature=(a,edits,extra={})=>hash({checksum:a.checksum,ownerId:a.ownerId,isTrashed:a.isTrashed,isOffline:a.isOffline,edits,metadata:metadata(a),visibility:a.visibility,...extra});
const validTransform=tr=>!!tr&&[tr.sourceWidth,tr.sourceHeight,tr.targetWidth,tr.targetHeight].every(x=>typeof x==='number'&&Number.isFinite(x)&&x>0)&&Array.isArray(tr.matrix)&&tr.matrix.length===6&&tr.matrix.every(x=>typeof x==='number'&&Number.isFinite(x));
const knownFailure=e=>e instanceof MediaError || e instanceof SourceError && e.status>=400 && e.status<500;
const show=op=>({operationId:op.id,state:op.state,revision:op.payload.committedRevision??op.payload.expectedRevision,action:op.payload.action,...(op.payload.mediaKind&&op.payload.mediaKind!=='still'?{mediaKind:op.payload.mediaKind}:{}),...(op.payload.unmigratedPeople>0?{unmigratedPeople:op.payload.unmigratedPeople,warning:`有 ${op.payload.unmigratedPeople} 个人物标记没能带过来`}:{}),...(op.payload.peopleState?{peopleState:op.payload.peopleState}:{}),...(op.payload.peopleCheckIncomplete?{peopleWarning:'人物标记无法完整检查，请稍后重试'}:{}),...(op.payload.memoryIds?{unmigratedMemories:op.payload.unmigratedMemories??0,memoryCheckIncomplete:true,memoryWarnings:[...(op.payload.unmigratedMemories>0?[`有 ${op.payload.unmigratedMemories} 个已发现的回忆没能带过来`]:[]),'部分回忆无法完整检查，可能未带过来']}:{}),...(op.payload.step?{step:op.payload.step}:{}),...(op.payload.code?{code:op.payload.code}:{})});
export function createPhotoEditService({db,store,config,media,now=Date.now,validateSource,validateOutput,uploader,renderStill,renderMotion,withRenderedMedia,portraitRetouch,motionCapabilities,sessionValid,peopleWait=ms=>new Promise(resolve=>{const t=setTimeout(resolve,ms);t.unref?.();}),peopleAttempts=30,peopleInterval=2000}) {
 const identities=createPhotoEditStore(db,{now}),busy=new Set(), adapters=new Map(),peopleJobs=new Set(),thumbnailRepairs=createTtlCache({max:10_000,ttlMs:60_000,now});
 const nativeRendererAvailable=()=>typeof renderStill==='function'||typeof withRenderedMedia==='function';
 const portraitRendererAvailable=()=>portraitRetouch===true || (portraitRetouch===undefined && (process.platform==='darwin' || nativeRendererAvailable()));
 let recoveryError;const ready=recoverPhotoEdits({identities,dataDir:config.dataDir}).catch(e=>{recoveryError=e;});
 const ensureReady=async()=>{await ready;if(recoveryError)throw error(503,'edit_recovery_failed');identities.expireDrafts();};
 const validSession=(userId,session)=>!!session&&(sessionValid?sessionValid(userId,session):db.prepare('SELECT 1 FROM nweb_session WHERE id_hash=? AND user_id=? AND expires_at>?').get(session,userId,Math.floor(now()/1000)));
 function viewer(userId,session){
  const user=store.users.getById(userId);
  if(!session||!user||user.disabled||media.photosSource()!=='immich')throw error(403,'edit_account_changed');
  if(!validSession(userId,session))throw error(403,'edit_account_changed');
  return media.immich.viewer(userId);
 }
 function adapter(v){if(v.src.photoEdit)return v.src.photoEdit; const url=media.immich.immichConfig().url;let a=adapters.get(url);if(!a){a=createImmichPhotoEditAdapter({baseUrl:url,guard:media.net.guard,fetchImpl:media.net.fetchImpl,streamLimiter:media.net.streamLimiter});adapters.clear();adapters.set(url,a);}return a;}
 function mediaKind(asset, motion=null){
  if(asset?.type==='VIDEO')return 'video';
  if(asset?.type==='IMAGE' && (asset.livePhotoVideoId || motion?.type==='VIDEO'))return 'live';
  const portrait = asset?.isPortrait===true || asset?.portrait===true || asset?.exifInfo?.isPortrait===true || asset?.exifInfo?.portrait===true || asset?.exifInfo?.depthMap===true || asset?.exifInfo?.hasDepth===true;
  return portrait ? 'portrait' : 'still';
 }
 function rendererFor(kind){return kind==='video'||kind==='live'?(renderMotion??withRenderedMedia):(renderStill??withRenderedMedia);}
 function requiresRenderer(kind){return (kind==='video'||kind==='live') ? (typeof renderMotion==='function'||typeof withRenderedMedia==='function') : (typeof renderStill==='function'||typeof withRenderedMedia==='function');}
 function descriptor(asset, motion=null, snapshotValue=null){
  if(!asset)return null;
  const out={assetId:asset.id,checksum:asset.checksum,snapshot:snapshotValue??snapshot(asset,null)};
  if(motion?.id)out.motionAssetId=motion.id;
  if(motion?.checksum)out.motionChecksum=motion.checksum;
  if(motion?.originalFileName)out.motionFileName=motion.originalFileName;
  return out;
 }
 // Queue at most once per physical candidate in a short window.  The key uses
 // currentAssetId rather than the logical photo ID so every revision can be
 // repaired independently and an old failed request cannot suppress a new
 // candidate.  Queue failures are remembered briefly to avoid request storms.
 async function queueThumbnail(v,assetId){
  const key=`${v.serverId}|${assetId}`;
  if(thumbnailRepairs.get(key)!==undefined)return false;
  thumbnailRepairs.set(key,true);
  try{
   const a=adapter(v),target=await a.getAsset(v.cred,assetId);
   if(!target||target.id!==assetId||target.ownerId!==v.me||target.isTrashed||target.isOffline||target.visibility!=='timeline')return false;
   if(typeof a.regenerateThumbnail!=='function')return false;
   await a.regenerateThumbnail(v.cred,assetId);return true;
  }catch{return false;}
 }
 async function repairThumbnail(userId,session,id){
  await ensureReady();
  const v=viewer(userId,session),p=identities.find(v.serverId,id);
  if(!p?.currentAssetId||p.revision<1)return false;
  return queueThumbnail(v,p.currentAssetId);
 }
 function up(v){return uploader??createImmichUploader({baseUrl:media.immich.immichConfig().url,guard:media.net.guard,fetchImpl:media.net.fetchImpl});}
 function checked(userId,session,id,committedSession=false){const op=identities.get(id);if(!op||op.userId!==userId)throw error(404,'operation_not_found');const v=viewer(userId,session),r=media.immich.binding.row(userId);if((op.payload.session!==session&&!(committedSession&&op.state==='committed'))||op.serverId!==v.serverId||op.ownerId!==v.me||r?.keyId!==op.payload.keyId||r?.updatedAt!==op.payload.bindingUpdatedAt)throw error(403,'edit_account_changed');return{op,v,a:adapter(v)};}
 async function asset(v,id){const a=await adapter(v).getAsset(v.cred,id);if(!a?.id||!a.ownerId||a.isTrashed||a.isOffline||['hidden','locked'].includes(a.visibility))throw error(404,'media_not_found');return a;}
 async function currentMotion(v, source) {
  if (source.type !== 'IMAGE' || !source.livePhotoVideoId || source.ownerId !== v.me) return null;
  const paired = await adapter(v).getAsset(v.cred,source.livePhotoVideoId).catch(()=>null);
  return paired?.id === source.livePhotoVideoId && paired.ownerId === source.ownerId && paired.type === 'VIDEO' &&
    paired.visibility === 'hidden' && !paired.isTrashed && !paired.isOffline ? paired : null;
 }
 function eligible(a){
  if(raw(a))throw error(422,'raw_not_supported');
  if(!STILL_TYPES.has(a?.type)&&!VIDEO_TYPES.has(a?.type))throw error(422,'unsupported_format');
  return a.type==='VIDEO'?'video':a.livePhotoVideoId?'live':'still';
 }
 async function readCurrent(userId, session, id) {
  await ensureReady();
  const v = viewer(userId, session);
  const prior = identities.find(v.serverId, id);
  const source = await asset(v, prior?.currentAssetId ?? id);
  const motion = await currentMotion(v,source);
  const kind = mediaKind(source,motion);
  const owner = source.ownerId === v.me;
  const binding = media.immich.binding.row(userId);
  const missingPermission = binding?.keyPerms && missingPermissions(binding.keyPerms, PHOTO_EDIT_PERMISSIONS).length > 0;
  const mime = String(source.originalMimeType ?? '').split(';', 1)[0].trim().toLowerCase();
  const hdrMarked = ['isHdr', 'isHdrOriginal', 'isHdrImage', 'hasGainMap', 'gainMap', 'hdr'].some(key => source[key] === true || source.exifInfo?.[key] === true);
  const rendererAvailable = requiresRenderer(kind);
  const nativeAvailable = nativeRendererAvailable();
  const portraitAvailable = portraitRendererAvailable();
  const resolvedMotionCapabilities=typeof motionCapabilities==='function'?await motionCapabilities().catch(()=>({available:false})):motionCapabilities;
  const mimeIsAppleHdr = /^(image\/heic|image\/heif)$/i.test(mime) && (hdrMarked || kind==='live');
  const capabilityReason = kind==='portrait'&&!portraitAvailable ? 'portrait_renderer_unavailable'
   : mimeIsAppleHdr&&!nativeAvailable ? 'hdr_renderer_unavailable'
   : (kind==='video'||kind==='live')&&resolvedMotionCapabilities&&((resolvedMotionCapabilities.available===false)||(resolvedMotionCapabilities.ffmpeg===false)||(resolvedMotionCapabilities.ffprobe===false)) ? 'video_renderer_unavailable' : null;
  const formatBlocked = kind==='still' || kind==='portrait'
   ? (!PHOTO_EDIT_IMAGE_TYPES.includes(mime) || hdrMarked) && !rendererAvailable
   : !rendererAvailable;
  const replaceReason = !owner ? 'not_owner' : raw(source) ? 'raw_not_supported' : (!STILL_TYPES.has(source.type)&&!VIDEO_TYPES.has(source.type)) ? 'unsupported_format' : (source.type==='IMAGE' && source.livePhotoVideoId && !motion) ? 'paired_media_not_ready' : capabilityReason ?? (formatBlocked ? (hdrMarked ? 'hdr_requires_verified_renderer' : 'unsupported_format') : missingPermission ? 'immich_key_insufficient' : null);
  const canReplace = replaceReason === null;
  const edits = canReplace && source.type==='IMAGE' && !source.livePhotoVideoId ? await adapter(v).getEdits(v.cred, source.id) : null;
  const active = viewer(userId, session);
  if (active.serverId !== v.serverId || active.me !== v.me) throw error(403, 'edit_account_changed');
  const photo = identities.ensure(v.serverId, source.ownerId, source.id);
  if (photo.currentAssetId !== source.id || photo.ownerId !== source.ownerId) throw error(409, 'edit_conflict');
  const motionSnapshot = motion ? {id:motion.id,checksum:motion.checksum,ownerId:motion.ownerId,visibility:motion.visibility,metadata:metadata(motion)} : null;
  return { v, photo, source, motion, kind, edits, owner, canReplace, replaceReason, baselineTag: canReplace ? signature(source, edits, {motion:motionSnapshot}) : null };
 }
 async function context(userId, session, id) {
  const {photo, source, motion, kind, owner, canReplace, replaceReason, baselineTag, v} = await readCurrent(userId, session, id);
  const hasOriginal=owner&&photo.original&&photo.original.assetId!==photo.currentAssetId;
  const originalRemoved=owner&&photo.revision>0&&!photo.original;
  const revertOriginalReason=originalRemoved ? 'revert_original_removed'
   : hasOriginal ? (await retainedReason(v,adapter(v),photo.original) ?? await retainedPairReason(v,adapter(v),photo.original,'revert_original')) : null;
  return {id: photo.id, revision: photo.revision, canReplace, baselineTag, ...(replaceReason ? {replaceReason} : {}),
   canRevert: owner && !!photo.previous, canRevertOriginal: !!hasOriginal && !revertOriginalReason,
   ...(revertOriginalReason ? {revertOriginalReason} : {}),
   kind: kind==='still'?'image':kind,
   ...(withRenderedMedia ? {portraitRetouch: portraitRendererAvailable()} : {}),
   ...(kind==='live'?{livePortrait:portraitRendererAvailable() && !!withRenderedMedia}:{}),
   ...(kind==='video'?{video:{durationSec:durationSeconds(source.duration),width:source.width??null,height:source.height??null}}:{}),
   ...(rendererFor(kind) ? {renderer: kind==='video'||kind==='live'?'motion':'still'} : {})};
 }
 async function currentBaseline(userId, session, id, revision, baselineTag, req, role='still') {
  const current = await readCurrent(userId, session, id);
  if (!current.owner) throw error(403, 'not_owner');
  if (!current.canReplace) throw error(422, current.replaceReason);
  if (String(current.photo.revision) !== revision || current.baselineTag !== baselineTag) throw error(409, 'edit_conflict');
  role=role==='video'?'motion':role;
  const upstream = adapter(current.v);
  if(current.kind==='video')return upstream.original(current.v.cred,current.source.id,false,req);
  if(role==='motion'){
   if(!current.motion)throw error(409,'paired_media_not_ready');
   return upstream.original(current.v.cred,current.motion.id,false,req);
  }
  const currentMime=String(current.source.originalMimeType??'').split(';',1)[0].trim().toLowerCase();
  const currentHdr=['isHdr','isHdrOriginal','isHdrImage','hasGainMap','gainMap','hdr'].some(key=>current.source[key]===true||current.source.exifInfo?.[key]===true);
  if(current.kind==='live'||currentHdr||!PHOTO_EDIT_IMAGE_TYPES.includes(currentMime))return upstream.original(current.v.cred,current.source.id,false,req);
  if (!validateSource) throw error(503, 'render_validation_unavailable');
  const report = await validateSource({asset:current.source, edits:current.edits, viewer:current.v, adapter:upstream, cred:current.v.cred, includeBytes:true});
  if (!report?.ok) throw error(422, report?.reason ?? 'baseline_unavailable');
  const active = viewer(userId, session);
  if (active.serverId !== current.v.serverId || active.me !== current.v.me) throw error(403, 'edit_account_changed');
  if (report.bytes) return new Response(report.bytes, {headers:{'content-type':report.mime,'content-length':String(report.bytes.length)}});
  return upstream.original(current.v.cred, current.source.id, true, req);
 }
 async function open(userId,session,id,body){await ensureReady();
  if(!body||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(body.operationId??'')||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||!['replace','revert','revert-original'].includes(body.action))throw error(400,'bad_request');
  const recipe=body.recipe; if(body.action==='replace'&&(!recipe||typeof recipe!=='object'||Array.isArray(recipe)||typeof recipe.renderVersion!=='string'||recipe.renderVersion.length>80||JSON.stringify(recipe).length>16384))throw error(400,'bad_request');
  if(body.action==='replace'&&recipe.renderVersion==='nweb-media-v2'&&(!recipe.parameters||typeof recipe.parameters!=='object'||Array.isArray(recipe.parameters)))throw error(400,'bad_recipe');
  // Only B's versioned recipe envelope is persistent; face analysis data and arbitrary fields never enter the operation log.
  const safeRecipe=body.action==='replace'?{renderVersion:recipe.renderVersion,...(recipe.parameters!==undefined?{parameters:safeParameters(recipe.parameters)}:{}),...(recipe.faceTransform?{faceTransform:Object.fromEntries(['sourceWidth','sourceHeight','targetWidth','targetHeight','matrix'].map(k=>[k,recipe.faceTransform[k]]))}:{})}:null;
  if(safeRecipe?.faceTransform){const tr=safeRecipe.faceTransform;if(![tr.sourceWidth,tr.sourceHeight,tr.targetWidth,tr.targetHeight].every(x=>typeof x==='number'&&Number.isFinite(x)&&x>0)||!Array.isArray(tr.matrix)||tr.matrix.length!==6||!tr.matrix.every(x=>typeof x==='number'&&Number.isFinite(x)))throw error(400,'bad_request');}
  const requestHash=hash({id,expectedRevision:body.expectedRevision,action:body.action,recipe:safeRecipe,baselineTag:body.baselineTag}),existing=identities.get(body.operationId);
  if(existing){const{op}=checked(userId,session,body.operationId);if(op.payload.requestHash!==requestHash)throw error(409,'idempotency_conflict');return show(op);}
  const v=viewer(userId,session),p0=identities.find(v.serverId,id),source=await asset(v,p0?.currentAssetId??id);if(source.ownerId!==v.me)throw error(403,'not_owner');
  const motion=await currentMotion(v,source);
  const kind=mediaKind(source,motion);eligible(source);
  if(source.type==='IMAGE'&&source.livePhotoVideoId&&!motion)throw error(503,'paired_media_not_ready');
  const openMime=String(source.originalMimeType??'').split(';',1)[0].trim().toLowerCase();
  const openHdr=['isHdr','isHdrOriginal','isHdrImage','hasGainMap','gainMap','hdr'].some(key=>source[key]===true||source.exifInfo?.[key]===true);
  const resolvedMotionCapabilities=typeof motionCapabilities==='function'?await motionCapabilities().catch(()=>({available:false})):motionCapabilities;
  const nativeAvailable = nativeRendererAvailable();
  const portraitAvailable = portraitRendererAvailable();
  if(kind==='portrait'&&!portraitAvailable)throw error(422,'portrait_renderer_unavailable');
  if(/^(image\/heic|image\/heif)$/i.test(openMime)&&openHdr&&!nativeAvailable)throw error(422,'hdr_renderer_unavailable');
  if((kind==='video'||kind==='live')&&resolvedMotionCapabilities&&((resolvedMotionCapabilities.available===false)||(resolvedMotionCapabilities.ffmpeg===false)||(resolvedMotionCapabilities.ffprobe===false)))throw error(503,'video_renderer_unavailable');
  if(!requiresRenderer(kind) && ((kind==='still'||kind==='portrait') && !PHOTO_EDIT_IMAGE_TYPES.includes(String(source.originalMimeType??'').split(';',1)[0].trim().toLowerCase())))throw error(422,'unsupported_format');
  if((kind==='still'||kind==='portrait') && !requiresRenderer(kind) && ['isHdr','isHdrOriginal','isHdrImage','hasGainMap','gainMap','hdr'].some(key=>source[key]===true||source.exifInfo?.[key]===true))throw error(422,'hdr_requires_verified_renderer');
  const perms=media.immich.binding.row(userId)?.keyPerms;if(perms && missingPermissions(perms, PHOTO_EDIT_PERMISSIONS).length)throw error(403,'immich_key_insufficient');
  const edits=source.type==='IMAGE'&&!source.livePhotoVideoId?await adapter(v).getEdits(v.cred,source.id):null;const p=p0??identities.ensure(v.serverId,v.me,source.id);const r=media.immich.binding.row(userId);viewer(userId,session);
  // A pre-rendered web edit must match the pixels shown when the dialog opened.
  // Operation-first clients read their pinned baseline after reservation.
  const motionSnapshot=motion?{id:motion.id,checksum:motion.checksum,ownerId:motion.ownerId,visibility:motion.visibility,metadata:metadata(motion)}:null;
  const sourceTag = signature(source, edits, {motion:motionSnapshot});
  if ((body.baselineTag != null || recipe?.renderVersion === 'web-sdr-1') && body.baselineTag !== sourceTag) throw error(409,'edit_conflict');
  if(p.revision!==body.expectedRevision)throw error(409,'edit_conflict');
  if(body.action!=='replace'){
   const retained=body.action==='revert'?p.previous:p.original;
   if(!retained)throw error(409,body.action==='revert-original'&&p.revision>0?'revert_original_missing':'baseline_missing');
   if(retained.assetId===p.currentAssetId)throw error(409,'baseline_missing');
   const retainedUnavailable=await retainedReason(v,adapter(v),retained,body.action==='revert'?'revert':'revert_original');
   if(retainedUnavailable)throw error(409,retainedUnavailable);
  }
  const op=identities.reserve({id:body.operationId,userId,serverId:v.serverId,ownerId:v.me,photoId:p.id,state:'draft',payload:{session,keyId:r.keyId,bindingUpdatedAt:r.updatedAt,requestHash,expectedRevision:p.revision,action:body.action,recipe:safeRecipe,mediaKind:kind,baselineAssetId:source.id,targetAssetId:null,targetMotionAssetId:null,restoreArchive:body.action==='replace'?null:(body.action==='revert'?p.previous:p.original),sourceSnapshot:snapshot(source,edits,{mediaKind:kind,...(motion?{motion:{id:motion.id,checksum:motion.checksum,ownerId:motion.ownerId,visibility:motion.visibility,metadata:metadata(motion)}}:{})}),sourceSignature:sourceTag}});return show(op);
 }
 async function status(userId,session,id){await ensureReady();const{op,v,a}=checked(userId,session,id,true);if(op.state==='unknown'&&op.payload.checksum){const result=await a.bulkCheck(v.cred,op.payload.checksum);checked(userId,session,id);return{...show(op),reconciliation:{candidateFound:result.reason==='duplicate'&&!!result.assetId,needsManualVerification:true}};}return show(op);}
 async function cancel(userId,session,id){await ensureReady();const{op}=checked(userId,session,id);if(op.state==='cancelled')return show(op);if(!['draft','motion_uploaded'].includes(op.state)||busy.has(id))throw error(409,'cancel_not_safe');const from=op.state;if(from==='motion_uploaded'&&op.payload.targetMotionAssetId&&!op.payload.targetAssetId){try{await discardCandidate(userId,session,op);}catch(e){op.payload.cleanupStatus=e.code??'candidate_cleanup_failed';}}op.state='cancelled';return show(identities.claim(op,from));}
 function draftValid(op){if(now()-op.createdAt>30*60_000){op.state='failed';op.payload.code='edit_expired';identities.save(op);throw error(409,'edit_expired');}}
 async function lock(id,fn){if(busy.has(id))throw error(409,'edit_busy');busy.add(id);try{return await fn();}finally{busy.delete(id);}}
 async function currentUnchanged(userId,session,id){
  const c=checked(userId,session,id),p=identities.find(c.v.serverId,c.op.photoId);
  if(p.revision!==c.op.payload.expectedRevision)throw error(409,'edit_conflict');
  const src=await asset(c.v,c.op.payload.baselineAssetId),motion=await currentMotion(c.v,src);
  const edits=src.type==='IMAGE'&&!src.livePhotoVideoId?await c.a.getEdits(c.v.cred,src.id):null;
  const motionSnapshot=motion?{id:motion.id,checksum:motion.checksum,ownerId:motion.ownerId,visibility:motion.visibility,metadata:metadata(motion)}:null;
  checked(userId,session,id);
  if(signature(src,edits,{motion:motionSnapshot})!==c.op.payload.sourceSignature)throw error(409,'edit_conflict');
  return{...c,src,motion,kind:mediaKind(src,motion),edits};
 }
 async function render(userId,session,id,{role='still',signal}={}){
  await ensureReady();
  if(typeof withRenderedMedia!=='function')throw error(503,'render_validation_unavailable');
  const {op,v,a}=checked(userId,session,id);
  if(op.payload.recipe?.renderVersion!=='nweb-media-v2')throw error(422,'bad_recipe');
  if(op.payload.action!=='replace'||!['draft','motion_uploaded'].includes(op.state))throw error(409,'result_unknown');
  const current=await currentUnchanged(userId,session,id),kind=current.kind;
  const actualRole=role==='motion'||role==='video'?'motion':'still';
  if(kind==='live'&&actualRole==='still'&&!op.payload.targetMotionAssetId)throw error(409,'live_motion_required');
  if(kind!=='live'&&actualRole==='motion'&&kind!=='video')throw error(400,'bad_request');
  const assetForRole=actualRole==='motion'&&kind==='live'?current.motion:current.src;
  if(!assetForRole)throw error(503,'paired_media_not_ready');
  const output=await withRenderedMedia({asset:assetForRole,motionAsset:current.motion,assetIdentifier:op.id,appleLive:actualRole==='still'&&op.payload.motionOutput?.appleLive===true,edits:current.edits,adapter:a,cred:v.cred,recipe:op.payload.recipe,kind,role:actualRole,signal},async staged=>{
   if(!staged?.path||!Number.isSafeInteger(staged.size)||staged.size<1||typeof staged.mime!=='string')throw error(422,'invalid_output');
   const filename=staged.filename??(actualRole==='motion'?'rendered.mov':'rendered.jpg');
   return upload(userId,session,id,{role:actualRole,stream:Readable.toWeb(createReadStream(staged.path)),size:staged.size,type:staged.mime,filename,signal,trusted:true,trustedReport:staged});
  });
  return output;
 }
 async function upload(userId,session,id,input){await ensureReady();return lock(id,async()=>{
  let{op,v,a}=checked(userId,session,id);
  if(op.state==='committed')return show(op);
  if(['unknown','uploading','preparing','publishing','cleaning','cleanup_needed'].includes(op.state))throw error(409,'result_unknown');
  if(!input?.trusted&&(!validateSource||!validateOutput))throw error(503,'render_validation_unavailable');
  draftValid(op);
  const kind=op.payload.mediaKind??'still';
  const requestedRole=input?.role==='motion'||input?.role==='video'?'motion':input?.role==='still'?'still':(kind==='video'?'motion':'still');
  if(op.payload.action!=='replace'||!Number.isSafeInteger(input?.size)||input.size<1||input.size>MAX_BYTES||!input.stream||!/^[^/\\\x00-\x1f]{1,180}$/.test(input.filename??''))throw error(413,'edit_limit');
  if(kind==='live'){
   if(requestedRole==='motion'&&op.state!=='draft')throw error(409,'result_unknown');
   if(requestedRole==='still'&&!['motion_uploaded','draft'].includes(op.state))throw error(409,'result_unknown');
   if(requestedRole==='still'&&!op.payload.targetMotionAssetId)throw error(409,'live_motion_required');
  }else if(op.state!=='draft')throw error(409,'result_unknown');
  const unchanged=await currentUnchanged(userId,session,id);const src=unchanged.src;const sourceMotion=unchanged.motion;
  const sourceMime=String(src.originalMimeType??'').split(';',1)[0].trim().toLowerCase();
  const sourceHdr=['isHdr','isHdrOriginal','isHdrImage','hasGainMap','gainMap','hdr'].some(key=>src[key]===true||src.exifInfo?.[key]===true);
  if(typeof withRenderedMedia==='function'&&!input.trusted&&(op.payload.recipe?.renderVersion==='nweb-media-v2'||kind!=='still'||sourceHdr||!PHOTO_EDIT_IMAGE_TYPES.includes(sourceMime)))throw error(409,'server_render_required');
  const renderSource=requestedRole==='motion'&&kind==='live'?sourceMotion:src;
  if(!renderSource)throw error(503,'paired_media_not_ready');
  const sourceReport=input.trusted?{ok:true,hdr:input.trustedReport?.hdr,mime:input.trustedReport?.mime,width:input.trustedReport?.width,height:input.trustedReport?.height}:await validateSource({asset:renderSource,edits:requestedRole==='still'?op.payload.sourceSnapshot.edits:null,viewer:v,adapter:a,cred:v.cred,recipe:op.payload.recipe,mediaKind:kind,role:requestedRole,motion:sourceMotion});
  if(sourceReport?.ok!==true||!['hdr','sdr'].includes(sourceReport.hdr))throw error(422,'baseline_unavailable');
  checked(userId,session,id);
  const uploadFromState=op.state;op.state='uploading';op.payload.step=requestedRole==='motion'?'motion_staging':'staging';op.payload.bootId=PHOTO_EDIT_BOOT_ID;identities.claim(op,uploadFromState);
  const dir=join(config.dataDir,'photoedit'),path=join(dir,`${id}-${requestedRole}`);let f,rd;let sent=false,acquired=false;
  try{
   await mkdir(dir,{recursive:true,mode:0o700});
   f=await openFile(path,'wx',0o600);rd=input.stream.getReader();const checksum=createHash('sha1');let size=0;const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),15*60_000);const abort=()=>ctl.abort();input.signal?.addEventListener('abort',abort,{once:true});
   const cancel=()=>rd.cancel().catch(()=>{});ctl.signal.addEventListener('abort',cancel,{once:true});
   try{for(;;){if(input.signal?.aborted||ctl.signal.aborted)throw error(409,'upload_cancelled');const{done,value}=await rd.read();if(done)break;size+=value.byteLength;if(size>input.size||size>MAX_BYTES)throw error(413,'edit_limit');checksum.update(value);await f.writeFile(value);}if(ctl.signal.aborted||input.signal?.aborted)throw error(409,'upload_cancelled');if(size!==input.size)throw error(422,'invalid_output');}
   finally{clearTimeout(timer);input.signal?.removeEventListener('abort',abort);await rd.cancel().catch(()=>{});rd.releaseLock();await f.close();f=null;}
   const report=input.trusted?{ok:true,hdr:input.trustedReport?.hdr,mime:input.trustedReport?.mime??input.type,width:input.trustedReport?.width,height:input.trustedReport?.height,duration:input.trustedReport?.duration}:await validateOutput({path,source:sourceReport,asset:renderSource,recipe:op.payload.recipe,size,mime:input.type,mediaKind:kind,role:requestedRole,motion:sourceMotion});
   if(report?.ok!==true||report.hdr!==sourceReport.hdr||report.mime!==input.type||((requestedRole==='still'||kind==='portrait')&&(!Number.isInteger(report.width)||report.width<1||!Number.isInteger(report.height)||report.height<1)))throw error(422,'invalid_output');
   await currentUnchanged(userId,session,id);const sum=checksum.digest('base64');const preflight=await a.bulkCheck(v.cred,sum);
   // A previous failed upload may leave an unaliased candidate that is safe to
   // retry, and a previous committed revision of this same logical photo may
   // leave a hidden candidate that is safe to reuse after a revert.  Never
   // claim an asset already belonging to another logical photo: the checksum
   // check alone is not an ownership check.
   const photo=identities.find(op.serverId,op.photoId);
   const protectedIds=new Set([
    photo?.currentAssetId,photo?.original?.assetId,photo?.original?.motionAssetId,
    src.id,src.livePhotoVideoId,sourceMotion?.id,
   ].filter(Boolean));
   const linked=preflight.assetId?identities.find(op.serverId,preflight.assetId):null;
   const samePhoto=!!linked&&linked.id===op.photoId&&linked.ownerId===op.ownerId&&!protectedIds.has(preflight.assetId);
   const retryable=!!preflight.assetId&&!linked&&identities.retryCandidate(op,preflight.assetId,sum,preflight.isTrashed);
   const reuse=preflight.action==='reject'&&preflight.reason==='duplicate'&&typeof preflight.isTrashed==='boolean'&&!!preflight.assetId&&(samePhoto||retryable);
   if(preflight.action!=='accept'&&!reuse)throw error(422,'duplicate_output');
   if(reuse){const previous=await a.getAsset(v.cred,preflight.assetId);if(previous.isTrashed!==preflight.isTrashed||!candidateMatches(previous,op,preflight.assetId,sum,'hidden',requestedRole==='motion'?'VIDEO':'IMAGE')||(samePhoto&&previous.isTrashed))throw error(422,'duplicate_output');if(samePhoto)op.payload.reusedCandidate=true;}
   checked(userId,session,id);const tr=report.faceTransform;const output={size,mime:input.type,width:report.width,height:report.height,hdr:report.hdr,...(Number.isFinite(report.duration)?{duration:report.duration}:{}),...(validTransform(tr)&&tr.targetWidth===report.width&&tr.targetHeight===report.height?{faceTransform:{sourceWidth:tr.sourceWidth,sourceHeight:tr.sourceHeight,targetWidth:tr.targetWidth,targetHeight:tr.targetHeight,matrix:[...tr.matrix]}}:{})};
   if(requestedRole==='motion'&&kind==='live'){op.payload.motionChecksum=sum;op.payload.motionOutput={...output,...(input.trusted&&input.trustedReport?.appleLive===true?{appleLive:true}:{})};}else{op.payload.checksum=sum;op.payload.output=output;}
   op.state='uploading';op.payload.step=requestedRole==='motion'?'motion_upload':'upload';identities.save(op);sent=true;
   let targetId;
   if(reuse){targetId=preflight.assetId;if(preflight.isTrashed)await a.restoreCandidate(v.cred,targetId);}
   else{
    const fields=[['filename',input.filename],['fileCreatedAt',renderSource.fileCreatedAt],['fileModifiedAt',renderSource.fileModifiedAt??renderSource.fileCreatedAt],['visibility','hidden']];
    if (requestedRole==='motion' && report.duration>0) fields.push(['duration',String(Math.round(report.duration*1000))]);
    if (kind==='live' && requestedRole==='still') fields.push(['livePhotoVideoId',op.payload.targetMotionAssetId]);
    const result=await up(v).upload(v.cred,{fields,file:{name:input.filename,type:input.type,size,stream:Readable.toWeb(createReadStream(path))},checksum:sum,signal:input.signal});await result.drained;if(result.status!=='created')throw error(422,'duplicate_output');targetId=result.id;
   }
   if(requestedRole==='motion'&&kind==='live')op.payload.targetMotionAssetId=targetId;else op.payload.targetAssetId=targetId;
   identities.save(op);acquired=true;
   const target=await a.getAsset(v.cred,targetId),expectedType=requestedRole==='motion'?'VIDEO':'IMAGE';
   if(!candidateMatches(target,op,targetId,sum,'hidden',expectedType))throw error(422,'invalid_output');
   if(requestedRole==='still'&&kind==='live'){
    const motionId=op.payload.targetMotionAssetId;if(!motionId)throw error(409,'live_motion_required');
    checked(userId,session,id);
    if (target.livePhotoVideoId && target.livePhotoVideoId!==motionId) throw error(409,'edit_conflict');
    if (!target.livePhotoVideoId) await a.update(v.cred,targetId,{livePhotoVideoId:motionId});
    const paired=await a.getAsset(v.cred,targetId);
    if(paired.livePhotoVideoId!==motionId||paired.visibility!=='hidden')throw error(502,'live_pair_not_verified');
   }
   checked(userId,session,id);
   if(kind==='live'&&requestedRole==='motion'){op.state='motion_uploaded';delete op.payload.step;identities.save(op);return show(op);}
   op.state='uploaded';delete op.payload.step;identities.save(op);return show(op);
  }catch(e){
   let failure=e;
   if(acquired){try{failure=await rollbackCandidate(userId,session,op,e);}catch{failure=e;}}
   op.state=sent&&!acquired&&!knownFailure(e)?'unknown':'failed';op.payload.code=failure.code??(op.state==='unknown'?'result_unknown':'staging_failed');if(!sent)delete op.payload.step;identities.save(op);throw failure;
  }finally{await f?.close();await rm(path,{force:true});}
 });}
 // Relation snapshots contain ids only; never persist shared-link bearer keys.
 async function relations(v,a,assetId){const albums=await a.albums(v.cred,assetId),links=await a.links(v.cred);if(!Array.isArray(albums)||!Array.isArray(links)||albums.length>10000||links.length>10000)throw error(413,'edit_limit');const asset=await a.getAsset(v.cred,assetId);let stack=null;if(asset.stack?.id){const s=await a.getStack(v.cred,asset.stack.id);if(!Array.isArray(s.assets)||s.assets.length>10000)throw error(413,'edit_limit');stack={id:s.id,primaryAssetId:s.primaryAssetId,ids:s.assets.map(x=>x.id).sort()};}return{albums:albums.map(x=>x.id).sort(),links:links.filter(x=>x.type==='INDIVIDUAL'&&(x.assets??[]).some(y=>y.id===assetId)).map(x=>x.id).sort(),stack};}
 const same=(x,y)=>JSON.stringify(x)===JSON.stringify(y);
 const sameLists=(x,y)=>same(x.albums,y.albums)&&same(x.links,y.links);
 function expectedStack(op){const s=op.payload.relations.stack;return s?{primaryAssetId:s.primaryAssetId===op.payload.baselineAssetId?op.payload.targetAssetId:s.primaryAssetId,ids:[...new Set([...s.ids,op.payload.targetAssetId])].sort()}:null;}
 function stackMatches(stack,want){return !want?!stack:!!stack&&stack.primaryAssetId===want.primaryAssetId&&same(stack.ids,want.ids);}
 function bulkOk(rows,ids){if(!Array.isArray(rows)||rows.length!==ids.length||rows.some(r=>r.success!==true))throw error(502,'relations_not_verified');}
 async function transferMetadata(userId,session,op,source,target) {
  const check=()=>checked(userId,session,op.id);
  const {v,a}=check(),patch=metadataPatch(source);
  await a.copy(v.cred,source.id,target.id,{stack:false,sidecar:false});
  check();
  await a.update(v.cred,target.id,patch);
  // The update upserts EXIF and locks edited fields. Only re-read a not-yet-visible row.
  for(let attempt=0;attempt<4;attempt++){
   check();
   const after=await a.getAsset(v.cred,target.id);
   if(after.exifInfo){
    if(!same(metadata(after),metadata(source)))throw metadataError('failed');
    return;
   }
   if(attempt<3)await delay(250*(attempt+1));
  }
  throw metadataError('processing');
 }
 async function discardCandidate(userId,session,op) {
  if(op.payload.reusedCandidate===true)return;
  const {v,a}=checked(userId,session,op.id);
  const motionOnly=!op.payload.targetAssetId&&!!op.payload.targetMotionAssetId;
  const id=motionOnly?op.payload.targetMotionAssetId:op.payload.targetAssetId;
  const checksum=motionOnly?op.payload.motionChecksum:op.payload.checksum;
  const expectedType=motionOnly?'VIDEO':'IMAGE';
  const check=()=>{
   checked(userId,session,op.id);
   if(!id || id===op.payload.baselineAssetId || identities.find(op.serverId,id))throw error(409,'edit_conflict');
  };
  check();
  let target=await a.getAsset(v.cred,id);
  if(!motionOnly&&op.state==='publishing' && op.payload.step==='visibility' && candidateMatches(target,op,id,checksum,'timeline',expectedType)){
   check();
   await a.update(v.cred,id,{visibility:'hidden'});
   target=await a.getAsset(v.cred,id);
  }
  if(!candidateMatches(target,op,id,checksum,'hidden',expectedType)&&!(op.state==='publishing'&&candidateMatches(target,op,id,checksum,'timeline',expectedType)))throw error(409,'edit_conflict');
  // A pre-existing trash action is not ours to undo on the next save.
  if(target.isTrashed){op.payload.alreadyTrashed=true;return;}
  try{await a.trashCandidate(v.cred,id,check);}
  catch(e){
   if(!e.photoEditWriteUnknown){
    op.payload.trashRejected=e.kind==='trash_disabled' || (e instanceof SourceError && e.status>=400 && e.status<500);
    throw e;
   }
  } // Check a lost response without sending another delete.
  const receipt=await a.getAsset(v.cred,id);
  if(!candidateMatches(receipt,op,id,checksum)||!receipt.isTrashed)throw error(502,'trash_not_verified');
  op.payload.candidateTrashed=true;
 }
 async function rollbackCandidate(userId,session,op,failure) {
  // A reused candidate is an already-retained edit from this logical photo,
  // not a new upload owned by the failed operation.  Keep its hidden/trash
  // state intact so a failed retry cannot destroy a version used for revert.
  if(op.payload.reusedCandidate===true)return failure;
  try{await discardCandidate(userId,session,op);return failure;}
  catch(e){
   op.payload.failureCode=failure.code??'archive_failed';
   op.payload.cleanupStatus=e.status;
   if(e.code==='edit_account_changed')return e;
   return new MediaError(502,'photo_edit_candidate_cleanup_failed','保存失败，未能确认新图已进回收站。');
  }
 }
 async function clean(userId,session,id){const {op}=checked(userId,session,id);if(op.payload.retireSent)throw error(409,'retire_result_unknown');op.state='cleaning';op.payload.bootId=PHOTO_EDIT_BOOT_ID;identities.claim(op,'cleanup_needed');try{return await cleanLocked(userId,session,id);}catch(e){const fresh=identities.get(id);if(fresh.state==='cleaning'){fresh.state='cleanup_needed';identities.claim(fresh,'cleaning');}throw e;}}
 async function cleanLocked(userId,session,id){
  const {op,v,a}=checked(userId,session,id),source=op.payload.baselineAssetId,target=op.payload.targetAssetId,targetMotion=op.payload.targetMotionAssetId,r=op.payload.relations;
  const before=await relations(v,a,source),dest=await relations(v,a,target);
  // Keep every historical album/link/face membership; hidden filters the old asset from standard views.
  if(!sameLists(before,r)||r.albums.some(x=>!dest.albums.includes(x))||r.links.some(x=>!dest.links.includes(x)))throw error(409,'relations_changed');
  const old=await a.getAsset(v.cred,source);
  if(old.visibility!=='hidden'){checked(userId,session,id);await a.update(v.cred,source,{visibility:'hidden'});}
  const oldMotion=op.payload.sourceSnapshot?.motion?.id?await a.getAsset(v.cred,op.payload.sourceSnapshot.motion.id).catch(()=>null):null;
  if(oldMotion&&oldMotion.visibility!=='hidden'){checked(userId,session,id);await a.update(v.cred,oldMotion.id,{visibility:'hidden'});}
  const fresh=await a.getAsset(v.cred,source),current=await a.getAsset(v.cred,target),currentMotion=targetMotion?await a.getAsset(v.cred,targetMotion):null;
  if(fresh.visibility!=='hidden'||fresh.checksum!==op.payload.sourceSnapshot.checksum||fresh.isTrashed||current.visibility!=='timeline'||current.isTrashed||
    (targetMotion&&(!currentMotion||currentMotion.type!=='VIDEO'||currentMotion.visibility!=='hidden'||currentMotion.isTrashed||current.livePhotoVideoId!==targetMotion)))throw error(502,'relations_not_verified');
  checked(userId,session,id);op.state='committed';delete op.payload.step;delete op.payload.code;identities.save(op);
  media.immich.clearCaches?.();media.clearCaches?.();
  if(op.payload.action==='replace')queuePeople(userId,session,id);
  return show(identities.get(id));
 }
 async function restoreVersion(userId,session,id){
  const {op,v,a}=checked(userId,session,id),d=op.payload.restoreArchive;
  // No re-upload and no edit/metadata overwrite: restore the retained physical asset.
  if(!d?.assetId)throw error(409,'baseline_missing');
  const retained=await retainedAsset(v,a,d,op.payload.action==='revert'?'revert':'revert_original');
  if(retained.reason)throw error(409,retained.reason);
  const target=retained.target;
  if(target.ownerId!==v.me||target.visibility!=='hidden'||target.isTrashed||target.isOffline||target.checksum!==d.checksum||identities.find(v.serverId,target.id)?.id!==op.photoId)throw error(409,'baseline_missing');
  let motionTarget=null;
  if(d.motionAssetId){
   motionTarget=await a.getAsset(v.cred,d.motionAssetId).catch(()=>null);
   if(!motionTarget||motionTarget.ownerId!==v.me||motionTarget.type!=='VIDEO'||motionTarget.visibility!=='hidden'||motionTarget.isTrashed||motionTarget.isOffline||motionTarget.checksum!==d.motionChecksum)throw error(409,'baseline_missing');
   if(target.livePhotoVideoId!==motionTarget.id)throw error(409,'baseline_missing');
  }
  checked(userId,session,id);op.payload.targetAssetId=target.id;if(motionTarget)op.payload.targetMotionAssetId=motionTarget.id;identities.save(op);
 }
 async function collectMemories(op,v,a,source){
  const ids=new Set(identities.memoryIds(op.serverId,op.photoId));
  // No official full reverse index exists. Never turn a successful search into a completeness claim.
  try{const rows=await a.memories(v.cred);if(Array.isArray(rows))for(const m of rows)if(typeof m.id==='string'&&m.assets?.some(x=>x.id===source))ids.add(m.id);}catch{}
  op.payload.memoryIds=[...ids].sort();op.payload.unmigratedMemories=0;identities.save(op);
 }
 async function transferMemories(userId,session,id){
  const {op,v,a}=checked(userId,session,id);let failed=0;
  for(const memory of op.payload.memoryIds){
   checked(userId,session,id);
   try{const rows=await a.memoryAssets(v.cred,memory,[op.payload.targetAssetId]);if(!Array.isArray(rows)||rows.length!==1||rows[0].id!==op.payload.targetAssetId||!(rows[0].success===true||rows[0].error==='duplicate')){failed++;continue;}const memoryState=await a.getMemory(v.cred,memory);if(!memoryState?.assets?.some(x=>x.id===op.payload.targetAssetId))failed++;}catch{failed++;}
  }
  checked(userId,session,id);op.payload.unmigratedMemories=failed;identities.save(op);
 }
 function queuePeople(userId,session,id){
  if(peopleJobs.has(id))return;
  const op=identities.get(id);if(op.payload.peopleState==='done'||op.payload.peopleState==='waiting'&&op.payload.peopleBootId===PHOTO_EDIT_BOOT_ID)return;
  op.payload.peopleState='waiting';delete op.payload.peopleCheckIncomplete;delete op.payload.unmigratedPeople;op.payload.peopleBootId=PHOTO_EDIT_BOOT_ID;identities.save(op);peopleJobs.add(id);
  // Saving returns before detection/recognition; only this bounded follow-up waits.
  setImmediate(()=>runPeople(userId,session,id).catch(()=>{}).finally(()=>peopleJobs.delete(id)));
 }
 async function runPeople(userId,session,id){
  let remaining=identities.get(id).payload.sourceSnapshot?.namedPeople??0;
  const check=()=>{const c=checked(userId,session,id),p=identities.find(c.op.serverId,c.op.photoId);if(c.op.state!=='committed'||p.currentAssetId!==c.op.payload.targetAssetId||p.revision!==c.op.payload.committedRevision)throw error(409,'edit_conflict');return c;};
  const save=(state,count)=>{const op=identities.get(id);op.payload.peopleState=state;op.payload.unmigratedPeople=count;identities.save(op);};
  try{
   let {op,v,a}=check();const source=await a.getAsset(v.cred,op.payload.baselineAssetId),target=await a.getAsset(v.cred,op.payload.targetAssetId);
   remaining=Math.max(remaining,new Set((source.people??[]).filter(p=>p.name?.trim()).map(p=>p.id)).size);
   const faces=await a.getFaces(v.cred,source.id),count=new Set(faces.filter(f=>f.person?.name?.trim()).map(f=>f.person.id)).size;if(count<remaining)throw error(502,'people_incomplete');remaining=count;
   if(!remaining){save('done',0);return;}
   if(!op.payload.output?.faceTransform){save('failed',remaining);return;}
   const started=now();let targets=await a.getFaces(v.cred,target.id);
   // Do not refresh existing faces or historical assets. Only a newly uploaded current asset is eligible.
   if(!targets.length&&!op.payload.faceDetectionSent){check();op=identities.get(id);op.payload.faceDetectionSent=true;identities.save(op);await a.detectFaces(v.cred,target.id);}
   for(let attempt=0;attempt<peopleAttempts&&now()-started<60_000;attempt++){
    check();const current=await a.getAsset(v.cred,target.id);if(current.visibility!=='timeline'||current.isTrashed)throw error(409,'edit_conflict');
    targets=await a.getFaces(v.cred,target.id);
    // A populated person ID is evidence of clustering; facesRecognizedAt is not.
    if(targets.length&&targets.every(f=>f.person?.id)){
     const result=await migrateNamedPeople({adapter:a,cred:v.cred,source,target,recipe:{faceTransform:op.payload.output.faceTransform},check});
     save(result.unmigratedPeople?'failed':'done',result.unmigratedPeople);return;
    }
    if(attempt+1<peopleAttempts)await peopleWait(peopleInterval);
   }
   save('failed',remaining);
  }catch{const op=identities.get(id);op.payload.peopleCheckIncomplete=true;identities.save(op);save('failed',remaining);}
 }
 async function retryPeople(userId,session,id){await ensureReady();const {op}=checked(userId,session,id,true);if(op.state!=='committed'||op.payload.action!=='replace')throw error(409,'edit_conflict');if(op.payload.peopleState==='waiting'&&op.payload.peopleBootId===PHOTO_EDIT_BOOT_ID)return show(op);op.payload.session=session;identities.save(op);queuePeople(userId,session,id);return show(identities.get(id));}
 async function commit(userId,session,id){await ensureReady();return lock(id,async()=>{
  let{op,v,a}=checked(userId,session,id);if(op.state==='committed')return show(op);if(op.state==='cleaning')throw error(409,'edit_busy');if(op.state==='cleanup_needed'){try{return await clean(userId,session,id);}catch(e){op=identities.get(id);if(op.state!=='cleanup_needed')throw e;op.payload.code=e.code??'cleanup_failed';identities.claim(op,'cleanup_needed');return show(op);}}
  if(!validateSource||!validateOutput)throw error(503,'render_validation_unavailable');if(op.state==='unknown'||['preparing','publishing','uploading'].includes(op.state))throw error(409,'result_unknown');
  if(op.payload.action==='replace'&&op.state!=='uploaded')throw error(409,'output_not_ready');if(op.payload.action!=='replace'&&op.state!=='draft')throw error(409,'edit_conflict');
  const prior=op.state;op.state='preparing';op.payload.step='archive';op.payload.bootId=PHOTO_EDIT_BOOT_ID;identities.claim(op,prior);
  try{
   if(now()-op.createdAt>30*60_000)throw error(409,'edit_expired');
   const{src,motion,kind}=await currentUnchanged(userId,session,id);
   const rel=await relations(v,a,src.id);await currentUnchanged(userId,session,id);op.payload.relations=rel;
   op.payload.sourceArchive=descriptor(src,motion,op.payload.sourceSnapshot);identities.save(op);
   await collectMemories(op,v,a,src.id);await currentUnchanged(userId,session,id);
   if(op.payload.action!=='replace')await restoreVersion(userId,session,id);
   op=identities.get(id);const target=await a.getAsset(v.cred,op.payload.targetAssetId);const targetMotion=op.payload.targetMotionAssetId?await a.getAsset(v.cred,op.payload.targetMotionAssetId).catch(()=>null):null;
   if(!target||target.ownerId!==v.me||target.isTrashed||target.isOffline||target.visibility!=='hidden')throw error(409,'baseline_missing');eligible(target);
   if(kind==='live'&&(!targetMotion||targetMotion.ownerId!==v.me||targetMotion.type!=='VIDEO'||targetMotion.isTrashed||targetMotion.isOffline||targetMotion.visibility!=='hidden'||target.livePhotoVideoId!==targetMotion.id))throw error(409,'live_pair_not_verified');
   op.payload.step='metadata_and_relations';identities.save(op);
   // No stack or sidecar defaults: copy does not clone faces or ratings.
   if(op.payload.action==='replace'){await transferMetadata(userId,session,op,src,target);}else{for(const album of rel.albums){checked(userId,session,id);const existing=await a.albums(v.cred,target.id);if(!existing.some(x=>x.id===album))bulkOk(await a.albumAssets(v.cred,album,[target.id],true),[target.id]);}for(const link of rel.links){checked(userId,session,id);const existing=await a.links(v.cred);if(!existing.find(x=>x.id===link)?.assets?.some(x=>x.id===target.id))bulkOk(await a.linkAssets(v.cred,link,[target.id],true),[target.id]);}}
   const migrated=await relations(v,a,target.id);if(rel.albums.some(x=>!migrated.albums.includes(x))||rel.links.some(x=>!migrated.links.includes(x)))throw error(409,'relations_changed');const before=await relations(v,a,src.id);if(!same(before,rel))throw error(409,'relations_changed');
   if(op.payload.action==='replace'&&!sameLists(migrated,rel))throw error(409,'relations_changed');
   await currentUnchanged(userId,session,id);
   checked(userId,session,id);op.state='publishing';op.payload.step='visibility';identities.save(op);checked(userId,session,id);await a.update(v.cred,target.id,{visibility:'timeline'});const visible=await a.getAsset(v.cred,target.id);if(visible.visibility!=='timeline')throw error(502,'metadata_not_verified');
   if(kind==='live'){const paired=await a.getAsset(v.cred,targetMotion.id).catch(()=>null);if(!paired||visible.livePhotoVideoId!==targetMotion.id||paired.visibility!=='hidden'||paired.isTrashed)throw error(502,'live_pair_not_verified');}
   // Immich 3.4.1 skips the ordinary thumbnail job for hidden uploads.  Queue
   // after visibility is verified; a queue failure must not undo a committed
   // edit because the image route has a bounded repair path for old revisions.
   if(target.type==='IMAGE')await queueThumbnail(v,target.id);
   await transferMemories(userId,session,id);
   if(rel.stack){const expected=expectedStack(op),ids=[...new Set([expected.primaryAssetId,target.id,rel.stack.primaryAssetId])];op.payload.step='stack_merge';identities.save(op);checked(userId,session,id);const merged=await a.createStack(v.cred,ids);op.payload.stackResultId=merged.id;identities.save(op);const check=await a.getStack(v.cred,merged.id);if(check.primaryAssetId!==expected.primaryAssetId||!same(check.assets.map(x=>x.id).sort(),[...new Set([...rel.stack.ids,target.id])].sort()))throw error(409,'relations_changed');}
   await currentUnchanged(userId,session,id);identities.switchCurrent(id,op.payload.expectedRevision,{assetId:target.id,...(targetMotion?{motionAssetId:targetMotion.id}:{})});media.immich.clearCaches?.();media.clearCaches?.();
   try{return await clean(userId,session,id);}catch(e){op=identities.get(id);if(op.state!=='cleanup_needed')throw e;op.payload.code=e.code??'cleanup_failed';identities.claim(op,'cleanup_needed');return show(op);}
  }catch(e){
   op=identities.get(id);
   if(!['preparing','publishing'].includes(op.state))throw e;
   const from=op.state;
   if(e instanceof SourceError){
    op.payload.upstreamStatus=e.status;
    op.payload.upstreamRequest=e.photoEditRequest;
   }
   let failure=e;
   if(e instanceof SourceError && [401,403].includes(e.status))failure=new MediaError(403,'photo_edit_permission_denied','照片库没有允许这次保存，请重新连接照片库。');
   else if(e instanceof SourceError && op.payload.step==='metadata_and_relations')failure=metadataError(e.status===400?'invalid':'failed');
   let unknown=e.photoEditWriteUnknown;
   // A failed metadata write can only have affected the unswitched candidate.
   // Keep the operation claimed until the soft-delete receipt has been verified.
   if(op.payload.action==='replace' && (from==='preparing' || (op.payload.step==='visibility' && !unknown))){
    failure=await rollbackCandidate(userId,session,op,failure);
    if(op.payload.candidateTrashed || op.payload.alreadyTrashed)unknown=false;
   }
   op.state=unknown?'unknown':'failed';
   op.payload.code=unknown?'result_unknown':failure.code??'archive_failed';
   identities.claim(op,from);
   throw failure;
  }
 });}
 async function settleKnown(userId,session,id,fn){try{return await fn();}catch(e){const op=identities.get(id);if(knownFailure(e)&&!['result_unknown','edit_busy','render_validation_unavailable'].includes(e.code)&&op?.userId===userId&&op.payload.session===session&&['draft','uploaded'].includes(op.state)){op.state='failed';op.payload.code=e.code??'upstream_rejected';identities.save(op);}throw e;}}
 async function baseline(userId,session,id,req){await ensureReady();const{op,v,a}=checked(userId,session,id);const src=await a.getAsset(v.cred,op.payload.baselineAssetId);if(!src||src.ownerId!==v.me||src.isTrashed||src.isOffline)throw error(409,'baseline_missing');return a.original(v.cred,src.id,true,req);}
 async function retainedOriginal(v,id,req){
  await ensureReady();
  if(!v?.serverId||!v.me||!v.cred)return null;
  const p=identities.find(v.serverId,id),d=p?.original;
  if(!p||p.revision<1||!d?.assetId||d.assetId===p.currentAssetId)return null;
  const a=adapter(v),retained=await retainedAsset(v,a,d);
  if(retained.reason||retained.target.visibility!=='hidden'||identities.find(v.serverId,retained.target.id)?.id!==p.id)return null;
  try{return await a.original(v.cred,retained.target.id,false,req);}catch{return null;}
 }
 async function abandon(userId,session,id){await ensureReady();const user=store.users.getById(userId);if(!validSession(userId,session)||!user||user.disabled)throw error(403,'edit_account_changed');const op=identities.get(id);if(!op||op.userId!==userId)throw error(404,'operation_not_found');if(busy.has(id)||['uploading','preparing','publishing','cleaning'].includes(op.state))throw error(409,'edit_busy');if(['draft','uploaded','motion_uploaded','unknown','cleanup_needed'].includes(op.state)){const from=op.state;if(from==='motion_uploaded'&&op.payload.targetMotionAssetId&&!op.payload.targetAssetId){try{await discardCandidate(userId,session,op);}catch(e){op.payload.cleanupStatus=e.code??'candidate_cleanup_failed';}}op.state='abandoned';op.payload.code='owner_abandoned';identities.claim(op,from);}return show(op);}
 async function pending(userId,session){await ensureReady();const u=store.users.getById(userId);if(!validSession(userId,session)||!u||u.disabled||u.role!=='admin')throw error(403,'forbidden');return {operations:identities.pending().map(op=>({...show(op),userId:op.userId,photoId:op.photoId,sourceAssetId:op.payload.baselineAssetId,targetAssetId:op.payload.targetAssetId??null,createdAt:op.createdAt,updatedAt:op.updatedAt}))};}
 return{context,currentBaseline,open,status,cancel,abandon,pending,retryPeople,render:(u,s,id,opts)=>lock('render/'+id,()=>settleKnown(u,s,id,()=>render(u,s,id,opts))),upload:(u,s,id,input)=>settleKnown(u,s,id,()=>upload(u,s,id,input)),commit:(u,s,id)=>settleKnown(u,s,id,()=>commit(u,s,id)),baseline,retainedOriginal,repairThumbnail,identities};
}
