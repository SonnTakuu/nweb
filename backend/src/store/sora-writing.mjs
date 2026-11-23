import { writeTx } from '../db.mjs';

const MAX_REPHRASES = 3;
// HTTP 调用最长 20 秒。进程退出后，过期的占用允许下一次手动改写，但仍计入额度。
const LEASE_MS = 30_000;

export function createSoraWriting(db, { now = Date.now, memos, coedit, soraPreference }) {
  const group = db.prepare('SELECT * FROM nweb_sora_write_group WHERE group_id=?');
  const bind = db.prepare(`INSERT INTO nweb_sora_write_group (group_id,draft_post_id,facts_json,expected_revision)
    VALUES (?,?,?,?) ON CONFLICT(group_id) DO NOTHING`);
  const localDay = db.prepare("SELECT date(? / 1000, 'unixepoch', 'localtime') AS day");
  const rewrites = db.prepare('SELECT count(*) AS n FROM nweb_sora_write_call WHERE group_id=? AND day=? AND rephrase=1');
  const active = db.prepare(`SELECT 1 FROM nweb_candidate c JOIN nweb_post_coedit d ON d.post_uid=c.draft_post_id
    JOIN memo m ON m.uid=d.post_uid JOIN user u ON u.id=c.user_id
    WHERE c.group_id=? AND c.state='active' AND c.expires_at>? AND (? IS NULL OR c.user_id=?)
      AND d.draft=1 AND m.visibility='PRIVATE' AND m.row_status='NORMAL'
      AND u.row_status='NORMAL' AND u.role IN ('ADMIN','HOST','USER')
      AND EXISTS (SELECT 1 FROM json_each(d.participants_json) p WHERE p.value=c.user_id) LIMIT 1`);
  function bindInTx({ groupId, draftPostId, facts, revision = 1 }) {
    if (facts?.kind) bind.run(groupId, draftPostId, JSON.stringify(facts), revision);
  }

  function readCardStatus(groupId) {
    const row = group.get(groupId);
    if (!row || coedit.rev(row.draft_post_id) !== row.expected_revision) return null;
    const { day } = localDay.get(now());
    return { summary: row.summary, rephrasesRemaining: Math.max(0, MAX_REPHRASES - rewrites.get(groupId, day).n) };
  }

  function reserve({ groupId, draftPostId, userId, dailyLimit }) {
    if (!groupId || !draftPostId) return { allowed: false, reason: 'group_not_found' };
    return writeTx(db, () => {
      const timestamp = now();
      const row = group.get(groupId);
      if (row?.draft_post_id !== draftPostId || !active.get(groupId, timestamp, userId, userId)) {
        return { allowed: false, reason: 'group_not_found' };
      }
      if (coedit.rev(draftPostId) !== row.expected_revision) return { allowed: false, reason: 'edited_draft' };
      const { day } = localDay.get(timestamp);
      const manual = userId !== null;
      const last = db.prepare('SELECT * FROM nweb_sora_write_call WHERE group_id=? ORDER BY id DESC LIMIT 1').get(groupId);
      if (!manual && last) return { allowed: false, reason: 'already_written' };
      if (last && !last.finished && last.started_at + LEASE_MS > timestamp) return { allowed: false, reason: 'busy' };
      if (manual && rewrites.get(groupId, day).n >= MAX_REPHRASES) return { allowed: false, reason: 'rephrase_limit' };
      const limit = dailyLimit || db.prepare("SELECT 2 * count(*) AS n FROM user WHERE row_status='NORMAL' AND role IN ('HOST','ADMIN','USER')").get().n;
      if (db.prepare('SELECT count(*) AS n FROM nweb_sora_write_call WHERE day=?').get(day).n >= limit) {
        return { allowed: false, reason: 'quota_exceeded' };
      }
      if (last && !last.finished) db.prepare('UPDATE nweb_sora_write_call SET finished=1 WHERE id=?').run(last.id);
      const receipt = db.prepare('INSERT INTO nweb_sora_write_call(group_id,rephrase,day,started_at) VALUES(?,?,?,?)')
        .run(groupId, Number(manual), day, timestamp);
      return { allowed: true, reservationId: Number(receipt.lastInsertRowid), facts: JSON.parse(row.facts_json) };
    });
  }

  function finish({ reservationId, userId, candidateId, output, discard = false }) {
    return writeTx(db, () => {
      const call = db.prepare('UPDATE nweb_sora_write_call SET finished=1 WHERE id=? AND finished=0 RETURNING group_id').get(reservationId);
      if (!call) return { reason: 'busy' };
      const row = group.get(call.group_id);
      if (discard || !row || !active.get(call.group_id, now(), userId, userId)) return { reason: 'group_not_found' };
      const uid = row.draft_post_id;
      if (coedit.rev(uid) !== row.expected_revision) return { reason: 'edited_draft' };
      const content = output ? '# ' + output.title + '\n\n' + output.draft : coedit.getRevision(uid, 1).content;
      memos.updateTextInTx(uid, content, { summary: 'Sora 写作' });
      db.prepare('UPDATE nweb_sora_write_group SET summary=?,expected_revision=? WHERE group_id=?')
        .run(output?.summary ?? null, coedit.rev(uid), call.group_id);
      if (userId !== null) {
        soraPreference.recordInTx(userId, { action: 'rephrase', kind: JSON.parse(row.facts_json).kind, candidateId });
      }
      return { outcome: output ? 'written' : 'fallback' };
    });
  }

  return { bindInTx, has: id => Boolean(group.get(id)), readCardStatus, reserve, finish };
}
