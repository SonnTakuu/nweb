// 每用户设置接口（需登录）：
//   GET /api/settings  → { settings: {...} }（已合并默认值）
//   PUT /api/settings  {key: value, ...} → 合并后的全部设置；不认识的键或非法值 400
//   GET /api/settings/schema → { groups, items }（第三批，见 settings.mjs userSettingsSchema）
//   GET/PATCH /api/settings/notifications → 平面通知偏好（T-056）
// 键和校验规则都在 src/settings.mjs 的登记表里，这里不认识任何具体的键。

import { Hono } from 'hono';
import { SettingsError, userSettingsSchema } from '../settings.mjs';
import { apiError } from '../errors.mjs';
import { requireLogin } from './auth.mjs';
import { PUSH_KINDS } from '../push-kinds.mjs';

export function settingsRoutes({ sessions, settings, config, push, store, media }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));

  // 设置元数据（第三批）：前端按它自动生成设置页（键、分组、类型、可选值、默认值、是否密钥、是否生效、字典键、走哪个接口）。
  r.get('/schema', (c) => c.json(userSettingsSchema(config)));

  // 动态候选 / Sora / 每日照片提醒的统一偏好。App 侧走桥时使用同一组字段；网页侧存服务器。
  r.get('/notifications', (c) => c.json(settings.readNotifications(c.get('userId'))));
  r.patch('/notifications', async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(settings.updateNotifications(c.get('userId'), body));
    } catch (err) {
      if (err instanceof SettingsError) return apiError(c, 400, 'bad_setting', err.message);
      throw err;
    }
  });

  r.get('/', (c) => {
    const devices = push.listDevices(c.get('userId'));
    const relevant = config.apns?.enabled || devices.some(d => d.transport === 'apns');
    return c.json({
      settings: settings.getAll(c.get('userId')),
      ...(relevant ? { push: {
        enabled: push.enabled,
        transports: { web: Boolean(config.push?.enabled), apns: Boolean(config.apns?.enabled) },
        deliveryPolicy: config.pushDeliveryPolicy || 'both',
        kinds: Object.entries(PUSH_KINDS).filter(([, meta]) => meta.setting).map(([kind, meta]) => ({ kind, setting: meta.setting, ui: meta.ui })),
        devices,
      } } : {}),
    });
  });

  r.put('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      return c.json({ settings: settings.update(c.get('userId'), body) });
    } catch (err) {
      if (err instanceof SettingsError) return apiError(c, 400, 'bad_setting', err.message);
      throw err;
    }
  });

  // T-055：这是用户级、但对两边对称生效的关系设置，不混进每用户 settings 表。
  // GET 统一返回启用中的其他家人；未写过的关系显式显示默认 posts。
  r.get('/family-sharing', (c) => c.json({ items: store.familySharing.list(c.get('userId')) }));
  r.put('/family-sharing/:userId', async (c) => {
    const raw = c.req.param('userId');
    if (!/^[1-9]\d{0,15}$/.test(raw)) return apiError(c, 400, 'bad_setting', '找不到这个家人。');
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.level !== 'string') {
      return apiError(c, 400, 'bad_setting', '请选好要共享哪些内容。');
    }
    const item = store.familySharing.setLevel(c.get('userId'), Number(raw), body.level);
    media?.immich?.clearCaches();
    return c.json({ item });
  });

  return r;
}
