import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { requireLogin } from './auth.mjs';
import { satisfies } from '../pat.mjs';
import { clientAddr } from '../ratelimit.mjs';
import { BACKUP_ERR, DEVICE_TOKEN_PREFIX } from '../media/backup-service.mjs';
import { cardFilter } from '../phone-sync/cards.mjs';

const MAX_BODY = 24 * 1024 * 1024;

async function readJson(c) {
  const reader = c.req.raw.body?.getReader();
  if (!reader) throw new TypeError('missing body');
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BODY) {
        await reader.cancel();
        throw new TypeError('body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function photoIntelAuth({ media, sessions, config }) {
  const login = requireLogin({ sessions });
  return (access) => async (c, next) => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '');
    if (match && match[1].startsWith(DEVICE_TOKEN_PREFIX)) {
      const result = media.backup.authenticateDevice(match[1], clientAddr(c, config.trustProxy));
      if (result.error) return apiError(c, result.error.status, result.error.code, result.error.message);
      c.set('viewer', { userId: result.auth.userId, via: 'device', deviceId: result.auth.deviceId });
      c.set('userId', result.auth.userId);
      return next();
    }
    let ok = false;
    const response = await login(c, async () => { ok = true; });
    if (!ok) return response;
    const viewer = c.get('viewer');
    if (viewer.via === 'token' && !satisfies(viewer.scopes ?? [], { kind: 'scope', module: 'photos', access })) {
      const err = BACKUP_ERR.tokenScope();
      return apiError(c, err.status, err.code, err.message);
    }
    return next();
  };
}

export function photosIntelRoutes({ store, media, sessions, config }) {
  const r = new Hono();
  const auth = photoIntelAuth({ media, sessions, config });
  const handle = (fn) => async (c) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof TypeError || err instanceof SyntaxError) return apiError(c, 400, 'bad_request', '照片智能请求无效');
      throw err;
    }
  };
  const device = (c, body) => {
    const viewer = c.get('viewer');
    if (viewer.via === 'device' && body.deviceId !== viewer.deviceId) throw new TypeError('device mismatch');
    return body.deviceId;
  };
  r.post('/intel', auth('write'), handle(async (c) => {
    const body = await readJson(c);
    const user = store.users.getById(c.get('userId'));
    if (!user || user.disabled) return apiError(c, 401, 'unauthenticated', '请先登录');
    if (body.v !== undefined && body.v !== 1) throw new TypeError('unsupported version');
    if (body.examPx !== undefined && body.examPx !== 1024) throw new TypeError('unsupported exam size');
    return c.json(store.photoIntel.putIntel(c.get('userId'), device(c, body), body.items?.map((it) => ({ ...it, src: body.src ?? it.src ?? 'ios', ...(body.examPx === undefined ? {} : {examPx:body.examPx}) }))));
  }));
  r.post('/cards/sync', auth('write'), handle(async (c) => {
    const body = await readJson(c);
    const user = store.users.getById(c.get('userId'));
    if (!user || user.disabled) return apiError(c, 401, 'unauthenticated', '请先登录');
    const deviceId = device(c, body);
    let cards = body.cards;
    if (config.phoneSync === true && Array.isArray(cards) && cards.length <= 500) {
      const filter = cardFilter({ store, media }, c.get('userId'));
      cards = await Promise.all(cards.map(card => filter(card, deviceId)));
    }
    return c.json(store.photoIntel.syncCards(c.get('userId'), deviceId, cards));
  }));
  r.get('/cards', auth('read'), handle(async (c) => {
    let cards = store.photoIntel.listCards(c.get('userId'), { archived: c.req.query('archived') === 'true', limit: Number(c.req.query('limit') ?? 100), offset: Number(c.req.query('offset') ?? 0) });
    if (config.phoneSync === true) {
      const filter = cardFilter({ store, media }, c.get('userId'));
      cards = (await Promise.all(cards.map(card => filter(card)))).filter(card=>card.localIds.length);
    }
    return c.json({ cards });
  }));
  r.post('/cards/:id/process', auth('write'), handle(async (c) => {
    const body = await readJson(c);
    if (c.get('viewer').via === 'device') body.deviceId = device(c, { ...body, deviceId: body.deviceId ?? c.get('viewer').deviceId });
    let result = store.photoIntel.processCard(c.get('userId'), c.req.param('id'), body);
    if (config.phoneSync === true && result && body.action === 'open') {
      const original = result;
      result = await cardFilter({ store, media }, c.get('userId'))(result);
      if (original.localIds.length && !result.localIds.length) result = null;
    }
    return result ? c.json({ card: result }) : apiError(c, 404, 'not_found', '没有这张卡');
  }));
  return r;
}
