// Webhook 的管理（第四批，规则见 src/webhooks.mjs）。只认浏览器会话（访问令牌不能管 webhook：否则令牌泄露后能把以后的动态发到任意地址），
// 只能管自己的：
//   GET    /api/webhooks                       → { items: Webhook[], events: [...], limits: { max } }
//   POST   /api/webhooks                       {title, url, events?, includeComments?, secret?: 'generate'|字符串|null} → 201 { webhook, secret? }
//                                              （secret 只在选了 'generate' 时返回这一次；自己填的不回显）
//   PATCH  /api/webhooks/:id                   {title?, url?, events?, includeComments?, enabled?, secret?} → { webhook, secret? }
//   DELETE /api/webhooks/:id                   → { ok: true }（还在排队的投递一并取消）
//   GET    /api/webhooks/:id/deliveries        → { items: Delivery[] }（最近 50 次，新的在前；不含请求体和响应体）
//   POST   /api/webhooks/:id/test              → { delivery }（当场发一个 nweb.test 事件，等结果）
//   POST   /api/webhooks/:id/deliveries/:did/resend → { delivery }（当场重发一次）
// Webhook = { id, title, url（只到主机：https://host/…）, host, events, includeComments, enabled, disabledReason: null|'manual'|'auto_failures',
//             hasSecret, failStreak, createdAt, updatedAt, lastDelivery: Delivery|null }
// Delivery = { id, event, memoId, state: pending|success|failed|cancelled, attempts, manual, nextAt, lastStatus, lastMs, lastError, lastAttemptAt, createdAt, canResend }
// 地址被拒：400 webhook_url_blocked，error.reason = loopback | metadata | private | dns_private | single_label | protocol | dns | …

import { Hono } from 'hono';
import { requireLogin, requireSession } from './auth.mjs';
import { WEBHOOK_EVENTS, MAX_WEBHOOKS_PER_USER } from '../webhooks.mjs';

export function webhookRoutes({ sessions, webhooks }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.use('*', requireSession());
  const json = (c) => c.req.json().catch(() => null);
  r.get('/', (c) => c.json({ items: webhooks.list(c.get('userId')), events: [...WEBHOOK_EVENTS], limits: { max: MAX_WEBHOOKS_PER_USER } }));
  r.post('/', async (c) => c.json(await webhooks.create(c.get('userId'), await json(c)), 201));
  r.patch('/:id', async (c) => c.json(await webhooks.update(c.get('userId'), c.req.param('id'), await json(c))));
  r.delete('/:id', (c) => { webhooks.remove(c.get('userId'), c.req.param('id')); return c.json({ ok: true }); });
  r.get('/:id/deliveries', (c) => c.json({ items: webhooks.deliveries(c.get('userId'), c.req.param('id')) }));
  r.post('/:id/test', async (c) => c.json({ delivery: await webhooks.test(c.get('userId'), c.req.param('id')) }));
  r.post('/:id/deliveries/:did/resend', async (c) => c.json({ delivery: await webhooks.resend(c.get('userId'), c.req.param('id'), c.req.param('did')) }));
  return r;
}
