// 动态候选卡（T-056）：成员只读自己的未处理卡；Sora 生成器用
// store.candidates.put 写入，shared 卡的正文和照片由 draftPostId 指向真实草稿。

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiError } from '../errors.mjs';
import { CandidateStoreError } from '../store/candidates.mjs';
import { requireLogin } from './auth.mjs';

export function candidateRoutes({ sessions, store, sora }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));

  r.get('/', (c) => c.json({ candidates: store.candidates.list(c.get('userId')).map(sora.presentCandidate) }));

  r.get('/:id', (c) => {
    try {
      const candidate = store.candidates.get(c.get('userId'), c.req.param('id'));
      if (!candidate) return apiError(c, 404, 'candidate_not_found', '这张候选卡不存在');
      return c.json({ candidate: sora.presentCandidate(candidate) });
    } catch (err) {
      if (err instanceof CandidateStoreError) return apiError(c, 400, err.code, err.message);
      throw err;
    }
  });

  r.post('/:id/rephrase', async (c) => {
    try {
      return c.json(await sora.rephrase(c.get('userId'), c.req.param('id')));
    } catch (err) {
      if (err instanceof CandidateStoreError) return apiError(c, 400, err.code, err.message);
      throw err;
    }
  });

  r.post('/:id/mark', bodyLimit({ maxSize: 8 * 1024, onError: (c) => apiError(c, 413, 'too_large', '提交的内容太大了') }), async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => !['action', 'postId'].includes(key))
        || typeof body.action !== 'string') {
        return apiError(c, 400, 'bad_action', '操作只能是不发或已发布');
      }
      const found = store.candidates.mark(c.get('userId'), c.req.param('id'), body.action, { postId: body.postId });
      if (!found) return apiError(c, 404, 'candidate_not_found', '这张候选卡不存在');
      return c.json({ ok: true });
    } catch (err) {
      if (!(err instanceof CandidateStoreError)) throw err;
      return apiError(c, err.code === 'candidate_not_published' ? 409 : 400, err.code, err.message);
    }
  });

  return r;
}

