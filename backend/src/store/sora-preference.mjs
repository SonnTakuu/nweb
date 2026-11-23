import { writeTx } from '../db.mjs';

const ACTIONS = new Set(['published', 'dismissed', 'rephrase']);
const KINDS = new Set(['trip', 'meal', 'outing', 'diary', 'mood', 'health', 'unknown']);

function positiveUserId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('userId must be a positive integer');
  return value;
}

function actionOf(value) {
  if (!ACTIONS.has(value)) throw new TypeError('unsupported preference action');
  return value;
}

function kindOf(value) {
  if (value === null || value === undefined || value === '') return 'unknown';
  const kind = String(value);
  return KINDS.has(kind) ? kind : 'unknown';
}

function emptyBucket() {
  return { published: 0, dismissed: 0, rephrase: 0, total: 0 };
}

export function createSoraPreference(db, { now = Date.now } = {}) {
  const insert = db.prepare(`INSERT INTO nweb_sora_preference_event
    (user_id, action, kind, candidate_id, created_at) VALUES (?, ?, ?, ?, ?)`);

  function normalized(userId, { action, kind, candidateId = null } = {}) {
    const id = positiveUserId(userId);
    const normalizedAction = actionOf(action);
    const normalizedKind = kindOf(kind);
    const normalizedCandidateId = candidateId === null || candidateId === undefined ? null : String(candidateId).slice(0, 200);
    const timestamp = Number(now());
    if (!Number.isFinite(timestamp)) throw new TypeError('now must be finite');
    return { id, normalizedAction, normalizedKind, normalizedCandidateId, timestamp: Math.floor(timestamp) };
  }

  function recordInTx(userId, options = {}) {
    const { id, normalizedAction, normalizedKind, normalizedCandidateId, timestamp } = normalized(userId, options);
    const result = insert.run(id, normalizedAction, normalizedKind, normalizedCandidateId, timestamp);
    return Number(result.lastInsertRowid);
  }

  function record(userId, options = {}) {
    return writeTx(db, () => {
      return recordInTx(userId, options);
    });
  }

  // The publishing PATCH is authoritative even if the client never sends its follow-up card receipt.
  function publishedInTx(postId, actor) {
    const card = db.prepare('SELECT candidate_id, kind FROM nweb_candidate WHERE draft_post_id=? AND user_id=? LIMIT 1').get(postId, actor);
    if (card) recordInTx(actor, { action: 'published', kind: card.kind, candidateId: card.candidate_id });
  }

  function summary(userId) {
    const id = positiveUserId(userId);
    const rows = db.prepare(`SELECT kind, action, count(*) AS count
      FROM nweb_sora_preference_event WHERE user_id=? GROUP BY kind, action`).all(id);
    const byKind = {};
    const totals = emptyBucket();
    for (const row of rows) {
      const kind = KINDS.has(row.kind) ? row.kind : 'unknown';
      const bucket = byKind[kind] ??= emptyBucket();
      const action = ACTIONS.has(row.action) ? row.action : null;
      if (!action) continue;
      bucket[action] += row.count;
      bucket.total += row.count;
      totals[action] += row.count;
      totals.total += row.count;
    }
    const preferredKinds = Object.entries(byKind)
      .filter(([, bucket]) => bucket.total > 0)
      .map(([kind, bucket]) => ({
        kind,
        // A published action is positive, a dismissal is negative, and a
        // rephrase is a weaker positive signal that still means the member
        // kept working with the card.
        score: bucket.published * 2 + bucket.rephrase - bucket.dismissed,
        ...bucket,
      }))
      .sort((a, b) => b.score - a.score || b.total - a.total || a.kind.localeCompare(b.kind));
    return { ...totals, byKind, preferredKinds };
  }

  return { record, recordInTx, publishedInTx, summary };
}


