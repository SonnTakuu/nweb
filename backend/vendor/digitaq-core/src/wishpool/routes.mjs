// 许愿池的路由（T-373，接口约定 §3）。两个面，同一个服务：
//   face 'host'    ：Home 宿主面（SolarDot 用，挂 /api/wishpool，会话登录）——只有赞助：GET /pools/:id、GET /pools?role=sponsor、POST /pools/:id/sponsorships；PATCH／DELETE 赞助一律 405 sponsorship_final。
//   face 'connect' ：connect v1 面（SDGs 用，挂 /api/connect/v1/wishpool，宇点令牌 family:read）——许愿、存取券、兑换、卡、分券；没有赞助。
// auth(c) → 调用人 sub（同步或异步）；错误抛 AppError，由宿主 onError 变成 { error: { code, message } }。
import { Hono } from 'hono';
import { AppError } from '../errors.mjs';

export const WISHPOOL_CONNECT_V1 = '/api/connect/v1/wishpool';

export function wishpoolRoutes({ wishpool, auth, face }) {
  if (face !== 'host' && face !== 'connect') throw new Error("face 要是 'host' 或 'connect'");
  const r = new Hono();
  r.use('*', async (c, next) => { c.set('wishSub', String(await auth(c))); await next(); });
  const me = (c) => c.get('wishSub');
  const num = (c, name = 'id') => Number(c.req.param(name));
  const body = async (c) => { const b = await c.req.json().catch(() => null); if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求内容不对'); return b; };
  const optBody = async (c) => { const b = await c.req.json().catch(() => ({})); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; };
  const status = (res) => (res.replay ? 200 : 201);
  const strip = ({ replay, ...rest }) => rest;

  r.get('/pools/:id{[0-9]+}', (c) => c.json(wishpool.get(me(c), num(c))));

  if (face === 'host') {
    r.get('/pools', (c) => c.json(wishpool.list(me(c), { role: 'sponsor' })));
    r.post('/pools/:id{[0-9]+}/sponsorships', async (c) => { const res = wishpool.sponsor(me(c), num(c), await body(c)); return c.json(strip(res), status(res)); });
    const final = () => { throw new AppError(405, 'sponsorship_final', '赞助提交后不能撤回、不能修改'); };
    r.patch('/pools/:id{[0-9]+}/sponsorships/:sid', final);
    r.delete('/pools/:id{[0-9]+}/sponsorships/:sid', final);
    return r;
  }

  r.post('/pools', async (c) => c.json(wishpool.create(me(c), await body(c)), 201));
  r.get('/pools', (c) => c.json(wishpool.list(me(c), { role: c.req.query('role') === 'sponsor' ? 'sponsor' : 'mine' })));
  r.post('/pools/:id{[0-9]+}/deposits', async (c) => { const res = wishpool.deposit(me(c), num(c), await body(c)); return c.json(strip(res), status(res)); });
  r.post('/pools/:id{[0-9]+}/withdrawals', async (c) => { const res = wishpool.withdraw(me(c), num(c), await body(c)); return c.json(strip(res), status(res)); });
  r.post('/pools/:id{[0-9]+}/redeem', async (c) => c.json(wishpool.redeem(me(c), num(c))));
  r.get('/cards', (c) => c.json(wishpool.cards(me(c))));
  r.post('/cards/:id{[0-9]+}/use', (c) => c.json(wishpool.useCard(me(c), num(c))));
  r.get('/shares', (c) => c.json(wishpool.pendingShares(me(c))));
  r.post('/shares/ack', async (c) => c.json(wishpool.ackShares(me(c), await optBody(c))));
  return r;
}
