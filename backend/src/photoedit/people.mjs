// faceTransform maps source face coordinates to target face coordinates:
// [a,b,c,d,e,f] means x'=a*x+c*y+e, y'=b*x+d*y+f.
const named = f => typeof f?.person?.name === 'string' && f.person.name.trim() && typeof f.person.id === 'string';
const box = f => [f.boundingBoxX1, f.boundingBoxY1, f.boundingBoxX2, f.boundingBoxY2];
const validBox = b => b.every(Number.isFinite) && b[0] >= 0 && b[1] >= 0 && b[2] > b[0] && b[3] > b[1];
const overlap = (a,b) => {
 const area = r => (r[2]-r[0])*(r[3]-r[1]);
 const intersection=Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
 return intersection/(area(a)+area(b)-intersection);
};
export async function migrateNamedPeople({adapter,cred,source,target,recipe,check=async()=>{}}) {
 let faces;
 const fallback = () => new Set((Array.isArray(source?.people)?source.people:[]).filter(p=>typeof p?.name==='string' && p.name.trim()).map(p=>p.id).filter(Boolean)).size;
 try { await check(); faces=await adapter.getFaces(cred,source.id); if(!Array.isArray(faces)) throw Error(); }
 catch { return {unmigratedPeople:fallback()}; }
 const sources=faces.filter(named), failed=new Set();
 try {
  const tr=recipe?.faceTransform, m=tr?.matrix;
  if (!Array.isArray(m)||m.length!==6||!m.every(Number.isFinite)||Math.abs(m[0]*m[3]-m[1]*m[2])<1e-10 || ![tr.sourceWidth,tr.sourceHeight,tr.targetWidth,tr.targetHeight].every(x=>Number.isFinite(x)&&x>0)) throw Error();
  await check(); const targets=await adapter.getFaces(cred,target.id); if(!Array.isArray(targets)) throw Error();
  const used=new Set();
  for(const face of sources) {
   try {
    const b=box(face); if(!validBox(b)||face.imageWidth!==tr.sourceWidth||face.imageHeight!==tr.sourceHeight||b[2]>tr.sourceWidth||b[3]>tr.sourceHeight) throw Error();
    const points=[[b[0],b[1]],[b[2],b[1]],[b[0],b[3]],[b[2],b[3]]].map(([x,y])=>[m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]]);
    const transformed=[Math.min(...points.map(p=>p[0])),Math.min(...points.map(p=>p[1])),Math.max(...points.map(p=>p[0])),Math.max(...points.map(p=>p[1]))];
    if(!validBox(transformed)||transformed[2]>tr.targetWidth||transformed[3]>tr.targetHeight) throw Error();
    const candidates=targets.filter(f=>!used.has(f.id)&&f.imageWidth===tr.targetWidth&&f.imageHeight===tr.targetHeight&&validBox(box(f))).map(f=>({f,score:overlap(transformed,box(f))})).filter(x=>x.score>=0.5).sort((a,b)=>b.score-a.score);
    if(!candidates.length || (candidates[1] && candidates[0].score-candidates[1].score<0.1)) throw Error();
    const match=candidates[0].f; used.add(match.id);
    if(match.person?.id!==face.person.id) { if(named(match)) throw Error(); await check(); await adapter.reassignFace(cred,face.person.id,match.id); await check(); const verified=await adapter.getFaces(cred,target.id);if(!verified.some(f=>f.id===match.id&&f.person?.id===face.person.id))throw Error(); }
   } catch { failed.add(face.person.id); }
  }
 } catch { for(const f of sources) failed.add(f.person.id); }
 return {unmigratedPeople:failed.size};
}
