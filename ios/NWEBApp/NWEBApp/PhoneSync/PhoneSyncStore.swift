import Foundation
import SQLite3

/// 跟随手机相册的本机账本（SQLite，Application Support/nweb-phonesync，不进 iCloud 备份）。
/// 与备份账本分开：这里只放设备 / epoch / 持久变更令牌 / 每张照片的绑定与代际 / 待送的事件（outbox）/ 释放与甄选的本机删除标记。
/// 令牌原始归档只存在这里，绝不上传、不写日志（docs/34 §2.1 末段）。
/// 线程：SQLite 以 FULLMUTEX 打开；写操作只在 PhoneSyncEngine 的串行队列里做，别处（备份引擎）只读几列。
final class PSStore {
    private var db: OpaquePointer?
    let url: URL
    private let lazyOpen: Bool
    private var opened = false
    /// 两条队列（同步、释放）共用一个连接：事务期间别的线程的语句不能插进来，所以所有语句都过这把递归锁。
    private let mu = NSRecursiveLock()

    /// `lazyOpen` is used by the app singleton so a server-off install does not
    /// create the phone-sync directory or write an installation id. Unit tests
    /// keep the eager default so they can use an isolated temporary ledger.
    init(directory: URL, lazyOpen: Bool = false) {
        self.lazyOpen = lazyOpen
        url = directory.appendingPathComponent("phonesync.sqlite")
        if !lazyOpen { activate() }
    }

    /// Open and initialise storage only after the server advertises phone-sync.
    /// Calling this repeatedly is safe and does not recreate the schema.
    func activate() {
        mu.lock(); defer { mu.unlock() }
        guard !opened else { return }
        let directory = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var u = directory
        var rv = URLResourceValues(); rv.isExcludedFromBackup = true
        try? u.setResourceValues(rv)
        if sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            NSLog("[NWEB phonesync] ledger open failed")
            db = nil
            return
        }
        opened = true
        exec("PRAGMA journal_mode=WAL")
        exec("CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)")
        // 每张照片：本 epoch 的绑定、manifest 修订、代际、是否报过缺失、本机删除动作标记
        exec("""
        CREATE TABLE IF NOT EXISTS photos(
          local_id TEXT PRIMARY KEY, epoch INTEGER DEFAULT 0, rev INTEGER DEFAULT 1, manifest TEXT, fingerprint TEXT,
          complete INTEGER DEFAULT 0, stale INTEGER DEFAULT 0, binding_id TEXT, photo_gen INTEGER DEFAULT 1, accepted_gen INTEGER DEFAULT 1,
          needs_rebase INTEGER DEFAULT 0, absent_seq INTEGER, action_id TEXT, action_reason TEXT, action_state TEXT,
          created REAL, favorite INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0, modified REAL, updated REAL)
        """)
        if !rows("PRAGMA table_info(photos)").contains(where: { ($0["name"] as? String) == "changed_fingerprint" }) {
            exec("ALTER TABLE photos ADD COLUMN changed_fingerprint TEXT")
        }
        exec("CREATE INDEX IF NOT EXISTS photos_binding ON photos(binding_id)")
        // 待送事件：一行一片。轮次与批次 UUID 在读取变更记录后、发送前一次写入（崩溃后原样重发，不换 UUID、不拆小）
        exec("""
        CREATE TABLE IF NOT EXISTS outbox(
          batch_id TEXT NOT NULL, part_index INTEGER NOT NULL, round_id TEXT NOT NULL, epoch INTEGER, batch_index INTEGER, batch_count INTEGER,
          part_count INTEGER, overflow INTEGER, observed_at TEXT, events TEXT, applied INTEGER DEFAULT 0, PRIMARY KEY(batch_id, part_index))
        """)
        exec("CREATE TABLE IF NOT EXISTS rounds(round_id TEXT PRIMARY KEY, epoch INTEGER, target_token TEXT, acks TEXT, created REAL)")
        // 本机删除动作（释放 / 甄选）：每个 action ≤200 张；release_id 把一次「释放」里的几个 action 串起来
        exec("""
        CREATE TABLE IF NOT EXISTS actions(
          action_id TEXT PRIMARY KEY, release_id TEXT, reason TEXT, epoch INTEGER, state TEXT, items TEXT, version INTEGER DEFAULT 1,
          result_id TEXT, outcomes TEXT, presence TEXT, system TEXT, server_state TEXT, created REAL, updated REAL)
        """)
        // Existing ledgers from the earlier native line predate `presence`.
        // Keep them readable while preserving the fact required by the v61
        // result contract for cancelled/failed outcomes.
        if !rows("PRAGMA table_info(actions)").contains(where: { ($0["name"] as? String) == "presence" }) {
            exec("ALTER TABLE actions ADD COLUMN presence TEXT")
        }
        exec("CREATE TABLE IF NOT EXISTS releases(release_id TEXT PRIMARY KEY, local_ids TEXT, state TEXT, result TEXT, created REAL, updated REAL)")
    }

    deinit { if let db { sqlite3_close(db) } }

    // MARK: 低层（与 BackupLedger 同一写法）

    @discardableResult
    func exec(_ sql: String, _ args: [Any?] = []) -> Bool {
        mu.lock(); defer { mu.unlock() }
        guard (!lazyOpen || opened), let db else { return false }
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { return false }
        defer { sqlite3_finalize(st) }
        bind(st, args)
        let rc = sqlite3_step(st)
        return rc == SQLITE_DONE || rc == SQLITE_ROW
    }

    func rows(_ sql: String, _ args: [Any?] = []) -> [[String: Any]] {
        mu.lock(); defer { mu.unlock() }
        guard (!lazyOpen || opened), let db else { return [] }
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

    /// 一个事务里做完（token / 回执 / 清 outbox 必须一起提交，§4.2 末段）。
    func transaction(_ body: () -> Void) {
        mu.lock(); defer { mu.unlock() }
        guard (!lazyOpen || opened) else { return }
        exec("BEGIN IMMEDIATE")
        body()
        exec("COMMIT")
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
    func int(_ key: String) -> Int? { get(key).flatMap { Int($0) } }
    func setInt(_ key: String, _ v: Int?) { set(key, v.map(String.init)) }

    // MARK: 照片

    func photoState(_ id: String) -> PSCore.PhotoState? {
        guard let r = rows("SELECT * FROM photos WHERE local_id=?", [id]).first else { return nil }
        return Self.state(r)
    }

    func photoStates(_ ids: [String]) -> [String: PSCore.PhotoState] {
        var out: [String: PSCore.PhotoState] = [:]
        for chunk in PSCore.chunks(ids, 500) {
            let ph = chunk.map { _ in "?" }.joined(separator: ",")
            for r in rows("SELECT * FROM photos WHERE local_id IN (\(ph))", chunk) {
                if let id = r["local_id"] as? String { out[id] = Self.state(r) }
            }
        }
        return out
    }

    static func state(_ r: [String: Any]) -> PSCore.PhotoState {
        let reason = r["action_reason"] as? String
        let st = r["action_state"] as? String
        return PSCore.PhotoState(bound: (r["complete"] as? Int64 ?? 0) == 1 && r["binding_id"] != nil,
                                 acceptedGeneration: Int(r["accepted_gen"] as? Int64 ?? 1),
                                 needsRebaseline: (r["needs_rebase"] as? Int64 ?? 0) == 1,
                                 reportedAbsentSeq: (r["absent_seq"] as? Int64).map(Int.init),
                                 releasedActionId: (st == "confirmed" && reason != nil) ? r["action_id"] as? String : nil)
    }

    func photo(_ id: String) -> [String: Any]? { rows("SELECT * FROM photos WHERE local_id=?", [id]).first }

    func upsertPhoto(_ id: String) {
        exec("INSERT INTO photos(local_id, updated) VALUES(?, ?) ON CONFLICT(local_id) DO NOTHING", [id, Date().timeIntervalSince1970])
    }

    func isComplete(_ id: String, epoch: Int) -> Bool {
        (rows("SELECT complete FROM photos WHERE local_id=? AND epoch=?", [id, epoch]).first?["complete"] as? Int64 ?? 0) == 1
    }

    func revision(_ id: String) -> Int { Int(rows("SELECT rev FROM photos WHERE local_id=?", [id]).first?["rev"] as? Int64 ?? 1) }

    /// 新 epoch：所有绑定作废（绑定属于 device+epoch），缺失记录、待送事件一并清掉；本机删除动作标记保留（抑制要持续到结算）。
    func resetForEpoch(_ epoch: Int) {
        transaction {
            exec("UPDATE photos SET complete=0, binding_id=NULL, needs_rebase=0, absent_seq=NULL, epoch=?, updated=?", [epoch, Date().timeIntervalSince1970])
            exec("DELETE FROM outbox")
            exec("DELETE FROM rounds")
        }
    }

    func counts(epoch: Int) -> [String: Int] {
        func n(_ w: String, _ a: [Any?]) -> Int { Int(rows("SELECT COUNT(*) AS n FROM photos WHERE \(w)", a).first?["n"] as? Int64 ?? 0) }
        return ["bound": n("complete=1 AND epoch=?", [epoch]), "stale": n("stale=1", []),
                "reportedAbsent": n("absent_seq IS NOT NULL AND epoch=?", [epoch]), "needsRebaseline": n("needs_rebase=1 AND epoch=?", [epoch]),
                "localActionsOpen": n("action_state IN ('prepared','unknown')", []), "released": n("action_state='confirmed'", [])]
    }

    // MARK: outbox

    func pendingParts() -> [[String: Any]] {
        rows("SELECT * FROM outbox WHERE applied=0 ORDER BY batch_index, part_index")
    }

    func openRound() -> [String: Any]? { rows("SELECT * FROM rounds ORDER BY created LIMIT 1").first }

    // MARK: actions

    func action(_ id: String) -> [String: Any]? { rows("SELECT * FROM actions WHERE action_id=?", [id]).first }
    func unsettledActions() -> [[String: Any]] { rows("SELECT * FROM actions WHERE state NOT IN ('reported','abandoned') ORDER BY created") }
    func release(_ id: String) -> [String: Any]? { rows("SELECT * FROM releases WHERE release_id=?", [id]).first }

    func setActionState(_ id: String, _ state: String) {
        exec("UPDATE actions SET state=?, updated=? WHERE action_id=?", [state, Date().timeIntervalSince1970, id])
    }

    func wipe() {
        exec("DELETE FROM photos"); exec("DELETE FROM outbox"); exec("DELETE FROM rounds")
        exec("DELETE FROM actions"); exec("DELETE FROM releases")
        exec("DELETE FROM kv WHERE key NOT IN ('installationId')")
    }

    // MARK: JSON 小工具

    static func json(_ o: Any) -> String {
        guard JSONSerialization.isValidJSONObject(o), let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return "null" }
        return String(data: d, encoding: .utf8) ?? "null"
    }
    static func parse(_ s: Any?) -> Any? {
        guard let s = s as? String, let d = s.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed])
    }
}
