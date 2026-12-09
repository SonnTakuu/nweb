// 照片备份的接口（BI3；13-Immich接入-架构与接口约定.md §6.7，17-照片后台上传-服务端要求.md，20-照片备份-服务端交付说明.md）。
// 业务在 media/backup-service.mjs，这里只做鉴权、参数校验和响应头。挂在 /api/photos/backup，排在两组照片路由（Immich 的、Emby 的）前面。
//
// 鉴权（三种，都只认请求者本人）：
//   会话 Cookie（App 的驱动 A、网页）；
//   个人访问令牌：要 photos:write（GET /reports 只要 photos:read）；
//   设备备份令牌 Authorization: Bearer nweb_dev_…（苹果的照片后台上传扩展用，没有 Cookie）：只能调 config、check、assets、uploads/*、report。
//   设备令牌的签发 / 列出 / 吊销只认会话（令牌不能再签令牌）。
//
//   OPTIONS /assets                 续传能力探测（不要登录）：开着续传 → 200 + Upload-Limit；关着 → 501
//   GET     /config                 {enabled, reason, accountId, accountName, maxCheck, maxConcurrent, resumable, maxBytes, supported, quota, serverTime}
//   POST    /check                  {items:[{id, sha1}] ≤200} → {results:[{id, action:'upload'|'skip', assetId?, trashed?, reason?}]}
//   POST    /assets                 请求体 = 原件字节；201 新建 / 200 重复，{assetId, status}，同样放在响应头 x-nweb-asset-id / x-nweb-status
//   POST    /stack                  {currentId, originalId} → {stackId, primaryId, status}：改过的照片，编辑版作主图并进原图的堆叠
//   HEAD    /uploads/:id            续传：已收到多少（Upload-Offset）
//   PATCH   /uploads/:id            续传：从 Upload-Offset 接着传
//   DELETE  /uploads/:id            续传：取消
//   POST    /report                 {deviceName, model, os, counts, lastRunAt, lastRunKind} → 204
//   GET     /reports                本人各台设备最近上报的进度
//   POST    /devices                {deviceName, purpose?} → 201 {id, token, accountId, deviceName, createdAt}（令牌只在这里出现一次）
//   GET     /devices                → {devices:[{id, deviceName, purpose, accountId, createdAt, lastUsedAt, status:'ok'|'invalid'|'account_changed'}]}
//   DELETE  /devices/:id            → 204
// 管理员（挂在 /api/admin/media 下）：GET /api/admin/media/backup → {members:[{userId, name, devices, lastUsedAt}], totalDevices}（只有数量）。
// 错误一律 {error:{code, message}}，并带 x-nweb-error 头（扩展只读得到状态码和响应头）。

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { requireLogin, requireSession, requireAdmin } from './auth.mjs';
import { satisfies } from '../pat.mjs';
import { clientAddr } from '../ratelimit.mjs';
import { BACKUP_ERR, BACKUP_MAX_CHECK, BACKUP_MAX_BYTES, DEVICE_TOKEN_PREFIX } from '../media/backup-service.mjs';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

function errorOut(c, err) {
  return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
}
function handle(fn) {
  return async (c, next) => {
    try {
      return await fn(c, next);
    } catch (err) {
      if (err instanceof MediaError) return errorOut(c, err);
      throw err;
    }
  };
}
// 服务返回的 { status, body, headers } → Response
function out({ status, body, headers = {} }) {
  if (body === null || body === undefined || status === 204) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8', ...headers } });
}
const lengthOf = (c) => { const v = c.req.header('content-length'); return v !== undefined && /^\d{1,16}$/.test(v.trim()) ? Number(v.trim()) : null; };
const headerGetter = (c) => (name) => c.req.header(name);

export function backupRoutes(deps) {
  const { media, config, sessions } = deps;
  const svc = media.backup;
  const login = requireLogin({ sessions });
  const r = new Hono();

  // 鉴权中间件。device：这个接口收不收设备令牌；access：个人访问令牌要的权限。
  const auth = ({ device = true, access = 'write' } = {}) => async (c, next) => {
    const h = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
    if (m && m[1].startsWith(DEVICE_TOKEN_PREFIX)) {
      if (!device) return errorOut(c, BACKUP_ERR.tokenNotAllowed());
      const res = svc.authenticateDevice(m[1], clientAddr(c, config.trustProxy));
      if (res.error) return errorOut(c, res.error);
      c.set('viewer', { userId: res.auth.userId, isAdmin: false, via: 'device', deviceId: res.auth.deviceId });
      c.set('userId', res.auth.userId);
      c.set('backupAuth', res.auth);
      return next();
    }
    let ok = false;
    const res = await login(c, async () => { ok = true; });
    if (!ok) { try { res.headers.set('x-nweb-error', 'unauthenticated'); } catch {} return res; }
    const viewer = c.get('viewer');
    if (viewer.via === 'token' && !satisfies(viewer.scopes ?? [], { kind: 'scope', module: 'photos', access })) return errorOut(c, BACKUP_ERR.tokenScope());
    c.set('backupAuth', { userId: viewer.userId, via: viewer.via, tokenId: viewer.tokenId ?? null });
    return next();
  };
  const A = (c) => c.get('backupAuth');

  // ---- 续传能力探测（苹果的系统上传先发这个；结果会被系统缓存） ----
  // Upload-Limit 的写法照苹果文档的示例（纯数字）；新版草案是 max-size=…【未确认系统认哪种，真机第一次抓包时定】。
  r.options('/assets', (c) => {
    if (!svc.resumableOn()) return new Response(null, { status: 501, headers: { 'cache-control': 'no-store' } });
    return new Response(null, { status: 200, headers: { 'upload-limit': String(BACKUP_MAX_BYTES), allow: 'OPTIONS, POST', 'cache-control': 'no-store' } });
  });

  r.get('/config', auth(), handle(async (c) => c.json(await svc.getConfig(A(c)), 200, { 'cache-control': 'no-store' })));

  r.post('/check', auth(), handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    const items = body?.items;
    if (!isPlainObject(body) || !Array.isArray(items) || items.length === 0 || items.length > BACKUP_MAX_CHECK) throw BACKUP_ERR.badRequest(`items 是 1 到 ${BACKUP_MAX_CHECK} 个 {id, sha1}`);
    const norm = [];
    for (const it of items) {
      if (!isPlainObject(it) || typeof it.id !== 'string' || !it.id || it.id.length > 512 || typeof it.sha1 !== 'string') throw BACKUP_ERR.badRequest('每一项要有 id 和 sha1');
      let sha1;
      if (/^[0-9a-fA-F]{40}$/.test(it.sha1)) sha1 = it.sha1.toLowerCase();
      else if (/^[A-Za-z0-9+/]{27}=$/.test(it.sha1)) sha1 = it.sha1;
      else throw BACKUP_ERR.badRequest('sha1 要是 40 位十六进制或 base64');
      const phoneCheck = config.phoneSync === true && c.req.header('x-nweb-backup-protocol') === '2';
      if (phoneCheck && !['photo','video','live-photo','live-video'].includes(it.role)) throw BACKUP_ERR.badRequest('role 只能是 photo、video、live-photo 或 live-video');
      norm.push(phoneCheck ? { id:it.id, sha1: /^[0-9a-f]{40}$/.test(sha1) ? sha1 : Buffer.from(sha1,'base64').toString('hex'), phone: {deviceId:it.deviceId,epoch:it.epoch,localId:it.localId,revision:it.manifestRevision,version:it.version,role:it.role === 'live-photo' ? 'photo' : it.role === 'live-video' ? 'video' : it.role,liveVideo:it.role === 'live-video',sha1:/^[0-9a-f]{40}$/.test(sha1) ? sha1 : Buffer.from(sha1,'base64').toString('hex'),bytes:it.bytes} } : { id: it.id, sha1 });
    }
    return c.json(await svc.check(A(c), norm), 200, { 'cache-control': 'no-store' });
  }));

  // 改过的照片：编辑版（主图）和原图并成一个堆叠。{currentId, originalId} 都是本人 Immich 里的资源 id。
  r.post('/stack', auth(), handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!isPlainObject(body) || !uuid.test(body.currentId ?? '') || !uuid.test(body.originalId ?? '') || body.currentId === body.originalId) throw BACKUP_ERR.badRequest('currentId 和 originalId 要是两个不同的资源 id');
    return c.json(await svc.stackEdited(A(c), { currentId: body.currentId, originalId: body.originalId }), 200, { 'cache-control': 'no-store' });
  }));

  const requireProtocol = (c) => {
    if (config.phoneSync === true && c.req.header('x-nweb-backup-protocol') !== '2') {
      throw new MediaError(426, 'backup_upgrade_required', '请升级同步客户端', { 'x-nweb-error': 'backup_upgrade_required', 'cache-control': 'no-store' });
    }
  };
  r.post('/assets', auth(), handle(async (c) => {
    // 只有带本机照片标识的原生备份要协议 2；网页选择上传没有本机标识，照常走普通上传（docs/34 §7 末段）。
    if (c.req.header('x-nweb-local-id') !== undefined) requireProtocol(c);
    const get = headerGetter(c);
    const length = lengthOf(c);
    const body = c.req.raw.body;
    if (svc.isResumable(get)) return out(await svc.uploadResumable(A(c), { get, body, length, outgoing: c.env?.outgoing }));
    return out(await svc.uploadDirect(A(c), { get, body, length, signal: c.req.raw.signal }));
  }));

  // HEAD 在 Hono 里走 GET 的处理函数（不带响应体）。
  r.get('/uploads/:id', auth(), handle(async (c) => out(svc.uploadStatus(A(c), c.req.param('id')))));
  r.patch('/uploads/:id', auth(), handle(async (c) => out(await svc.uploadAppend(A(c), c.req.param('id'), { get: headerGetter(c), body: c.req.raw.body, length: lengthOf(c) }))));
  r.delete('/uploads/:id', auth(), handle(async (c) => { await svc.uploadCancel(A(c), c.req.param('id')); return new Response(null, { status: 204 }); }));

  r.post('/report', auth(), handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) throw BACKUP_ERR.badRequest('请求体必须是一个对象');
    const counts = {};
    if (body.counts !== undefined) {
      if (!isPlainObject(body.counts) || Object.keys(body.counts).length > 20) throw BACKUP_ERR.badRequest('counts 是一个小对象');
      for (const [k, v] of Object.entries(body.counts)) {
        if (!/^[a-zA-Z]{1,20}$/.test(k) || !Number.isSafeInteger(v) || v < 0) throw BACKUP_ERR.badRequest('counts 的每一项是非负整数');
        counts[k] = v;
      }
    }
    let lastRunAt = null;
    if (body.lastRunAt !== undefined && body.lastRunAt !== null) {
      if (typeof body.lastRunAt !== 'string' || !Number.isFinite(Date.parse(body.lastRunAt))) throw BACKUP_ERR.badRequest('lastRunAt 要是 ISO 时间');
      lastRunAt = new Date(Date.parse(body.lastRunAt)).toISOString();
    }
    const kind = body.lastRunKind === undefined || body.lastRunKind === null ? null : String(body.lastRunKind);
    if (kind !== null && !/^[a-z-]{1,20}$/.test(kind)) throw BACKUP_ERR.badRequest('lastRunKind 不对');
    svc.report(A(c), { deviceName: cleanText(body.deviceName, 100), model: cleanText(body.model, 100), os: cleanText(body.os, 100), counts, lastRunAt, lastRunKind: kind });
    return new Response(null, { status: 204 });
  }));

  r.get('/reports', auth({ device: false, access: 'read' }), handle(async (c) => c.json({ devices: svc.reports(A(c).userId) })));

  // ---- 设备备份令牌（只认会话） ----
  const session = [auth({ device: false }), requireSession()];
  r.post('/devices', ...session, handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) throw BACKUP_ERR.badRequest('请提交设备名称');
    const deviceName = cleanText(body.deviceName, 100);
    if (!deviceName) throw BACKUP_ERR.badRequest('请提交设备名称');
    const purpose = body.purpose ?? 'photo-background-upload';
    if (purpose !== 'photo-background-upload') throw BACKUP_ERR.badRequest('purpose 只能是 photo-background-upload');
    if (config.phoneSync === true) requireProtocol(c);
    return c.json(svc.createDevice(c.get('userId'), { deviceName, purpose, phoneDeviceId:body.phoneDeviceId, phoneEpoch:body.phoneEpoch }), 201, { 'cache-control': 'no-store' });
  }));
  r.get('/devices', ...session, handle(async (c) => c.json({ devices: svc.listDevices(c.get('userId')) })));
  r.delete('/devices/:id', ...session, handle(async (c) => { svc.revokeDevice(c.get('userId'), c.req.param('id')); return new Response(null, { status: 204 }); }));

  // 这一组下面没有别的：不让请求落到后面的照片路由（/:id 之类）里去。
  r.all('*', (c) => apiError(c, 404, 'not_found', '没有这个接口'));
  return r;
}

export function adminBackupRoutes(deps) {
  const { media, store, sessions } = deps;
  const r = new Hono();
  r.use('/backup', requireLogin({ sessions }), requireAdmin());
  r.get('/backup', (c) => c.json(media.backup.adminCounts(store.users.list().map((u) => ({ id: u.id, name: u.displayName || u.username })))));
  return r;
}

// 「退出所有其他设备」成功后：本人的设备备份令牌一并作废（17 §2）。挂在 /api/auth/sessions/revoke-others 上，只看响应。
export function backupSessionWatch(deps) {
  return async (c, next) => {
    await next();
    const uid = c.get('userId');
    if (c.req.method === 'POST' && c.res.status === 200 && uid) deps.media.backup.revokeAllDevices(uid);
  };
}
