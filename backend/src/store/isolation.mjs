// 隔离账号 id 集合的进程内缓存：每个请求都要用，表很小但不想每次多一条 SQL。
// 本进程里改标记（users.setIsolated）立即失效；别的进程（命令行工具）改的，最多 3 秒后读到——命令行改标记时本来就会让该账号的会话失效。
const TTL_MS = 3000;
const caches = new WeakMap();

export function isolatedIds(db) {
  const hit = caches.get(db);
  const t = Date.now();
  if (hit && t - hit.at < TTL_MS) return hit.ids;
  const ids = new Set(db.prepare('SELECT user_id FROM nweb_isolated_user').all().map((r) => r.user_id));
  caches.set(db, { ids, at: t });
  return ids;
}

export const invalidateIsolated = (db) => caches.delete(db);
