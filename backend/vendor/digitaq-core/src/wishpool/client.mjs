// 许愿池的远程客户端（T-373）：SDGs 用，经 Home 的 connect v1 面读写同一份池。方法与服务同名（去掉赞助），
// 第一个参数是本 App 的本地用户 id，由 tokenFor 换成这个人的宇点令牌访问令牌（core oidc createOidcLinks 的 links.accessToken）；全部 async。
// 宿主的 4xx 原样转成同码的 AppError（sponsor 之外的错误码见接口约定 §3.3）。
import { AppError } from '../errors.mjs';
import { WISHPOOL_CONNECT_V1 } from './routes.mjs';

export function createWishpoolClient({ baseUrl, tokenFor, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('许愿池宿主地址（SolarDot）要是 http(s) 地址');
  async function call(userId, method, path, json) {
    const token = await tokenFor(userId);
    if (!token) throw new AppError(409, 'connect_not_linked', '这个账号还没连宇点令牌（用宇点令牌登录一次就好）');
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (json !== undefined) headers['content-type'] = 'application/json';
    let res;
    try { res = await fetchImpl(base + WISHPOOL_CONNECT_V1 + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch { throw new AppError(503, 'wishpool_down', '现在连不上 SolarDot，券已退回'); }
    if (res.status === 401) { tokenFor.forget?.(userId); throw new AppError(409, 'connect_auth', '授权失效了，请重新用宇点令牌登录'); }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500 && data?.error?.code) { const { code, message, ...extra } = data.error; throw new AppError(res.status, code, message || '', undefined, Object.keys(extra).length ? extra : undefined); }
      throw new AppError(502, 'wishpool_failed', `许愿池没处理成功（${res.status}）`);
    }
    return data;
  }
  const q = (v) => encodeURIComponent(v);
  return {
    create: (uid, b = {}) => call(uid, 'POST', '/pools', b),
    list: async (uid, { role = 'mine' } = {}) => (await call(uid, 'GET', `/pools?role=${q(role)}`)).items ?? [],
    get: (uid, id) => call(uid, 'GET', `/pools/${q(id)}`),
    deposit: (uid, id, b = {}) => call(uid, 'POST', `/pools/${q(id)}/deposits`, b),
    withdraw: (uid, id, b = {}) => call(uid, 'POST', `/pools/${q(id)}/withdrawals`, b),
    redeem: (uid, id) => call(uid, 'POST', `/pools/${q(id)}/redeem`, {}),
    cards: async (uid) => (await call(uid, 'GET', '/cards')).items ?? [],
    useCard: (uid, id) => call(uid, 'POST', `/cards/${q(id)}/use`, {}),
    pendingShares: async (uid) => (await call(uid, 'GET', '/shares?state=pending')).items ?? [],
    ackShares: (uid, ids) => call(uid, 'POST', '/shares/ack', { ids }),
  };
}
