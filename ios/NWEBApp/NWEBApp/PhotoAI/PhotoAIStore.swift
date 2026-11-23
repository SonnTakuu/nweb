import Foundation
import SQLite3

/// 照片智能的本机账本（SQLite，Application Support/nweb-photoai，不进 iCloud / 电脑备份）。
/// 写法同 BackupLedger；只在 PhotoAIEngine 里用（SQLite 开的是 FULLMUTEX，备份引擎读 X-NWEB-Intel 时跨线程读也安全）。
///
/// photos：每张本机照片一行。state：new（待体检）→ done / skip（截图、视频以外的不支持类型）/ noimage（本机没有小图，等能联网再试）/ failed
/// groups：分组结论（按天重算）；status open / resolved（删过了）/ kept（全部保留）
/// reviewed：处理过的组里留下的照片——以后重算分组时，全由它们组成的组不再列为「待甄选」
final class PhotoAIStore {
    private var db: OpaquePointer?
    let url: URL

    struct Row {
        var localId: String
        var modified: Double
        var taken: Double
        var lat: Double?
        var lng: Double?
        var w: Int
        var h: Int
        var sub: Int                 // PHAssetMediaSubtype 原值
        var favorite: Bool
        var hidden: Bool
        var burst: String?
        var burstPick: String?
        var camera: String
        var state: String
        var exam: String?            // PhotoExam JSON（不含 fp）
        var fp: Data?
        var rev: String?
        var ms: Double?
        var attempts: Int
        var err: String?
        var sentRev: String?         // 已经报给服务器的修订（= rev 时不用再报）
        var assetId: String?         // 服务器告诉我们的 Immich 条目 id（对上了才有）
    }

    init(directory: URL) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var u = directory
        var rv = URLResourceValues(); rv.isExcludedFromBackup = true
        try? u.setResourceValues(rv)
        url = directory.appendingPathComponent("photoai.sqlite")
        if sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            NSLog("[NWEB photoai] store open failed")
        }
        exec("PRAGMA journal_mode=WAL")
        exec("""
        CREATE TABLE IF NOT EXISTS photos(
          local_id TEXT PRIMARY KEY, modified REAL, taken REAL, lat REAL, lng REAL, w INTEGER, h INTEGER, sub INTEGER DEFAULT 0,
          favorite INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, burst TEXT, burst_pick TEXT, camera TEXT, state TEXT NOT NULL,
          exam TEXT, fp BLOB, rev TEXT, ms REAL, attempts INTEGER DEFAULT 0, err TEXT, sent_rev TEXT, asset_id TEXT, updated REAL)
        """)
        exec("CREATE INDEX IF NOT EXISTS photos_state ON photos(state, taken DESC)")
        exec("CREATE INDEX IF NOT EXISTS photos_taken ON photos(taken)")
        exec("""
        CREATE TABLE IF NOT EXISTS groups(
          id TEXT PRIMARY KEY, day TEXT, start REAL, end REAL, kind TEXT, members TEXT, picks TEXT, keep TEXT, scores TEXT, reasons TEXT,
          status TEXT DEFAULT 'open', resolved_at REAL, deleted TEXT, updated REAL)
        """)
        exec("CREATE INDEX IF NOT EXISTS groups_day ON groups(day, start)")
        exec("CREATE TABLE IF NOT EXISTS reviewed(local_id TEXT PRIMARY KEY, at REAL)")
        exec("""
        CREATE TABLE IF NOT EXISTS cards(
          id TEXT PRIMARY KEY, kind TEXT, day TEXT, start REAL, end REAL, status TEXT DEFAULT 'new', snoozed_until REAL, version INTEGER DEFAULT 1,
          sig TEXT, data TEXT, created REAL, updated REAL, synced_version INTEGER DEFAULT 0)
        """)
        exec("CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)")
    }

    deinit { sqlite3_close(db) }

    // MARK: 低层（同 BackupLedger；多了 Data 绑定和事务）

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
                case SQLITE_BLOB:
                    let n = Int(sqlite3_column_bytes(st, i))
                    if n > 0, let p = sqlite3_column_blob(st, i) { r[name] = Data(bytes: p, count: n) }
                default: break
                }
            }
            out.append(r)
        }
        return out
    }

    /// 一批写放进一个事务（扫描几千张时快得多）
    func transaction(_ body: () -> Void) {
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
            case let v as Data: _ = v.withUnsafeBytes { sqlite3_bind_blob(st, idx, $0.baseAddress, Int32(v.count), Self.transient) }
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

    // MARK: 照片

    /// 扫描到一张：新的 → new；修改过（编辑、裁剪）→ 回到 new 重算；没变 → 只更新收藏 / 隐藏这类不影响体检的元数据
    func upsertScanned(_ r: Row) {
        exec("""
        INSERT INTO photos(local_id,modified,taken,lat,lng,w,h,sub,favorite,hidden,burst,burst_pick,camera,state,attempts,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
        ON CONFLICT(local_id) DO UPDATE SET
          favorite=excluded.favorite, hidden=excluded.hidden, burst_pick=excluded.burst_pick, lat=excluded.lat, lng=excluded.lng, taken=excluded.taken,
          state=CASE WHEN photos.modified IS NOT excluded.modified AND photos.state != 'skip' THEN 'new' ELSE photos.state END,
          attempts=CASE WHEN photos.modified IS NOT excluded.modified THEN 0 ELSE photos.attempts END,
          modified=excluded.modified, updated=excluded.updated
        """, [r.localId, r.modified, r.taken, r.lat, r.lng, r.w, r.h, r.sub, r.favorite, r.hidden, r.burst, r.burstPick, r.camera, r.state,
              Date().timeIntervalSince1970])
    }

    func saveExam(localId: String, state: String, exam: String?, fp: Data?, rev: String?, ms: Double?, err: String?, countAttempt: Bool) {
        exec("""
        UPDATE photos SET state=?, exam=COALESCE(?, exam), fp=COALESCE(?, fp), rev=COALESCE(?, rev), ms=COALESCE(?, ms), err=?,
          attempts=attempts+?, updated=? WHERE local_id=?
        """, [state, exam, fp, rev, ms, err, countAttempt ? 1 : 0, Date().timeIntervalSince1970, localId])
    }

    func photos(where clause: String, _ args: [Any?] = [], order: String = "taken DESC", limit: Int = 100, offset: Int = 0) -> [Row] {
        rows("SELECT * FROM photos WHERE \(clause) ORDER BY \(order) LIMIT ? OFFSET ?", args + [limit, offset]).map(Self.row)
    }

    func photo(_ localId: String) -> Row? { photos(where: "local_id=?", [localId], limit: 1).first }

    func count(_ clause: String = "1", _ args: [Any?] = []) -> Int {
        Int(rows("SELECT COUNT(*) AS n FROM photos WHERE \(clause)", args).first?["n"] as? Int64 ?? 0)
    }

    func countsByState() -> [String: Int] {
        var out: [String: Int] = [:]
        for r in rows("SELECT state, COUNT(*) AS n FROM photos GROUP BY state") {
            if let s = r["state"] as? String { out[s] = Int(r["n"] as? Int64 ?? 0) }
        }
        return out
    }

    /// 时间窗里本机已经没有的（用户删了）→ 去掉；返回去掉的 id
    @discardableResult
    func removeMissing(since: Double, keep ids: Set<String>) -> [String] {
        var gone: [String] = []
        for r in rows("SELECT local_id FROM photos WHERE taken >= ?", [since]) {
            guard let id = r["local_id"] as? String, !ids.contains(id) else { continue }
            gone.append(id)
        }
        remove(gone)
        return gone
    }

    func remove(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        transaction { for id in ids { exec("DELETE FROM photos WHERE local_id=?", [id]); exec("DELETE FROM reviewed WHERE local_id=?", [id]) } }
    }

    func markSent(_ ids: [String], rev: String?) {
        transaction { for id in ids { exec("UPDATE photos SET sent_rev=COALESCE(?, rev) WHERE local_id=?", [rev, id]) } }
    }

    func bindAsset(localId: String, assetId: String) { exec("UPDATE photos SET asset_id=? WHERE local_id=?", [assetId, localId]) }

    /// 一段时间里体检过的照片（给分组 / 推荐；一次一天左右，内存不随相册增长）
    func examined(from: Double, to: Double) -> [Row] {
        photos(where: "taken >= ? AND taken < ? AND state='done' AND hidden=0", [from, to], order: "taken ASC", limit: 20_000)
    }

    /// 有体检过的照片的那些天（本机时区、按 dayStartHour 切）
    func days(from: Double, to: Double, dayStartHour: Int) -> [String] {
        let shift = Double(dayStartHour) * 3600 - Double(TimeZone.current.secondsFromGMT())
        return rows("SELECT DISTINCT date(taken - ?, 'unixepoch') AS d FROM photos WHERE state='done' AND taken >= ? AND taken < ? ORDER BY d DESC",
                    [shift, from, to]).compactMap { $0["d"] as? String }
    }

    // MARK: 分组

    func replaceGroups(day: String, with gs: [PAGroup]) {
        let reviewedIds = Set(rows("SELECT local_id FROM reviewed").compactMap { $0["local_id"] as? String })
        let old = Dictionary(uniqueKeysWithValues: rows("SELECT id, status, members FROM groups WHERE day=?", [day]).compactMap { r -> (String, (String, String))? in
            guard let id = r["id"] as? String else { return nil }
            return (id, (r["status"] as? String ?? "open", r["members"] as? String ?? "[]"))
        })
        transaction {
            exec("DELETE FROM groups WHERE day=? AND status='open'", [day])
            for g in gs {
                let members = Self.json(g.members)
                // 处理过的组：成员没变就保留结论；全由「处理过的照片」组成的新组直接算处理过
                if let o = old[g.id], o.0 != "open", o.1 == members { continue }
                let status = g.members.allSatisfy(reviewedIds.contains) ? "kept" : "open"
                exec("""
                INSERT INTO groups(id,day,start,end,kind,members,picks,keep,scores,reasons,status,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET day=excluded.day,start=excluded.start,end=excluded.end,kind=excluded.kind,members=excluded.members,
                  picks=excluded.picks,keep=excluded.keep,scores=excluded.scores,reasons=excluded.reasons,status=excluded.status,updated=excluded.updated
                """, [g.id, day, g.start.timeIntervalSince1970, g.end.timeIntervalSince1970, g.kind, members, Self.json(g.picks), Self.json(g.keep),
                      Self.json(g.scores), Self.json(g.reasons), status, Date().timeIntervalSince1970])
            }
        }
    }

    func groupRows(where clause: String, _ args: [Any?] = [], limit: Int = 50, offset: Int = 0) -> [[String: Any]] {
        rows("SELECT * FROM groups WHERE \(clause) ORDER BY start DESC LIMIT ? OFFSET ?", args + [limit, offset])
    }

    func groupCount(_ clause: String, _ args: [Any?] = []) -> Int {
        Int(rows("SELECT COUNT(*) AS n FROM groups WHERE \(clause)", args).first?["n"] as? Int64 ?? 0)
    }

    func markGroup(_ id: String, status: String, deleted: [String], kept: [String]) {
        transaction {
            exec("UPDATE groups SET status=?, resolved_at=?, deleted=? WHERE id=?", [status, Date().timeIntervalSince1970, Self.json(deleted), id])
            for k in kept { exec("INSERT OR REPLACE INTO reviewed(local_id, at) VALUES(?,?)", [k, Date().timeIntervalSince1970]) }
        }
    }

    /// 这张照片在不在一个「待甄选」组里、而且不是建议保留的（给备份引擎「先甄选再传」用）
    func isUnpickedInOpenGroup(_ localId: String) -> Bool {
        let like = "%\"" + localId.replacingOccurrences(of: "%", with: "") + "\"%"
        for r in rows("SELECT keep FROM groups WHERE status='open' AND members LIKE ? LIMIT 3", [like]) {
            let keep = (r["keep"] as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String] } ?? []
            if !keep.contains(localId) { return true }
        }
        return false
    }

    // MARK: 卡片

    /// 写入（或更新）一张卡：内容（sig）变了版本 +1；已处理（done / dismissed）的卡内容变了也不复活，只更新数据
    @discardableResult
    func upsertCard(id: String, kind: String, day: String, start: Double, end: Double, sig: String, data: String) -> Bool {
        let now = Date().timeIntervalSince1970
        if let old = rows("SELECT sig FROM cards WHERE id=?", [id]).first {
            guard (old["sig"] as? String) != sig else { return false }
            exec("UPDATE cards SET sig=?, data=?, start=?, end=?, version=version+1, updated=? WHERE id=?", [sig, data, start, end, now, id])
            return true
        }
        exec("INSERT INTO cards(id,kind,day,start,end,status,version,sig,data,created,updated) VALUES(?,?,?,?,?,'new',1,?,?,?,?)",
             [id, kind, day, start, end, sig, data, now, now])
        return true
    }

    func cardRows(where clause: String, _ args: [Any?] = [], limit: Int = 50) -> [[String: Any]] {
        rows("SELECT * FROM cards WHERE \(clause) ORDER BY start DESC LIMIT ?", args + [limit])
    }

    func setCard(_ id: String, status: String, snoozedUntil: Double? = nil) {
        exec("UPDATE cards SET status=?, snoozed_until=?, updated=? WHERE id=?", [status, snoozedUntil, Date().timeIntervalSince1970, id])
    }

    /// 内容已经没有了的卡（组都处理完了、那段照片删光了）：没被处理过的直接删掉
    func dropCards(kind: String, day: String, keep ids: Set<String>) {
        for r in rows("SELECT id, status FROM cards WHERE kind=? AND day=?", [kind, day]) {
            guard let id = r["id"] as? String, !ids.contains(id) else { continue }
            if (r["status"] as? String) == "new" || (r["status"] as? String) == "seen" || (r["status"] as? String) == "snoozed" {
                exec("DELETE FROM cards WHERE id=?", [id])
            }
        }
    }

    func reset() {
        transaction {
            exec("DELETE FROM photos"); exec("DELETE FROM groups"); exec("DELETE FROM reviewed"); exec("DELETE FROM cards")
            exec("DELETE FROM kv WHERE key NOT IN ('settings','rules','installId')")
        }
    }

    static func json(_ o: Any) -> String {
        // 不转义斜杠：照片的 localIdentifier 里有「/」，转成「\/」后按 id 查组（LIKE）会查不到
        guard JSONSerialization.isValidJSONObject(o), let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes]) else { return "null" }
        return String(data: d, encoding: .utf8) ?? "null"
    }

    static func parse(_ s: Any?) -> Any? {
        guard let s = s as? String, let d = s.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed])
    }

    private static func row(_ r: [String: Any]) -> Row {
        Row(localId: r["local_id"] as? String ?? "", modified: r["modified"] as? Double ?? 0, taken: r["taken"] as? Double ?? 0,
            lat: r["lat"] as? Double, lng: r["lng"] as? Double, w: Int(r["w"] as? Int64 ?? 0), h: Int(r["h"] as? Int64 ?? 0),
            sub: Int(r["sub"] as? Int64 ?? 0), favorite: (r["favorite"] as? Int64 ?? 0) != 0, hidden: (r["hidden"] as? Int64 ?? 0) != 0,
            burst: r["burst"] as? String, burstPick: r["burst_pick"] as? String, camera: r["camera"] as? String ?? "",
            state: r["state"] as? String ?? "new", exam: r["exam"] as? String, fp: r["fp"] as? Data, rev: r["rev"] as? String,
            ms: r["ms"] as? Double, attempts: Int(r["attempts"] as? Int64 ?? 0), err: r["err"] as? String,
            sentRev: r["sent_rev"] as? String, assetId: r["asset_id"] as? String)
    }
}
