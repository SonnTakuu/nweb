// 笔记接口的本机实现：直接读写本库的 memos 表（digitaq-core/memos）。
import { AppError } from '../errors.mjs';
import { canViewMemo } from '../memos/acl.mjs';
import { pickNote, NOTE_VISIBILITIES } from './index.mjs';

const toSec = (t) => (t == null ? null : typeof t === 'number' ? t : Math.floor(Date.parse(t) / 1000));

export function createLocalNotes({ store }) {
  const { memos } = store;
  const own = (viewer, id) => {
    const a = memos.access(String(id));
    if (!a || a.parent) throw new AppError(404, 'not_found', '这条笔记不存在，或者你看不到它');
    if (a.row.creator_id !== viewer.userId) throw new AppError(403, 'forbidden', '只有作者能改这条笔记');
    return a.row;
  };
  const vis = (v) => {
    if (v === undefined) return undefined;
    if (!NOTE_VISIBILITIES.includes(v)) throw new AppError(400, 'bad_visibility', '可见范围只能是 private / workspace / public');
    return v;
  };
  return {
    kind: 'local',
    async create(viewer, { content, visibility = 'private', displayTime = null }) {
      const post = memos.create({ creatorId: viewer.userId, content: String(content ?? ''), visibility: vis(visibility), displayTime: toSec(displayTime) });
      return pickNote(post);
    },
    async get(viewer, id) {
      const a = memos.access(String(id));
      if (!a || a.parent || !canViewMemo(a.row, null, viewer)) return null;
      return pickNote(memos.get(String(id)));
    },
    async update(viewer, id, { content, visibility, displayTime } = {}) {
      const row = own(viewer, id);
      const changes = {};
      if (content !== undefined) changes.content = String(content);
      if (visibility !== undefined) changes.visibility = vis(visibility);
      if (displayTime !== undefined) changes.displayTime = toSec(displayTime);
      return pickNote(memos.update(row.uid, changes, { editorId: viewer.userId }));
    },
    async remove(viewer, id) {
      const a = memos.access(String(id));
      if (!a || a.parent) return false;
      if (a.row.creator_id !== viewer.userId) throw new AppError(403, 'forbidden', '只有作者能删这条笔记');
      return memos.remove(a.row.uid);
    },
    async list(viewer, { tag, limit = 20, mine = true } = {}) {
      const n = Math.max(1, Math.min(100, Number(limit) || 20));
      const filters = { ...(tag ? { tags: [tag] } : {}), ...(mine ? { creator: viewer.userId } : {}) };
      return memos.list({ viewer, tab: 'latest', limit: n, filters }).items.map(pickNote);
    },
  };
}
