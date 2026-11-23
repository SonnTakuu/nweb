// 动态候选卡持久化。
//
// v64 的健康 / 旧 Sora 卡仍按用户保存。共享 Sora 卡每个参与者有一行卡，
// 但所有行只指向同一个真实 draftPostId；正文、图库照片和参与者一律从
// memo + nweb_post_coedit 读取，候选层不复制一份 ACL 或媒体。

import { writeTx } from '../db.mjs';

export class CandidateStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const MAX_ID = 200;
const MAX_GROUP_ID = 240;
const MAX_TITLE = 240;
const MAX_DRAFT = 8192;
const MAX_IMAGE_URL = 2048;
const MAX_USERS = 100;
const MAX_MEDIA = 20;
const CANDIDATE_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const SORA_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
const SORA_CARD_LIMIT = 2;
const SORA_KINDS = new Set(['trip', 'meal', 'outing']);

const fail = (code, message) => { throw new CandidateStoreError(code, message); };
const text = (value, name, max) => {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail('bad_candidate', `${name} 不合要求`);
  const result = value.trim();
  if (!result) fail('bad_candidate', `${name} 不能为空`);
  return result;
};
const positiveId = (value, name = '用户') => {
  if (!Number.isSafeInteger(value) || value < 1) fail('bad_candidate', `${name}不对`);
  return value;
};
const candidateId = (value) => text(value, '候选 id', MAX_ID);

const expiresAt = (value, now) => {
  const result = value === undefined ? now + CANDIDATE_TTL_MS : value;
  if (!Number.isSafeInteger(result) || result < 0 || result > now + CANDIDATE_TTL_MS) fail('bad_candidate', '过期时间不对');
  return result;
};

function userIds(value, name, defaultValue = []) {
  if (value === undefined) return [...defaultValue];
  if (!Array.isArray(value) || value.length > MAX_USERS) fail('bad_candidate', `${name}不合要求`);
  const result = [];
  for (const raw of value) {
    const id = raw;
    if (!Number.isSafeInteger(id) || id < 1 || result.includes(id)) fail('bad_candidate', `${name}不合要求`);
    result.push(id);
  }
  return result;
}

function media(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > MAX_MEDIA) fail('bad_candidate', '共同草稿的照片不合要求');
  // 生成器应传入 posts 路由已经校验过的 libraryMedia；这里仍做一次边界校验，
  // 防止内部调用把任意对象写进媒体引用表。
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || item.provider !== 'immich' || item.type !== 'photo'
      || typeof item.id !== 'string' || !item.id.trim() || typeof item.type !== 'string' || !item.type.trim()) {
      fail('bad_candidate', '共同草稿的照片不合要求');
    }
    return item;
  });
}

function normalize(value, now, owner) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('bad_candidate', '候选格式不对');
  const shared = value.groupId !== undefined;
  const id = candidateId(value.id);
  const title = text(value.title, '候选标题', MAX_TITLE);
  const draft = text(value.draft, '候选草稿', MAX_DRAFT);
  const imageUrl = value.imageUrl === undefined ? null : text(value.imageUrl, '候选图片地址', MAX_IMAGE_URL);
  if (imageUrl !== null && (!imageUrl.startsWith('/') || imageUrl.startsWith('//') || imageUrl.includes('\\'))) fail('bad_candidate', '候选图片地址必须是本站路径');
  if (!shared) {
    if (imageUrl === null) fail('bad_candidate', '候选图片地址不合要求');
    return { shared: false, id, title, draft, imageUrl, expiresAt: expiresAt(value.expiresAt, now) };
  }
  const kind = value.kind === undefined || value.kind === null ? null : value.kind;
  if (kind !== null && (typeof kind !== 'string' || !SORA_KINDS.has(kind))) fail('bad_candidate', '候选类型不合要求');
  const gid = text(value.groupId, '候选分组 id', MAX_GROUP_ID);
  const uploaderIds = userIds(value.uploaderIds, '上传者', [owner]);
  const participantIds = [...new Set([...userIds(value.participantIds, '参与者', uploaderIds), ...uploaderIds])];
  if (!uploaderIds.length || !participantIds.length) fail('bad_candidate', '候选要有上传者和参与者');
  return {
    shared: true, id, groupId: gid, title, draft, imageUrl,
    expiresAt: expiresAt(value.expiresAt, now),
    kind, uploaderIds, participantIds,
    libraryMedia: media(value.libraryMedia),
    writingFacts: value.writingFacts,
  };
}

const legacyView = (row) => ({ id: row.candidate_id, title: row.title, draft: row.draft, imageUrl: row.image_url, expiresAt: row.expires_at });

function localDayBounds(timestamp) {
  const start = new Date(timestamp);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}

export function createCandidates(db, { now = Date.now, memos = null, coedit = null, soraWriting = null, soraPreference = null } = {}) {
  const query = (sql) => db.prepare(sql);
  const clock = () => {
    const value = Number(now());
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
  };
  const rowForUser = (userId, id) => query('SELECT * FROM nweb_candidate WHERE user_id=? AND candidate_id=?').get(userId, id);

  const dailyUsage = query(`SELECT count(*) AS cards, max(notify_claimed) AS notified FROM nweb_candidate
    WHERE user_id=? AND group_id IS NOT NULL AND created_at>=? AND created_at<?`);
  const mutedKind = query(`SELECT 1 FROM nweb_candidate
    WHERE user_id=? AND kind=? AND state='dismissed' AND handled_at>? LIMIT 1`);
  const claimNotification = query(`UPDATE nweb_candidate SET notify_claimed=1
    WHERE user_id=? AND candidate_id=? AND state='active' AND notify_claimed=0`);

  function validateMembers(ids) {
    const marks = ids.map(() => '?').join(',');
    const active = query(`SELECT id FROM user WHERE id IN (${marks}) AND role IN ('USER','ADMIN','HOST') AND row_status='NORMAL'`).all(...ids).map((r) => r.id);
    if (active.length !== ids.length) fail('bad_candidate', '候选参与者不是启用中的家人');
  }

  function sharedView(row) {
    const post = memos.get(row.draft_post_id);
    const firstRef = post.libraryMedia?.[0];
    // 动态原生正文支持 Markdown。候选把标题和一句话分开显示，打开和发布时
    // 仍使用同一份正文，因此编辑后的标题也会随这条动态保留。
    const heading = /^# ([^\n]+)\n\n([\s\S]*)$/.exec(post.content);
    return {
      ...legacyView(row),
      groupId: row.group_id,
      draftPostId: row.draft_post_id,
      kind: row.kind ?? 'diary',
      title: heading?.[1] ?? row.title,
      draft: heading?.[2] ?? post.content,
      imageUrl: firstRef ? `/api/posts/${row.draft_post_id}/media/${firstRef.refId}?thumbnail=true&w=320` : '',
    };
  }

  function putLegacy(userId, candidate, timestamp) {
    query(`INSERT INTO nweb_candidate
      (user_id,candidate_id,title,draft,image_url,expires_at,state,created_at,updated_at,handled_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)
      ON CONFLICT(user_id,candidate_id) DO UPDATE SET
        title=excluded.title, draft=excluded.draft, image_url=excluded.image_url,
        expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
      .run(userId, candidate.id, candidate.title, candidate.draft, candidate.imageUrl, candidate.expiresAt, timestamp, timestamp);
    return legacyView(rowForUser(userId, candidate.id));
  }

  function sharedRows(groupIdValue) {
    return query('SELECT * FROM nweb_candidate WHERE group_id=? ORDER BY id').all(groupIdValue);
  }

  function sourceGroup(candidate) {
    if (!candidate.libraryMedia?.length) return null;
    const refs = candidate.libraryMedia;
    const marks = refs.map(() => '?').join(',');
    // 只复用最初就有且仍在草稿中的来源照片。后来手动加进的照片不能扩展旧草稿的 ACL。
    return query(`SELECT c.group_id FROM nweb_post_media_ref r
      JOIN memo m ON m.id=r.memo_id JOIN nweb_candidate c ON c.draft_post_id=m.uid
      JOIN nweb_post_revisions rev ON rev.post_uid=m.uid AND rev.rev=1
      WHERE r.provider='immich' AND r.server_id=? AND r.item_id IN (${marks})
        AND EXISTS (SELECT 1 FROM json_each(rev.media_json,'$.libraryMedia') j
          WHERE json_extract(j.value,'$.provider')=r.provider AND json_extract(j.value,'$.id')=r.item_id
            AND json_extract(j.value,'$.serverId')=r.server_id)
      ORDER BY c.id LIMIT 1`).get(refs[0].serverId, ...refs.map(r => r.id))?.group_id;
  }

  function putShared(owner, candidate, timestamp) {
    let group = candidate.groupId;
    let rows = sharedRows(group);
    if (!rows.length) {
      const overlap = sourceGroup(candidate);
      if (overlap) { group = overlap; rows = sharedRows(group); }
    }
    const first = rows[0];
    const id = first?.candidate_id ?? candidate.id;
    let uid = first?.draft_post_id;
    const empty = { id, groupId: group, draftPostId: uid, created: false, cards: 0, notifyUserIds: [] };
    const automatic = candidate.kind !== null;
    const expiry = automatic ? candidate.expiresAt : first?.expires_at ?? candidate.expiresAt;
    const state = first ? coedit.config(uid) : null;
    if (first && (!state.draft || memos.access(uid)?.row.row_status !== 'NORMAL' ||
      ((!automatic || !first.kind) && first.expires_at <= timestamp))) return empty;

    // 配额用已经发过的卡计算，包括当天已发布、已拒绝的卡。查询、建稿及领取通知共用写事务。
    const known = new Set(rows.map(row => row.user_id));
    const deferred = new Set(JSON.parse(first?.deferred_members_json ?? '[]'));
    const [start, end] = localDayBounds(timestamp);
    const recipients = [];
    const mayNotify = new Set();
    const participants = automatic || !state ? candidate.participantIds : new Set([...state.participants, ...candidate.participantIds]);
    for (const member of participants) {
      if (known.has(member)) continue;
      if (deferred.has(member) && !state.participants.includes(member)) continue;
      if (automatic) {
        if (mutedKind.get(member, candidate.kind, timestamp - SORA_COOLDOWN_MS)) continue;
        const usage = dailyUsage.get(member, start, end);
        if (usage.cards >= SORA_CARD_LIMIT) continue;
        if (!usage.notified) mayNotify.add(member);
      }
      recipients.push(member);
    }

    if (!first) {
      if (!recipients.length) return empty;
      validateMembers(candidate.participantIds);
      const content = '# ' + candidate.title + '\n\n' + candidate.draft;
      uid = memos.createInTx({ creatorId: owner, content, draft: true,
        participants: candidate.participantIds, libraryMedia: candidate.libraryMedia }).uid;
    } else {
      const additions = recipients.filter(member => !state.participants.includes(member));
      if (additions.length) {
        validateMembers(additions);
        coedit.setParticipantsInTx(uid, [...state.participants, ...additions]);
      }
    }

    if (soraWriting && candidate.writingFacts && (!first || !soraWriting.has(group))) {
      // 真正的首稿有 rev=1。已编辑的旧稿保留该初版基线，由写作层核对当前版本。
      soraWriting.bindInTx({ groupId: group, draftPostId: uid, facts: candidate.writingFacts });
    }

    // 首次建稿给整组访问权。记住首轮有权却未出卡的人，避免次日补卡时恢复手工撤回的权限。
    const withheld = !first && automatic ? candidate.participantIds.filter(member => !recipients.includes(member)) : [];
    for (const [index, member] of recipients.entries()) {
      query(`INSERT INTO nweb_candidate
        (user_id,candidate_id,group_id,draft_post_id,title,draft,image_url,expires_at,created_at,updated_at,kind,deferred_members_json)
        VALUES (?,?,?,?,?,'','',?,?,?,?,?)`)
        .run(member, id, group, uid, first?.title ?? candidate.title, expiry, timestamp, timestamp, candidate.kind,
          index === 0 ? JSON.stringify(withheld) : '[]');
    }
    const notifyUserIds = [];
    for (const member of candidate.uploaderIds) {
      if (expiry <= timestamp || (automatic && !mayNotify.has(member))) continue;
      if (!automatic && first && !state.participants.includes(member) && !recipients.includes(member)) continue;
      if (claimNotification.run(member, id).changes) notifyUserIds.push(member);
    }
    return { id, groupId: group, draft: memos.get(uid).content, draftPostId: uid, created: !first, cards: recipients.length, notifyUserIds };
  }

  function put(owner, value) {
    const userId = positiveId(owner);
    const timestamp = clock();
    const candidate = normalize(value, timestamp, userId);
    return writeTx(db, () => candidate.shared ? putShared(userId, candidate, timestamp) : putLegacy(userId, candidate, timestamp));
  }

  const visibleCards = `SELECT c.* FROM nweb_candidate c
    LEFT JOIN nweb_post_coedit d ON d.post_uid=c.draft_post_id
    LEFT JOIN memo m ON m.uid=c.draft_post_id
    WHERE c.user_id=? AND c.state='active' AND c.expires_at>? AND
      (c.group_id IS NULL OR (m.row_status='NORMAL' AND d.draft=1
       AND EXISTS (SELECT 1 FROM json_each(d.participants_json) p WHERE p.value=c.user_id)))
      AND (c.kind IS NULL OR NOT EXISTS (SELECT 1 FROM nweb_candidate muted
        WHERE muted.user_id=c.user_id AND muted.kind=c.kind AND muted.state='dismissed' AND muted.handled_at>?))`;
  const view = row => row.group_id ? sharedView(row) : legacyView(row);

  function list(owner) {
    const timestamp = clock();
    // 同日入选的 Sora 卡按择优时的录入顺序展示；旧卡沿用更新时间倒序。
    return query(visibleCards + ` ORDER BY date(c.updated_at / 1000, 'unixepoch', 'localtime') DESC,
      CASE WHEN c.kind IS NULL THEN c.updated_at END DESC,
      CASE WHEN c.kind IS NOT NULL THEN c.id END ASC, c.id DESC LIMIT 2`)
      .all(positiveId(owner), timestamp, timestamp - SORA_COOLDOWN_MS).map(view);
  }

  function get(owner, id) {
    const timestamp = clock();
    const row = query(visibleCards + ' AND c.candidate_id=?').get(positiveId(owner), timestamp, timestamp - SORA_COOLDOWN_MS, candidateId(id));
    return row ? view(row) : null;
  }

  const JOURNAL_CURSOR = /^(\d{1,13})\.(\d{1,15})$/;
  const JOURNAL_TIME = 'COALESCE(e.started_at, c.handled_at, c.updated_at, c.created_at)';
  const journalActiveCards = `SELECT c.*, e.started_at AS event_started_at FROM nweb_candidate c
    LEFT JOIN nweb_post_coedit d ON d.post_uid=c.draft_post_id
    LEFT JOIN memo m ON m.uid=c.draft_post_id
    LEFT JOIN nweb_sora_event e ON e.group_id=c.group_id
    WHERE c.user_id=? AND c.state='active' AND c.expires_at>? AND
      (c.group_id IS NULL OR (m.row_status='NORMAL' AND d.draft=1
       AND EXISTS (SELECT 1 FROM json_each(d.participants_json) p WHERE p.value=c.user_id)))
      AND (c.kind IS NULL OR NOT EXISTS (SELECT 1 FROM nweb_candidate muted
        WHERE muted.user_id=c.user_id AND muted.kind=c.kind AND muted.state='dismissed' AND muted.handled_at>?))`;

  function journalView(row, timestamp) {
    const value = row.group_id ? sharedView(row) : legacyView(row);
    const state = row.state === 'active' && row.expires_at <= timestamp ? 'expired' : row.state;
    return {
      ...value,
      ...(row.group_id ? { groupId: row.group_id, draftPostId: row.draft_post_id } : {}),
      kind: row.kind ?? 'diary',
      state,
      at: Number(row.event_started_at ?? row.handled_at ?? row.updated_at ?? row.created_at),
    };
  }

  function journalDecorate(value, row) {
    Object.defineProperty(value, '_journalCursor', {
      value: `${Number(row.event_started_at ?? row.handled_at ?? row.updated_at ?? row.created_at)}.${row.id}`,
      enumerable: false,
    });
    return value;
  }

  // 个人手记只读当前成员自己的候选历史。已发布的共享草稿不返回：发布后的
  // 正文会由 journal 路由作为普通 post 返回，避免同一内容出现两次。
  function journalPage(owner, { mode = 'history', cursor = '', limit = 20 } = {}) {
    const userId = positiveId(owner);
    const timestamp = clock();
    const size = Number.isSafeInteger(limit) ? Math.max(1, Math.min(50, limit)) : 20;
    if (mode === 'active') {
      const args = [userId, timestamp, timestamp - SORA_COOLDOWN_MS];
      const match = cursor ? JOURNAL_CURSOR.exec(cursor) : null;
      if (cursor && !match) fail('bad_cursor', '候选历史翻页位置无效');
      let sql = journalActiveCards;
      if (match) {
        const at = Number(match[1]);
        const id = Number(match[2]);
        sql += ` AND (${JOURNAL_TIME} < ? OR (${JOURNAL_TIME} = ? AND c.id < ?))`;
        args.push(at, at, id);
      }
      const rows = query(sql + ` ORDER BY ${JOURNAL_TIME} DESC, c.id DESC LIMIT ?`).all(...args, size + 1);
      const page = rows.slice(0, size);
      const last = page.at(-1);
      return {
        items: page.map((row) => journalDecorate(journalView(row, timestamp), row)),
        nextCursor: rows.length > size && last
          ? `${Number(last.event_started_at ?? last.handled_at ?? last.updated_at ?? last.created_at)}.${last.id}`
          : null,
      };
    }
    if (mode !== 'history') fail('bad_candidate', '候选历史模式不对');
    const where = [`c.user_id=?`, `c.state IN ('active','dismissed')`,
      `(c.group_id IS NULL OR (m.row_status='NORMAL' AND d.draft=1
        AND EXISTS (SELECT 1 FROM json_each(d.participants_json) p WHERE CAST(p.value AS INTEGER)=c.user_id)))`];
    const args = [userId];
    const match = cursor ? JOURNAL_CURSOR.exec(cursor) : null;
    if (cursor && !match) fail('bad_cursor', '候选历史翻页位置无效');
    if (match) {
      const at = Number(match[1]);
      const id = Number(match[2]);
      where.push(`(${JOURNAL_TIME} < ? OR (${JOURNAL_TIME} = ? AND c.id < ?))`);
      args.push(at, at, id);
    }
    const rows = query(`SELECT c.*, e.started_at AS event_started_at FROM nweb_candidate c
      LEFT JOIN nweb_post_coedit d ON d.post_uid=c.draft_post_id
      LEFT JOIN memo m ON m.uid=c.draft_post_id
      LEFT JOIN nweb_sora_event e ON e.group_id=c.group_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${JOURNAL_TIME} DESC, c.id DESC LIMIT ?`).all(...args, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return {
      items: page.map((row) => journalDecorate(journalView(row, timestamp), row)),
      nextCursor: rows.length > size && last ? `${Number(last.event_started_at ?? last.handled_at ?? last.updated_at ?? last.created_at)}.${last.id}` : null,
    };
  }

  // 给 posts PATCH 的窄查询：只回答这条 memo 是否由 Sora 候选生成，
  // 不在这里代替 coedit ACL、草稿状态或版本校验。
  function isSharedDraft(postUid) {
    if (typeof postUid !== 'string' || !postUid) return false;
    return Boolean(query('SELECT 1 FROM nweb_candidate WHERE draft_post_id=? AND group_id IS NOT NULL LIMIT 1').get(postUid));
  }

  function mark(owner, id, action, options = {}) {
    const userId = positiveId(owner), key = candidateId(id);
    if (!['dismissed', 'published'].includes(action)) fail('bad_action', '操作不对');
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail('bad_action', '操作不对');
    const postId = options.postId;
    if (postId !== undefined && postId !== null) text(postId, '动态 id', MAX_ID);
    return writeTx(db, () => {
      const current = rowForUser(userId, key);
      if (!current) return false;
      if (current.group_id) {
        const state = coedit.config(current.draft_post_id);
        if (!memos.access(current.draft_post_id) || !state.participants.includes(userId)) return false;
        if (action === 'published') {
          if (state.draft || (postId && postId !== current.draft_post_id)) fail('candidate_not_published', '草稿还没有发布');
          const timestamp = clock();
          query(`UPDATE nweb_candidate SET state='published',handled_at=?,updated_at=? WHERE group_id=? AND state='active'`)
            .run(timestamp, timestamp, current.group_id);
          return true;
        }
      }
      const timestamp = clock();
      if (['dismissed', 'published'].includes(current.state)) return true;
      const changed = query('UPDATE nweb_candidate SET state=?,handled_at=?,updated_at=? WHERE user_id=? AND candidate_id=? AND state=?')
        .run(action, timestamp, timestamp, userId, key, 'active').changes;
      if (changed && soraPreference) {
        soraPreference.recordInTx(userId, { action, kind: current.kind, candidateId: current.candidate_id });
      }
      return true;
    });
  }

  return { put, list, get, journalPage, isSharedDraft, mark };
}
