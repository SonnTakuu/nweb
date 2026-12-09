// SQLite 小工具（node:sqlite）。三个 App 的服务端共用。
// writeTx：短写事务（BEGIN IMMEDIATE）。已经在事务里时直接执行（嵌套调用安全；Sora 原来的做法，NWEB 原来嵌套会报错，所以对 NWEB 是放宽）。
export function writeTx(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
export const columnsOf = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
