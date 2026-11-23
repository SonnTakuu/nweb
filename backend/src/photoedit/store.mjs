import { writeTx } from '../db.mjs';
import { MediaError } from '../media/service.mjs';
const err=code=>new MediaError(409,code,'照片编辑状态已变化，请重新查看');
const photo=r=>r?{serverId:r.server_id,ownerId:r.owner_id,id:r.id,currentAssetId:r.current_asset_id,baselineAssetId:r.baseline_asset_id,revision:r.revision,...(r.original_json?{original:JSON.parse(r.original_json)}:{}),...(r.previous_json?{previous:JSON.parse(r.previous_json)}:{})}:null;
const operation=r=>r?{id:r.id,userId:r.user_id,serverId:r.server_id,ownerId:r.owner_id,photoId:r.photo_id,state:r.state,payload:JSON.parse(r.payload_json),createdAt:r.created_at,updatedAt:r.updated_at}:null;
export function createPhotoEditStore(db,{now=()=>Date.now()}={}) {
 const find=(server,id)=>photo(db.prepare(`SELECT p.* FROM nweb_photo_edit_photo p JOIN nweb_photo_edit_alias a ON a.server_id=p.server_id AND a.photo_id=p.id WHERE a.server_id=? AND a.asset_id=?`).get(server,id));
 const get=id=>operation(db.prepare('SELECT * FROM nweb_photo_edit_operation WHERE id=?').get(id));
 function retryCandidate(op, targetId, checksum, isTrashed) {
  const previous=db.prepare(`SELECT payload_json FROM nweb_photo_edit_operation
   WHERE server_id=? AND owner_id=? AND user_id=? AND photo_id=? AND state='failed'
   AND json_extract(payload_json,'$.expectedRevision')=? AND json_extract(payload_json,'$.sourceSignature')=?
   AND json_extract(payload_json,'$.targetAssetId')=? AND json_extract(payload_json,'$.checksum')=?
   ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
   .get(op.serverId,op.ownerId,op.userId,op.photoId,op.payload.expectedRevision,op.payload.sourceSignature,targetId,checksum);
  if(!previous)return false;
  const receipt=JSON.parse(previous.payload_json);
  return isTrashed ? receipt.candidateTrashed===true : receipt.trashRejected===true;
 }
 function ensure(server,owner,id) {return writeTx(db,()=>{const p=find(server,id); if(p){if(p.ownerId!==owner)throw err('edit_conflict');return p;}
 db.prepare('INSERT INTO nweb_photo_edit_photo(server_id,owner_id,id,current_asset_id) VALUES (?,?,?,?)').run(server,owner,id,id);
 db.prepare('INSERT INTO nweb_photo_edit_alias VALUES (?,?,?,?)').run(server,id,id,owner);return find(server,id);});}
 function reserve(op) { expireDrafts(); return writeTx(db,()=>{
 if(db.prepare('SELECT delete_boot_id FROM nweb_photo_edit_photo WHERE server_id=? AND id=?').get(op.serverId,op.photoId)?.delete_boot_id)throw err('edit_busy');
 if(db.prepare("SELECT count(*) n FROM nweb_photo_edit_operation WHERE state NOT IN ('committed','cancelled','failed','abandoned') AND user_id=?").get(op.userId).n>=2 || db.prepare("SELECT count(*) n FROM nweb_photo_edit_operation WHERE state NOT IN ('committed','cancelled','failed','abandoned')").get().n>=100) throw new MediaError(413,'edit_limit','编辑任务已达上限');
 if(db.prepare("SELECT 1 FROM nweb_photo_edit_operation WHERE server_id=? AND photo_id=? AND state NOT IN ('committed','cancelled','failed','abandoned')").get(op.serverId,op.photoId))throw err('edit_busy');
 if(aliases(op.serverId,op.photoId).length>=100)throw new MediaError(413,'edit_limit','这张照片的版本数已达上限');
 db.prepare('INSERT INTO nweb_photo_edit_operation VALUES(?,?,?,?,?,?,?,?,?)').run(op.id,op.userId,op.serverId,op.ownerId,op.photoId,op.state,JSON.stringify(op.payload??{}),now(),now());return get(op.id);}); }
 function save(op){const r=db.prepare("UPDATE nweb_photo_edit_operation SET state=?,payload_json=?,updated_at=? WHERE id=? AND (state NOT IN ('abandoned','cancelled') OR state=?)").run(op.state,JSON.stringify(op.payload),now(),op.id,op.state);if(!r.changes)throw err('edit_conflict');return get(op.id);}
 const aliases=(server,id)=>db.prepare('SELECT asset_id FROM nweb_photo_edit_alias WHERE server_id=? AND photo_id=?').all(server,id).map(r=>r.asset_id);
 function switchCurrent(opId,expectedRevision,target) { return writeTx(db,()=>{
 const targetId=typeof target==='string'?target:target?.assetId;
 const targetMotionId=typeof target==='object'?target?.motionAssetId:null;
 if(!targetId)throw err('edit_conflict');
 const op=get(opId);if(!op)throw err('edit_conflict');const p=find(op.serverId,op.photoId);
 if(p.revision!==expectedRevision)throw err('edit_conflict');
 const existing=find(p.serverId,targetId); if(existing&&existing.id!==p.id)throw err('edit_conflict');
 // A Live motion asset is deliberately not an alias of the still logical ID.
 // Immich must keep the pair's physical IDs distinct; archive descriptors carry
 // the motion ID for explicit delete/restore expansion.
 db.prepare('INSERT INTO nweb_photo_edit_alias VALUES (?,?,?,?) ON CONFLICT(server_id,asset_id) DO NOTHING').run(p.serverId,targetId,p.id,p.ownerId);
 const r=db.prepare('UPDATE nweb_photo_edit_photo SET current_asset_id=?,baseline_asset_id=?,revision=revision+1 WHERE server_id=? AND id=? AND revision=?').run(targetId,p.currentAssetId,p.serverId,p.id,expectedRevision);
 if(r.changes!==1)throw err('edit_conflict');if(op.payload.sourceArchive)db.prepare('UPDATE nweb_photo_edit_photo SET original_json=COALESCE(original_json,?),previous_json=? WHERE server_id=? AND id=?').run(JSON.stringify(op.payload.originalArchive??op.payload.sourceArchive),JSON.stringify(op.payload.sourceArchive),p.serverId,p.id); op.state='cleanup_needed';op.payload.committedRevision=expectedRevision+1;save(op);return find(p.serverId,p.id);
 }); }
 function claim(op,from){return writeTx(db,()=>{const r=db.prepare('UPDATE nweb_photo_edit_operation SET state=?,payload_json=?,updated_at=? WHERE id=? AND state=?').run(op.state,JSON.stringify(op.payload),now(),op.id,from);if(r.changes!==1)throw err('edit_busy');return get(op.id);});}
 function clearArchive(server,id){db.prepare('UPDATE nweb_photo_edit_photo SET original_json=NULL,previous_json=NULL WHERE server_id=? AND id=?').run(server,id);}
 function claimRetire(op){const r=db.prepare("UPDATE nweb_photo_edit_operation SET payload_json=?,updated_at=? WHERE id=? AND state='cleaning' AND json_extract(payload_json,'$.retireSent') IS NULL").run(JSON.stringify(op.payload),now(),op.id);if(r.changes!==1)throw err('result_unknown');}
 function claimDeletion(server,id,token){return writeTx(db,()=>{if(db.prepare("SELECT 1 FROM nweb_photo_edit_operation WHERE server_id=? AND photo_id=? AND state NOT IN ('committed','cancelled','failed','abandoned')").get(server,id))throw err('edit_busy');const r=db.prepare('UPDATE nweb_photo_edit_photo SET delete_boot_id=? WHERE server_id=? AND id=? AND delete_boot_id IS NULL').run(token,server,id);if(!r.changes)throw err('edit_busy');});}
 function releaseDeletion(server,id,token){db.prepare('UPDATE nweb_photo_edit_photo SET delete_boot_id=NULL WHERE server_id=? AND id=? AND delete_boot_id=?').run(server,id,token);}
 function recoverDeletionLocks(bootId){db.prepare('UPDATE nweb_photo_edit_photo SET delete_boot_id=NULL WHERE delete_boot_id IS NOT NULL AND delete_boot_id NOT LIKE ?').run(bootId+':%');}
 function baselineSnapshot(server,photoId,revision){const r=db.prepare("SELECT payload_json FROM nweb_photo_edit_operation WHERE server_id=? AND photo_id=? AND json_extract(payload_json,'$.committedRevision')=? ORDER BY updated_at DESC LIMIT 1").get(server,photoId,revision);return r?JSON.parse(r.payload_json).sourceSnapshot:null;}
 function recoverPeople(bootId){for(const row of db.prepare("SELECT * FROM nweb_photo_edit_operation WHERE state='committed' AND json_extract(payload_json,'$.peopleState')='waiting'").all()){const op=operation(row);if(op.payload.peopleBootId!==bootId){op.payload.peopleState='failed';op.payload.peopleCheckIncomplete=true;op.payload.unmigratedPeople=op.payload.sourceSnapshot?.namedPeople??0;save(op);}}}
 function memoryIds(server,photoId){return [...new Set(db.prepare('SELECT payload_json FROM nweb_photo_edit_operation WHERE server_id=? AND photo_id=?').all(server,photoId).flatMap(r=>JSON.parse(r.payload_json).memoryIds??[]))];}
 function active(){return db.prepare("SELECT * FROM nweb_photo_edit_operation WHERE state NOT IN ('committed','cancelled','failed','abandoned')").all().map(operation);}
 function pending(){return db.prepare(`SELECT * FROM nweb_photo_edit_operation
  WHERE state NOT IN ('committed','cancelled','failed','abandoned')
  OR (state IN ('failed','abandoned') AND (json_extract(payload_json,'$.retireSent')=1
      OR ((json_extract(payload_json,'$.targetAssetId') IS NOT NULL OR json_extract(payload_json,'$.targetMotionAssetId') IS NOT NULL) AND json_extract(payload_json,'$.reusedCandidate') IS NOT 1 AND json_extract(payload_json,'$.candidateTrashed') IS NOT 1
          AND json_extract(payload_json,'$.alreadyTrashed') IS NOT 1)))`).all().map(operation);}
 function expireDrafts(){db.prepare("UPDATE nweb_photo_edit_operation SET state='abandoned',payload_json=json_set(payload_json,'$.code','edit_expired'),updated_at=? WHERE state IN ('uploaded','motion_uploaded','unknown','cleanup_needed') AND updated_at<?").run(now(),now()-24*60*60_000);db.prepare("UPDATE nweb_photo_edit_operation SET state='failed',payload_json=json_set(payload_json,'$.code','edit_expired'),updated_at=? WHERE state='draft' AND created_at<?").run(now(),now()-30*60_000);}
 return {find,ensure,get,reserve,save,claim,retryCandidate,memoryIds,recoverPeople,baselineSnapshot,active,pending,expireDrafts,aliases,switchCurrent,claimRetire,clearArchive,claimDeletion,releaseDeletion,recoverDeletionLocks};
}
