// T-368 今日装扮（契约：vendor/digitaq-core/src/festive/README.md 第 4 节）：
//   GET /api/family/today-skin[?at=YYYY-MM-DD]  登录会话或 Bearer 令牌（任意范围）→ { date, tz, skin, members, mascot }
// 成员＝本实例启用的家人（和 /api/connect/v1/family 同一个名单），看的人排第一，其余按登记顺序。
// at：仅团队测试用的日期覆盖（截图验收），正式界面不出入口。

import { Hono } from 'hono';
import { resolveSkin, localDate } from '#digitaq-core/festive/index.mjs';
import { requireLogin } from './auth.mjs';
import { MASCOT_KEY } from '../store/member-profile.mjs';

export const FAMILY_TZ = 'Asia/Tokyo';

export function familyRoutes({ store, sessions, config, now = () => Date.now() }) {
  const r = new Hono();
  r.get('/today-skin', requireLogin({ sessions }), (c) => {
    // T-422：家庭系总开关关着（缺省）＝没有装扮，不读成员资料。
    if (config?.features?.family !== true) return c.json({ date: localDate(new Date(now()), FAMILY_TZ), tz: FAMILY_TZ, skin: null, members: [], mascot: null });
    const at = c.req.query('at');
    const date = localDate(at ?? new Date(now()), FAMILY_TZ);
    const me = c.get('userId');
    const family = store.users.list().filter((u) => !u.disabled && store.users.isFamily(u.id));
    family.sort((a, b) => (a.id === me ? -1 : b.id === me ? 1 : a.id - b.id));
    const members = family.map((u) => ({ id: u.id, displayName: u.displayName, ...store.memberProfiles.get(u.id) }));
    return c.json({ date, tz: FAMILY_TZ, skin: resolveSkin(date, FAMILY_TZ, members), members, mascot: store.instanceSettings.get(MASCOT_KEY)?.value ?? null });
  });
  return r;
}
