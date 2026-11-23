// 首次启动引导（02 规格 §6.3）：
//   POST /api/setup {username, displayName, password, lang} → 201 { user }，并直接登录（下发会话 Cookie）
// 库里一个用户都没有（停用的也算）时才能用；之后永远 409 setup_done。没有其他自助注册入口。
// 并发：先在事务外算好 bcrypt（几十毫秒），再在 BEGIN IMMEDIATE 事务里重新数一次用户、插入管理员、写 lang、
// 确认 GENERAL.disallowUserRegistration = true；两个请求同时到，只有一个能插进去。

import { Hono } from 'hono';
import { writeTx } from '../db.mjs';
import { LANGS } from '../config.mjs';
import { apiError } from '../errors.mjs';
import { isValidUsername } from '../store/codec.mjs';
import { hashPassword, checkNewPassword } from '../password.mjs';
import { passwordError, presentMe } from './auth.mjs';
import { cleanDisplayName, MAX_DISPLAY_NAME, USERNAME_RULE } from './admin.mjs';

export function setupRoutes({ store, sessions, settings }) {
  const r = new Hono();
  const done = (c) => apiError(c, 409, 'setup_done', '已经初始化过了，请直接登录');

  r.post('/', async (c) => {
    if (store.users.count() > 0) return done(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(c, 400, 'bad_request', '请填写管理员信息');
    const { username, password } = body;
    if (!isValidUsername(username)) return apiError(c, 400, 'bad_username', USERNAME_RULE);
    const displayName = cleanDisplayName(body.displayName);
    if (!displayName) return apiError(c, 400, 'bad_display_name', `显示名不能是空的，最多 ${MAX_DISPLAY_NAME} 个字`);
    const problem = checkNewPassword(password);
    if (problem) throw passwordError(problem);
    const lang = body.lang === undefined || body.lang === null || body.lang === '' ? null : body.lang;
    if (lang !== null && !LANGS.includes(lang)) return apiError(c, 400, 'bad_lang', `界面语言只能是 ${LANGS.join('、')}`);

    const passwordHash = await hashPassword(password);
    const id = writeTx(store.db, () => {
      if (store.users.count() > 0) return null;
      const uid = store.users.insertInTx({ username, displayName, passwordHash, role: 'admin' });
      if (lang) settings.update(uid, { lang }, { inTx: true });
      store.instance.closeRegistrationInTx();
      return uid;
    });
    if (id === null) return done(c);
    sessions.start(c, id, 'admin');
    c.set('userId', id);
    return c.json({ user: presentMe(store.users.getById(id), settings) }, 201);
  });

  return r;
}
