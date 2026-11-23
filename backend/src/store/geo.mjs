// 定位功能的两张 nweb_ 表（迁移 v31，06-定位.md §4.2、§3.3）：
//   nweb_geo_cache  上游结果缓存。键是「提供方|种类|语言|网格坐标|半径|规范化的查询词」的 SHA-256（库里不存明文的坐标和搜索词；
//                   值里有地点名和地点坐标）。到期时间按种类（附近 7 天、搜索 1 天、反查 30 天）。最多 5,000 行，超了删最旧的。
//   nweb_geo_usage  Geoapify 每日用量（UTC 日期 → 单位为 1/4 点的整数），跨重启有效。

import { writeTx } from '../db.mjs';

export const GEO_CACHE_MAX_ROWS = 5000;
export const GEO_USAGE_KEEP_DAYS = 60;

export function createGeoStore(db) {
  function cacheGet(keyHash, nowSec) {
    const row = db.prepare('SELECT value_json, expires_at FROM nweb_geo_cache WHERE key_hash = ?').get(keyHash);
    if (!row || row.expires_at <= nowSec) return null;
    try { return JSON.parse(row.value_json); } catch { return null; }
  }

  function cachePut(keyHash, kind, value, nowSec, ttlSec, maxRows = GEO_CACHE_MAX_ROWS) {
    writeTx(db, () => {
      db.prepare('DELETE FROM nweb_geo_cache WHERE expires_at <= ?').run(nowSec);
      db.prepare(`INSERT INTO nweb_geo_cache (key_hash, kind, value_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT (key_hash) DO UPDATE SET kind = excluded.kind, value_json = excluded.value_json,
                    created_at = excluded.created_at, expires_at = excluded.expires_at`)
        .run(keyHash, kind, JSON.stringify(value), nowSec, nowSec + ttlSec);
      const n = db.prepare('SELECT count(*) AS n FROM nweb_geo_cache').get().n;
      if (n > maxRows) {
        db.prepare(`DELETE FROM nweb_geo_cache WHERE key_hash IN
                      (SELECT key_hash FROM nweb_geo_cache ORDER BY created_at ASC, key_hash ASC LIMIT ?)`).run(n - maxRows);
      }
    });
  }

  const cacheClear = () => writeTx(db, () => db.prepare('DELETE FROM nweb_geo_cache').run());
  const cacheCount = () => db.prepare('SELECT count(*) AS n FROM nweb_geo_cache').get().n;

  const usageGet = (day, provider) => db.prepare('SELECT units FROM nweb_geo_usage WHERE day = ? AND provider = ?').get(day, provider)?.units ?? 0;

  // 先记账再请求：当天已用 + units 超过 capUnits 就不记、返回 { ok: false }。一个写事务里读和写，两个请求同时来也不会一起越过上限。
  function usageReserve(day, provider, units, capUnits) {
    return writeTx(db, () => {
      const used = db.prepare('SELECT units FROM nweb_geo_usage WHERE day = ? AND provider = ?').get(day, provider)?.units ?? 0;
      if (used + units > capUnits) return { ok: false, used };
      db.prepare(`INSERT INTO nweb_geo_usage (day, provider, units) VALUES (?, ?, ?)
                  ON CONFLICT (day, provider) DO UPDATE SET units = units + excluded.units`).run(day, provider, units);
      // 只留最近 60 天（字符串日期 YYYY-MM-DD 可以直接比较）。
      const oldest = new Date(Date.parse(`${day}T00:00:00Z`) - GEO_USAGE_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      db.prepare('DELETE FROM nweb_geo_usage WHERE day < ?').run(oldest);
      return { ok: true, used: used + units };
    });
  }

  return { cacheGet, cachePut, cacheClear, cacheCount, usageGet, usageReserve };
}
