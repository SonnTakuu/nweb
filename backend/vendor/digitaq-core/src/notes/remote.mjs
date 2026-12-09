// 笔记接口的远端实现：读写 TYDD（NWEB 底座）的 memos 接口 /api/posts。
// 授权：每个用户一个 TYDD 的个人访问令牌（范围 posts:read、posts:write），由宿主的 tokenFor(userId) 给出（只在内存里）。
// 以后接上「用 TYDD 登录」（OpenID）后，tokenFor 改为换发的访问令牌，接口不变。
import { AppError } from '../errors.mjs';
import { pickNote } from './index.mjs';

export function createRemoteNotes({ baseUrl, tokenFor, fetchImpl = globalThis.fetch, timeoutMs = 15_000, label = 'TYDD' }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('TYDD 地址要是 http(s) 地址');
  const meIds = new Map();
  async function call(viewer, path, { method = 'GET', json, form } = {}) {
    const token = await tokenFor(viewer.userId);
    if (!token) throw new AppError(503, 'notes_no_token', `这个账号还没授权连接 ${label}。`);
    const headers = { authorization: 'Bearer ' + token, accept: 'application/json' };
    let body;
    if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    let res;
    try { res = await fetchImpl(base + path, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch { throw new AppError(503, 'notes_down', `现在连不上 ${label}，稍后再试。`); }
    const data = await res.json().catch(() => null);
    if (res.status === 401) { tokenFor.forget?.(viewer.userId); throw new AppError(503, 'notes_auth', `${label} 不认这个授权（可能被撤销了）。`); }
    if (res.status === 403) throw new AppError(403, data?.error?.code || 'forbidden', data?.error?.message || `${label} 不允许这个操作。`);
    if (res.status === 404) throw new AppError(404, 'not_found', '这条笔记不存在，或者你看不到它');
    if (res.status === 400) throw new AppError(400, data?.error?.code || 'bad_request', data?.error?.message || '请求不对');
    if (!res.ok) throw new AppError(502, 'notes_failed', `${label} 没处理成功（${res.status}）。`);
    return data;
  }
  async function me(viewer) {
    if (!meIds.has(viewer.userId)) meIds.set(viewer.userId, (await call(viewer, '/api/auth/me'))?.user?.id ?? null);
    return meIds.get(viewer.userId);
  }
  const ts = (t) => (t == null ? undefined : typeof t === 'number' ? String(t) : String(t));
  return {
    kind: 'remote',
    me,
    async create(viewer, { content, visibility = 'private', displayTime = null }) {
      const form = new FormData();
      form.set('content', String(content ?? ''));
      form.set('visibility', visibility);
      if (displayTime != null) form.set('displayTime', ts(displayTime));
      return pickNote((await call(viewer, '/api/posts', { method: 'POST', form }))?.post);
    },
    async get(viewer, id) {
      try { return pickNote((await call(viewer, `/api/posts/${encodeURIComponent(id)}`))?.post); }
      catch (e) { if (e.status === 404) return null; throw e; }
    },
    async update(viewer, id, { content, visibility, displayTime } = {}) {
      const json = {};
      if (content !== undefined) json.content = String(content);
      if (visibility !== undefined) json.visibility = visibility;
      if (displayTime !== undefined) json.displayTime = displayTime;
      return pickNote((await call(viewer, `/api/posts/${encodeURIComponent(id)}`, { method: 'PATCH', json }))?.post);
    },
    async remove(viewer, id) {
      try { await call(viewer, `/api/posts/${encodeURIComponent(id)}`, { method: 'DELETE' }); return true; }
      catch (e) { if (e.status === 404) return false; throw e; }
    },
    async list(viewer, { tag, limit = 20, mine = true } = {}) {
      const q = new URLSearchParams();
      if (tag) q.set('tag', tag);
      if (mine) { const id = await me(viewer); if (id) q.set('creator', String(id)); }
      const n = Math.max(1, Math.min(100, Number(limit) || 20));
      return ((await call(viewer, `/api/posts?${q}`))?.items || []).slice(0, n).map(pickNote);
    },
  };
}
