// 收件箱（站内通知中心，第二批；数据在 activity + inbox 两张表，写入规则见 store/inbox.mjs）。全部要求登录，只能看、改自己的：
//   GET    /api/inbox?status=all|unread|read&cursor=  → { items: Notification[], nextCursor }（新的在前，不返回总数）
//   GET    /api/inbox/unread                          → { count, more }（count 最多 99，more = 超过 99）
//   PUT    /api/inbox/:id                             {read: bool} → { notification }
//   POST   /api/inbox/read-all                        → { updated }（全部标为已读）
//   DELETE /api/inbox/:id                             → { ok: true }（删除这条；0.26.2 也是真删）
// 别人的、不存在的一律 404。
//
// Notification = { id, type: 'comment' | 'mention' | 'system', read, createdAt,
//                  sender: { id, displayName, avatarUrl } | null（发送者已不存在时 null）,
//                  postId, commentId, snippet, available }
//   comment：有人评论了我的动态（postId = 我的动态，commentId = 那条评论）；
//   mention：有人在动态（commentId = null）或评论里 @ 了我。
//   system（第四批）：系统通知，多一个 system: { kind, ref, title }；kind = 'webhook_disabled'（ref = webhook id，title = 它的名称）；kind = 'wishpool'（T-373 许愿池，ref = '<池 id>:<new|funded|redeemed|used>'，title = 整句中文，由 digitaq-core wishpool 写入）。
//   available = 现在还看得到那条内容。看不到（被删、被改成 private、被归档……）时 postId / commentId / snippet 都是 null。
//   snippet：那条评论（或 @ 我的那条）的正文开头，最多 SNIPPET_CHARS 个字；站内通知可以显示摘要（不受 push.preview 影响）。

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { INBOX_CURSOR } from '../store/inbox.mjs';
import { canViewMemo } from '../store/acl.mjs';
import { requireLogin } from './auth.mjs';

export const SNIPPET_CHARS = 120;

export function snippetOf(content) {
  const t = String(content ?? '').replace(/\s+/g, ' ').trim();
  const cp = [...t];
  return cp.length > SNIPPET_CHARS ? `${cp.slice(0, SNIPPET_CHARS - 1).join('')}…` : t;
}

export function inboxRoutes({ store, sessions }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  const nf = (c) => apiError(c, 404, 'not_found', '没有这条通知');
  const parseId = (s) => (/^[1-9]\d{0,9}$/.test(s) ? Number(s) : null);

  // 一页通知 → 前端形状。memo、关系、发送者各查一次（不按条查）。
  function present(items, viewer) {
    const memoIds = items.flatMap((n) => [n.memoId, n.relatedMemoId]).filter(Boolean);
    const rows = store.memos.rowsByIds(memoIds);
    const senders = store.users.getMany(items.map((n) => n.senderId));
    return items.map((n) => {
      // 系统通知（第四批）：{ type: 'system', system: { kind, ref, title } }，没有发送者和动态。
      if (n.type === 'NWEB_SYSTEM') {
        return { id: n.id, type: 'system', read: !n.unread, createdAt: new Date(n.createdTs * 1000).toISOString(), sender: null,
          postId: null, commentId: null, snippet: null, available: true, system: { kind: n.system.kind, ref: n.system.ref, title: n.system.title } };
      }
      const memo = n.memoId ? rows.get(n.memoId) : null;
      const parent = n.relatedMemoId ? rows.get(n.relatedMemoId) : null;
      // 评论通知：memo = 评论、parent = 我的动态；@ 通知：memo = 写了 @ 的那条，parent = 它所属的动态（写在动态正文里时没有）。
      const ok = Boolean(memo) && (!n.relatedMemoId || Boolean(parent)) && canViewMemo(memo, parent, viewer);
      const s = senders.get(n.senderId);
      return {
        id: n.id,
        type: n.type === 'MEMO_COEDIT' ? 'coedit' : n.type === 'MEMO_MENTION' ? 'mention' : 'comment',
        read: !n.unread,
        createdAt: new Date(n.createdTs * 1000).toISOString(),
        sender: s ? { id: s.id, displayName: s.displayName, avatarUrl: s.avatarUrl } : null,
        postId: ok ? (parent ? parent.uid : memo.uid) : null,
        commentId: ok && parent ? memo.uid : null,
        snippet: ok ? snippetOf(n.type === 'MEMO_COEDIT' ? n.summary : memo.content) : null,
        available: ok,
      };
    });
  }

  r.get('/', (c) => {
    const status = c.req.query('status') || 'all';
    if (!['all', 'unread', 'read'].includes(status)) return apiError(c, 400, 'bad_request', 'status 只能是 all、unread 或 read');
    const cursor = c.req.query('cursor') || '';
    if (cursor && !INBOX_CURSOR.test(cursor)) return apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    const page = store.inbox.page(c.get('userId'), { cursor, status });
    return c.json({ items: present(page.items, c.get('viewer')), nextCursor: page.nextCursor });
  });

  r.get('/unread', (c) => c.json(store.inbox.unreadCount(c.get('userId'))));

  r.post('/read-all', (c) => c.json({ updated: store.inbox.markAllRead(c.get('userId')) }));

  r.put('/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return nf(c);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.read !== 'boolean' || Object.keys(body).length !== 1) return apiError(c, 400, 'bad_request', '请提交 {read: true|false}');
    if (!store.inbox.setRead(c.get('userId'), id, body.read)) return nf(c);
    const [found] = store.inbox.page(c.get('userId'), { limit: 1, id }).items;
    return c.json({ notification: present([found], c.get('viewer'))[0] });
  });

  r.delete('/:id', (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null || !store.inbox.remove(c.get('userId'), id)) return nf(c);
    return c.json({ ok: true });
  });

  return r;
}
