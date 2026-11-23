import Foundation

/// 跟随手机相册（docs/34）里不碰 PhotoKit、网络、UIKit 的纯逻辑。
/// 命令行单测（scripts/phonesync-test.sh）直接把这个文件和测试一起编译，所以这里只许 import Foundation。
enum PSCore {
    static func matchesPresence(events: [[String: Any]], present: Set<String>) -> Bool {
        events.allSatisfy { event in
            guard let id = event["localId"] as? String else { return false }
            switch event["kind"] as? String {
            case "deleted": return !present.contains(id)
            case "present": return present.contains(id)
            default: return false
            }
        }
    }


    // MARK: - 资源与 manifest（§2.1、§7）

    /// 备份账本里的资源名：原片沿用旧名（photo / live-photo / video / live-video），当前版加后缀「~cur」。
    static let currentSuffix = "~cur"

    static func ledgerName(base: String, current: Bool) -> String { current ? base + currentSuffix : base }

    /// 账本资源名 → (上传头 X-NWEB-Resource 的值, version, manifest 里的 role)
    static func parse(ledgerName s: String) -> (base: String, version: String, role: String) {
        let cur = s.hasSuffix(currentSuffix)
        let base = cur ? String(s.dropLast(currentSuffix.count)) : s
        let role = (base == "video" || base == "live-video") ? "video" : "photo"
        return (base, cur ? "current" : "original", role)
    }

    struct Resource: Equatable {
        var version: String     // original | current
        var role: String        // photo | video
        var sha1: String
        var bytes: Int64
        func json() -> [String: Any] { ["version": version, "role": role, "sha1": sha1, "bytes": bytes] }
    }

    struct Manifest: Equatable {
        var kind: String        // photo | video | live
        var hasAdjustments: Bool
        var resources: [Resource]
        var currentUsesOriginalRoles: [String]

        func json() -> [String: Any] {
            ["kind": kind, "hasAdjustments": hasAdjustments, "resources": resources.map { $0.json() },
             "currentUsesOriginalRoles": currentUsesOriginalRoles]
        }

        /// 本机就能看出的不完整（服务器还会再核一遍）。空 = 本机看来完整。
        func localProblems() -> [String] {
            var out: [String] = []
            var seen = Set<String>()
            for r in resources {
                if !seen.insert(r.version + "/" + r.role).inserted { out.append("duplicate_role") }
                if !PSCore.isSha1(r.sha1) || r.bytes <= 0 { out.append("verification_unavailable") }
            }
            let need: [String] = kind == "live" ? ["photo", "video"] : (kind == "video" ? ["video"] : ["photo"])
            for role in need where !seen.contains("original/" + role) { out.append(kind == "live" ? "live_incomplete" : "original_missing") }
            if hasAdjustments {
                for role in need where !seen.contains("current/" + role) && !currentUsesOriginalRoles.contains(role) {
                    out.append(kind == "live" ? "live_incomplete" : "current_missing")
                }
            }
            var dedup: [String] = []
            for p in out where !dedup.contains(p) { dedup.append(p) }
            return dedup
        }

        /// 估算可腾出的空间：资源大小去重合计（同一 sha1 只算一次）。只是「约/最多」。
        var estimatedBytes: Int64 {
            var seen = Set<String>(), n: Int64 = 0
            for r in resources where seen.insert(r.sha1).inserted { n += r.bytes }
            return n
        }

        /// 指纹（比较两次读出是否一样用）：顺序无关。
        var fingerprint: String {
            resources.map { "\($0.version)/\($0.role)/\($0.sha1)/\($0.bytes)" }.sorted().joined(separator: ",") + "|\(kind)|\(hasAdjustments)"
        }
    }

    /// 从账本行（资源名、sha1、真实导出字节数）组装 manifest。
    /// 未编辑：current 明确复用原片的全部角色；已编辑：只认实际读到的当前版资源，缺了就是缺了（不因没有 fullSizePairedVideo 就假定相同）。
    static func manifest(isLive: Bool, isVideo: Bool, hasAdjustments: Bool, rows: [(name: String, sha1: String?, bytes: Int64)]) -> Manifest {
        let kind = isVideo ? "video" : (isLive ? "live" : "photo")
        var res: [Resource] = []
        for r in rows {
            let p = parse(ledgerName: r.name)
            if !hasAdjustments && p.version == "current" { continue }
            res.append(Resource(version: p.version, role: p.role, sha1: r.sha1 ?? "", bytes: r.bytes))
        }
        res.sort { ($0.version, $0.role) < ($1.version, $1.role) }
        let roles: [String] = hasAdjustments ? [] : (kind == "live" ? ["photo", "video"] : (kind == "video" ? ["video"] : ["photo"]))
        return Manifest(kind: kind, hasAdjustments: hasAdjustments, resources: res, currentUsesOriginalRoles: roles)
    }

    static func isSha1(_ s: String) -> Bool {
        s.utf8.count == 40 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    // MARK: - 原片必传：协议 2 的请求形状（§7）

    static let protocolHeader = "X-NWEB-Backup-Protocol"

    struct UploadMeta: Equatable {
        var deviceId: String
        var epoch: Int
        var revision: Int
        var bytes: Int64
    }

    /// 协议 2 的上传 / 续传创建要加的头。base 资源名放 X-NWEB-Resource，版本放 X-NWEB-Version。
    /// 旧头（X-NWEB-Local-Id / X-NWEB-Sha1 / X-NWEB-Live 等）由调用方照旧设置。
    static func protocol2Headers(ledgerName: String, meta: UploadMeta) -> [String: String] {
        let p = parse(ledgerName: ledgerName)
        return [protocolHeader: "2",
                "X-NWEB-Resource": p.base,
                "X-NWEB-Version": p.version,
                "X-NWEB-Phone-Device": meta.deviceId,
                "X-NWEB-Phone-Epoch": String(meta.epoch),
                "X-NWEB-Manifest-Revision": String(max(1, meta.revision)),
                "X-NWEB-Resource-Bytes": String(meta.bytes)]
    }

    /// `/api/photos/backup/check` 的一项。开关关着（协议 1）时保持 `{id, sha1}` 原样。
    /// role 取上传时 X-NWEB-Resource 的值（§7「资源角色和上传一致」；约定的例子只写了 photo，见 PHONESYNC-NATIVE.md「约定问题」）。
    static func checkItem(key: String, sha1: String, ledgerName: String, localId: String, revision: Int, bytes: Int64,
                          device: (id: String, epoch: Int)?) -> [String: Any] {
        guard let device else { return ["id": key, "sha1": sha1] }
        let p = parse(ledgerName: ledgerName)
        return ["id": key, "sha1": sha1, "deviceId": device.id, "epoch": device.epoch, "localId": localId,
                "version": p.version, "role": p.base, "manifestRevision": max(1, revision), "bytes": bytes]
    }

    /// 备份接口的 HTTP 结果 → 引擎的错误码。protocol2 时 409 按 x-nweb-error 分流（§7 最后一条），不再「所有 409 = 换账号」。
    static func backupError(status: Int, xError: String?, protocol2: Bool) -> String {
        if status == 426 { return "backup_upgrade_required" }
        if status == 409, xError == "offset_mismatch" { return "offset_mismatch" }
        if protocol2, let x = xError, !x.isEmpty {
            switch (status, x) {
            case (409, "manifest_conflict"), (409, "duplicate_role_conflict"), (409, "account_changed"), (409, "epoch_conflict"),
                 (403, "phone_device_required"), (400, "phone_metadata_required"), (400, "invalid_manifest"):
                return x
            default: break
            }
        }
        switch status {
        case 401: return "not_logged_in"
        case 403: return "immich_not_bound"
        case 409: return "account_changed"
        case 413: return "too_large"
        case 415: return "unsupported_format"
        case 507: return "quota_exceeded"
        default: return "http_\(status)"
        }
    }

    /// 上传失败后引擎怎么办。
    enum UploadFailureAction: Equatable {
        case reloadConfigAndRestart   // 426：服务器要协议 2 而我们没发（开关刚打开）。作废旧续传、重读配置、从头按协议 2 传；不计失败次数
        case failPermanently          // 已经发了协议 2 仍被 426，或者请求形状不对：停在 failed，等人看，不死循环
        case reregisterDevice         // 403 phone_device_required / 409 epoch_conflict：重新登记设备再传
        case bumpRevision             // 409 manifest_conflict：本机修订号落后，+1 后重传
        case other
    }

    static func uploadFailureAction(code: String, sentProtocol2: Bool) -> UploadFailureAction {
        switch code {
        case "backup_upgrade_required": return sentProtocol2 ? .failPermanently : .reloadConfigAndRestart
        case "phone_metadata_required", "invalid_manifest", "duplicate_role_conflict": return .failPermanently
        case "phone_device_required", "epoch_conflict": return .reregisterDevice
        case "manifest_conflict": return .bumpRevision
        default: return .other
        }
    }

    /// 服务器 backup/config 里有没有打开原片必传（§7 第二条：on 时才有 phoneSync 字段）。
    static func protocol2(fromConfig cfg: [String: Any]) -> Bool {
        guard let ps = cfg["phoneSync"] as? [String: Any] else { return false }
        return (ps["originalRequired"] as? Bool) == true
    }

    // MARK: - 删除检测：有序事件流（§2.3、§4.2、§8）

    /// 本机账本里一张照片的同步状态（只放规划事件需要的）。
    struct PhotoState: Equatable {
        var bound: Bool                      // 当前 epoch 有服务器 complete 回来的绑定
        var acceptedGeneration: Int
        var needsRebaseline: Bool            // 服务器 GET state 说 photoGeneration 已变
        var reportedAbsentSeq: Int?          // 已经报过 deleted（或经本机释放确认删除）的 seq；nil = 没报过
        var releasedActionId: String?        // 本机 NWEB 释放 / 甄选 已确认删除它的 action
        init(bound: Bool, acceptedGeneration: Int = 1, needsRebaseline: Bool = false, reportedAbsentSeq: Int? = nil, releasedActionId: String? = nil) {
            self.bound = bound; self.acceptedGeneration = acceptedGeneration; self.needsRebaseline = needsRebaseline
            self.reportedAbsentSeq = reportedAbsentSeq; self.releasedActionId = releasedActionId
        }
    }

    struct Event: Equatable {
        var seq: Int
        var kind: String                     // deleted | present
        var localId: String
        var photoGeneration: Int
        var restoredFromActionId: String?
        var absenceSeq: Int?
        var eventId: String
        func json() -> [String: Any] {
            var o: [String: Any] = ["eventId": eventId, "seq": seq, "kind": kind, "localId": localId, "photoGeneration": photoGeneration]
            if let a = restoredFromActionId { o["restoredFromActionId"] = a }
            if let s = absenceSeq { o["absenceSeq"] = s }
            return o
        }
    }

    struct Plan {
        var events: [Event] = []
        var dropped: [String: String] = [:]   // localId → 为什么没报（只给诊断看，不上传）
        var acks: [String] = []               // 这一轮固定新 token 之后要向服务器确认新代际的 localId
    }

    /// 一轮持久变更记录 → 要上报的事件。
    /// - deleted：fetchPersistentChanges 明确给出的 deletedLocalIdentifiers（唯一的删除证据）。
    /// - touched：inserted ∪ updated。
    /// - presentNow：上报前当场再 fetch 一次，还能取到的。
    /// - ready：本 epoch 已在完整权限下完成基线、整轮权限没变。false 时不产生任何事件（重建期间零新删除项）。
    static func plan(deleted: Set<String>, touched: Set<String>, presentNow: Set<String>, photos: [String: PhotoState],
                     ready: Bool, startSeq: Int, makeId: () -> String = { UUID().uuidString.lowercased() }) -> Plan {
        var p = Plan()
        guard ready else {
            for id in deleted.union(touched) { p.dropped[id] = "baselining" }
            return p
        }
        var seq = startSeq
        // 重新基线的照片：即使这一轮没变化也要当场 fetch 后确认（调用方把它们并进 presentNow 的取数里）
        let rebase = photos.filter { $0.value.needsRebaseline && $0.value.bound }.map { $0.key }
        let ids = deleted.union(touched).union(rebase).sorted()
        for id in ids {
            guard let st = photos[id], st.bound else { p.dropped[id] = "not_bound"; continue }
            let present = presentNow.contains(id)
            if st.needsRebaseline { p.acks.append(id) }
            if present {
                if st.reportedAbsentSeq != nil {
                    // 重新出现：报 present，撤待确认；经本机释放删过的带因果信息
                    let restored = st.releasedActionId
                    p.events.append(Event(seq: seq, kind: "present", localId: id, photoGeneration: st.acceptedGeneration,
                                          restoredFromActionId: restored, absenceSeq: restored == nil ? nil : st.reportedAbsentSeq, eventId: makeId()))
                    seq += 1
                } else if deleted.contains(id) {
                    p.dropped[id] = "present_conflict"      // 记录说删了，当场却还在：不是删除
                } else {
                    p.dropped[id] = "touched"               // 普通编辑 / 收藏：不报
                }
                continue
            }
            // 当场取不到
            guard deleted.contains(id) else { p.dropped[id] = "no_explicit_delete"; continue }   // 只 updated、没明确 deleted：不是删除证据
            if st.needsRebaseline { p.dropped[id] = "stale_generation"; continue }               // 代际已变：旧 token 到本轮的历史删除全部放弃
            if st.reportedAbsentSeq != nil { p.dropped[id] = "already_reported"; continue }
            p.events.append(Event(seq: seq, kind: "deleted", localId: id, photoGeneration: st.acceptedGeneration,
                                  restoredFromActionId: nil, absenceSeq: nil, eventId: makeId()))
            seq += 1
        }
        return p
    }

    // MARK: - 分批分片（§4.2：每片 1–200 条、每批最多 50 片＝10000 条、一轮最多 100 批）

    struct Part: Equatable {
        var batchIndex: Int
        var batchCount: Int
        var partIndex: Int
        var partCount: Int
        var overflowRound: Bool
        var events: [Event]
    }

    enum SplitError: Error, Equatable { case tooMany(Int) }

    static func split(_ events: [Event], partSize: Int = 200, partsPerBatch: Int = 50, maxBatches: Int = 100) throws -> [[Part]] {
        guard !events.isEmpty else { return [] }
        let perBatch = partSize * partsPerBatch
        let batchCount = (events.count + perBatch - 1) / perBatch
        guard batchCount <= maxBatches else { throw SplitError.tooMany(events.count) }
        let overflow = batchCount > 1
        var out: [[Part]] = []
        for b in 0..<batchCount {
            let slice = Array(events[(b * perBatch)..<min(events.count, (b + 1) * perBatch)])
            let partCount = (slice.count + partSize - 1) / partSize
            var parts: [Part] = []
            for i in 0..<partCount {
                parts.append(Part(batchIndex: b, batchCount: batchCount, partIndex: i, partCount: partCount, overflowRound: overflow,
                                  events: Array(slice[(i * partSize)..<min(slice.count, (i + 1) * partSize)])))
            }
            out.append(parts)
        }
        return out
    }

    /// 一片的请求体（§4.2）。roundId / batchId / observedAt 由调用方在读取前持久化，重发时原样。
    static func batchBody(deviceId: String, epoch: Int, roundId: String, batchId: String, observedAt: String, part: Part) -> [String: Any] {
        ["deviceId": deviceId, "epoch": epoch, "roundId": roundId, "batchId": batchId, "batchIndex": part.batchIndex,
         "batchCount": part.batchCount, "partIndex": part.partIndex, "partCount": part.partCount, "overflowRound": part.overflowRound,
         "observedAt": observedAt, "events": part.events.map { $0.json() }]
    }

    enum BatchReply: Equatable {
        case applied(lastAckSeq: Int)
        case receiving
        case sequenceGap(expected: Int)
        case rebaseline(String)             // baseline_required / epoch_conflict：升 epoch 重建
        case stop(String)                   // account_changed / feature_unavailable / 鉴权：这一轮停下，不推进 token
        case conflict(String)               // idempotency_conflict：本机持久化坏了，停下等人看
        case retry                          // 网络 / 5xx：下次原样重发
    }

    static func parseBatchReply(status: Int, body: Any?) -> BatchReply {
        let o = body as? [String: Any] ?? [:]
        let err = o["error"] as? [String: Any]
        let code = err?["code"] as? String ?? ""
        switch status {
        case 200, 201:
            if o["state"] as? String == "applied" { return .applied(lastAckSeq: (o["lastAckSeq"] as? NSNumber)?.intValue ?? 0) }
            return .receiving
        case 409:
            switch code {
            case "sequence_gap": return .sequenceGap(expected: (err?["expectedSeq"] as? NSNumber)?.intValue ?? 0)
            case "baseline_required", "epoch_conflict": return .rebaseline(code)
            case "idempotency_conflict": return .conflict(code)
            default: return .stop(code.isEmpty ? "conflict" : code)
            }
        case 401, 403, 404: return .stop(code.isEmpty ? "http_\(status)" : code)
        case 400, 413: return .conflict(code.isEmpty ? "http_\(status)" : code)
        default: return .retry
        }
    }

    // MARK: - 释放本地空间：范围与状态机（§6）

    struct Scope: Equatable {
        var before: Date?           // nil = 全部
        var keepFavorites: Bool
        var keepAlbums: [String] = []   // 保留相册（本机相册 localIdentifier）：这些相册里的一律不释放（10.14，对应 Immich 官方「Keep albums」）
    }

    /// 网页给的范围：{scope:"all"|"d30"|"y1"|"before", before:ISO, keepFavorites:Bool, keepAlbums:[localIdentifier]}
    static func scope(from p: [String: Any], now: Date) -> Scope? {
        let keep = (p["keepFavorites"] as? Bool) ?? true
        let albums = Array(Set((p["keepAlbums"] as? [String] ?? []).filter { !$0.isEmpty && $0.count < 200 })).sorted().prefix(200)
        switch p["scope"] as? String ?? "all" {
        case "all": return Scope(before: nil, keepFavorites: keep, keepAlbums: Array(albums))
        case "d30": return Scope(before: now.addingTimeInterval(-30 * 86400), keepFavorites: keep, keepAlbums: Array(albums))
        case "y1": return Scope(before: Calendar(identifier: .gregorian).date(byAdding: .year, value: -1, to: now), keepFavorites: keep, keepAlbums: Array(albums))
        case "before":
            guard let s = p["before"] as? String, let d = ISO8601DateFormatter().date(from: s) else { return nil }
            return Scope(before: d, keepFavorites: keep, keepAlbums: Array(albums))
        default: return nil
        }
    }

    static func inScope(created: Date, favorite: Bool, _ s: Scope) -> Bool {
        if s.keepFavorites && favorite { return false }
        if let b = s.before, created >= b { return false }
        return true
    }

    /// 统计用的年龄段：r = 30 天内，m = 30 天到 1 年，o = 1 年以上（对应网页原型的 all / d30 / y1 三档）
    static func ageBucket(created: Date, now: Date) -> String {
        if created >= now.addingTimeInterval(-30 * 86400) { return "r" }
        if let y = Calendar(identifier: .gregorian).date(byAdding: .year, value: -1, to: now), created >= y { return "m" }
        return "o"
    }

    /// 系统删除调用的结果。
    enum SystemResult: Equatable {
        case success
        case cancelled              // 用户在系统确认框点了「不允许」
        case failed(Int)            // 系统报错
        case none                   // 调过 deleteAssets 但没拿到结果（崩溃 / 被杀）
    }

    /// v61 的 local-action result contract requires a fresh `present:true`
    /// fact for an explicit cancellation or system failure. Deleted and
    /// unknown outcomes carry no presence assertion.
    static func actionResultItem(localId: String, outcome: String, present: Bool? = nil) -> [String: Any] {
        var item: [String: Any] = ["localId": localId, "outcome": outcome]
        if (outcome == "cancelled" || outcome == "failed"), present == true {
            item["present"] = true
        }
        return item
    }

    /// 结算每一张：明确 cancelled / failed 必须当场重新取到；取不到又没有系统成功结果的只能 unknown——
    /// 例外：确实调过 deleteAssets、之后当场取不到，按 deleted 结算（docs/34 §6.4 第 4 条「核系统/本机事实」；说明见 PHONESYNC-NATIVE.md）。
    /// changedBefore = 标记之后、调系统删除之前又核一次发现本机变了的：不参与删除，报 cancelled。
    static func settle(targets: [String], changedBefore: Set<String>, invoked: Bool, system: SystemResult, presentAfter: Set<String>) -> [String: String] {
        var out: [String: String] = [:]
        for id in targets {
            let present = presentAfter.contains(id)
            if changedBefore.contains(id) { out[id] = present ? "cancelled" : "unknown"; continue }
            if !invoked { out[id] = present ? "cancelled" : "unknown"; continue }
            switch system {
            case .success: out[id] = present ? "unknown" : "deleted"
            case .cancelled: out[id] = present ? "cancelled" : "unknown"
            case .failed: out[id] = present ? "failed" : "unknown"
            case .none: out[id] = present ? "cancelled" : "deleted"
            }
        }
        return out
    }

    /// 一次释放（可能含多个 ≤200 张的 action）的总体结果，给桥用。
    static func aggregate(_ outcomes: [String]) -> String {
        guard !outcomes.isEmpty else { return "cancelled" }
        let s = Set(outcomes)
        if s == ["deleted"] { return "confirmed" }
        if s == ["cancelled"] { return "cancelled" }
        if s == ["failed"] { return "failed" }
        if s == ["unknown"] { return "unknown" }
        if s.isSubset(of: ["cancelled", "failed"]) { return "failed" }
        return "partial"
    }

    /// 本机释放 action 的状态（手机账本）。只能往前走：
    /// preparing（已存 UUID、准备请求可能发出）→ prepared（服务器回 prepared）→ marked（本机账本已写标记）→ invoked（已调 deleteAssets）
    /// → settled（已算出每张结果、resultId 已存）→ reported（服务器确认）。任一步前出错 → abandoned（没调系统删除，回报 cancelled 或什么都没准备）
    static let actionOrder = ["preparing", "prepared", "marked", "invoked", "settled", "reported"]

    static func canAdvance(from a: String, to b: String) -> Bool {
        if b == "abandoned" { return ["preparing", "prepared", "marked"].contains(a) }
        guard let i = actionOrder.firstIndex(of: a), let j = actionOrder.firstIndex(of: b) else { return false }
        return j == i + 1
    }

    /// 崩溃 / 重启后，各状态的 action 下一步做什么。绝不再调 deleteAssets。
    enum Recovery: Equatable { case askServerThenCancel, reportCancelled, settleFromFacts, resendResult, nothing }

    static func recovery(state: String) -> Recovery {
        switch state {
        case "preparing": return .askServerThenCancel     // 不知道服务器有没有收到：GET 一下，有就报 cancelled
        case "prepared", "marked": return .reportCancelled // 没调系统删除：当场核到还在 → cancelled
        case "invoked": return .settleFromFacts           // 调过系统删除但没结果：按当场存在与否结算
        case "settled": return .resendResult              // 结果算好了、可能没送到：同 resultId 原样重发
        default: return .nothing
        }
    }

    /// 范围列表按 200 切块。
    static func chunks<T>(_ a: [T], _ n: Int = 200) -> [[T]] {
        stride(from: 0, to: a.count, by: n).map { Array(a[$0..<min($0 + n, a.count)]) }
    }
}
