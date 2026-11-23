import {Hono} from 'hono';
import {requireLogin} from '../routes/auth.mjs';
import {apiError} from '../errors.mjs';
import {MediaError} from '../media/service.mjs';
export function phoneSyncRoutes(deps,svc){
 const r=new Hono();
 r.use('*',async(c,next)=>{if(c.req.header('authorization'))return apiError(c,403,'token_not_allowed','此接口需要登录会话');return next();},requireLogin({sessions:deps.sessions}));
 const wrap=fn=>async c=>{try{return await fn(c,c.get('userId'));}catch(e){if(e instanceof MediaError||e.status&&e.code)return apiError(c,e.status,e.code,e.message,e.headers,e.extra);throw e;}};
 const body=async c=>{try{return await c.req.json();}catch{return null;}};
 r.post('/devices',wrap(async(c,u)=>{const v=svc.register(u,await body(c));return c.json(v.body,v.status);}));
 r.delete('/devices/:id',wrap(async(c,u)=>c.json(await svc.removeDevice(u,c.req.param('id')))));
 r.put('/devices/:id/state',wrap(async(c,u)=>c.json(await svc.state(u,c.req.param('id'),await body(c)))));
 r.get('/devices/:id/state',wrap(async(c,u)=>c.json(svc.readState(u,c.req.param('id'),c.req.query()))));
 r.post('/backups/complete',wrap(async(c,u)=>c.json(await svc.complete(u,await body(c)))));
 r.post('/safe-backup/check',wrap(async(c,u)=>c.json(await svc.safe(u,await body(c)))));
 r.post('/changes/batches',wrap(async(c,u)=>c.json(await svc.changes(u,await body(c)))));
 r.get('/changes/batches/:id',wrap(async(c,u)=>c.json(svc.getBatch(u,c.req.param('id'),c.req.query()))));
 r.get('/pending/summary',wrap(async(c,u)=>c.json(await svc.summary(u))));
 r.get('/pending',wrap(async(c,u)=>c.json(await svc.pendingPage(u,c.req.query()))));
 r.post('/decisions',wrap(async(c,u)=>c.json(await svc.decide(u,await body(c)))));
 r.get('/operations/:id',wrap(async(c,u)=>c.json(await svc.operation(u,c.req.param('id')))));
 r.post('/operations/:id/undo',wrap(async(c,u)=>c.json(await svc.undo(u,c.req.param('id'),await body(c)))));
 r.post('/local-actions',wrap(async(c,u)=>c.json(await svc.prepare(u,await body(c)))));
 r.post('/local-actions/:id/result',wrap(async(c,u)=>c.json(await svc.actionResult(u,c.req.param('id'),await body(c)))));
 r.get('/local-actions/:id',wrap(async(c,u)=>c.json(svc.readAction(u,c.req.param('id')))));
 // Edited photo: show the original again, or the edited version again. Nothing is deleted either way.
 r.put('/pairs/:id',wrap(async(c,u)=>c.json(svc.showPair(u,c.req.param('id'),await body(c)))));
 r.all('*',c=>apiError(c,404,'not_found','记录不存在'));
 return r;
}
