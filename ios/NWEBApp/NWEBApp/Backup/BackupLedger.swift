import Foundation
import SQLite3

/// 照片备份的账本（本机 SQLite）。每个「本机资源」一行：照片、视频、实况照片的两半各算一个资源。
/// 设计见 nweb-backend/docs/13-Immich接入-架构与接口约定.md §5.4。只在 BackupEngine 的串行队列里使用。
///
/// state：new（刚发现）→ hashed（算过哈希、服务器说没有或还没问）→ queued（导出了、排进后台传输）→ done / skipped（服务器早有）/ failed
final class BackupLedger {
    private var db: OpaquePointer?
    let url: URL
    /// A row has just become `failed` (called on the writer's queue). BackupEngine turns bursts of these into one notice.
    var onFailed: (() -> Void)?

    struct Item {
        var localId: String
        var resource: String          // photo | video | live-photo | live-video
        var kind: String              // image | video
        var name: String
        var created: Double           // 秒（1970 起）
        var modified: Double
        var size: Int64
        var sha1: String?
        var state: String
        var assetId: String?
        var live: String?
        var driver: String?           // fg | bg | ext（哪个驱动在传）
        var attempts: Int
        var lastError: String?
        var taskId: Int?
        var tempPath: String?
        var cellular: Bool            // 这一项允许走蜂窝
        var prio: Int = 0             // 照片智能（I7）：2 = 发动态、1 = 甄选后保留、0 = 普通；排队时大的先传
        var key: String { localId + "|" + resource }
    }

    init(directory: URL) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var u = directory
        var rv = URLResourceValues(); rv.isExcludedFromBackup = true
        try? u.setResourceValues(rv)
        url = directory.appendingPathComponent("ledger.sqlite")
        if sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            NSLog("[NWEB backup] ledger open failed")
        }
        exec("PRAGMA journal_mode=WAL")
        exec("""
        CREATE TABLE IF NOT EXISTS items(
          local_id TEXT NOT NULL, resource TEXT NOT NULL, kind TEXT, name TEXT, created REAL, modified REAL, size INTEGER,
          sha1 TEXT, state TEXT NOT NULL, asset_id TEXT, live TEXT, driver TEXT, attempts INTEGER DEFAULT 0, last_error TEXT,
          task_id INTEGER, temp_path TEXT, cellular INTEGER DEFAULT 0, updated REAL, PRIMARY KEY(local_id, resource))
        """)
        exec("CREATE INDEX IF NOT EXISTS items_state ON items(state, created DESC)")
        exec("CREATE INDEX IF NOT EXISTS items_task ON items(task_id)")
        exec("CREATE INDEX IF NOT EXISTS items_asset ON items(asset_id)")
        exec("CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)")
        exec("ALTER TABLE items ADD COLUMN prio INTEGER DEFAULT 0")          // 照片智能（I7）：已有这一列时失败，无害
        // 跟随手机相册（docs/34 §7）：协议 2 下这个资源在哪个 epoch / 修订下被服务器核实过（上传成功或 verified skip），"e<epoch>r<rev>"；
        // 只有全部必需资源都有当前 epoch+修订的回执，主 App 才向服务器 complete 整张。已有这一列时失败，无害
        exec("ALTER TABLE items ADD COLUMN receipt TEXT")
    }

    /// The timeline can read its own WAL snapshot while the backup queue hashes or uploads.
    init?(reading url: URL) {
        self.url = url
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            return nil
        }
    }

    deinit { sqlite3_close(db) }

    // MARK: 低层

    @discardableResult
    func exec(_ sql: String, _ args: [Any?] = []) -> Bool {
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { return false }
        defer { sqlite3_finalize(st) }
        bind(st, args)
        let rc = sqlite3_step(st)
        return rc == SQLITE_DONE || rc == SQLITE_ROW
    }

    func rows(_ sql: String, _ args: [Any?] = []) -> [[String: Any]] {
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(st) }
        bind(st, args)
        var out: [[String: Any]] = []
        while sqlite3_step(st) == SQLITE_ROW {
            var r: [String: Any] = [:]
            for i in 0..<sqlite3_column_count(st) {
                let name = String(cString: sqlite3_column_name(st, i))
                switch sqlite3_column_type(st, i) {
                case SQLITE_INTEGER: r[name] = Int64(sqlite3_column_int64(st, i))
                case SQLITE_FLOAT: r[name] = sqlite3_column_double(st, i)
                case SQLITE_TEXT: r[name] = String(cString: sqlite3_column_text(st, i))
                default: break
                }
            }
            out.append(r)
        }
        return out
    }

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private func bind(_ st: OpaquePointer?, _ args: [Any?]) {
        for (i, a) in args.enumerated() {
            let idx = Int32(i + 1)
            switch a {
            case nil: sqlite3_bind_null(st, idx)
            case let v as String: sqlite3_bind_text(st, idx, v, -1, Self.transient)
            case let v as Int: sqlite3_bind_int64(st, idx, Int64(v))
            case let v as Int64: sqlite3_bind_int64(st, idx, v)
            case let v as Double: sqlite3_bind_double(st, idx, v)
            case let v as Bool: sqlite3_bind_int64(st, idx, v ? 1 : 0)
            default: sqlite3_bind_null(st, idx)
            }
        }
    }

    // MARK: 键值

    func get(_ key: String) -> String? { rows("SELECT value FROM kv WHERE key=?", [key]).first?["value"] as? String }
    func set(_ key: String, _ value: String?) {
        if let value { exec("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value]) }
        else { exec("DELETE FROM kv WHERE key=?", [key]) }
    }

    // MARK: 条目

    func upsertDiscovered(_ it: Item) {
        // 已知且修改时间没变：不动（保留 done / skipped / failed 等状态）；修改过：回到 new，重新算哈希
        exec("""
        INSERT INTO items(local_id,resource,kind,name,created,modified,size,state,live,cellular,attempts,updated)
        VALUES(?,?,?,?,?,?,?,'new',?,?,0,?)
        ON CONFLICT(local_id,resource) DO UPDATE SET
          kind=excluded.kind, name=excluded.name, created=excluded.created, live=excluded.live,
          cellular=CASE WHEN items.prio > 0 THEN items.cellular ELSE excluded.cellular END,
          state=CASE WHEN items.modified IS NOT excluded.modified AND items.state NOT IN ('queued') THEN 'new' ELSE items.state END,
          sha1=CASE WHEN items.modified IS NOT excluded.modified AND items.state NOT IN ('queued') THEN NULL ELSE items.sha1 END,
          receipt=CASE WHEN items.modified IS NOT excluded.modified AND items.state NOT IN ('queued') THEN NULL ELSE items.receipt END,
          asset_id=CASE WHEN items.modified IS NOT excluded.modified AND items.state!='queued' THEN NULL ELSE items.asset_id END,
          temp_path=CASE WHEN items.modified IS NOT excluded.modified AND items.state!='queued' THEN NULL ELSE items.temp_path END,
          last_error=CASE WHEN items.modified IS NOT excluded.modified AND items.state!='queued' THEN NULL ELSE items.last_error END,
          attempts=CASE WHEN items.modified IS NOT excluded.modified AND items.state!='queued' THEN 0 ELSE items.attempts END,
          modified=CASE WHEN items.state IN ('queued') THEN items.modified ELSE excluded.modified END,
          updated=excluded.updated
        """, [it.localId, it.resource, it.kind, it.name, it.created, it.modified, it.size, it.live, it.cellular, Date().timeIntervalSince1970])
    }

    func items(where clause: String, _ args: [Any?] = [], order: String = "created DESC", limit: Int = 100, offset: Int = 0) -> [Item] {
        rows("SELECT * FROM items WHERE \(clause) ORDER BY \(order) LIMIT ? OFFSET ?", args + [limit, offset]).map(Self.item)
    }

    /// SQL-side capture-delay filter used by offline tests and future callers
    /// that need to inspect pending rows without loading the whole ledger.
    /// The timestamp is captured once by the caller, so a batch cannot drift
    /// across the delay boundary while it is being read.
    func itemsReady(before timestamp: Double?, where clause: String, _ args: [Any?] = [],
                   order: String = "created DESC", limit: Int = 100, offset: Int = 0) -> [Item] {
        guard let timestamp else { return items(where: clause, args, order: order, limit: limit, offset: offset) }
        return items(where: "(\(clause)) AND (prio > 0 OR created <= ?)", args + [timestamp], order: order, limit: limit, offset: offset)
    }

    func item(taskId: Int) -> Item? { items(where: "task_id=? AND state='queued'", [taskId], limit: 1).first }

    func update(_ it: Item) {
        exec("""
        UPDATE items SET sha1=?, state=?, asset_id=?, driver=?, attempts=?, last_error=?, task_id=?, temp_path=?, size=?, updated=?
        WHERE local_id=? AND resource=?
        """, [it.sha1, it.state, it.assetId, it.driver, it.attempts, it.lastError, it.taskId, it.tempPath, it.size,
              Date().timeIntervalSince1970, it.localId, it.resource])
        if it.state == "failed" { onFailed?() }
    }

    func count(_ clause: String = "1", _ args: [Any?] = []) -> Int {
        Int(rows("SELECT COUNT(*) AS n FROM items WHERE \(clause)", args).first?["n"] as? Int64 ?? 0)
    }

    func countsByState() -> [String: Int] {
        var out: [String: Int] = [:]
        for r in rows("SELECT state, COUNT(*) AS n FROM items GROUP BY state") {
            if let s = r["state"] as? String { out[s] = Int(r["n"] as? Int64 ?? 0) }
        }
        return out
    }

    func removeMissing(keep ids: Set<String>, onRemove: (Item) -> Void = { _ in }) -> Int {
        // 本机删掉的照片：账本里去掉没传完的那些（服务器上不动；已传过的留着，给「已备份」角标用）
        var gone = 0
        for r in rows("SELECT * FROM items WHERE state IN ('new','hashed','failed')") {
            guard let id = r["local_id"] as? String, !ids.contains(id) else { continue }
            onRemove(Self.item(r))
            exec("DELETE FROM items WHERE local_id=? AND resource=?", [id, r["resource"] as? String])
            gone += 1
        }
        return gone
    }

    func reset() {
        exec("DELETE FROM items")
        exec("DELETE FROM kv WHERE key NOT IN ('settings','origin')")
    }

    private static func item(_ r: [String: Any]) -> Item {
        Item(localId: r["local_id"] as? String ?? "", resource: r["resource"] as? String ?? "", kind: r["kind"] as? String ?? "",
             name: r["name"] as? String ?? "", created: r["created"] as? Double ?? 0, modified: r["modified"] as? Double ?? 0,
             size: r["size"] as? Int64 ?? 0, sha1: r["sha1"] as? String, state: r["state"] as? String ?? "new",
             assetId: r["asset_id"] as? String, live: r["live"] as? String, driver: r["driver"] as? String,
             attempts: Int(r["attempts"] as? Int64 ?? 0), lastError: r["last_error"] as? String,
             taskId: (r["task_id"] as? Int64).map { Int($0) }, tempPath: r["temp_path"] as? String,
             cellular: (r["cellular"] as? Int64 ?? 0) != 0, prio: Int(r["prio"] as? Int64 ?? 0))
    }
}
