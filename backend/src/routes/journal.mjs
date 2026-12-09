// 首页 / 个人手记的统一只读聚合。
// 动态仍由 memo + ACL 作为唯一来源，候选仍由 nweb_candidate 作为唯一来源；
// 这里只把两者按发生时间合在一起，不复制正文、附件或共同草稿权限。

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { CandidateStoreError } from '../store/candidates.mjs';
import { isValidCursor } from '../store/memos.mjs';
import { requireLogin } from './auth.mjs';

const SCOPES = new Set(['home', 'journal']);
const CANDIDATE_CURSOR = /^\d{1,13}\.\d{1,15}$/;
const MAX_CURSOR_BYTES = 2048;

function limitOf(raw) {
  if (raw === undefined || raw === '') return 20;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) throw new TypeError('limit');
  return value;
}

function decodeCursor(raw) {
  if (raw === undefined || raw === '') return {
    posts: { cursor: '', done: false },
    candidates: { cursor: '', done: false },
  };
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_CURSOR_BYTES) throw new TypeError('cursor');
  let value;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new TypeError('cursor');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['posts', 'candidates'].includes(key))) throw new TypeError('cursor');
  const posts = value.posts;
  const candidates = value.candidates;
  const validSource = (source, validator) => source && typeof source === 'object' && !Array.isArray(source)
    && typeof source.done === 'boolean' && typeof source.cursor === 'string'
    && (!source.cursor || validator(source.cursor));
  if (!validSource(posts, isValidCursor) || !validSource(candidates, (cursor) => CANDIDATE_CURSOR.test(cursor))) throw new TypeError('cursor');
  return { posts, candidates };
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function kindFromTags(tags) {
  const values = Array.isArray(tags) ? tags.map((tag) => String(tag).replace(/^#/, '').toLocaleLowerCase()) : [];
  if (values.some((tag) => ['mood', '心情', '気分'].includes(tag))) return 'mood';
  if (values.some((tag) => ['health', '健康', '好消息'].includes(tag))) return 'health';
  if (values.some((tag) => ['trip', 'travel', '旅行', '返家旅行'].includes(tag))) return 'trip';
  if (values.some((tag) => ['meal', '聚餐', '吃饭', '食事'].includes(tag))) return 'meal';
  if (values.some((tag) => ['outing', '出游', '出遊', 'お出かけ'].includes(tag))) return 'outing';
  return 'diary';
}

function postAt(post) {
  const value = Date.parse(post.displayTime ?? post.updatedAt ?? post.createdAt ?? '');
  return Number.isFinite(value) ? value : 0;
}

function postItem(post) {
  return {
    type: post.draft === true ? 'draft' : 'post',
    kind: kindFromTags(post.tags),
    at: postAt(post),
    post,
  };
}

function candidatePost(store, candidate, viewer, presentPost) {
  if (!candidate.draftPostId || typeof presentPost !== 'function') return null;
  const access = store.memos.access(candidate.draftPostId);
  if (!access || !store.coedit.canViewMemo(access.row, access.parent, viewer)) return null;
  const post = store.memos.get(candidate.draftPostId);
  return post ? presentPost(post, viewer) : null;
}

function candidateItem(store, candidate, viewer, presentPost, sora) {
  const sourceCursor = candidate._journalCursor ?? '';
  const presented = sora?.presentCandidate ? sora.presentCandidate(candidate) : candidate;
  const post = candidatePost(store, presented, viewer, presentPost);
  const at = Number.isFinite(Number(presented.at)) ? Number(presented.at) : Number(presented.expiresAt) || 0;
  const item = {
    type: 'candidate',
    kind: ['trip', 'meal', 'outing', 'diary', 'mood', 'health'].includes(presented.kind) ? presented.kind : 'diary',
    at,
    state: presented.state,
    candidate: presented,
    ...(post ? { post } : {}),
  };
  Object.defineProperty(item, '_sourceCursor', { value: sourceCursor, enumerable: false });
  return item;
}

function postCursorOf(raw, store) {
  const row = raw?._row;
  if (!row) return '';
  const column = store.instance.memoRelated().displayWithUpdateTime ? 'updated_ts' : 'created_ts';
  return `${row.pinned}.${row[column]}.${row.id}`;
}

function advanceSource(state, page, sourceItems, selected, cursorOf) {
  if (state.done) return;
  if (!sourceItems.length) {
    state.done = true;
    return;
  }
  const selectedItems = sourceItems.filter((item) => selected.includes(item));
  if (!selectedItems.length) return;
  const last = selectedItems.at(-1);
  state.cursor = cursorOf(last);
  if (selectedItems.length === sourceItems.length) {
    if (page.nextCursor) state.cursor = page.nextCursor;
    else state.done = true;
  }
}

export function journalRoutes({ sessions, store, presentPost, presentPosts, sora, now = Date.now }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));

  r.get('/', (c) => {
    const scope = c.req.query('scope') || 'home';
    if (!SCOPES.has(scope)) return apiError(c, 400, 'bad_scope', 'scope 只能是 home 或 journal');
    const memorySeed = scope === 'home' && !c.req.query('cursor') ? c.req.query('memorySeed') : undefined;
    if (memorySeed !== undefined && !/^\d{1,9}$/.test(memorySeed)) {
      return apiError(c, 400, 'bad_memory_seed', '回忆批次无效');
    }
    let limit;
    let cursor;
    try {
      limit = limitOf(c.req.query('limit'));
      cursor = decodeCursor(c.req.query('cursor'));
    } catch {
      return apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    }

    const viewer = c.get('viewer');
    const postPage = cursor.posts.done ? { items: [], nextCursor: null } : store.memos.list({
      viewer,
      tab: 'latest',
      cursor: cursor.posts.cursor,
      limit,
      sort: 'desc',
      filters: scope === 'journal' ? { journalUser: viewer.userId } : null,
    });
    let candidatePage = { items: [], nextCursor: null };
    if (!cursor.candidates.done) {
      try {
        candidatePage = store.candidates.journalPage(viewer.userId, {
          mode: scope === 'journal' ? 'history' : 'active',
          cursor: cursor.candidates.cursor,
          limit,
        });
      } catch (err) {
        if (err instanceof CandidateStoreError && err.code === 'bad_cursor') return apiError(c, 400, 'bad_cursor', '候选历史翻页位置无效');
        throw err;
      }
    }

    const postItems = presentPosts(postPage.items, viewer).map((post, index) => ({
      source: 'posts', raw: postPage.items[index],
      item: postItem(post),
    }));
    const candidateItems = candidatePage.items.map((candidate) => ({
      source: 'candidates', raw: candidate,
      item: candidateItem(store, candidate, viewer, presentPost, sora),
    }));
    const merged = [...postItems, ...candidateItems];
    merged.forEach((entry, index) => { entry.order = index; });
    merged.sort((a, b) => b.item.at - a.item.at
      || (a.source === b.source ? a.order - b.order : a.source === 'candidates' ? -1 : 1));
    const selected = merged.slice(0, limit);

    const nextPosts = { ...cursor.posts };
    const nextCandidates = { ...cursor.candidates };
    advanceSource(nextPosts, postPage, postItems, selected, (entry) => postCursorOf(entry.raw, store));
    advanceSource(nextCandidates, candidatePage, candidateItems, selected, (entry) => entry.item._sourceCursor || '');
    const nextCursor = !nextPosts.done || !nextCandidates.done
      ? encodeCursor({ posts: nextPosts, candidates: nextCandidates })
      : null;
    const memories = memorySeed === undefined ? undefined : presentPosts(store.memos.journalMemories({
      viewer, before: Math.floor(now() / 1000) - 30 * 86400, seed: Number(memorySeed),
    }), viewer).map(postItem);
    return c.json({ items: selected.map((entry) => entry.item), nextCursor, memories });
  });

  return r;
}


