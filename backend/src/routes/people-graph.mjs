import { Hono } from 'hono';
import { requireLogin, requireSession } from './auth.mjs';
import { AppError, apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { isValidItemId } from '../media/http.mjs';
import { bad, positiveId, createRelations } from '../store/people-graph.mjs';

async function body(c, allowed) {
  let value;
  try { value = await c.req.json(); } catch { bad('请求体必须是 JSON 对象'); }
  return fields(value,allowed);
}
function fields(value,allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) bad('请求体含不支持的字段');
  return value;
}
const id = (c) => {
  const raw = c.req.param('id');
  if (!/^[1-9]\d*$/.test(raw)) bad('ID 不合法');
  return positiveId(Number(raw));
};
const faceId = (id) => {
  if (!isValidItemId(id)) bad('照片人物 ID 不合法');
  return id;
};

export function peopleGraphRoutes({db,sessions,media,familySharing}) {
  const r = new Hono({strict:false}), graph = createRelations(db), im = media.immich;
  const invalidateSharing = () => { familySharing?.invalidate(); media.immich?.clearCaches(); };
  const actor = c => c.get('userId');
  function photoViewer(c, required = false) {
    try {
      if (!required && !im.active()) return null;
      const v = im.viewer(actor(c));
      if (!required && !im.features(v.userId).people) return null;
      return v;
    } catch (err) {
      if (!required && err instanceof MediaError) return null;
      throw err;
    }
  }
  const lib = v => v && {serverId:v.serverId,ownerId:v.me,actor:v.userId};
  function checkedLibrary(c,v) {
    // 上游 await 后复核身份、库和能力，避免改绑期间写入旧库或返回旧库名单。
    const current = photoViewer(c);
    if (!current || current.serverId !== v.serverId || current.me !== v.me) {
      throw new AppError(409,'library_changed','照片库已变更，请重新选择');
    }
    return lib(current);
  }
  async function getFace(v,id) {
    const p = await im.getPerson(v,faceId(id));
    if (p?.id !== id || typeof p?.name !== 'string' || !p.name.trim() || p.isHidden) {
      throw new AppError(404,'person_not_found','没有这个可指认的照片人物');
    }
    return p;
  }
  r.use('*', async (c,next) => { c.header('Cache-Control','private, no-store'); await next(); });
  const mediaRoute = fn => async c => {
    try { return await fn(c); } catch (err) {
      if (err instanceof MediaError) return apiError(c,err.status,err.code,err.message,err.headers,err.extra);
      if (err instanceof SourceError) return apiError(c,502,'immich_error','Immich 出错了，请稍后再试');
      throw err;
    }
  };
  r.use('*', requireLogin({sessions}), requireSession(), async (c,next) => { graph.requireMember(actor(c)); await next(); });
  r.get('/',c => c.json(graph.graph(actor(c),lib(photoViewer(c)))));
  r.get('/family-tree',c => c.json(graph.familyTree(actor(c))));
  const profileUser = c => {
    const raw = c.req.param('userId');
    if (raw === 'me') return actor(c);
    if (!/^[1-9]\d*$/.test(raw)) bad('ID 不合法');
    return Number(raw);
  };
  r.get('/profile/:userId',c => c.json({profile:graph.profile(actor(c),profileUser(c))}));
  r.patch('/profile/:userId',async c => { const result = graph.saveProfile(actor(c),profileUser(c),await body(c,['name','animal','avatar','birthDate'])); invalidateSharing(); return c.json(result); });
  r.get('/unplaced',mediaRoute(async c => {
    const v = photoViewer(c), cursor = c.req.query('cursor');
    if (!v) {
      if (cursor) throw new AppError(409,'library_changed','照片库已变更，请从头加载');
      return c.json({...graph.unplaced(actor(c),null,[]),nextCursor:null,peopleStatus:'unavailable'});
    }
    const {items,nextCursor} = await im.people(v,{hidden:'exclude',limit:60,cursor,bindLibrary:true});
    return c.json({...graph.unplaced(actor(c),checkedLibrary(c,v),items.map(p => ({...p,isHidden:p.hidden}))),nextCursor,peopleStatus:'ready'});
  }));
  r.post('/persons',mediaRoute(async c => {
    const input = await body(c,['name','birthDate','scope','userId','immichPersonId','edge']);
    if (input.edge !== undefined) {
      const edge = fields(input.edge,['kind','personId','newNodeSide','date','dateKind','ended','role']);
      positiveId(edge.personId);
      if (!['from','to'].includes(edge.newNodeSide)) bad('新节点在线里的方向不合法');
    }
    const save = input.edge === undefined ? graph.saveNode : graph.createConnectedNode;
    if (input.immichPersonId === undefined) {
      const result = save(actor(c),input,{lib:lib(photoViewer(c))}); invalidateSharing(); return c.json(result,201);
    }
    const v = photoViewer(c,true), source = await getFace(v,input.immichPersonId);
    const result = save(actor(c),input,{lib:checkedLibrary(c,v),source}); invalidateSharing(); return c.json(result,201);
  }));
  r.patch('/persons/:id',async c => { const result = graph.saveNode(actor(c),await body(c,['name','birthDate','scope','userId']),{id:id(c),lib:lib(photoViewer(c))}); invalidateSharing(); return c.json(result); });
  r.delete('/persons/:id',c => { const result = graph.deleteNode(actor(c),id(c)); invalidateSharing(); return c.json(result); });
  r.post('/persons/:id/faces',mediaRoute(async c => {
    const nodeId = id(c), input = await body(c,['immichPersonId']);
    const v = photoViewer(c,true), source = await getFace(v,input.immichPersonId);
    const result = graph.saveFace(actor(c),nodeId,checkedLibrary(c,v),source.id); invalidateSharing(); return c.json(result,201);
  }));
  r.delete('/persons/:id/faces/:faceId',c => { const result = graph.saveFace(actor(c),id(c),lib(photoViewer(c)),faceId(c.req.param('faceId')),true); invalidateSharing(); return c.json(result); });
  r.post('/edges',async c => { const result = graph.saveEdge(actor(c),await body(c,['kind','fromId','toId','date','dateKind','ended','role'])); invalidateSharing(); return c.json(result,201); });
  r.patch('/edges/:id',async c => { const result = graph.saveEdge(actor(c),await body(c,['date','dateKind','ended','role']),id(c)); invalidateSharing(); return c.json(result); });
  r.delete('/edges/:id',c => { const result = graph.deleteEdge(actor(c),id(c)); invalidateSharing(); return c.json(result); });
  r.post('/undo/:id',c => { const result = graph.undo(actor(c),id(c),lib(photoViewer(c))); invalidateSharing(); return c.json(result); });
  return r;
}
