// Fixed synthetic inputs; fixture captured from this candidate with phoneSync=false.
import {createHash} from 'node:crypto';
import {setupImmich} from './immich-helpers.mjs';
export async function captureOffResponses(){
 const a=await setupImmich({nwebOpts:{sharp:null,now:()=>Date.parse('2026-11-18T00:00:00Z')}});
 const result={};const response=r=>({status:r.status,headers:[...r.headers],body:r.body});
 try{
  a.fam.dad.id='12345678-1234-4234-8234-123456789def';
  await a.connect();const dad=await a.bound('dad'),kid=await a.login('kid');
  for(const [name,who]of [['dad',dad],['kid',kid]])for(const path of ['/api/media/config','/api/photos/backup/config'])result[name+path]=response(await who.req('GET',path));
  const bytes=Buffer.alloc(3145728,9),sha1=createHash('sha1').update(bytes).digest('hex'),id='12345678-1234-4234-8234-123456789abc';
  a.im.addAsset(a.fam.dad,{id,originalBytes:bytes,checksum:Buffer.from(sha1,'hex').toString('base64')});
  result.check=response(await dad.req('POST','/api/photos/backup/check',{json:{items:[{id:'synthetic',sha1}]}}));
  const upload=await a.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':String(bytes.length),'x-nweb-sha1':sha1,'x-nweb-backup-protocol':'obsolete','x-nweb-phone-device':'ignored-off'},body:bytes});
  result.upload={status:upload.status,headers:[...upload.headers],body:await upload.json()};
  if(a.nweb.app.media.phoneSync!==undefined)throw new Error('golden capture requires phone sync off');
  return result;
 }finally{await a.teardown();}
}
