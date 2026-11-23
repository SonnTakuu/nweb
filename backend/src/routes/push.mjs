// 推送接口（01-架构.md「推送」），推送没开（三个 VAPID 变量都没设）时一律 503 push_disabled；开了则都要求登录：
//   POST   /api/push/subscribe     {endpoint, keys:{p256dh, auth}} → { device }（新设备或换了归属 201，已有 200）
//   POST   /api/push/unsubscribe   {endpoint} → { ok: true, removed }
//   POST   /api/push/apns/subscribe {token,env,topic,device?,soraEnabled?,uploadReminder?} → { device }
//   GET    /api/push/devices       → { items: [{ id, device, createdAt, lastOkAt }], nextCursor: null }（不含 endpoint 和密钥）
//   DELETE /api/push/devices/:id   → { ok: true }
//   POST   /api/push/test          → { sent, failed, removed }（每用户每分钟 3 次，超了 429 rate_limited）
//          请求体可选：不带、空，或 JSON {testId}（8–64 位 [A-Za-z0-9_-]，0.4.0）。testId 原样放进推送 payload 的 testId 字段，不落库；
//          格式不对或有别的键 → 400 bad_request（不占限速次数）。

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { PushError, TEST_ID_RE } from '../push.mjs';
import { apiError } from '../errors.mjs';
import { requireLogin } from './auth.mjs';

export function pushRoutes({ sessions, push, config }) {
  const r = new Hono();
  r.use('*', async (c, next) => {
    const managesDevices = c.req.path.includes('/devices') || c.req.path.endsWith('/unsubscribe');
    if (!push.enabled && !c.req.path.includes('/apns/') && !managesDevices) return apiError(c, 503, 'push_disabled', '推送功能没有开启');
    await next();
  });
  r.use('*', requireLogin({ sessions }));
  r.use('/apns/*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin && ![config.publicOrigin, ...(config.corsOrigins || [])].includes(origin)) return apiError(c, 403, 'forbidden', '请从本站登记设备');
    await next();
  });

  const handle = (fn) => async (c) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof PushError) return apiError(c, err.status, err.code, err.message);
      throw err;
    }
  };
  const small = bodyLimit({ maxSize: 8 * 1024, onError: (c) => apiError(c, 413, 'too_large', '提交的内容太大了') });
  const json = (c) => c.req.json().catch(() => null);

  r.post('/subscribe', small, handle(async (c) => {
    const { device, created } = push.subscribe(c.get('userId'), await json(c), { ua: c.req.header('user-agent') || '' });
    return c.json({ device }, created ? 201 : 200);
  }));

  r.post('/unsubscribe', small, handle(async (c) => {
    const body = await json(c);
    const { removed } = push.unsubscribe(c.get('userId'), body?.endpoint);
    return c.json({ ok: true, removed });
  }));

  r.post('/apns/subscribe', small, handle(async (c) => {
    const { device, created } = push.subscribeApns(c.get('userId'), await json(c));
    return c.json({ device }, created ? 201 : 200);
  }));
  r.post('/apns/unsubscribe', small, handle(async (c) => {
    const { removed } = push.unsubscribeApns(c.get('userId'), await json(c));
    return c.json({ ok: true, removed });
  }));
  r.get('/devices', handle((c) => c.json({ items: push.listDevices(c.get('userId')), nextCursor: null })));

  r.delete('/devices/:id', handle((c) => {
    const id = c.req.param('id');
    if (!/^(?:apns:)?[1-9]\d{0,15}$/.test(id)) return apiError(c, 404, 'device_not_found', '没有这台设备');
    push.removeDevice(c.get('userId'), id.startsWith('apns:') ? id : Number(id));
    return c.json({ ok: true });
  }));

  r.post('/test', small, handle(async (c) => {
    const text = await c.req.text();
    let testId;
    if (text.trim() !== '') {
      let body;
      try { body = JSON.parse(text); } catch { body = null; }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'testId')) {
        return apiError(c, 400, 'bad_request', '请求体只能是 {testId}');
      }
      testId = body.testId;
      if (testId !== undefined && !(typeof testId === 'string' && TEST_ID_RE.test(testId))) {
        return apiError(c, 400, 'bad_request', 'testId 只能是 8–64 位字母、数字、下划线或连字符');
      }
    }
    return c.json(await push.sendTest(c.get('userId'), { testId }));
  }));

  return r;
}
