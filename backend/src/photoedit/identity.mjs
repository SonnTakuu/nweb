import { PHOTO_EDIT_PERMISSIONS, PROFILE_IMAGE_PERMISSION } from '../media/immich.mjs';
import { SourceError } from '../media/source.mjs';
import { PHOTO_EDIT_BOOT_ID } from './recovery.mjs';
import { randomUUID } from 'node:crypto';
// Installed only with NWEB_PHOTO_EDIT=on; physical editor reads never use this facade.
export function wrapPhotoIdentitySource(src,identities,serverId,removePhoto){
 // Keep profile-image writes on the same compatibility retry as photo edit.
 // Some Immich versions reject one unrelated future permission from the full
 // list but already support this permission; dropping it on the retry leaves
 // an otherwise valid 3.4.1 binding with an unusable avatar action.
 const photoEditKeyPermissions=[...PHOTO_EDIT_PERMISSIONS,PROFILE_IMAGE_PERMISSION,'face.read','face.update','person.update','person.create','memory.read','memoryAsset.create','job.create'];
 const record=id=>identities.find(serverId,id);
 const current=id=>record(id)?.currentAssetId??id;
 const logical=it=>{if(!it)return it;const p=record(it.id);if(!p)return it;if(it.ownerId&&p.ownerId!==it.ownerId)throw new SourceError('not_found');return{...it,id:p.id,...(p.revision>0?{revision:p.revision}:{revision:0}),...(it.images&&p.revision>0?{images:{...it.images,primary:`edit-r${p.revision}`}}:{})};};
 const rows=xs=>{const seen=new Set();return xs.filter(it=>{const p=record(it.id);return !p||p.currentAssetId===it.id;}).map(logical).filter(it=>{if(seen.has(it.id))return false;seen.add(it.id);return true;});};
 const out=Object.create(src);
 // A server can reject an unrelated future permission and still support editing.
 // On the compatibility retry, try the editor set before falling back to basic access.
 out.createApiKey=async (auth,opts)=>{
  const { allowBasicFallback, ...request } = opts;
  const permissions = [...new Set([...request.permissions, ...photoEditKeyPermissions])];
  try {
   return await src.createApiKey(auth, {...request, permissions});
  } catch (err) {
   if (!allowBasicFallback || !(err instanceof SourceError) || err.kind !== 'bad_request') throw err;
   return src.createApiKey(auth, request);
  }
 };
 out.getItem=async(c,id)=>logical(await src.getItem(c,current(id)));
 const ratingIds=ids=>[...new Set(ids.map(current))];
 out.updateAsset=async(c,id,patch)=>{if(patch.rating===5){await src.updateAssets(c,ratingIds([id]),patch);return out.getItem(c,id);}return logical(await src.updateAsset(c,current(id),patch));};
 out.updateAssets=(c,ids,patch)=>src.updateAssets(c,patch.rating===5?ratingIds(ids):[...new Set(ids.map(current))],patch);
 out.trashAssets=async(c,ids,...args)=>{const photos=[...new Map(ids.map(record).filter(Boolean).map(p=>[p.id,p])).values()],token=PHOTO_EDIT_BOOT_ID+':'+randomUUID(),claimed=[];try{for(const p of photos){identities.claimDeletion(serverId,p.id,token);claimed.push(p);}const expanded=new Set(ids.flatMap(id=>record(id)?identities.aliases(serverId,record(id).id):[id]));for(const p of photos){for(const d of [p.original,p.previous])if(d?.motionAssetId)expanded.add(d.motionAssetId);try{const current=await src.getItem(c,p.currentAssetId);if(current?.livePhotoVideoId)expanded.add(current.livePhotoVideoId);}catch{}}
 const result=await src.trashAssets(c,[...expanded],...args);for(const p of photos){if(removePhoto){await removePhoto(serverId,p.id);identities.clearArchive(serverId,p.id);}}return result;}finally{for(const p of claimed)identities.releaseDeletion(serverId,p.id,token);}};
 out.restoreAssets=(c,ids,...args)=>src.restoreAssets(c,[...new Set(ids.map(current))],...args);
 for(const name of ['faces','ocr'])out[name]=(c,id,...args)=>src[name](c,current(id),...args);
 out.fetchOriginal=(c,id,req)=>{const p=record(id);return p?.revision>0?src.fetchOriginal(c,p.currentAssetId,req,{edited:true}):src.fetchOriginal(c,current(id),req);};
 out.videoHls=(c,id,...args)=>src.videoHls(c,current(id),...args);
 out.fetchVideo=(c,id,opts,req)=>src.fetchVideo(c,current(id),opts,req);
 out.fetchImage=(c,id,opts={},req)=>{const p=record(id);if(!(p?.revision>0))return src.fetchImage(c,current(id),opts,req);return opts.size==='fullsize'?src.fetchOriginal(c,p.currentAssetId,req,{edited:true}):src.fetchImage(c,p.currentAssetId,{...opts,edited:true},req);};
 for(const name of ['timelineBucket','folderAssets','mapMarkers'])out[name]=async(...args)=>rows(await src[name](...args));
 for(const name of ['searchPage','sampleItems'])out[name]=async(...args)=>{const r=await src[name](...args);return{...r,items:rows(r.items)};};
 for(const name of ['metadataSearch','smartSearch'])out[name]=async(cred,body)=>{
  const query = name === 'smartSearch' && body?.queryAssetId ? {...body, queryAssetId:current(body.queryAssetId)} : body;
  const r=await src[name](cred,query);if(Array.isArray(r))return rows(r);if(r.assets?.items)return{...r,assets:{...r.assets,items:rows(r.assets.items)}};if(r.items)return{...r,items:rows(r.items)};return r;};
 // The grid uses stable photo IDs. Archive plans cross this boundary twice:
 // native files in the plan become logical selections, then resolve again at download time.
 const physicalSelection = body => body.assetIds ? {...body, assetIds:[...new Set(body.assetIds.map(current))]} : body;
 out.downloadInfo = async (cred, body) => {
  const plan = await src.downloadInfo(cred, physicalSelection(body));
  const archives = plan.archives.map(archive => ({
   ...archive, assetIds:rows(archive.assetIds.map(id => ({id}))).map(item => item.id),
  })).filter(archive => archive.assetIds.length);
  return {...plan, archives};
 };
 out.downloadArchive = (cred, body, req) => src.downloadArchive(cred, physicalSelection(body), req);
 out.searchMemories=async(c,...args)=>{const memories=await src.searchMemories(c,...args);return Promise.all(memories.map(async m=>{const seen=new Set(),assets=[];for(const a of m.assets){const p=record(a.id);const id=p?.id??a.id;if(seen.has(id))continue;seen.add(id);assets.push(p?.revision>0?logical(await src.getItem(c,p.currentAssetId)):logical(a));}return {...m,assets};}));};
 out.getAlbum=async(...args)=>{const r=await src.getAlbum(...args);return{...r,...(r.assets?{assets:rows(r.assets)}:{})};};
 out.listAlbums=async(c,query)=>{const mapped=query?.assetId?{...query,assetId:current(query.assetId)}:query;return src.listAlbums(c,mapped);};
 out.albumAssets=(c,id,ids,remove)=>src.albumAssets(c,id,ids.map(current),remove);
 // Library actions receive the same stable photo IDs as the viewer.
 // Upstream tags, faces and privacy must apply to the currently displayed revision.
 out.tagAssets = async (auth, tagId, ids, remove) => {
   const result = await src.tagAssets(auth, tagId, ids.map(current), remove);
   return result.map(entry => ({...entry, id: record(entry.id)?.id ?? entry.id}));
 };
 out.createFace = (auth, body) => src.createFace(auth, {...body, assetId: current(body.assetId)});
 out.updatePerson = (auth, personId, body) => src.updatePerson(auth, personId,
   body.featureFaceAssetId ? {...body, featureFaceAssetId: current(body.featureFaceAssetId)} : body);
 out.reassignFaces = (auth, personId, data) => src.reassignFaces(auth, personId,
   data.map(entry => ({...entry, assetId: current(entry.assetId)})));

 out.lockedAsset = async (auth, id) => logical(await src.lockedAsset(auth, current(id)));
 out.lockedBucket = async (...args) => rows(await src.lockedBucket(...args));
 out.updateLockedAssets = (auth, ids, locked) => src.updateLockedAssets(auth, ids.map(current), locked);
 for (const name of ['lockedImage', 'lockedOriginal', 'lockedVideo']) {
   out[name] = (auth, id, ...args) => src[name](auth, current(id), ...args);
 }
 out.listDuplicates = async auth => {
   const groups = await src.listDuplicates(auth);
   return groups.flatMap(group => {
     const assets = rows(group.assets);
     // A superseded editor version is not an independent photo to discard.
     if (assets.length !== group.assets.length) return [];
     const suggestedKeepAssetIds = group.suggestedKeepAssetIds.map(id => record(id)?.id ?? id);
     return [{...group, assets, suggestedKeepAssetIds}];
   });
 };
 out.resolveDuplicates = (auth, groups) => src.resolveDuplicates(auth, groups.map(group => ({
   ...group, keepAssetIds: group.keepAssetIds.map(current), trashAssetIds: group.trashAssetIds.map(current),
 })));

 return out;
}

export function installPhotoIdentityState(store,identities){
 // Existing rows stay untouched: canonicalization happens only at this enabled boundary.
 const id=(server,x)=>identities.find(server,x)?.id??x;
 const expand=(server,x)=>{const p=identities.find(server,x);return p?identities.aliases(server,p.id):[x];};
 const protect=store.photoProtect;
 for(const name of ['among','referencedBy']){const orig=protect[name];protect[name]=(provider,server,ids)=>{
  if(provider!=='immich')return orig(provider,server,ids);const all=[...new Set(ids.flatMap(x=>expand(server,x)))];const got=orig(provider,server,all);
  if(name==='among')return new Set(ids.filter(x=>expand(server,x).some(y=>got.has(y))));
  return new Map(ids.map(x=>[x,[...new Set(expand(server,x).flatMap(y=>got.get(y)??[]))]]).filter(([,v])=>v.length));
 };}
 const add=protect.add;protect.add=(provider,server,entries,opts)=>add(provider,server,provider==='immich'?entries.map(e=>({...e,assetId:id(server,e.assetId)})):entries,opts);
 return {logicalId:id,expand};
}
