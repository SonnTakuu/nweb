// T-055 的家人两两照片共享档位。
//
// 这层只处理 NWeb 用户之间的关系。Immich 的 owner id 是另一套 UUID，
// 由 media/immich-service.mjs 先通过 nweb_immich_binding 映射成 NWeb user.id。
// 没有显式档位也一律按 posts 处理。陌生、停用或无法映射到 NWeb 账户的主人不放行。
import { writeTx } from '../db.mjs';
import { AppError } from '../errors.mjs';

const MEMBER_SQL = "role IN ('USER','ADMIN','HOST') AND row_status = 'NORMAL' AND id NOT IN (SELECT user_id FROM nweb_isolated_user)";
const LEVELS = Object.freeze(['posts', 'library']);

const bad = (message) => { throw new AppError(400, 'bad_request', message); };
const missing = () => { throw new AppError(404, 'family_member_not_found', '没有这个启用中的家人'); };

export const FAMILY_SHARE_LEVELS = LEVELS;

export function createFamilySharing({ db, now = () => Date.now() }) {
  const relationCache = new Map();
  const faceCache = new Map();

  const pair = (a, b) => a < b ? [a, b] : [b, a];
  const validUserId = (value) => Number.isSafeInteger(value) && value > 0;
  const member = (id) => validUserId(id) && db.prepare(`SELECT id, nickname, username FROM user WHERE id = ? AND ${MEMBER_SQL}`).get(id);
  const activeMembers = (excludeId) => db.prepare(`SELECT id, nickname, username FROM user WHERE ${MEMBER_SQL} AND id != ? ORDER BY id`).all(excludeId);

  const graphVersion = db.prepare('SELECT total_changes() AS writes, data_version FROM pragma_data_version');
  let previousVersion = '';
  function checkGraphVersion() {
    // 同一连接和其他连接的写入分别计数。停用中转成员或撤销关系后，旧路径不能继续授权。
    const {writes, data_version} = graphVersion.get();
    const version = writes + '/' + data_version;
    if (version !== previousVersion) {
      invalidate();
      previousVersion = version;
    }
  }

  function relationMap(userId) {
    checkGraphVersion();
    if (relationCache.has(userId)) return relationCache.get(userId);
    const nodes = db.prepare(`SELECT id,user_id,birth_date FROM nweb_person
      WHERE deleted_at IS NULL AND scope='family' AND
      (user_id IS NULL OR user_id IN (SELECT id FROM user WHERE ${MEMBER_SQL}))`).all();
    const byId = new Map(nodes.map(node => [node.id, node]));
    const start = nodes.find(node => node.user_id === userId);
    const dates = new Map();
    relationCache.set(userId, dates);
    if (!start) return dates;
    const links = new Map(nodes.map(node => [node.id, []]));
    const direct = new Map();
    for (const edge of db.prepare('SELECT kind,from_id,to_id,date FROM nweb_person_edge WHERE deleted_at IS NULL').all()) {
      if (!byId.has(edge.from_id) || !byId.has(edge.to_id)) continue;
      const date = edge.kind === 'parent' ? byId.get(edge.to_id).birth_date : edge.date;
      if (start.id === edge.from_id) direct.set(edge.to_id, date);
      if (start.id === edge.to_id) direct.set(edge.from_id, date);
      if (!date) continue;
      links.get(edge.from_id).push({id:edge.to_id, date});
      links.get(edge.to_id).push({id:edge.from_id, date});
    }
    // 每条路的日期是沿途最晚的日期。先处理最早可达的节点，避免枚举图中所有路径。
    const earliest = new Map([[start.id, '']]);
    const pending = new Set([start.id]);
    while (pending.size) {
      let next;
      for (const id of pending) {
        if (next === undefined || earliest.get(id) < earliest.get(next)) next = id;
      }
      pending.delete(next);
      const from = earliest.get(next);
      for (const edge of links.get(next)) {
        const date = from > edge.date ? from : edge.date;
        if (earliest.has(edge.id) && earliest.get(edge.id) <= date) continue;
        earliest.set(edge.id, date);
        pending.add(edge.id);
      }
    }
    for (const node of nodes) {
      if (node.user_id === null || node.id === start.id) continue;
      const date = direct.has(node.id) ? direct.get(node.id) : earliest.get(node.id);
      if (date) dates.set(node.user_id, date);
    }
    return dates;
  }

  function configuredRow(a, b) {
    if (!validUserId(a) || !validUserId(b) || a === b) return null;
    const [userA, userB] = pair(a, b);
    return db.prepare('SELECT user_a, user_b, level, updated_at, updated_by FROM nweb_family_share WHERE user_a = ? AND user_b = ?')
      .get(userA, userB) ?? null;
  }

  // UI 看到的默认值：即使还没写过一行，也明确显示 posts。
  function levelFor(userId, otherId) {
    return configuredRow(userId, otherId)?.level ?? 'posts';
  }

  function list(userId) {
    if (!member(userId)) return [];
    return activeMembers(userId).map((row) => ({
      userId: row.id,
      displayName: row.nickname || row.username,
      level: levelFor(userId, row.id),
    }));
  }

  function setLevel(userId, otherId, level) {
    if (!member(userId) || !member(otherId) || userId === otherId) missing();
    if (!LEVELS.includes(level)) bad('请选择「只共享动态」或「共享照片库」。');
    const [userA, userB] = pair(userId, otherId);
    const at = Math.floor(now() / 1000);
    writeTx(db, () => db.prepare(`INSERT INTO nweb_family_share (user_a, user_b, level, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_a, user_b) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(userA, userB, level, at, userId));
    relationCache.clear();
    const target = member(otherId);
    return { userId: otherId, displayName: target.nickname || target.username, level };
  }

  const activeIdsQuery = db.prepare(`SELECT id FROM user WHERE ${MEMBER_SQL} ORDER BY id`);
  const activeIds = () => activeIdsQuery.all().map(row => row.id);

  function graphFaceIds(serverId, immichUserId) {
    checkGraphVersion();
    const key = serverId + '/' + immichUserId;
    if (faceCache.has(key)) return faceCache.get(key);
    const ids = db.prepare(`SELECT f.immich_person_id FROM nweb_person_face f
      JOIN nweb_person p ON p.id=f.person_id AND p.deleted_at IS NULL AND p.scope='family'
      WHERE f.server_id=? AND f.immich_user_id=? AND f.deleted_at IS NULL AND
        (p.user_id IS NULL OR p.user_id IN (SELECT id FROM user WHERE ${MEMBER_SQL}))`)
      .all(serverId, immichUserId).map(row => row.immich_person_id);
    faceCache.set(key, ids);
    return ids;
  }

  // Sora 元数据扫描用：把某个 Immich 账户自己的人物 id 映射到家庭图里的
  // NWeb 账户。这里保留未绑定 Immich 的家庭成员；绑定关系不是参与者资格。
  function graphMembers(serverId, immichUserId) {
    checkGraphVersion();
    if (typeof serverId !== 'string' || !serverId || typeof immichUserId !== 'string' || !immichUserId) return [];
    return db.prepare(`SELECT f.immich_person_id AS person_id, p.user_id
      FROM nweb_person_face f
      JOIN nweb_person p ON p.id=f.person_id AND p.deleted_at IS NULL AND p.scope='family'
      JOIN user u ON u.id=p.user_id AND ${MEMBER_SQL.replace(/ id NOT IN/, ' u.id NOT IN')}
      WHERE f.server_id=? AND f.immich_user_id=? AND f.deleted_at IS NULL
      ORDER BY f.immich_person_id, p.user_id`).all(serverId, immichUserId)
      .map((row) => ({ personId: row.person_id, userId: row.user_id }));
  }

  // ownerId 是 NWeb user.id。未指定档位也就是 posts；只有 library 且有有效关系路径时放行。
  // graphFace=true 是图谱人脸的独立例外，由媒体层在拿到条目 people 后传入。
  function access(userId, ownerId, takenAt, { graphFace = false } = {}) {
    if (userId === ownerId) return { allowed: true, level: 'self', fromDate: null };
    if (!member(userId) || !member(ownerId)) return { allowed: false, level: null, fromDate: null };
    if (graphFace) return { allowed: true, level: 'graph-face', fromDate: null };
    const configured = configuredRow(userId, ownerId);
    const level = configured?.level ?? 'posts';
    if (level !== 'library') return { allowed: false, level, fromDate: null };
    const fromDate = relationMap(userId).get(ownerId);
    const day = typeof takenAt === 'string' ? takenAt.slice(0, 10) : '';
    return { allowed: Boolean(fromDate && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= fromDate), level, fromDate };
  }

  function invalidate() { relationCache.clear(); faceCache.clear(); }

  return { list, setLevel, graphFaceIds, graphMembers, activeIds, access, invalidate, member };
}
