// 家人共编的版本与元数据。所有 *InTx 函数由 memo 保存事务调用。
import { AppError } from '../errors.mjs';
import { canView, sameSide } from './acl.mjs';
import { writeTx } from '../db.mjs';

export const COEDIT_MIGRATION = {
  version: 54,
  statements: [
    `CREATE TABLE nweb_post_revisions (
      post_uid TEXT NOT NULL, rev INTEGER NOT NULL, editor_id INTEGER NOT NULL,
      at INTEGER NOT NULL, content TEXT NOT NULL, media_json TEXT NOT NULL,
      summary TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (post_uid, rev)
    )`,
    `CREATE TABLE nweb_post_coedit (
      post_uid TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
      contributors_json TEXT NOT NULL DEFAULT '[]', unavailable_attachments_json TEXT
    )`,
    `ALTER TABLE nweb_post_media_ref ADD COLUMN added_by INTEGER`,
    `ALTER TABLE nweb_post_media_ref ADD COLUMN binding_user_id TEXT`,
    `ALTER TABLE nweb_photo_protect ADD COLUMN rating_binding_user_id TEXT`,
  ],
};
// v66：动态参与者、草稿可见范围与媒体顺序。v54 的 contributors_json 继续保留，
// 表示「历史上编辑过这条动态的人」；participants_json 表示当前仍有编辑权的人。
export const PARTICIPANTS_MIGRATION = {
  version: 66,
  statements: [
    `ALTER TABLE nweb_post_coedit ADD COLUMN participants_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE nweb_post_coedit ADD COLUMN draft INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE nweb_post_coedit ADD COLUMN media_order_json TEXT NOT NULL DEFAULT '[]'`,
    `UPDATE nweb_post_coedit
       SET participants_json = CASE
         WHEN enabled = 0 THEN '[]'
         WHEN EXISTS (
           SELECT 1 FROM nweb_instance_setting s
            WHERE s.key = 'posts.coedit.enabled'
              AND json_valid(s.value_json)
              AND json_extract(s.value_json, '$') = 0
         ) THEN '[]'
         ELSE contributors_json
       END
     WHERE json_valid(contributors_json)`,
  ],
};
export const REVISION_PAGE_SIZE = 20;
export const MAX_CONTRIBUTORS = 100;

export function createCoedit({ db, users, photoPending = null, autoAuthor = () => '', now = Date.now }) {
  const rev = (uid) => db.prepare('SELECT coalesce(max(rev), 0) AS rev FROM nweb_post_revisions WHERE post_uid = ?').get(uid).rev;
  const config = (uid) => {
    const row = db.prepare('SELECT * FROM nweb_post_coedit WHERE post_uid = ?').get(uid);
    const contributors = JSON.parse(row?.contributors_json ?? '[]');
    const participants = JSON.parse(row?.participants_json ?? '[]');
    const mediaOrder = JSON.parse(row?.media_order_json ?? '[]');
    return {
      contributors,
      participants,
      draft: row?.draft === 1,
      mediaOrder,
    };
  };
  const member = (viewer) => {
    const u = viewer && db.prepare('SELECT role, row_status FROM user WHERE id = ?').get(viewer.userId);
    if (!u) return null;
    const role = u.role === 'USER' ? 'user' : ['ADMIN', 'HOST'].includes(u.role) ? 'admin' : 'guest';
    return { ...viewer, role, disabled: u.row_status !== 'NORMAL' };
  };
  const allowed = (row, viewer) => {
    const cfg = config(row.uid);
    const u = member(viewer);
    return Boolean(u && !u.disabled && ['user', 'admin'].includes(u.role)
      && row.row_status === 'NORMAL' && cfg.participants.includes(viewer.userId));
  };
  const allowedInfo = (row, info, member) => Boolean(member && !member.disabled
    && ['user', 'admin'].includes(member.role) && row.row_status === 'NORMAL'
    && info.participants.some((u) => u.id === member.userId));
  const draftVisible = (row, viewer) => {
    if (viewer && !sameSide(viewer, row.creator_id)) return false;
    const cfg = config(row.uid);
    if (!viewer) return cfg.draft ? false : canView(row, viewer);
    if (row.creator_id === viewer.userId) return true;
    if (row.row_status !== 'NORMAL') return viewer.isAdmin === true && canView(row, viewer);
    const u = member(viewer);
    if (u && !u.disabled && ['user', 'admin'].includes(u.role) && cfg.participants.includes(viewer.userId)) return true;
    return !cfg.draft && canView(row, viewer);
  };
  const canViewMemo = (row, parent, viewer) => {
    if (!parent) return draftVisible(row, viewer);
    if (!draftVisible(parent, viewer)) return false;
    return parent.draft === 1 || canView(row, viewer);
  };
  function availableMedia(uid) {
    const memo = db.prepare('SELECT id FROM memo WHERE uid = ?').get(uid);
    if (!memo) return [];
    const attachments = db.prepare('SELECT uid FROM attachment WHERE memo_id = ? ORDER BY updated_ts DESC, id ASC').all(memo.id)
      .map((a) => `o${a.uid}`);
    const refs = db.prepare('SELECT id FROM nweb_post_media_ref WHERE memo_id = ? ORDER BY position').all(memo.id)
      .map((r) => `r${r.id}`);
    return [...attachments, ...refs];
  }
  function normalizeMediaOrder(uid, raw) {
    const available = availableMedia(uid);
    const row = db.prepare('SELECT memo_id FROM nweb_post_media_ref WHERE memo_id = (SELECT id FROM memo WHERE uid = ?) LIMIT 1').get(uid);
    const refs = row ? db.prepare('SELECT id, provider, item_id FROM nweb_post_media_ref WHERE memo_id = ?').all(row.memo_id) : [];
    const aliases = new Map();
    for (const key of available) aliases.set(key, key);
    for (const r of refs) { aliases.set(`o${r.item_id}`, `r${r.id}`); aliases.set(`l${r.item_id}`, `r${r.id}`); }
    const out = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const key = typeof item === 'string' ? item : item?.key;
      const canonical = aliases.get(key);
      if (canonical && !out.includes(canonical)) out.push(canonical);
    }
    for (const key of available) if (!out.includes(key)) out.push(key);
    return out;
  }
  function validateMediaOrder(uid, raw) {
    const available = availableMedia(uid);
    if (!Array.isArray(raw) || raw.length !== available.length) throw new AppError(400, 'bad_media_order', 'mediaOrder 必须完整列出这条动态的所有照片');
    const row = db.prepare('SELECT memo_id FROM nweb_post_media_ref WHERE memo_id = (SELECT id FROM memo WHERE uid = ?) LIMIT 1').get(uid);
    const refs = row ? db.prepare('SELECT id, item_id FROM nweb_post_media_ref WHERE memo_id = ?').all(row.memo_id) : [];
    const aliases = new Map(available.map((key) => [key, key]));
    for (const r of refs) {
      aliases.set(`o${r.item_id}`, `r${r.id}`);
      aliases.set(`l${r.item_id}`, `r${r.id}`);
    }
    const out = [];
    for (const item of raw) {
      const key = typeof item === 'string' ? item : item?.key;
      const canonical = aliases.get(key);
      if (!canonical || out.includes(canonical)) throw new AppError(400, 'bad_media_order', 'mediaOrder 必须完整列出这条动态的所有照片');
      out.push(canonical);
    }
    if (out.length !== available.length || available.some((key) => !out.includes(key))) {
      throw new AppError(400, 'bad_media_order', 'mediaOrder 必须完整列出这条动态的所有照片');
    }
    return out;
  }
  const getRevision = (uid, n) => {
    const r = db.prepare('SELECT * FROM nweb_post_revisions WHERE post_uid = ? AND rev = ?').get(uid, n);
    return r ? { rev: r.rev, editorId: r.editor_id, at: new Date(r.at).toISOString(), content: r.content, media: JSON.parse(r.media_json), summary: r.summary, visibility: r.visibility } : null;
  };
  function snapshot(post) {
    const refs = db.prepare('SELECT * FROM nweb_post_media_ref WHERE memo_id = ? ORDER BY position').all(post._row.id);
    return {
      attachments: post.attachments.map((a) => ({ id: a.id, addedBy: a.addedBy })),
      unavailableAttachments: post.unavailableAttachments ?? [],
      mediaOrder: mediaOrder(post.id),
      libraryMedia: refs.map((r) => ({ refId: r.id, provider: r.provider, id: r.item_id, type: r.type,
        serverId: r.server_id, bindingUserId: r.binding_user_id, addedBy: r.added_by ?? post.authorId,
        width: r.width, height: r.height, lat: r.lat, lng: r.lng, takenAt: r.taken_at })),
    };
  }
  // 编辑记录里的一张图库照片按「它现在的状态」解析（0.6.22，docs/19h）。按稳定身份 refId 找：
  // 还在动态里 → 用现在的（待定的保持待定，已换原件的就是原件）；已不在、但待定时换成过原件 → 用原件；
  // 已不在、也没换过原件的待定照片（撤回或去掉时已作废）→ null，调用方记成「已不可用」。
  function resolveRef(current, item) {
    const live = current.libraryMedia.find((m) => m.refId === item.refId);
    if (live) return live;
    if (item.provider !== 'pending') return item;
    const bound = photoPending?.boundRef(item.refId);
    if (!bound) return null;
    return { ...item, provider: 'immich', id: bound.asset_id, serverId: bound.server_id, bindingUserId: bound.binding_user_id ?? item.bindingUserId };
  }
  function delta(before, after) {
    const result = { text: before.content !== after.content, added: 0, removed: 0 };
    for (const [kind, key] of [['attachments', 'id'], ['libraryMedia', 'refId']]) {
      const oldIds = new Set(before.media[kind].map((item) => item[key]));
      const newIds = new Set(after.media[kind].map((item) => item[key]));
      result.added += [...newIds].filter((id) => !oldIds.has(id)).length;
      result.removed += [...oldIds].filter((id) => !newIds.has(id)).length;
    }
    return result;
  }
  function describe(change) {
    return [change.text && '改了文字', change.added && `加了 ${change.added} 张照片`,
      change.removed && `去掉了 ${change.removed} 张照片`].filter(Boolean).join('，');
  }
  function revisionDelta(uid, n = rev(uid)) {
    const before = getRevision(uid, n - 1);
    const after = getRevision(uid, n);
    return before && after ? delta(before, after) : { text: false, added: 0, removed: 0 };
  }
  function recordInTx(post, editorId, summary, notify = true) {
    const n = rev(post.id) + 1;
    const previous = getRevision(post.id, n - 1);
    const media = snapshot(post);
    const change = previous ? delta(previous, { content: post.content, media }) : null;
    const actualSummary = change ? describe(change) : '';
    const cfg = config(post.id);
    if (editorId !== post.authorId && !cfg.contributors.includes(editorId)) {
      if (cfg.contributors.length >= MAX_CONTRIBUTORS) throw new AppError(409, 'coedit_limit', '共同编辑人数已达上限');
      cfg.contributors.push(editorId);
    }
    const mediaOrder = cfg.mediaOrder.length ? normalizeMediaOrder(post.id, cfg.mediaOrder) : availableMedia(post.id);
    db.prepare(`INSERT INTO nweb_post_coedit (post_uid, enabled, contributors_json, participants_json, draft, media_order_json) VALUES (?, 1, ?, ?, ?, ?)
      ON CONFLICT(post_uid) DO UPDATE SET contributors_json = excluded.contributors_json`)
      .run(post.id, JSON.stringify(cfg.contributors), JSON.stringify(cfg.participants), cfg.draft ? 1 : 0, JSON.stringify(mediaOrder));
    db.prepare('INSERT INTO nweb_post_revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(post.id, n, editorId, now(), post.content, JSON.stringify(media), summary ?? (actualSummary || '更新了动态'), post._row.visibility);
    if (notify && actualSummary && post.visibility !== 'private') {
      const targets = [...new Set([post.authorId, ...cfg.participants])];
      for (const id of targets) {
        const u = users.getById(id);
        if (id === editorId || !u || u.disabled || !users.isFamily(u.id)
          || !canView(post._row, { userId: id, isAdmin: u.role === 'admin', isoIds: users.isolatedIds() })) continue;
        // 站内通知不依赖设备推送，固定窗口，重启后仍然合并。
        const latest = db.prepare(`SELECT i.id, a.id AS activity_id, a.created_ts, a.payload FROM inbox i JOIN activity a
          ON a.id = CAST(json_extract(i.message, '$.activityId') AS INTEGER)
          WHERE i.sender_id = ? AND i.receiver_id = ? AND a.type = 'MEMO_COEDIT'
          AND json_extract(a.payload, '$.memoCoedit.memoId') = ? ORDER BY a.id DESC LIMIT 1`)
          .get(editorId, id, post._row.id);
        const t = Math.floor(now() / 1000);
        if (latest && t - latest.created_ts < 600) {
          const old = JSON.parse(latest.payload).memoCoedit;
          const oldChange = old.change ?? {
            text: old.summary.includes('改了文字'),
            added: Number(old.summary.match(/加了\s*(\d+)\s*张照片/)?.[1] ?? 0),
            removed: Number(old.summary.match(/去掉了\s*(\d+)\s*张照片/)?.[1] ?? 0),
          };
          const combined = { text: oldChange.text || change.text, added: oldChange.added + change.added, removed: oldChange.removed + change.removed };
          const payload = JSON.stringify({ memoCoedit: { memoId: post._row.id, summary: describe(combined), change: combined } });
          db.prepare('UPDATE activity SET payload = ? WHERE id = ?').run(payload, latest.activity_id);
          db.prepare("UPDATE inbox SET status = 'UNREAD' WHERE id = ?").run(latest.id);
        } else {
          const payload = JSON.stringify({ memoCoedit: { memoId: post._row.id, summary: actualSummary, change } });
          const a = db.prepare(`INSERT INTO activity (creator_id, created_ts, type, level, payload) VALUES (?, ?, 'MEMO_COEDIT', 'INFO', ?)`)
            .run(editorId, t, payload);
          db.prepare(`INSERT INTO inbox (created_ts, sender_id, receiver_id, status, message) VALUES (?, ?, ?, 'UNREAD', ?)`)
            .run(t, editorId, id, JSON.stringify({ type: 'MEMO_COEDIT', activityId: Number(a.lastInsertRowid) }));
        }
      }
    }
    return n;
  }
  function checkBase(uid, baseRev, content, currentContent, required = false, readerId = null) {
    if (baseRev === undefined && !required) return;
    if (!Number.isSafeInteger(baseRev) || baseRev < 1 || baseRev > Math.max(1, rev(uid))) {
      throw new AppError(400, 'bad_base_rev', 'baseRev 要是已有的版本号');
    }
    const base = getRevision(uid, baseRev);
    const author = db.prepare('SELECT creator_id FROM memo WHERE uid = ?').get(uid)?.creator_id;
    const privateBaseForOther = base?.visibility === 'PRIVATE' && readerId !== null && readerId !== author;
    if (base?.visibility === 'PRIVATE' && readerId !== null) {
      if (author !== readerId && !config(uid).participants.includes(readerId)) throw new AppError(400, 'bad_base_rev', '不能使用这个版本作为修改基准');
    }
    if (content !== undefined && base && base.content !== currentContent && content !== currentContent) {
      const detail = privateBaseForOther
        ? { baseRev, currentRev: rev(uid) }
        : { baseRev, currentRev: rev(uid), baseContent: base.content, currentContent, submittedContent: content };
      throw new AppError(409, 'post_conflict', '家人刚改过文字', undefined,
        detail);
    }
  }
  function info(uid) {
    const cfg = config(uid);
    const last = db.prepare(`
      SELECT editor_id, at FROM nweb_post_revisions
      WHERE post_uid = ? AND editor_id != (SELECT creator_id FROM memo WHERE uid = ?)
      ORDER BY rev DESC LIMIT 1
    `).get(uid, uid);
    const contributors = cfg.contributors.map((id) => users.getById(id)).filter(Boolean)
      .map((u) => ({ id: u.id, displayName: u.displayName, avatarUrl: u.avatarUrl }));
    const participants = cfg.participants.map((id) => users.getById(id)).filter(Boolean)
      .map((u) => ({ id: u.id, displayName: u.displayName, avatarUrl: u.avatarUrl }));
    return { rev: rev(uid) || 1, contributors, participants, draft: cfg.draft, mediaOrder: cfg.mediaOrder,
      lastEditor: last ? { id: last.editor_id, at: new Date(last.at).toISOString() } : null };
  }
  function infoMany(uids) {
    if (!uids.length) return new Map();
    const marks = uids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT m.uid, c.contributors_json, c.participants_json, c.draft, c.media_order_json,
      (SELECT max(rev) FROM nweb_post_revisions WHERE post_uid = m.uid) AS rev, r.editor_id, r.at
      FROM memo m LEFT JOIN nweb_post_coedit c ON c.post_uid = m.uid
      LEFT JOIN nweb_post_revisions r ON r.post_uid = m.uid AND r.rev =
        (SELECT max(v.rev) FROM nweb_post_revisions v WHERE v.post_uid = m.uid AND v.editor_id != m.creator_id)
      WHERE m.uid IN (${marks})`).all(...uids);
    const configs = new Map(rows.map((r) => [r.uid, r]));
    const ids = [...new Set([...configs.values()].flatMap((r) => [
      ...JSON.parse(r.contributors_json ?? '[]'),
      ...(r.participants_json === null || r.participants_json === undefined ? [] : JSON.parse(r.participants_json)),
    ]))]
      .filter((id) => Number.isInteger(id));
    const people = users.getMany(ids);
    return new Map(uids.map((uid) => {
      const cfg = configs.get(uid);
      const editor = cfg?.editor_id ? cfg : null;
      const contributors = JSON.parse(cfg?.contributors_json ?? '[]');
      const participantIds = JSON.parse(cfg?.participants_json ?? '[]');
      return [uid, { rev: cfg?.rev ?? 1,
        contributors: contributors.map((id) => people.get(id)).filter(Boolean)
          .map((u) => ({ id: u.id, displayName: u.displayName, avatarUrl: u.avatarUrl })),
        participants: participantIds.map((id) => people.get(id)).filter(Boolean)
          .map((u) => ({ id: u.id, displayName: u.displayName, avatarUrl: u.avatarUrl })),
        draft: cfg?.draft === 1,
        mediaOrder: JSON.parse(cfg?.media_order_json ?? '[]'),
        lastEditor: editor ? { id: editor.editor_id, at: new Date(editor.at).toISOString() } : null }];
    }));
  }
  function assertUndo(uid, target, prior) {
    const conflict = () => new AppError(409, 'post_conflict', '这次修改后来又被编辑过，请手动修改');
    if (target.content !== prior.content && db.prepare(`SELECT 1 FROM nweb_post_revisions
      WHERE post_uid = ? AND rev > ? AND content != ? LIMIT 1`).get(uid, target.rev, target.content)) throw conflict();
    for (const kind of ['attachments', 'libraryMedia']) {
      const key = kind === 'attachments' ? 'id' : 'refId';
      const path = `$.${kind}`;
      const before = new Set(prior.media[kind].map((m) => m[key]));
      const after = new Set(target.media[kind].map((m) => m[key]));
      for (const id of new Set([...before, ...after])) {
        if (before.has(id) === after.has(id)) continue;
        const changed = db.prepare(`SELECT 1 FROM nweb_post_revisions r WHERE post_uid = ? AND rev > ?
          AND (EXISTS (SELECT 1 FROM json_each(r.media_json, ?) j WHERE json_extract(j.value, ?) = ?)) != ? LIMIT 1`)
          .get(uid, target.rev, path, `$.${key}`, id, after.has(id) ? 1 : 0);
        if (changed) throw conflict();
      }
    }
  }
  function page(uid, { before = Number.MAX_SAFE_INTEGER, limit = REVISION_PAGE_SIZE, author = true } = {}) {
    const rows = db.prepare(`
      SELECT rev FROM nweb_post_revisions
      WHERE post_uid = ? AND rev < ? AND (? = 1 OR visibility IN ('PROTECTED', 'PUBLIC'))
      ORDER BY rev DESC LIMIT ?
    `).all(uid, before, author ? 1 : 0, limit + 1);
    return { items: rows.slice(0, limit).map((r) => getRevision(uid, r.rev)), nextCursor: rows.length > limit ? rows[limit - 1].rev : null };
  }
  function setParticipantsInTx(uid, ids) {
    db.prepare(`INSERT INTO nweb_post_coedit(post_uid, participants_json) VALUES (?, ?)
      ON CONFLICT(post_uid) DO UPDATE SET participants_json = excluded.participants_json`)
      .run(uid, JSON.stringify(ids));
  }
  function setMediaOrderInTx(uid, order) {
    db.prepare(`INSERT INTO nweb_post_coedit(post_uid, media_order_json) VALUES (?, ?)
      ON CONFLICT(post_uid) DO UPDATE SET media_order_json = excluded.media_order_json`)
      .run(uid, JSON.stringify(normalizeMediaOrder(uid, order)));
  }
  function mediaOrder(uid) {
    return config(uid).mediaOrder.length ? normalizeMediaOrder(uid, config(uid).mediaOrder) : availableMedia(uid);
  }
  function setParticipants(uid, ids) {
    const update = () => setParticipantsInTx(uid, ids);
    return db.isTransaction ? update() : writeTx(db, update);
  }
  function setDraftInTx(uid, draft) {
    db.prepare(`INSERT INTO nweb_post_coedit(post_uid, draft) VALUES (?, ?)
      ON CONFLICT(post_uid) DO UPDATE SET draft = excluded.draft`)
      .run(uid, draft ? 1 : 0);
  }
  function setUnavailableInTx(uid, items) {
    db.prepare(`INSERT INTO nweb_post_coedit(post_uid, unavailable_attachments_json) VALUES (?, ?)
      ON CONFLICT(post_uid) DO UPDATE SET unavailable_attachments_json = excluded.unavailable_attachments_json`).run(uid, items.length ? JSON.stringify(items) : null);
  }
  function deleteInTx(uids) {
    for (const uid of uids) {
      db.prepare('DELETE FROM nweb_post_revisions WHERE post_uid = ?').run(uid);
      db.prepare('DELETE FROM nweb_post_coedit WHERE post_uid = ?').run(uid);
    }
  }
  // 「默认全员参与的作者」（实例设置 nweb.autoParticipantsAuthor，填用户名；空 = 不启用）：
  // 这个人发布的动态，自动把所有正常状态的家庭成员（普通成员和管理员，不含访客、停用）加进参与者名单。
  const autoAuthorId = () => {
    const name = String(autoAuthor() ?? '').trim();
    if (!name) return null;
    const rows = db.prepare(`SELECT id FROM user WHERE lower(username) = lower(?) AND row_status = 'NORMAL' LIMIT 2`).all(name);
    return rows.length === 1 ? rows[0].id : null;
  };
  // 与 users.isFamily 同一判断（正常状态的成员/管理员，不含访客、停用、隔离账号）。
  const familyIds = () => db.prepare(`SELECT id FROM user WHERE role IN ('USER','ADMIN','HOST') AND row_status = 'NORMAL'
    AND id NOT IN (SELECT user_id FROM nweb_isolated_user) ORDER BY id`).all().map((r) => r.id);
  // 「仅自己可见」（private）的动态不自动加人：参与者能看到它，等于把私密动态放给了全家。
  const editorSetting = (userId, key) => {
    const row = db.prepare('SELECT value FROM nweb_user_setting WHERE user_id = ? AND key = ?').get(userId, key);
    return row ? JSON.parse(row.value) : null;
  };
  function autoParticipantsFor(creatorId, visibility) {
    if (visibility === 'private') return [];
    const mode = editorSetting(creatorId, 'post_editors') ?? (autoAuthorId() === creatorId ? 'family' : 'me');
    if (mode !== 'family' && mode !== 'custom') return [];
    const chosen = mode === 'custom' ? new Set(editorSetting(creatorId, 'post_editors_custom') ?? []) : null;
    return familyIds().filter((id) => id !== creatorId && (!chosen || chosen.has(id)));
  }
  // 只加不删：把 ids（默认全体家庭成员）补进配置作者所有已发布动态（非草稿、非评论）的名单里。
  // 返回有变化的动态条数。必须在事务里调用（或由 syncAuto 开事务）。dryRun 只数不写，dry 返回会改的动态 uid 列表。
  function syncAutoInTx(ids = null, { dry = false } = {}) {
    const author = autoAuthorId();
    if (author === null) return dry ? [] : 0;
    const want = (ids ?? familyIds()).filter((id) => id !== author);
    if (!want.length) return dry ? [] : 0;
    const rows = db.prepare(`SELECT m.uid, c.participants_json FROM memo m LEFT JOIN nweb_post_coedit c ON c.post_uid = m.uid
      WHERE m.creator_id = ? AND coalesce(c.draft, 0) = 0 AND m.visibility != 'PRIVATE'
        AND NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT')`).all(author);
    let changed = 0;
    const touched = [];
    for (const row of rows) {
      const cur = JSON.parse(row.participants_json ?? '[]');
      const missing = want.filter((id) => !cur.includes(id));
      if (!missing.length) continue;
      touched.push(row.uid);
      if (!dry) setParticipantsInTx(row.uid, [...cur, ...missing]);
      changed += 1;
    }
    return dry ? touched : changed;
  }
  const syncAuto = (ids = null, opts) => (db.isTransaction ? syncAutoInTx(ids, opts) : writeTx(db, () => syncAutoInTx(ids, opts)));
  // 一个人刚成为（或恢复成）家庭成员时调用：只对他一个人补。调用方只在「之前不是家人、现在是」时调。
  function joinedFamily(userId) {
    const author = autoAuthorId();
    if (author === null || editorSetting(author, 'post_editors') !== null || !users.isFamily(userId)) return 0;
    return syncAuto([userId]);
  }
  return { rev, config, member, allowed, allowedInfo, draftVisible, canViewMemo, getRevision, snapshot, resolveRef, recordInTx, revisionDelta, describe, checkBase, info, infoMany, assertUndo, page, setParticipantsInTx, setParticipants, setMediaOrderInTx, validateMediaOrder, mediaOrder, setDraftInTx, setUnavailableInTx, deleteInTx, autoAuthorId, autoParticipantsFor, syncAutoInTx, syncAuto, joinedFamily };
}
