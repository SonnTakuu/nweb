import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
// Single SQLite / single server container: module UUID changes on every boot, including PID reuse.
export const PHOTO_EDIT_BOOT_ID = randomUUID();
export async function recoverPhotoEdits({identities,dataDir,bootId=PHOTO_EDIT_BOOT_ID}){
 identities.recoverDeletionLocks(bootId);
 identities.recoverPeople(bootId);
 for(const op of identities.active()){
  if(!['uploading','preparing','publishing','cleaning'].includes(op.state)||op.payload.bootId===bootId)continue;
  if(!/^[0-9a-f-]{36}$/i.test(op.id))continue;
  await rm(join(dataDir,'photoedit',op.id),{force:true});
  const from=op.state;
  op.state=from==='cleaning'?'cleanup_needed':['staging','archive'].includes(op.payload.step)?'failed':'unknown';
  op.payload.code=op.state==='failed'?'staging_interrupted':'result_unknown';identities.claim(op,from);
 }
 identities.expireDrafts();
}
