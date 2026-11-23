import { writeTx } from '../db.mjs';
import { AppError } from '../errors.mjs';

const PERSON = 'nweb_person', EDGE = 'nweb_person_edge', FACE = 'nweb_person_face';
const member = "row_status='NORMAL' AND role IN ('USER','ADMIN','HOST') AND id NOT IN (SELECT user_id FROM nweb_isolated_user)";
const fail = (status, code, message) => { throw new AppError(status, code, message); };
export const bad = (message = '参数不合法') => fail(400, 'bad_request', message);
const conflict = (code, message) => fail(409, code, message);
const missing = (kind) => fail(404, `${kind}_not_found`, '没有这个目标，或者你看不到它');
const forbid = (message) => fail(403, 'forbidden', message);
const thumb = (id) => `/api/photos/people/${encodeURIComponent(id)}/thumb`;
export function positiveId(value) {
  if (!Number.isSafeInteger(value) || value <= 0) bad('ID 不合法');
  return value;
}
function dateValue(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) bad('日期必须是 YYYY-MM-DD');
  const d = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== value) bad('日期不合法');
  return value;
}

export function createRelations(db) {
  const active = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`).get(id);
  const memberById = (id) => db.prepare(`SELECT id,nickname,username,avatar_url FROM user WHERE id=? AND ${member}`).get(id);
  const requireMember = (id) => { if (!memberById(id)) forbid('只有启用的家人可以使用关系图'); };
  const visible = (r, actor) => r && (r.user_id === null || memberById(r.user_id)) && (r.scope === 'family' || r.created_by === actor);
  const found = (row, kind) => row ?? missing(kind);
  function person(id, actor) {
    const r = active(PERSON, id);
    if (!visible(r, actor)) missing('person');
    return r;
  }
  const faceRows = (lib) => lib ? db.prepare(`SELECT * FROM ${FACE} WHERE server_id=? AND immich_user_id=? AND linked_by=? AND deleted_at IS NULL ORDER BY id`).all(lib.serverId, lib.ownerId, lib.actor) : [];
  // 入图状态按库内唯一键判断；指认详情和解绑仍使用 faceRows 按操作者授权。
  const placedFace = db.prepare(`SELECT 1 FROM ${FACE} WHERE server_id=? AND immich_user_id=? AND immich_person_id=? AND deleted_at IS NULL`);
  const faceView = (r) => ({ immichPersonId:r.immich_person_id, thumbUrl:thumb(r.immich_person_id) });
  function nodeView(r, faces) {
    return { id:r.id, name:r.name, birthDate:r.birth_date, userId:r.user_id, scope:r.scope,
      createdBy:r.created_by, createdAt:r.created_at, updatedAt:r.updated_at,
      avatarUrl:(r.user_id !== null && memberById(r.user_id)?.avatar_url) || faces[0]?.thumbUrl || null, faces };
  }
  const ownFaces = (r, lib) => faceRows(lib).filter(f => f.person_id === r.id).map(faceView);
  const edgeView = (r, child) => ({ id:r.id, kind:r.kind, fromId:r.from_id, toId:r.to_id,
    date:r.kind === 'parent' ? child.birth_date : r.date, dateKind:r.date_kind, ended:!!r.ended, scope:r.scope,
    createdBy:r.created_by, createdAt:r.created_at, updatedAt:r.updated_at });
  const latest = () => db.prepare('SELECT id,actor_id FROM nweb_person_log WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1').get();
  const activeNodes = () => db.prepare(`SELECT p.* FROM ${PERSON} p WHERE p.deleted_at IS NULL AND
    (p.user_id IS NULL OR p.user_id IN (SELECT id FROM user WHERE ${member})) ORDER BY p.id`).all();
  const activeEdges = () => db.prepare(`SELECT * FROM ${EDGE} WHERE deleted_at IS NULL ORDER BY id`).all();
  function graph(actor, lib) {
    requireMember(actor);
    const rows = activeNodes().filter(r => r.scope === 'family' || r.created_by === actor);
    const map = new Map(rows.map(r => [r.id,r])), faces = Map.groupBy(faceRows(lib), f => f.person_id);
    const last = latest();
    return { nodes:rows.map(r => nodeView(r,(faces.get(r.id) ?? []).map(faceView))),
      edges:activeEdges().filter(r => map.has(r.from_id) && map.has(r.to_id)).map(r => edgeView(r,map.get(r.to_id))),
      meId:rows.find(r => r.user_id === actor)?.id ?? null, undoId:last?.actor_id === actor ? last.id : null };
  }
  function unplaced(actor, lib, items) {
    requireMember(actor);
    const accounts = db.prepare(`SELECT id,nickname,username,avatar_url FROM user WHERE ${member}
      AND NOT EXISTS (SELECT 1 FROM ${PERSON} WHERE user_id=user.id AND deleted_at IS NULL) ORDER BY id`).all();
    return { accounts:accounts.map(r => ({userId:r.id,name:r.nickname || r.username,avatarUrl:r.avatar_url || null})),
      people:items.filter(p => lib && typeof p.name === 'string' && p.name.trim() && !p.isHidden && !placedFace.get(lib.serverId,lib.ownerId,p.id))
        .map(p => ({immichPersonId:p.id,name:p.name,birthDate:p.birthDate ?? null,thumbUrl:thumb(p.id)})) };
  }
  // 锁内校验、改动和审计。回滚日志只记录本次动过的行，不快照整张图。
  function change(actor, operation, fn) {
    return writeTx(db, () => {
      requireMember(actor);
      const at = Math.floor(Date.now()/1000), changes = [];
      const update = (table, before, fields) => {
        writeFields(table,before.id,fields);
        const after = {...before,...fields};
        changes.push({table,before,after});
        return after;
      };
      const insert = (table, fields) => {
        const values = Object.values(fields);
        const id = Number(db.prepare(`INSERT INTO ${table} (${Object.keys(fields).join(',')}) VALUES (${values.map(() => '?').join(',')})`).run(...values).lastInsertRowid);
        const after = {id,...fields};
        changes.push({table,before:null,after});
        return after;
      };
      const view = fn({at,insert,update});
      const undoId = Number(db.prepare('INSERT INTO nweb_person_log (actor_id,operation,created_at,changes) VALUES (?,?,?,?)')
        .run(actor,operation,at,JSON.stringify(changes)).lastInsertRowid);
      return {...view,undoId};
    });
  }
  // table/fields 均来自本模块的固定写入形状（撤销时读取本模块写入的日志）。
  function writeFields(table, id, fields) {
    db.prepare(`UPDATE ${table} SET ${Object.keys(fields).map(k => `${k}=?`).join(',')} WHERE id=?`).run(...Object.values(fields),id);
  }
  const attached = (id) => db.prepare(`SELECT * FROM ${EDGE} WHERE deleted_at IS NULL AND (from_id=? OR to_id=?)`).all(id,id);
  function link(ctx, row, lib, faceId) {
    if (placedFace.get(lib.serverId,lib.ownerId,faceId)) {
      conflict('face_already_placed','此照片人物已在图里');
    }
    ctx.insert(FACE,{person_id:row.id,server_id:lib.serverId,immich_user_id:lib.ownerId,immich_person_id:faceId,linked_by:lib.actor,linked_at:ctx.at});
  }
  function writeNode(ctx,actor,input,{id,lib,source}) {
    const row = id === undefined ? null : person(id,actor);
    const u = input.userId === undefined ? null : found(memberById(positiveId(input.userId)),'user');
    if (u) {
      const placed = db.prepare(`SELECT id FROM ${PERSON} WHERE user_id=? AND deleted_at IS NULL`).get(u.id);
      if ((placed && placed.id !== row?.id) || (row?.user_id != null && row.user_id !== u.id)) conflict('account_already_placed','账户已在图中或节点已绑定账户');
    }
    const userId = u?.id ?? row?.user_id ?? null;
    const scope = input.scope === undefined ? row?.scope ?? 'family' : input.scope;
    if (!['family','private'].includes(scope)) bad('可见范围不合法');
    if (scope === 'private' && (userId !== null || (row && attached(row.id).length))) conflict('scope_conflict','账户或有线节点不能设为私有');
    if (scope === 'private' && row && row.created_by !== actor) forbid('不能替创建者设为私有');
    if (input.name !== undefined && typeof input.name !== 'string') bad('名字不合法');
    const defaultName = u?.nickname || u?.username || source?.name || '';
    const name = input.name?.trim() ?? row?.name ?? [...defaultName.trim()].slice(0,40).join('');
    if (!name || [...name].length > 40) bad('名字须为 1–40 个字符');
    if (userId !== null && userId !== actor && (input.birthDate !== undefined || (u && row?.user_id == null && row?.birth_date != null))) forbid('账户节点的生日只能由本人设置');
    const fields = {name,birth_date:input.birthDate === undefined ? row?.birth_date ?? null : dateValue(input.birthDate),user_id:userId,scope,updated_at:ctx.at};
    const next = row ? ctx.update(PERSON,row,fields) : ctx.insert(PERSON,{...fields,created_by:actor,created_at:ctx.at});
    if (source) link(ctx,next,lib,source.id);
    return nodeView(next,ownFaces(next,lib));
  }
  function saveNode(actor,input,options = {}) {
    return change(actor,options.id === undefined ? 'create_person' : 'edit_person',ctx => ({node:writeNode(ctx,actor,input,options)}));
  }
  function createConnectedNode(actor,input,options) {
    return change(actor,'create_person_with_edge',ctx => {
      const {personId,newNodeSide,...attrs} = input.edge;
      const node = writeNode(ctx,actor,input,options);
      const [fromId,toId] = newNodeSide === 'from' ? [node.id,personId] : [personId,node.id];
      const {edge} = writeEdge(ctx,actor,{...attrs,fromId,toId});
      return {node,edge};
    });
  }
  function deleteNode(actor,id) {
    return change(actor,'delete_person',({at,update}) => {
      const row = person(id,actor);
      for (const r of attached(id)) update(EDGE,r,{deleted_at:at,updated_at:at});
      for (const r of db.prepare(`SELECT * FROM ${FACE} WHERE person_id=? AND deleted_at IS NULL`).all(id)) update(FACE,r,{deleted_at:at});
      update(PERSON,row,{deleted_at:at,updated_at:at});
    });
  }
  function saveFace(actor,id,lib,faceId,remove = false) {
    return change(actor,remove ? 'unlink_face' : 'link_face',(ctx) => {
      const row = person(id,actor);
      if (remove) ctx.update(FACE,found(faceRows(lib).find(f => f.person_id === id && f.immich_person_id === faceId),'face'),{deleted_at:ctx.at});
      else {
        link(ctx,row,lib,faceId);
        return {node:nodeView(row,ownFaces(row,lib))};
      }
    });
  }
  function undo(actor,id,lib) {
    writeTx(db,() => {
      requireMember(actor);
      const last = latest();
      if (last?.id !== id || last.actor_id !== actor) conflict('undo_conflict','此改动已不能撤销');
      const {changes} = db.prepare('SELECT changes FROM nweb_person_log WHERE id=?').get(id);
      const at = Math.floor(Date.now()/1000);
      for (const {table,before,after} of JSON.parse(changes).reverse()) {
        if (before) {
          const {id:rowId,...fields} = before;
          writeFields(table,rowId,fields);
        } else writeFields(table,after.id,{deleted_at:at});
      }
      db.prepare('UPDATE nweb_person_log SET undone_at=? WHERE id=?').run(at,id);
    });
    return graph(actor,lib);
  }
  function writeEdge({at,insert,update},actor,input,id) {
    const old = id === undefined ? null : found(active(EDGE,id),'edge');
    const kind = old?.kind ?? input.kind;
    if (!['parent','partner','friend'].includes(kind)) bad('线类型不合法');
    let from = old?.from_id ?? positiveId(input.fromId), to = old?.to_id ?? positiveId(input.toId);
    if (from === to) bad('不能自己连自己');
    if (kind !== 'parent' && from > to) [from,to] = [to,from];
    const a = active(PERSON,from), child = active(PERSON,to);
    if (![a,child].every(n => visible(n,actor))) missing(old ? 'edge' : 'person');
    if (a.scope !== 'family' || child.scope !== 'family') conflict('scope_conflict','请先将节点设为全家可见');
    if (kind === 'parent' && (old || input.date !== undefined || input.dateKind !== undefined)) bad('亲子线日期随孩子生日，不能手改');
    const kinds = {parent:['birth'],partner:['met','married'],friend:['known']}[kind];
    const dateKind = input.dateKind === undefined ? old?.date_kind ?? kinds[0] : input.dateKind;
    if (!kinds.includes(dateKind)) bad('日期类型不适用于这条线');
    if (input.ended !== undefined && (kind !== 'partner' || typeof input.ended !== 'boolean')) bad('结束标记只适用于伴侣线');
    const date = input.date === undefined ? old?.date ?? null : dateValue(input.date);
    const fields = {date,date_kind:dateKind,ended:input.ended === undefined ? old?.ended ?? 0 : Number(input.ended),updated_at:at};
    if (old) return {edge:edgeView(update(EDGE,old,fields),child)};
    if (attached(from).some(e => e.from_id === to || e.to_id === to)) conflict('edge_exists','两人之间已有线');
    if (kind === 'parent') {
      if (db.prepare(`SELECT count(*) n FROM ${EDGE} WHERE deleted_at IS NULL AND kind='parent' AND to_id=?`).get(to).n >= 2) conflict('parent_limit','一个节点最多有两位父母');
      const loop = db.prepare(`WITH RECURSIVE descendants(id) AS (
        SELECT ? UNION SELECT e.to_id FROM ${EDGE} e JOIN descendants d ON e.from_id=d.id WHERE e.kind='parent' AND e.deleted_at IS NULL
      ) SELECT 1 FROM descendants WHERE id=?`).get(to,from);
      if (loop) conflict('parent_cycle','亲子线不能成环');
    }
    const r = insert(EDGE,{...fields,kind,from_id:from,to_id:to,scope:'family',created_by:actor,created_at:at});
    return {edge:edgeView(r,child)};
  }
  function saveEdge(actor,input,id) {
    return change(actor,id === undefined ? 'create_edge' : 'edit_edge',ctx => writeEdge(ctx,actor,input,id));
  }
  function deleteEdge(actor,id) {
    return change(actor,'delete_edge',({at,update}) => {
      const r = found(active(EDGE,id),'edge');
      if (![r.from_id,r.to_id].every(nodeId => visible(active(PERSON,nodeId),actor))) missing('edge');
      update(EDGE,r,{deleted_at:at,updated_at:at});
    });
  }
  function memoryMembers(userId) {
    const nodes = new Map(activeNodes().filter(n => n.scope === 'family').map(n => [n.id,n]));
    const me = [...nodes.values()].find(n => n.user_id === userId)?.id;
    if (me === undefined) return [];
    const links = new Map();
    for (const e of activeEdges()) {
      if (!nodes.has(e.from_id) || !nodes.has(e.to_id) || (e.kind !== 'parent' && !e.date)) continue;
      for (const id of [e.from_id,e.to_id]) {
        if (!links.has(id)) links.set(id,[]);
        links.get(id).push(e);
      }
    }
    const best = new Map();
    function keep(id,date) { if (!best.has(id) || date < best.get(id)) best.set(id,date); }
    const path = new Set([me]);
    function walk(id,date,down,hops) {
      if (hops === 4) return;
      for (const e of links.get(id) ?? []) {
        const forward = e.from_id === id, other = forward ? e.to_id : e.from_id;
        if (path.has(other)) continue;
        if (e.kind === 'friend') { if (hops === 0) keep(other,e.date); continue; }
        if (e.kind === 'parent' && !forward && down) continue; // 不凭共同孩子绕开伴侣线
        const bound = e.kind === 'partner' && e.date > date ? e.date : date;
        keep(other,bound);
        // 每条有效路径独立判断剩余跳数；不能只保留较早但更长的路径。
        path.add(other);
        walk(other,bound,e.kind === 'parent' && forward,hops+1);
        path.delete(other);
      }
    }
    walk(me,'',false,0);
    return [...best].filter(([id]) => nodes.get(id).user_id !== null)
      .map(([id,date]) => ({userId:nodes.get(id).user_id,nodeId:id,fromDate:date || null}))
      .sort((a,b) => a.userId-b.userId);
  }
  return {requireMember,graph,unplaced,saveNode,createConnectedNode,deleteNode,saveFace,saveEdge,deleteEdge,undo,memoryMembers};
}
