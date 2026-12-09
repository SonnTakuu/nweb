import CryptoKit
import Foundation
import Photos
import UIKit

/// 跟随手机相册（docs/34）的原生一侧：设备登记与基线、删除检测与有序上报、「已安全备份」核对与释放本地空间、连拍甄选的删除标记。
/// 说明与验证情况：ios-wt/phonesync/PHONESYNC-NATIVE.md。纯逻辑在 PhoneSyncCore.swift（有命令行单测）。
///
/// 开关：服务器 `GET /api/photos/backup/config` 里出现 `phoneSync`（NWEB_PHONE_SYNC=on）才工作；
/// 没出现时这里什么都不做：不登记设备、不读变更记录、不往账本写、桥不认 phoneSync.*、caps 里没有 phoneSync（§9.2）。
///
/// 线程：同步轮次在串行队列 `q`；释放在另一条串行队列 `rq`（等系统确认框期间不挡同步）。账本 SQLite 是 FULLMUTEX。
final class PhoneSyncEngine: NSObject {
    static let shared = PhoneSyncEngine()
    static let capsChanged = Notification.Name("NWEBPhoneSyncCapsChanged")

    let q = DispatchQueue(label: "nweb.phonesync")
    private let rq = DispatchQueue(label: "nweb.phonesync.release")
    let store: PSStore
    var onEvent: ((String, [String: Any]) -> Void)?

    private let lock = NSLock()
    private var _phase = "idle"
    private var phase: String { get { lock.lock(); defer { lock.unlock() }; return _phase } set { lock.lock(); _phase = newValue; lock.unlock() } }
    private var running = false, rerun = false
    private var logLines: [String] = []
    private var observing = false
    private var completeTimer: DispatchWorkItem?
    /// 释放预览算过的指纹（localId → 修改时间、manifest、时间）；执行时修改时间没变且 15 分钟内可复用，否则重新读。
    private var fpCache: [String: (mod: Double, manifest: PSCore.Manifest, at: Date)] = [:]

    private override init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        // Do not create a phone-sync ledger while the independent server feature
        // is off. `noteServerConfig` activates it only after config advertises
        // `phoneSync`.
        store = PSStore(directory: base.appendingPathComponent("nweb-phonesync", isDirectory: true), lazyOpen: true)
        super.init()
    }

    // MARK: - 开关与能力

    /// 服务器上次说过开着。只有开着才登记桥、观察相册、参加后台任务。
    var serverOn: Bool { store.get("serverOn") == "1" }
    var protocol2: Bool { store.get("protocol2") == "1" }

    static var capability: [String: Any]? {
        guard shared.serverOn else { return nil }
        return ["version": 1, "detectDeletes": true, "freeUpSpace": true]
    }

    /// 备份引擎读到 backup/config 时调（在备份队列上）；这里自己的轮次也会读。
    func noteServerConfig(_ cfg: [String: Any]) {
        let on = cfg["enabled"] as? Bool == true && cfg["phoneSync"] is [String: Any]
        let p2 = on && PSCore.protocol2(fromConfig: cfg)
        let was = serverOn
        if on {
            store.activate()
            if store.get("installationId") == nil { store.set("installationId", UUID().uuidString.lowercased()) }
        }
        store.set("serverOn", on ? "1" : "0")
        store.set("protocol2", p2 ? "1" : "0")
        let acc = OfflineStore.string(cfg["accountId"]) ?? ""
        if on, let prev = store.get("accountId"), !prev.isEmpty, prev != acc {
            // 换绑：旧域的设备、绑定、清单、释放全部不接管（§2）；安装 UUID 留着，新域里是另一台设备
            log("account changed: wiping phone-sync ledger")
            store.wipe(); store.set("serverOn", "1"); store.set("protocol2", p2 ? "1" : "0")
        }
        if on { store.set("accountId", acc) }
        if was != on {
            log("server phone-sync \(on ? "on" : "off")")
            DispatchQueue.main.async {
                if on { self.attach() } else { self.detach() }
                NotificationCenter.default.post(name: Self.capsChanged, object: nil)
            }
        }
    }

    // MARK: - 启动、前台、观察相册

    /// App 启动时调。开关关着时只挂一个「回前台」观察（便宜：只看一个布尔值）。
    func start() {
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, self.shouldCheckConfiguration else { return }
            self.sync(reason: "foreground") { _ in }
        }
        if serverOn { attach() }
    }

    // After a cold start the phone-sync ledger stays closed until the server confirms the
    // feature. Refresh a previously negotiated installation even when uploads are paused.
    private var shouldCheckConfiguration: Bool {
        serverOn || BackupEngine.shared.ledger.get("protocol") == "2"
    }

    private func attach() {
        guard !observing else { return }
        let st = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard st == .authorized || st == .limited else { return }
        observing = true
        PHPhotoLibrary.shared().register(self)
        rq.async { self.recoverActions() }
    }

    private func detach() {
        guard observing else { return }
        PHPhotoLibrary.shared().unregisterChangeObserver(self)
        observing = false
    }

    // MARK: - 设备（§4.1）

    var deviceId: String? { store.get("deviceId") }
    var epoch: Int { store.int("epoch") ?? 1 }
    var syncState: String { store.get("syncState") ?? "none" }

    /// 给备份引擎读（不排队）：协议 2 上传要带的设备与 epoch。nil = 还没登记好。
    func uploadDevice() -> (id: String, epoch: Int)? {
        guard serverOn, let d = deviceId else { return nil }
        return (d, epoch)
    }

    func revision(_ localId: String) -> Int { store.revision(localId) }
    func isComplete(_ localId: String) -> Bool { store.isComplete(localId, epoch: epoch) }

    /// 备份引擎发现已完整备份的照片又被改了：先标「待核」，释放时重新读指纹；指纹真变了才升修订、标过期（§7 末段）。
    func noteModified(_ localId: String) {
        store.exec("UPDATE photos SET stale=1, updated=? WHERE local_id=?", [Date().timeIntervalSince1970, localId])
    }

    func bumpRevision(_ localId: String) {
        store.upsertPhoto(localId)
        store.exec("UPDATE photos SET rev=rev+1, complete=0, stale=1, updated=? WHERE local_id=?", [Date().timeIntervalSince1970, localId])
        log("revision bumped for one photo (manifest_conflict)")
    }

    /// 服务器说设备 / epoch 不认（403 phone_device_required、409 epoch_conflict）：下一轮重新登记。
    func invalidateDevice() {
        q.async { self.store.set("deviceVerified", nil); self.sync(reason: "reregister") { _ in } }
    }

    private func permissionName() -> String {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: return "full"
        case .limited: return "limited"
        default: return "denied"
        }
    }

    /// 在 q 上。登记（或确认）设备；返回 false = 这一轮做不了。
    private func ensureDevice(_ api: API) -> Bool {
        if deviceId != nil, store.get("deviceVerified") == "1" { return true }
        let body: [String: Any] = ["installationId": store.get("installationId") ?? "", "deviceName": String(UIDeviceName.value.prefix(80)),
                                   "epoch": store.int("epoch") ?? 1, "permission": permissionName(), "syncState": "baselining"]
        let (c, b) = api.call("POST", "devices", body)
        guard c == 200 || c == 201, let o = b as? [String: Any], let id = OfflineStore.string(o["deviceId"]) else {
            note("register_\(c)\(Self.code(b).map { "_" + $0 } ?? "")"); return false
        }
        let srvEpoch = (o["epoch"] as? NSNumber)?.intValue ?? 1
        if deviceId != id || store.int("epoch") != srvEpoch {
            // 新设备，或服务器的 epoch 与本机不同：按服务器的来；本机绑定作废（属于 device+epoch）
            store.set("deviceId", id); store.setInt("epoch", srvEpoch)
            store.resetForEpoch(srvEpoch)
            store.set("token", nil)
            store.set("syncState", "baselining")
            BackupEngine.shared.invalidateReceipts()
        }
        let ack = (o["lastAckSeq"] as? NSNumber)?.intValue ?? 0
        store.setInt("lastAckSeq", ack)
        if (store.int("nextSeq") ?? 0) <= ack { store.setInt("nextSeq", ack + 1) }
        store.set("deviceVerified", "1")
        log("device registered (epoch \(srvEpoch), state \(o["syncState"] as? String ?? "?"))")
        BackupEngine.shared.kick(reason: "phone-device")
        return true
    }

    /// 升 epoch、进入重建（§4.1 PUT state：epoch 恰好 +1、先 baselining）。
    private func bumpEpoch(_ api: API, reason: String) -> Bool {
        guard let d = deviceId else { return false }
        let next = epoch + 1
        let (c, b) = api.call("PUT", "devices/\(d)/state", ["epoch": next, "permission": permissionName(), "syncState": "baselining"])
        if c == 409, Self.code(b) == "epoch_conflict" {
            // 服务器的 epoch 与本机不一致：重新登记拿服务器的值，下一轮再升
            store.set("deviceVerified", nil); note("epoch_conflict"); return false
        }
        guard c == 200 else { note("epoch_\(c)"); return false }
        store.setInt("epoch", next)
        store.resetForEpoch(next)
        store.set("token", nil)
        store.set("syncState", "baselining")
        store.setInt("nextSeq", 1)
        store.setInt("lastAckSeq", 0)
        BackupEngine.shared.invalidateReceipts()
        log("epoch -> \(next) (\(reason)); baselining, zero new deletions until ready")
        return true
    }

    // MARK: - 同步一轮（§8）

    struct API {
        let origin: URL
        let cookie: String
        func call(_ method: String, _ path: String, _ json: Any? = nil) -> (Int, Any?) {
            let (c, b, _) = BackupAuth.request(method, origin, "/api/photos/phone-sync/" + path, cookie: cookie, json: json, timeout: 25)
            return (c, b)
        }
    }

    static func code(_ body: Any?) -> String? { ((body as? [String: Any])?["error"] as? [String: Any])?["code"] as? String }

    private func session() -> API? {
        guard let origin = BackupAuth.origin(saved: BackupEngine.shared.ledger.get("origin")) else { return nil }
        let sem = DispatchSemaphore(value: 0)
        var cookie: String?
        BackupAuth.cookieHeader(for: origin) { cookie = $0; sem.signal() }
        _ = sem.wait(timeout: .now() + 6)
        guard let cookie else { return nil }
        return API(origin: origin, cookie: cookie)
    }

    /// 触发一轮（前台、相册变化、桥、调试菜单、后台任务）。budget：后台任务给的秒数，到点就收尾（未 applied 不推进 token）。
    func sync(reason: String, budget: TimeInterval? = nil, done: @escaping ([String: Any]) -> Void) {
        q.async {
            if self.running { self.rerun = true; return done(["busy": true]) }
            self.running = true
            let deadline = budget.map { Date().addingTimeInterval($0) }
            let r = self.round(reason: reason, deadline: deadline)
            self.running = false
            self.phase = "idle"
            self.store.set("lastRound", PSStore.json(r.merging(["at": Self.iso(Date()), "reason": reason]) { a, _ in a }))
            done(r)
            if (r["changed"] as? Bool) == true { self.emit("phoneSync.changed", [:]) }
            if self.rerun { self.rerun = false; self.q.asyncAfter(deadline: .now() + 2) { self.sync(reason: "rerun") { _ in } } }
        }
    }

    /// 后台任务（BackgroundSync 里与套图、备份同时跑）。开关关着直接返回，不算后台参与者。
    func backgroundRun(budget: TimeInterval?, done: @escaping () -> Void) {
        guard shouldCheckConfiguration else { return done() }
        sync(reason: "background", budget: budget) { _ in done() }
    }

    private func round(reason: String, deadline: Date?) -> [String: Any] {
        phase = "config"
        guard let api = session() else { note("not_logged_in"); return ["result": "not_logged_in"] }
        let (cc, cb, _) = BackupAuth.request("GET", api.origin, "/api/photos/backup/config", cookie: api.cookie)
        guard cc == 200, let cfg = cb as? [String: Any] else { note("config_\(cc)"); return ["result": "server_unavailable"] }
        if cfg["enabled"] as? Bool == true, let previous = BackupEngine.shared.ledger.get("accountId"),
           !previous.isEmpty, previous != OfflineStore.string(cfg["accountId"]) {
            noteServerConfig([:])
            return ["result": "account_changed"]
        }
        noteServerConfig(cfg)
        guard serverOn else { return ["result": "off"] }
        guard ensureDevice(api) else { return ["result": "device_pending"] }
        rq.async { self.recoverActions(api: api) }

        let perm = permissionName()
        if perm != "full" {
            // 失去完整权限：丢弃未提交的删除、标 suspended；恢复 full 时升 epoch 重建（§8 第二条、§9.2 矩阵）
            if syncState != "suspended" {
                store.exec("DELETE FROM outbox"); store.exec("DELETE FROM rounds")
                if let d = deviceId { _ = api.call("PUT", "devices/\(d)/state", ["epoch": epoch, "permission": perm, "syncState": "suspended"]) }
                store.set("syncState", "suspended"); store.set("token", nil)
                log("permission \(perm): suspended, unsent deletions dropped")
            }
            return ["result": "suspended", "permission": perm]
        }
        if syncState == "suspended" || syncState == "none" {
            guard bumpEpoch(api, reason: "permission restored") else { return ["result": "epoch_failed"] }
        }
        if syncState == "baselining" || store.get("token") == nil {
            return baseline(api)
        }
        return consume(api, deadline: deadline)
    }

    /// 重建基线：先固定新 token（之前的缺失一概不补），再登记 complete，最后告诉服务器 ready。
    private func baseline(_ api: API) -> [String: Any] {
        phase = "baseline"
        guard let d = deviceId else { return ["result": "device_pending"] }
        if store.get("token") == nil {
            guard let tok = Self.archive(PHPhotoLibrary.shared().currentChangeToken) else { note("token_archive"); return ["result": "token_failed"] }
            store.set("token", tok)
            store.set("syncState", "baselining")
            log("baseline token captured (epoch \(epoch))")
        }
        let c = completePending(api)
        guard permissionName() == "full" else { return ["result": "suspended"] }
        let (pc, pb) = api.call("PUT", "devices/\(d)/state", ["epoch": epoch, "permission": "full", "syncState": "ready",
                                                              "baselineCompletedAt": Self.iso(Date())])
        guard pc == 200 else {
            note("ready_\(pc)\(Self.code(pb).map { "_" + $0 } ?? "")")
            if Self.code(pb) == "epoch_conflict" { store.set("deviceVerified", nil) }
            return ["result": "baselining", "completed": c]
        }
        store.set("syncState", "ready")
        store.set("lastSyncedAt", Self.iso(Date()))
        log("baseline ready (epoch \(epoch), \(c) photos bound this pass)")
        return ["result": "ready", "completed": c, "changed": true]
    }

    private func consume(_ api: API, deadline: Date?) -> [String: Any] {
        guard let d = deviceId else { return ["result": "device_pending"] }
        // ① 先把上次没送完的原样送完（同 batch / seq，不重新读变更记录）
        if store.openRound() != nil {
            let r = sendOutbox(api, deadline: deadline)
            if r != "applied" { return ["result": r] }
        }
        // ② 登记 complete（新备份好的照片）
        let completed = completePending(api)
        // ③ 拿齐代际状态再消费历史（§4.1 GET state，分页到底）
        phase = "state"
        var rebase: [String: Int] = [:]          // bindingId → photoGeneration
        var cursor: String?
        repeat {
            let path = "devices/\(d)/state?limit=200" + (cursor.map { "&cursor=" + ($0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "") } ?? "")
            let (c, b) = api.call("GET", path)
            guard c == 200, let o = b as? [String: Any] else {
                if c == 409 { return rebuildOn(api, Self.code(b) ?? "state_conflict") }
                note("state_\(c)"); return ["result": "server_unavailable"]
            }
            for it in o["items"] as? [[String: Any]] ?? [] where (it["needsRebaseline"] as? Bool) == true {
                if let bid = it["bindingId"] as? String { rebase[bid] = (it["photoGeneration"] as? NSNumber)?.intValue ?? 1 }
            }
            cursor = o["nextCursor"] as? String
        } while cursor != nil
        for (binding, generation) in rebase {
            store.exec("UPDATE photos SET needs_rebase=1, photo_gen=? WHERE binding_id=?", [generation, binding])
        }

        // ④ 读持久变更记录
        phase = "changes"
        guard let tokS = store.get("token"), let tok = Self.unarchive(tokS) else { store.set("token", nil); return baseline(api) }
        let permBefore = permissionName()
        var deleted = Set<String>(), touched = Set<String>()
        var target: PHPersistentChangeToken?
        do {
            for ch in try PHPhotoLibrary.shared().fetchPersistentChanges(since: tok) {
                let det = try ch.changeDetails(for: PHObjectType.asset)
                deleted.formUnion(det.deletedLocalIdentifiers)
                touched.formUnion(det.insertedLocalIdentifiers); touched.formUnion(det.updatedLocalIdentifiers)
                for id in det.updatedLocalIdentifiers { noteModified(id) }
                target = ch.changeToken
            }
        } catch {
            let e = error as NSError
            let why = e.code == PHPhotosError.persistentChangeTokenExpired.rawValue ? "token_expired"
                : (e.code == PHPhotosError.persistentChangeDetailsUnavailable.rawValue ? "details_unavailable" : "changes_\(e.code)")
            log("persistent changes unusable (\(why)); rebuilding baseline")
            return rebuildOn(api, why)
        }
        if !deleted.isEmpty || !touched.isEmpty {
            log("changes since token: \(deleted.count) deleted, \(touched.count) inserted/updated (counts only)")   // 实验 E1 记录用；不记 localId
        }
        let rebaseIds = store.rows("SELECT local_id FROM photos WHERE needs_rebase=1 AND complete=1").compactMap { $0["local_id"] as? String }
        let ask = deleted.union(touched).union(rebaseIds)
        var presentNow = Set<String>()
        if !ask.isEmpty {
            let o = PHFetchOptions(); o.includeHiddenAssets = true
            for chunk in PSCore.chunks(Array(ask), 500) {
                PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: o).enumerateObjects { a, _, _ in presentNow.insert(a.localIdentifier) }
            }
        }
        guard permBefore == "full", permissionName() == "full" else { return ["result": "permission_changed"] }   // 整轮权限必须没变
        let states = store.photoStates(Array(ask))
        let start = store.int("nextSeq") ?? 1
        let plan = PSCore.plan(deleted: deleted, touched: touched, presentNow: presentNow, photos: states, ready: syncState == "ready", startSeq: start)
        if !plan.dropped.isEmpty { log("not reported: \(Dictionary(grouping: plan.dropped.values, by: { $0 }).mapValues { $0.count })") }
        let targetTok = target.flatMap(Self.archive) ?? tokS
        if plan.events.isEmpty {
            store.set("token", targetTok)
            store.set("lastSyncedAt", Self.iso(Date()))
            let a = sendAcks(api, ids: plan.acks)
            return ["result": "ok", "events": 0, "acked": a, "completed": completed, "changed": completed > 0 || a > 0,
                    "observed": ["deleted": deleted.count, "touched": touched.count]]
        }
        // ⑤ 先持久化整轮（目标 token、批次、片、事件），再送
        let batches: [[PSCore.Part]]
        do { batches = try PSCore.split(plan.events) } catch { note("round_too_large"); return rebuildOn(api, "round_too_large") }
        let roundId = UUID().uuidString.lowercased()
        let observed = Self.iso(Date())
        store.transaction {
            store.exec("INSERT INTO rounds(round_id, epoch, target_token, acks, created) VALUES(?,?,?,?,?)",
                       [roundId, epoch, targetTok, PSStore.json(plan.acks), Date().timeIntervalSince1970])
            for parts in batches {
                let bid = UUID().uuidString.lowercased()
                for p in parts {
                    store.exec("INSERT INTO outbox(batch_id, part_index, round_id, epoch, batch_index, batch_count, part_count, overflow, observed_at, events) VALUES(?,?,?,?,?,?,?,?,?,?)",
                               [bid, p.partIndex, roundId, epoch, p.batchIndex, p.batchCount, p.partCount, p.overflowRound, observed, PSStore.json(p.events.map { $0.json() })])
                }
            }
            store.setInt("nextSeq", start + plan.events.count)
        }
        log("round: \(plan.events.filter { $0.kind == "deleted" }.count) deleted, \(plan.events.filter { $0.kind == "present" }.count) present, \(plan.dropped.count) not reported")
        let r = sendOutbox(api, deadline: deadline)
        return ["result": r, "events": plan.events.count, "completed": completed, "changed": r == "applied"]
    }

    /// 服务器 / 本机要求重建：升 epoch，零新删除项。
    private func rebuildOn(_ api: API, _ why: String) -> [String: Any] {
        note(why)
        guard bumpEpoch(api, reason: why) else { return ["result": "epoch_failed", "why": why] }
        return baseline(api)
    }

    /// 送 outbox 里没 applied 的片；全部批次 applied 后，在一个事务里提交 token / 回执 / 每张照片的缺失记录，清 outbox。
    private func sendOutbox(_ api: API, deadline: Date?) -> String {
        guard let d = deviceId, let round = store.openRound(), let roundId = round["round_id"] as? String else { return "applied" }
        if Int(round["epoch"] as? Int64 ?? 0) != epoch { store.exec("DELETE FROM outbox"); store.exec("DELETE FROM rounds"); return "applied" }
        phase = "report"
        let fetchOptions = PHFetchOptions()
        fetchOptions.includeHiddenAssets = true
        for part in store.pendingParts() {
            if let dl = deadline, Date() > dl { return "deadline" }
            guard let bid = part["batch_id"] as? String, let evs = PSStore.parse(part["events"]) as? [[String: Any]] else { continue }
            // A stored part may be replayed days later. Never post stale absence/presence
            // evidence. If the original already committed, retain its receipt and let the
            // following PhotoKit window report the restoration with the next sequence.
            guard permissionName() == "full" else {
                store.set("syncState", "suspended")
                return "permission_changed"
            }
            let identifiers = evs.compactMap { $0["localId"] as? String }
            var present = Set<String>()
            PHAsset.fetchAssets(withLocalIdentifiers: identifiers, options: fetchOptions)
                .enumerateObjects { asset, _, _ in present.insert(asset.localIdentifier) }
            guard permissionName() == "full" else {
                store.set("syncState", "suspended")
                return "permission_changed"
            }
            if !PSCore.matchesPresence(events: evs, present: present) {
                let (code, receipt) = api.call("GET", "changes/batches/\(bid)?deviceId=\(d)&epoch=\(epoch)")
                if code == 200, let result = receipt as? [String: Any], result["state"] as? String == "applied" {
                    store.exec("UPDATE outbox SET applied=1 WHERE batch_id=?", [bid])
                    if let ack = (result["lastAckSeq"] as? NSNumber)?.intValue { store.setInt("lastAckSeq", ack) }
                    continue
                }
                guard code == 404 || code == 200 else { return "receipt_unavailable" }
                return rebuildOn(api, "presence_changed")["result"] as? String ?? "rebuilt"
            }
            let body: [String: Any] = ["deviceId": d, "epoch": epoch, "roundId": roundId, "batchId": bid,
                                       "batchIndex": Int(part["batch_index"] as? Int64 ?? 0), "batchCount": Int(part["batch_count"] as? Int64 ?? 1),
                                       "partIndex": Int(part["part_index"] as? Int64 ?? 0), "partCount": Int(part["part_count"] as? Int64 ?? 1),
                                       "overflowRound": (part["overflow"] as? Int64 ?? 0) == 1, "observedAt": part["observed_at"] as? String ?? Self.iso(Date()),
                                       "events": evs]
            let (c, b) = api.call("POST", "changes/batches", body)
            switch PSCore.parseBatchReply(status: c, body: b) {
            case .applied(let ack):
                store.exec("UPDATE outbox SET applied=1 WHERE batch_id=?", [bid])
                store.setInt("lastAckSeq", ack)
                logIgnored(b)
            case .receiving:
                store.exec("UPDATE outbox SET applied=1 WHERE batch_id=? AND part_index=?", [bid, part["part_index"]])
                store.exec("UPDATE outbox SET applied=0 WHERE batch_id=? AND part_index>?", [bid, part["part_index"]])   // 其余片仍要送
            case .sequenceGap(let expected):
                // 服务器少了更早的事件：本机只在 applied 后才清 outbox，所以这表示服务器状态和本机对不上（例如服务端数据被重置）。
                // 不猜、不重编号：查一下这批是否其实已应用；否则升 epoch 重建（漏问只会让服务器多留照片）。
                let (gc, gb) = api.call("GET", "changes/batches/\(bid)?deviceId=\(d)&epoch=\(epoch)")
                if gc == 200, (gb as? [String: Any])?["state"] as? String == "applied" { store.exec("UPDATE outbox SET applied=1 WHERE batch_id=?", [bid]); continue }
                log("sequence_gap (server expects \(expected)); rebuilding")
                _ = rebuildOn(api, "sequence_gap")
                return "rebuilt"
            case .rebaseline(let why):
                _ = rebuildOn(api, why)
                return "rebuilt"
            case .stop(let why):
                note(why); return "stopped_" + why
            case .conflict(let why):
                note(why); return "conflict_" + why
            case .retry:
                note("batch_\(c)"); return "retry"
            }
        }
        guard store.pendingParts().isEmpty else { return "receiving" }
        // 全部 applied：一次提交
        let events = store.rows("SELECT events FROM outbox WHERE round_id=?", [roundId]).flatMap { (PSStore.parse($0["events"]) as? [[String: Any]]) ?? [] }
        let acks = PSStore.parse(round["acks"]) as? [String] ?? []
        store.transaction {
            store.set("token", round["target_token"] as? String)
            for e in events {
                guard let id = e["localId"] as? String, let seq = (e["seq"] as? NSNumber)?.intValue else { continue }
                if e["kind"] as? String == "deleted" {
                    store.exec("UPDATE photos SET absent_seq=?, updated=? WHERE local_id=?", [seq, Date().timeIntervalSince1970, id])
                } else {
                    // 重新出现：缺失记录清掉；释放动作是否结束由服务器按 §2.3 第 4 条判断，本机只把「已确认」的标记放下
                    store.exec("UPDATE photos SET absent_seq=NULL, action_id=CASE WHEN action_state='confirmed' THEN NULL ELSE action_id END, action_state=CASE WHEN action_state='confirmed' THEN NULL ELSE action_state END, updated=? WHERE local_id=?",
                               [Date().timeIntervalSince1970, id])
                }
            }
            store.exec("DELETE FROM outbox WHERE round_id=?", [roundId])
            store.exec("DELETE FROM rounds WHERE round_id=?", [roundId])
            store.set("lastSyncedAt", Self.iso(Date()))
        }
        _ = sendAcks(api, ids: acks)
        return "applied"
    }

    private func logIgnored(_ b: Any?) {
        guard let o = b as? [String: Any] else { return }
        let ign = (o["ignored"] as? [[String: Any]] ?? []).compactMap { $0["reason"] as? String }
        log("batch applied: created \(o["created"] ?? 0), withdrawn \(o["withdrawn"] ?? 0), ignored \(ign.count) \(Set(ign).sorted())")
    }

    /// 固定新 token 之后，确认这些照片的新代际（§4.1 generationAcks，每次 ≤200，服务器 CAS）。
    private func sendAcks(_ api: API, ids: [String]) -> Int {
        guard let d = deviceId, !ids.isEmpty else { return 0 }
        var n = 0
        let st = store.photoStates(ids)
        let rows = ids.compactMap { id -> (String, String, Int)? in
            guard let r = store.photo(id), let bid = r["binding_id"] as? String, st[id]?.needsRebaseline == true else { return nil }
            return (id, bid, Int(r["photo_gen"] as? Int64 ?? 1))
        }
        // Use the generation captured BEFORE reading this PhotoKit window; the server's CAS
        // must reject any later change until a new baseline for that generation is captured.
        for chunk in PSCore.chunks(rows, 200) {
            let acks = chunk.map { ["bindingId": $0.1, "expectedGeneration": $0.2] as [String: Any] }
            let (c, b) = api.call("PUT", "devices/\(d)/state", ["epoch": epoch, "permission": "full", "syncState": "ready", "generationAcks": acks])
            guard c == 200, let o = b as? [String: Any] else { note("ack_\(c)"); continue }   // 409 state_conflict：这批不写，下一轮再来
            for a in o["acked"] as? [[String: Any]] ?? [] {
                guard let bid = a["bindingId"] as? String, let g = (a["photoGeneration"] as? NSNumber)?.intValue else { continue }
                store.exec("UPDATE photos SET accepted_gen=?, photo_gen=?, needs_rebase=0 WHERE binding_id=?", [g, g, bid]); n += 1
            }
        }
        return n
    }

    // MARK: - 整张备份完成（§7 backups/complete）

    /// 备份引擎有资源传完 / 核实了：过几秒集中登记一次。
    func backupProgressed() {
        guard serverOn else { return }
        q.async {
            self.completeTimer?.cancel()
            let w = DispatchWorkItem {
                guard let api = self.session() else { return }
                if self.completePending(api) > 0 { self.emit("phoneSync.changed", [:]) }
            }
            self.completeTimer = w
            self.q.asyncAfter(deadline: .now() + 5, execute: w)
        }
    }

    /// 账本里所有资源都已在本 epoch / 本修订下核实（上传或 verified skip）、本 epoch 还没 complete、手机上还在的照片 → complete。
    @discardableResult
    private func completePending(_ api: API) -> Int {
        guard let d = deviceId else { return 0 }
        let ep = epoch
        let ledger = BackupEngine.shared.ledger
        let rows = ledger.rows("SELECT local_id, resource, sha1, size, modified, state, receipt FROM items ORDER BY local_id")
        var byId: [String: [[String: Any]]] = [:]
        for r in rows { if let id = r["local_id"] as? String { byId[id, default: []].append(r) } }
        var ready: [(String, PSCore.Manifest, Int)] = []
        for (id, rs) in byId {
            if store.isComplete(id, epoch: ep) { continue }
            let rev = store.revision(id)
            let want = "e\(ep)r\(rev)"
            guard rs.allSatisfy({ ["done", "skipped"].contains($0["state"] as? String ?? "") && ($0["receipt"] as? String) == want }) else { continue }
            let names = rs.compactMap { $0["resource"] as? String }
            let m = PSCore.manifest(isLive: names.contains { $0.hasPrefix("live") }, isVideo: names.contains { $0.hasPrefix("video") },
                                    hasAdjustments: names.contains { $0.hasSuffix(PSCore.currentSuffix) },
                                    rows: rs.map { ($0["resource"] as? String ?? "", $0["sha1"] as? String, $0["size"] as? Int64 ?? 0) })
            if !m.localProblems().isEmpty { continue }
            ready.append((id, m, rev))
        }
        guard !ready.isEmpty else { return 0 }
        // PhotoKit defines which representations are required. A missing current resource
        // must not turn an edited asset into a seemingly complete unedited photo.
        let fetch = PHFetchOptions()
        fetch.includeHiddenAssets = true
        var verifiedIDs = Set<String>()
        let manifests = Dictionary(uniqueKeysWithValues: ready.map { ($0.0, $0.1) })
        for chunk in PSCore.chunks(ready.map { $0.0 }, 500) {
            PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: fetch).enumerateObjects { asset, _, _ in
                let id = asset.localIdentifier
                guard let m = manifests[id], let rows = byId[id] else { return }
                let required = Self.picks(for: asset)
                let kind = required.isLive ? "live" : (required.isVideo ? "video" : "photo")
                guard m.kind == kind, m.hasAdjustments == required.hasAdjustments,
                      Set(required.resources.map { $0.0 }) == Set(rows.compactMap { $0["resource"] as? String }) else { return }
                if let modified = asset.modificationDate ?? asset.creationDate,
                   rows.contains(where: { $0["modified"] as? Double != modified.timeIntervalSince1970 }) { return }
                verifiedIDs.insert(id)
            }
        }
        let todo = ready.filter { verifiedIDs.contains($0.0) }
        var n = 0
        phase = "complete"
        for chunk in PSCore.chunks(todo, 200) {
            let items = chunk.map { ["localId": $0.0, "manifestRevision": $0.2, "manifest": $0.1.json()] as [String: Any] }
            let (c, b) = api.call("POST", "backups/complete", ["deviceId": d, "epoch": ep, "items": items])
            if c == 409, Self.code(b) == "manifest_conflict", chunk.count > 1 {
                // 不知道是哪一张：逐张再来
                for one in chunk { n += completeOne(api, d, ep, one) }
                continue
            }
            if c == 409, Self.code(b) == "manifest_conflict", let one = chunk.first { bumpRevision(one.0); continue }
            if c == 409, Self.code(b) == "epoch_conflict" { store.set("deviceVerified", nil); note("epoch_conflict"); break }
            guard c == 200, let res = (b as? [String: Any])?["results"] as? [[String: Any]] else { note("complete_\(c)"); break }
            n += applyComplete(res, chunk)
        }
        if n > 0 { log("complete: \(n) photos bound") }
        return n
    }

    private func completeOne(_ api: API, _ d: String, _ ep: Int, _ one: (String, PSCore.Manifest, Int)) -> Int {
        let (c, b) = api.call("POST", "backups/complete", ["deviceId": d, "epoch": ep, "items": [["localId": one.0, "manifestRevision": one.2, "manifest": one.1.json()]]])
        if c == 409, Self.code(b) == "manifest_conflict" { bumpRevision(one.0); return 0 }
        guard c == 200, let res = (b as? [String: Any])?["results"] as? [[String: Any]] else { return 0 }
        return applyComplete(res, [one])
    }

    private func applyComplete(_ res: [[String: Any]], _ chunk: [(String, PSCore.Manifest, Int)]) -> Int {
        var n = 0
        let byId = Dictionary(uniqueKeysWithValues: chunk.map { ($0.0, $0) })
        for r in res {
            guard let id = r["localId"] as? String, let it = byId[id] else { continue }
            if r["state"] as? String == "complete", let bid = r["bindingId"] as? String {
                let g = (r["photoGeneration"] as? NSNumber)?.intValue ?? 1
                let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject
                store.upsertPhoto(id)
                store.exec("""
                UPDATE photos SET epoch=?, complete=1, stale=0, binding_id=?, photo_gen=?, accepted_gen=?, manifest=?, fingerprint=?, rev=?,
                  created=?, favorite=?, bytes=?, modified=?, updated=? WHERE local_id=?
                """, [epoch, bid, g, g, PSStore.json(it.1.json()), it.1.fingerprint, it.2,
                      (a?.creationDate ?? Date()).timeIntervalSince1970, a?.isFavorite ?? false, it.1.estimatedBytes,
                      (a?.modificationDate ?? Date()).timeIntervalSince1970, Date().timeIntervalSince1970, id])
                n += 1
            } else {
                log("complete incomplete: \((r["reasons"] as? [String] ?? []).joined(separator: ","))")
            }
        }
        return n
    }

    // MARK: - 释放本地空间（§6）

    /// 本机估算（不问服务器、不读原件）：已在本 epoch 完整备份的照片，按年龄段 / 收藏分组的张数与大小；还没备份完的张数。
    func releaseStats(_ done: @escaping ([String: Any]) -> Void) {
        rq.async {
            let now = Date()
            var b: [String: [String: Int64]] = ["r": ["n": 0, "fav": 0, "bytes": 0, "favBytes": 0], "m": ["n": 0, "fav": 0, "bytes": 0, "favBytes": 0], "o": ["n": 0, "fav": 0, "bytes": 0, "favBytes": 0]]
            for r in self.store.rows("SELECT created, favorite, bytes FROM photos WHERE complete=1 AND epoch=? AND (action_state IS NULL OR action_state NOT IN ('prepared','unknown','confirmed'))", [self.epoch]) {
                let k = PSCore.ageBucket(created: Date(timeIntervalSince1970: r["created"] as? Double ?? 0), now: now)
                let fav = (r["favorite"] as? Int64 ?? 0) == 1, by = r["bytes"] as? Int64 ?? 0
                b[k]!["n"]! += 1; b[k]!["bytes"]! += by
                if fav { b[k]!["fav"]! += 1; b[k]!["favBytes"]! += by }
            }
            let total = PHAsset.fetchAssets(with: nil).count
            let bound = self.store.counts(epoch: self.epoch)["bound"] ?? 0
            done(["buckets": b, "notBackedUp": max(0, total - bound), "stale": self.store.counts(epoch: self.epoch)["stale"] ?? 0,
                  "estimate": true, "noticeAcknowledged": self.store.get("noticeAck") == "1", "permission": self.permissionName(),
                  "syncState": self.syncState])
        }
    }

    /// 选出范围内的候选（本机账本，本 epoch 已完整备份）。keptByAlbum = 按日期/收藏本该释放、但在「保留相册」里而被留下的张数。
    private func candidates(_ p: [String: Any]) -> [String]? { scopedCandidates(p)?.ids }

    private func scopedCandidates(_ p: [String: Any]) -> (ids: [String], keptByAlbum: Int)? {
        if let ids = p["localIds"] as? [String] { return (Array(Set(ids.filter { !$0.isEmpty && $0.count < 200 })).sorted(), 0) }
        guard let s = PSCore.scope(from: p, now: Date()) else { return nil }
        let inScope = store.rows("SELECT local_id, created, favorite FROM photos WHERE complete=1 AND epoch=? AND (action_state IS NULL OR action_state NOT IN ('prepared','unknown','confirmed')) ORDER BY created", [epoch])
            .filter { PSCore.inScope(created: Date(timeIntervalSince1970: $0["created"] as? Double ?? 0), favorite: ($0["favorite"] as? Int64 ?? 0) == 1, s) }
            .compactMap { $0["local_id"] as? String }
        guard !s.keepAlbums.isEmpty else { return (inScope, 0) }
        var kept = Set<String>()
        PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: s.keepAlbums, options: nil).enumerateObjects { c, _, _ in
            PHAsset.fetchAssets(in: c, options: nil).enumerateObjects { a, _, _ in kept.insert(a.localIdentifier) }
        }
        let ids = inScope.filter { !kept.contains($0) }
        return (ids, inScope.count - ids.count)
    }

    /// 重新读一张的原片 / 当前版真实指纹与大小（允许从 iCloud 下载原件）。修改时间没变且 15 分钟内算过的复用。
    private func freshManifest(_ a: PHAsset, allowCache: Bool) -> PSCore.Manifest? {
        let mod = (a.modificationDate ?? .distantPast).timeIntervalSince1970
        if allowCache, let c = fpCache[a.localIdentifier], c.mod == mod, Date().timeIntervalSince(c.at) < 900 { return c.manifest }
        let picks = Self.picks(for: a)
        var rows: [(name: String, sha1: String?, bytes: Int64)] = []
        for (name, r) in picks.resources {
            guard let (sha, n) = Self.hash(r) else { return nil }
            rows.append((name, sha, n))
        }
        let m = PSCore.manifest(isLive: picks.isLive, isVideo: picks.isVideo, hasAdjustments: picks.hasAdjustments, rows: rows)
        fpCache[a.localIdentifier] = (mod, m, Date())
        return m
    }

    /// 核对：本机重读 → 与已备份的 manifest 比 → 服务器 safe-backup/check。返回可删的（带 checkId）和排除的（带原因）。
    private func check(_ api: API, ids: [String], allowCache: Bool, progress: (Int, Int) -> Void) -> (safe: [(String, Int, String, Int64)], excluded: [[String: Any]]) {
        guard let d = deviceId else { return ([], ids.map { ["localId": $0, "reasons": ["device_pending"]] }) }
        var safe: [(String, Int, String, Int64)] = [], excluded: [[String: Any]] = []
        var assets: [String: PHAsset] = [:]
        for chunk in PSCore.chunks(ids, 500) {
            PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: nil).enumerateObjects { a, _, _ in assets[a.localIdentifier] = a }
        }
        var toAsk: [(String, Int, PSCore.Manifest)] = []
        for (i, id) in ids.enumerated() {
            progress(i, ids.count)
            guard let a = assets[id] else { excluded.append(["localId": id, "reasons": ["missing_local"]]); continue }
            guard let row = store.photo(id), (row["complete"] as? Int64 ?? 0) == 1, Int(row["epoch"] as? Int64 ?? 0) == epoch else {
                excluded.append(["localId": id, "reasons": ["not_backed_up"]]); continue
            }
            guard let m = freshManifest(a, allowCache: allowCache) else { excluded.append(["localId": id, "reasons": ["read_failed"]]); continue }
            let rev = Int(row["rev"] as? Int64 ?? 1)
            if m.fingerprint != row["fingerprint"] as? String {
                // 备份之后本机内容变了：升修订、标过期，不能释放（第二步才自动跟随）
                if row["changed_fingerprint"] as? String != m.fingerprint {
                    store.exec("UPDATE photos SET rev=rev+1, stale=1, changed_fingerprint=?, updated=? WHERE local_id=?",
                               [m.fingerprint, Date().timeIntervalSince1970, id])
                }
                excluded.append(["localId": id, "reasons": ["local_changed"]]); continue
            }
            if !m.localProblems().isEmpty { excluded.append(["localId": id, "reasons": m.localProblems()]); continue }
            store.exec("UPDATE photos SET stale=0, changed_fingerprint=NULL WHERE local_id=?", [id])
            toAsk.append((id, rev, m))
        }
        for chunk in PSCore.chunks(toAsk, 200) {
            let items = chunk.map { ["localId": $0.0, "manifestRevision": $0.1, "manifest": $0.2.json()] as [String: Any] }
            let (c, b) = api.call("POST", "safe-backup/check", ["deviceId": d, "epoch": epoch, "items": items])
            guard c == 200, let res = (b as? [String: Any])?["results"] as? [[String: Any]] else {
                for it in chunk { excluded.append(["localId": it.0, "reasons": [Self.code(b) ?? "verification_unavailable"]]) }
                continue
            }
            let byId = Dictionary(uniqueKeysWithValues: chunk.map { ($0.0, $0) })
            for r in res {
                guard let id = r["localId"] as? String, let it = byId[id] else { continue }
                if r["safe"] as? Bool == true, let cid = r["checkId"] as? String {
                    safe.append((id, (r["manifestRevision"] as? NSNumber)?.intValue ?? it.1, cid, (r["estimatedBytes"] as? NSNumber)?.int64Value ?? it.2.estimatedBytes))
                } else {
                    excluded.append(["localId": id, "reasons": r["reasons"] as? [String] ?? ["not_safe"]])
                }
            }
        }
        return (safe, excluded)
    }

    /// 桥：phoneSync.release.preview。只核对、展示，不能拿它的结果直接删。
    func releasePreview(_ p: [String: Any], _ done: @escaping ([String: Any]) -> Void) {
        rq.async {
            guard self.permissionName() == "full" else { return done(["error": "permission_required"]) }
            guard self.syncState == "ready" else { return done(["error": "baseline_required"]) }
            guard let scoped = self.scopedCandidates(p) else { return done(["error": "bad_request"]) }
            let ids = scoped.ids
            let limit = min(max((p["limit"] as? NSNumber)?.intValue ?? 2000, 1), 2000)
            let pick = Array(ids.prefix(limit))
            guard let api = self.session() else { return done(["error": "not_logged_in"]) }
            let (safe, excluded) = self.check(api, ids: pick, allowCache: true) { i, n in
                if i % 20 == 0 { self.emit("phoneSync.release", ["phase": "checking", "done": i, "total": n]) }
            }
            var reasons: [String: Int] = [:]
            excluded.forEach { for r in $0["reasons"] as? [String] ?? [] { reasons[r, default: 0] += 1 } }
            done(["candidates": safe.map { ["localId": $0.0, "estimatedBytes": $0.3] }, "excluded": excluded,
                  "excludedByReason": reasons, "estimatedBytes": safe.reduce(Int64(0)) { $0 + $1.3 },
                  "count": safe.count, "keptByAlbum": scoped.keptByAlbum, "more": ids.count > pick.count, "noticeRequired": self.store.get("noticeAck") != "1"])
        }
    }

    /// T-386：照片查看器里「移到回收站 / 归档」删手机上这一张：走释放路径（核对 → 服务器准备 → 系统确认 → 回报）。
    /// 这张手机相册同步不认（没开、没同步完）时回 nil，调用方按普通系统删除处理。
    func releaseOne(localId: String, _ done: @escaping ([String: Any]?) -> Void) {
        rq.async {
            guard self.serverOn, self.syncState == "ready", self.permissionName() == "full",
                  let row = self.store.photo(localId), (row["complete"] as? Int64 ?? 0) == 1,
                  Int(row["epoch"] as? Int64 ?? 0) == self.epoch else { return done(nil) }
            self.ackNotice()
            self.releaseExecute(["actionId": UUID().uuidString.lowercased(), "localIds": [localId], "noticeAcknowledged": true]) { done($0) }
        }
    }

    /// 网页显示过「这里删除的也会从 iCloud 照片及同步设备删除，NWEB 服务器保留」之后告诉原生（§6.4 第 2 条，只说一次）。
    func ackNotice() { store.set("noticeAck", "1") }

    /// 桥：phoneSync.release.execute。完整走 §6.4：核对 → 服务器准备 → 本机账本标记 → 再核 → 系统删除（一个确认框）→ 回报。
    func releaseExecute(_ p: [String: Any], _ done: @escaping ([String: Any]) -> Void) {
        rq.async {
            guard let rid = (p["actionId"] as? String)?.lowercased(), UUID(uuidString: rid) != nil else { return done(["error": "bad_request"]) }
            if p["noticeAcknowledged"] as? Bool == true { self.ackNotice() }
            guard let ids = self.candidates(p) else { return done(["error": "bad_request"]) }
            let targets = Array(ids.prefix(2000))
            if let old = self.store.release(rid) {
                // 同 actionId：同目标 → 查既有结果，不再调系统删除；不同目标 → 冲突
                if (PSStore.parse(old["local_ids"]) as? [String] ?? []) == targets { return done(self.releaseStatusLocked(rid)) }
                return done(["error": "idempotency_conflict"])
            }
            guard self.store.get("noticeAck") == "1" else { return done(["error": "notice_required"]) }
            guard self.permissionName() == "full" else { return done(["error": "permission_required"]) }
            guard self.syncState == "ready" else { return done(["error": "baseline_required"]) }
            guard !targets.isEmpty else { return done(["actionId": rid, "state": "cancelled", "count": 0]) }
            self.store.exec("INSERT INTO releases(release_id, local_ids, state, created, updated) VALUES(?,?,?,?,?)",
                            [rid, PSStore.json(targets), "checking", Date().timeIntervalSince1970, Date().timeIntervalSince1970])
            guard let api = self.session() else { self.finishRelease(rid, "failed", [:]); return done(["error": "not_logged_in"]) }
            let r = self.runRelease(api, rid: rid, targets: targets)
            done(r)
        }
    }

    private func runRelease(_ api: API, rid: String, targets: [String]) -> [String: Any] {
        guard let d = deviceId else { return ["error": "device_pending"] }
        let releaseEpoch = epoch
        func prog(_ phase: String, _ extra: [String: Any] = [:]) {
            emit("phoneSync.release", ["actionId": rid, "phase": phase].merging(extra) { a, _ in a })
        }
        // ① 核对（本机重读指纹 + 服务器 safe-backup）
        let (safe, excluded) = check(api, ids: targets, allowCache: true) { i, n in if i % 20 == 0 { prog("checking", ["done": i, "total": n]) } }
        guard epoch == releaseEpoch else {
            finishRelease(rid, "failed", [:])
            return ["actionId": rid, "state": "failed", "count": 0, "error": "epoch_conflict"]
        }
        guard !safe.isEmpty else {
            finishRelease(rid, "cancelled", [:])
            return ["actionId": rid, "state": "cancelled", "count": 0, "excluded": excluded, "error": excluded.isEmpty ? NSNull() : "backup_changed" as Any]
        }
        // ② 服务器准备标记（每个 action ≤200 张，全批预校验）；UUID 先存再发
        prog("preparing")
        var actions: [(String, [(String, Int, String, Int64)])] = []
        for chunk in PSCore.chunks(safe, 200) {
            guard epoch == releaseEpoch else {
                for (pa, _) in actions { store.setActionState(pa, "abandoned") }
                finishRelease(rid, "failed", [:])
                return ["actionId": rid, "state": "failed", "count": 0, "error": "epoch_conflict"]
            }
            let aid = UUID().uuidString.lowercased()
            let items = chunk.map { ["localId": $0.0, "manifestRevision": $0.1, "checkId": $0.2] as [String: Any] }
            store.exec("INSERT INTO actions(action_id, release_id, reason, epoch, state, items, created, updated) VALUES(?,?,?,?,?,?,?,?)",
                       [aid, rid, "release", releaseEpoch, "preparing", PSStore.json(items), Date().timeIntervalSince1970, Date().timeIntervalSince1970])
            let (c, b) = api.call("POST", "local-actions", ["actionId": aid, "deviceId": d, "epoch": releaseEpoch, "reason": "release", "items": items])
            guard c == 200, (b as? [String: Any])?["state"] as? String == "prepared" else {
                // 任一步失败：不调系统删除。已准备好的报 cancelled；这个可能半途的交给恢复逻辑查
                note("prepare_\(c)\(Self.code(b).map { "_" + $0 } ?? "")")
                if c >= 400 && c < 500 { store.setActionState(aid, "abandoned") }
                for (pa, items) in actions { reportCancelledAll(api, pa, items.map { $0.0 }) }
                finishRelease(rid, "failed", [:])
                return ["actionId": rid, "state": "failed", "count": 0, "error": Self.code(b) == "check_expired" || Self.code(b) == "backup_changed" ? "backup_changed" : "prepare_failed"]
            }
            store.setActionState(aid, "prepared")
            actions.append((aid, chunk))
        }
        guard epoch == releaseEpoch else {
            for (pa, _) in actions { store.setActionState(pa, "abandoned") }
            finishRelease(rid, "failed", [:])
            return ["actionId": rid, "state": "failed", "count": 0, "error": "epoch_conflict"]
        }
        // ③ 手机账本持久写入同 action 的 release 标记（在系统删除之前）
        store.transaction {
            for (aid, items) in actions {
                for it in items { store.exec("UPDATE photos SET action_id=?, action_reason='release', action_state='prepared', updated=? WHERE local_id=?", [aid, Date().timeIntervalSince1970, it.0]) }
                store.setActionState(aid, "marked")
            }
            store.exec("UPDATE releases SET state='marked', updated=? WHERE release_id=?", [Date().timeIntervalSince1970, rid])
        }
        // ④ 再核本机版本：准备之后又被改过 / 删掉的不删，报 cancelled（不复用旧 checkId）
        var assets: [String: PHAsset] = [:]
        let all = safe.map { $0.0 }
        let checkedRevision = Dictionary(uniqueKeysWithValues: safe.map { ($0.0, $0.1) })
        for chunk in PSCore.chunks(all, 500) { PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: nil).enumerateObjects { a, _, _ in assets[a.localIdentifier] = a } }
        var changed = Set<String>()
        for id in all {
            guard let a = assets[id], let row = store.photo(id),
                  Int(row["rev"] as? Int64 ?? 0) == checkedRevision[id],
                  let expected = row["fingerprint"] as? String,
                  let current = freshManifest(a, allowCache: false),
                  current.fingerprint == expected else {
                changed.insert(id)
                continue
            }
        }
        guard permissionName() == "full", epoch == releaseEpoch else {
            changed = Set(all)
            if epoch != releaseEpoch {
                for (aid, _) in actions { store.setActionState(aid, "abandoned") }
                finishRelease(rid, "failed", [:])
                return ["actionId": rid, "state": "failed", "count": 0, "error": "epoch_conflict"]
            }
            return settleAndReport(api, rid, actions, changed: changed, invoked: false, system: .none)
        }
        let toDelete = all.filter { !changed.contains($0) }.compactMap { assets[$0] }
        // ⑤ 系统删除：一次调用 = 一个系统确认框（文案由系统定，NWEB 不自造按钮）
        guard !toDelete.isEmpty else { return settleAndReport(api, rid, actions, changed: changed, invoked: true, system: .cancelled) }
        prog("confirming", ["count": toDelete.count])
        log("release: asking system to delete \(toDelete.count) (system confirm)")
        let sem = DispatchSemaphore(value: 0)
        var result: PSCore.SystemResult = .none
        PHPhotoLibrary.shared().performChanges({
            // Mark the action from inside PhotoKit's change block: if the app
            // dies before this block runs, recovery still knows no delete was
            // invoked and will never infer a successful deletion.
            for (aid, _) in actions { self.store.setActionState(aid, "invoked") }
            PHAssetChangeRequest.deleteAssets(toDelete as NSArray)
        }) { ok, err in
            if ok { result = .success }
            else if let e = err as NSError?, e.domain == PHPhotosErrorDomain, e.code == PHPhotosError.userCancelled.rawValue { result = .cancelled }
            else { result = .failed((err as NSError?)?.code ?? 0) }
            sem.signal()
        }
        sem.wait()
        return settleAndReport(api, rid, actions, changed: changed, invoked: true, system: result)
    }

    /// 结算每张、存 resultId、回报服务器、更新本机标记。崩溃后也从这里接着来（恢复逻辑按状态调）。
    private func settleAndReport(_ api: API?, _ rid: String, _ actions: [(String, [(String, Int, String, Int64)])], changed: Set<String>, invoked: Bool, system: PSCore.SystemResult) -> [String: Any] {
        let all = actions.flatMap { $0.1.map { $0.0 } }
        var present = Set<String>()
        let o = PHFetchOptions(); o.includeHiddenAssets = true
        for chunk in PSCore.chunks(all, 500) { PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: o).enumerateObjects { a, _, _ in present.insert(a.localIdentifier) } }
        let outcomes = PSCore.settle(targets: all, changedBefore: changed, invoked: invoked, system: system, presentAfter: present)
        let presence = Dictionary(uniqueKeysWithValues: all.map { ($0, present.contains($0)) })
        let sys: String
        switch system { case .success: sys = "success"; case .cancelled: sys = "cancelled"; case .failed(let c): sys = "failed_\(c)"; case .none: sys = "none" }
        log("release settled: \(Dictionary(grouping: outcomes.values, by: { $0 }).mapValues { $0.count }) (system \(sys))")
        for (aid, items) in actions {
            let mine = Dictionary(uniqueKeysWithValues: items.map { ($0.0, outcomes[$0.0] ?? "unknown") })
            let minePresence = Dictionary(uniqueKeysWithValues: items.map { ($0.0, presence[$0.0] ?? false) })
            store.exec("UPDATE actions SET state='settled', outcomes=?, presence=?, system=?, result_id=COALESCE(result_id, ?), updated=? WHERE action_id=?",
                       [PSStore.json(mine), PSStore.json(minePresence), sys, UUID().uuidString.lowercased(), Date().timeIntervalSince1970, aid])
            applyLocalOutcomes(aid, mine)
            if let api { reportResult(api, aid) }
        }
        let agg = PSCore.aggregate(all.map { outcomes[$0] ?? "unknown" })
        let count = outcomes.values.filter { $0 == "deleted" }.count
        if rid != "cull" {
            finishRelease(rid, agg, outcomes)
            emit("phoneSync.release", ["actionId": rid, "phase": "done", "state": agg, "count": count])
        }
        emit("phoneSync.changed", [:])
        var r: [String: Any] = ["actionId": rid, "state": agg, "count": count,
                                "outcomes": outcomes.map { ["localId": $0.key, "outcome": $0.value] }]
        if system == .cancelled && count == 0 { r["error"] = "system_denied" }
        if agg == "unknown" { r["error"] = "result_unknown" }
        return r
    }

    private func applyLocalOutcomes(_ aid: String, _ m: [String: String]) {
        store.transaction {
            for (id, oc) in m {
                switch oc {
                case "deleted":
                    // 本机释放成功：发起机的「缺失证明」算一次（§2.3 第 4 条）；absenceSeq 取当时已确认的回执号
                    store.exec("UPDATE photos SET action_state='confirmed', absent_seq=COALESCE(absent_seq, ?), updated=? WHERE local_id=? AND action_id=?",
                               [store.int("lastAckSeq") ?? 0, Date().timeIntervalSince1970, id, aid])
                case "unknown":
                    store.exec("UPDATE photos SET action_state='unknown', updated=? WHERE local_id=? AND action_id=?", [Date().timeIntervalSince1970, id, aid])
                default:
                    store.exec("UPDATE photos SET action_id=NULL, action_reason=NULL, action_state=NULL, updated=? WHERE local_id=? AND action_id=?", [Date().timeIntervalSince1970, id, aid])
                }
            }
        }
        if m.values.contains("deleted") {
            BackupEngine.shared.q.async { _ = BackupEngine.shared.forgetReleased(localIds: m.filter { $0.value == "deleted" }.map { $0.key }) }
        }
    }

    /// 送 `local-actions/{id}/result`（resultId 先存好；同 id 同内容重放安全）。
    private func reportResult(_ api: API, _ aid: String) {
        guard let a = store.action(aid), let rid = a["result_id"] as? String, var oc = PSStore.parse(a["outcomes"]) as? [String: String] else { return }
        if a["server_state"] as? String == "local_only" { store.setActionState(aid, "reported"); return }
        // 只回报服务器准备过的目标（每项恰一次；甄选里没绑定的照片只在手机账本）
        let targets = Set((PSStore.parse(a["items"]) as? [[String: Any]] ?? []).compactMap { $0["localId"] as? String })
        oc = oc.filter { targets.contains($0.key) }
        var presence = (PSStore.parse(a["presence"]) as? [String: Bool]) ?? [:]
        // A cancellation/failure must be accompanied by a fresh presence fact
        // for backend v61. Re-check old actions too; if the asset disappeared
        // before this report, conservatively turn that result into unknown.
        let needPresence = oc.filter { $0.value == "cancelled" || $0.value == "failed" }.map(\.key)
        if !needPresence.isEmpty {
            var nowPresent = Set<String>()
            let options = PHFetchOptions(); options.includeHiddenAssets = true
            for chunk in PSCore.chunks(needPresence, 500) {
                PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: options).enumerateObjects { asset, _, _ in
                    nowPresent.insert(asset.localIdentifier)
                }
            }
            var changedToUnknown: [String: String] = [:]
            for id in needPresence {
                let isPresent = nowPresent.contains(id)
                presence[id] = isPresent
                if !isPresent { oc[id] = "unknown"; changedToUnknown[id] = "unknown" }
            }
            if !changedToUnknown.isEmpty {
                store.exec("UPDATE actions SET outcomes=?, presence=?, updated=? WHERE action_id=?",
                           [PSStore.json(oc), PSStore.json(presence), Date().timeIntervalSince1970, aid])
                applyLocalOutcomes(aid, changedToUnknown)
                // A settled cancellation may already have cleared the local
                // marker before the app was killed. If the fresh re-check now
                // proves the asset is absent, restore an explicit unknown
                // marker so deletion detection remains conservatively fenced.
                let reason = a["reason"] as? String ?? "release"
                for id in changedToUnknown.keys {
                    store.upsertPhoto(id)
                    store.exec("UPDATE photos SET action_id=?, action_reason=?, action_state='unknown', updated=? WHERE local_id=?",
                               [aid, reason, Date().timeIntervalSince1970, id])
                }
            }
        }
        store.exec("UPDATE actions SET presence=? WHERE action_id=?", [PSStore.json(presence), aid])
        let (c, b) = api.call("POST", "local-actions/\(aid)/result",
                              ["resultId": rid, "expectedVersion": Int(a["version"] as? Int64 ?? 1),
                               "results": oc.sorted { $0.key < $1.key }.map {
                                   PSCore.actionResultItem(localId: $0.key, outcome: $0.value, present: presence[$0.key])
                               }])
        if c == 200, let o = b as? [String: Any] {
            store.exec("UPDATE actions SET state='reported', server_state=?, version=?, updated=? WHERE action_id=?",
                       [o["state"] as? String, (o["version"] as? NSNumber)?.intValue ?? 2, Date().timeIntervalSince1970, aid])
        } else if c == 409, Self.code(b) == "result_conflict" {
            // 别处（另一次恢复）已经回报过：查服务器现状，按服务器的来
            let (gc, gb) = api.call("GET", "local-actions/\(aid)")
            if gc == 200, let o = gb as? [String: Any] { store.exec("UPDATE actions SET state='reported', server_state=? WHERE action_id=?", [o["state"] as? String, aid]) }
            note("result_conflict")
        } else {
            note("result_\(c)")       // 下次前台按 settled 原样重发
        }
    }

    private func reportCancelledAll(_ api: API, _ aid: String, _ ids: [String]) {
        let m = Dictionary(uniqueKeysWithValues: ids.map { ($0, "cancelled") })
        var present = Set<String>()
        let options = PHFetchOptions(); options.includeHiddenAssets = true
        for chunk in PSCore.chunks(ids, 500) {
            PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: options).enumerateObjects { asset, _, _ in
                present.insert(asset.localIdentifier)
            }
        }
        let settled = Dictionary(uniqueKeysWithValues: ids.map { ($0, present.contains($0) ? "cancelled" : "unknown") })
        let facts = Dictionary(uniqueKeysWithValues: ids.map { ($0, present.contains($0)) })
        store.exec("UPDATE actions SET state='settled', outcomes=?, presence=?, system='not_invoked', result_id=COALESCE(result_id, ?), updated=? WHERE action_id=?",
                   [PSStore.json(settled), PSStore.json(facts), UUID().uuidString.lowercased(), Date().timeIntervalSince1970, aid])
        applyLocalOutcomes(aid, settled)
        reportResult(api, aid)
    }

    private func finishRelease(_ rid: String, _ state: String, _ outcomes: [String: String]) {
        store.exec("UPDATE releases SET state=?, result=?, updated=? WHERE release_id=?",
                   [state, PSStore.json(["count": outcomes.values.filter { $0 == "deleted" }.count, "outcomes": outcomes]), Date().timeIntervalSince1970, rid])
    }

    /// 桥：phoneSync.release.status
    func releaseStatus(_ rid: String, _ done: @escaping ([String: Any]) -> Void) { rq.async { done(self.releaseStatusLocked(rid.lowercased())) } }

    private func releaseStatusLocked(_ rid: String) -> [String: Any] {
        guard let r = store.release(rid) else { return ["error": "not_found"] }
        let res = PSStore.parse(r["result"]) as? [String: Any] ?? [:]
        let acts = store.rows("SELECT action_id, state, server_state FROM actions WHERE release_id=?", [rid])
        return ["actionId": rid, "state": r["state"] as? String ?? "unknown", "count": res["count"] ?? 0,
                "outcomes": (res["outcomes"] as? [String: String] ?? [:]).map { ["localId": $0.key, "outcome": $0.value] },
                "actions": acts.map { ["state": $0["state"] ?? "", "server": $0["server_state"] ?? NSNull()] }]
    }

    /// 崩溃 / 被杀 / 断网后：按每个 action 的本机状态收尾。绝不再调 deleteAssets（§6.3、§6.4 第 4 条）。
    func recoverActions(api given: API? = nil) {
        let open = store.unsettledActions()
        guard !open.isEmpty else { return }
        guard let api = given ?? session() else { return }
        for a in open {
            guard let aid = a["action_id"] as? String else { continue }
            let rid = a["release_id"] as? String ?? ""
            // 目标 = 服务器上的 items ∪ 手机账本里挂着这个 action 的照片（甄选里没绑定的只在本机）
            var items = (PSStore.parse(a["items"]) as? [[String: Any]] ?? []).compactMap { $0["localId"] as? String }
            for r in store.rows("SELECT local_id FROM photos WHERE action_id=?", [aid]) { if let id = r["local_id"] as? String, !items.contains(id) { items.append(id) } }
            switch PSCore.recovery(state: a["state"] as? String ?? "") {
            case .askServerThenCancel:
                let (c, _) = api.call("GET", "local-actions/\(aid)")
                if c == 404 { store.setActionState(aid, "abandoned"); log("recover: action never reached server") }
                else if c == 200 { reportCancelledAll(api, aid, items) }
            case .reportCancelled:
                let tuple = items.map { ($0, 0, "", Int64(0)) }
                _ = settleAndReport(api, rid, [(aid, tuple)], changed: [], invoked: false, system: .none)
            case .settleFromFacts:
                let tuple = items.map { ($0, 0, "", Int64(0)) }
                _ = settleAndReport(api, rid, [(aid, tuple)], changed: [], invoked: true, system: .none)
                log("recover: settled an interrupted release from current facts")
            case .resendResult:
                reportResult(api, aid)
            case .nothing: break
            }
        }
        // 未结算（unknown）的：再核一次当场存在与否，能判定的单调结算（unknown → cancelled / deleted）
        for a in store.rows("SELECT * FROM actions WHERE state='reported' AND server_state='unknown'") {
            guard let aid = a["action_id"] as? String, var oc = PSStore.parse(a["outcomes"]) as? [String: String] else { continue }
            let unk = oc.filter { $0.value == "unknown" }.map { $0.key }
            guard !unk.isEmpty else { continue }
            var present = Set<String>()
            PHAsset.fetchAssets(withLocalIdentifiers: unk, options: nil).enumerateObjects { x, _, _ in present.insert(x.localIdentifier) }
            var moved = false
            for id in unk where present.contains(id) { oc[id] = "cancelled"; moved = true }   // 确实还在：没被删
            guard moved else { continue }
            store.exec("UPDATE actions SET state='settled', outcomes=?, result_id=?, updated=? WHERE action_id=?",
                       [PSStore.json(oc), UUID().uuidString.lowercased(), Date().timeIntervalSince1970, aid])
            applyLocalOutcomes(aid, oc)
            reportResult(api, aid)
        }
    }

    // MARK: - 连拍甄选的删除标记（§6.2 reason=cull、§9.1）

    /// 甄选删除前调。开关关着 → 直接放行（nil）。开着：本机账本先标记；有绑定的照片再向服务器准备跨设备抑制，
    /// 服务器准备失败 → 不放行（不调系统删除）。回调给 actionId（之后 settleCull 用）或错误码。
    func prepareCull(localIds: [String], _ done: @escaping (_ actionId: String?, _ error: String?) -> Void) {
        guard serverOn, !localIds.isEmpty else { return done(nil, nil) }
        rq.async {
            let aid = UUID().uuidString.lowercased()
            let states = self.store.photoStates(localIds)
            let bound = localIds.filter { states[$0]?.bound == true }
            guard bound.count <= 200 else { return done(nil, "too_many") }
            // items = 服务器上的目标（只有有绑定的）；server_state='local_only' = 一张都没绑定，只记手机账本
            let items = bound.map { ["localId": $0, "manifestRevision": self.store.revision($0)] as [String: Any] }
            self.store.exec("INSERT INTO actions(action_id, release_id, reason, epoch, state, items, server_state, created, updated) VALUES(?,?,?,?,?,?,?,?,?)",
                            [aid, "cull", "cull", self.epoch, bound.isEmpty ? "prepared" : "preparing", PSStore.json(items),
                             bound.isEmpty ? "local_only" : nil, Date().timeIntervalSince1970, Date().timeIntervalSince1970])
            if !bound.isEmpty {
                guard let d = self.deviceId, let api = self.session() else { self.store.setActionState(aid, "abandoned"); return done(nil, "phone_sync_unavailable") }
                let (c, b) = api.call("POST", "local-actions", ["actionId": aid, "deviceId": d, "epoch": self.epoch, "reason": "cull", "items": items])
                guard c == 200 else {
                    self.note("cull_prepare_\(c)\(Self.code(b).map { "_" + $0 } ?? "")")
                    if c >= 400 && c < 500 { self.store.setActionState(aid, "abandoned") }   // 5xx / 断网：可能已准备，交给恢复逻辑查
                    return done(nil, "phone_sync_prepare_failed")
                }
                self.store.setActionState(aid, "prepared")
            }
            self.store.transaction {
                for id in localIds {
                    self.store.upsertPhoto(id)
                    self.store.exec("UPDATE photos SET action_id=?, action_reason='cull', action_state='prepared', updated=? WHERE local_id=?", [aid, Date().timeIntervalSince1970, id])
                }
                // The PhotoAI caller invokes PhotoKit only after this callback;
                // keep the durable action at `marked` until settleCull receives
                // the real system result, so a crash before the call cannot be
                // mistaken for an invoked deletion.
                self.store.setActionState(aid, "marked")
            }
            done(aid, nil)
        }
    }

    /// 甄选的系统删除结束后调。按系统结果与当场存在与否结算全部目标的本机标记；只把服务器准备过的那部分回报服务器。
    func settleCull(actionId: String?, localIds: [String], ok: Bool, cancelled: Bool) {
        guard let aid = actionId else { return }
        rq.async {
            guard self.store.action(aid) != nil else { return }
            let sys: PSCore.SystemResult = ok ? .success : (cancelled ? .cancelled : .failed(0))
            var present = Set<String>()
            PHAsset.fetchAssets(withLocalIdentifiers: localIds, options: nil).enumerateObjects { x, _, _ in present.insert(x.localIdentifier) }
            let oc = PSCore.settle(targets: localIds, changedBefore: [], invoked: true, system: sys, presentAfter: present)
            let facts = Dictionary(uniqueKeysWithValues: localIds.map { ($0, present.contains($0)) })
            self.store.exec("UPDATE actions SET state='settled', outcomes=?, presence=?, system=?, result_id=COALESCE(result_id, ?), updated=? WHERE action_id=?",
                            [PSStore.json(oc), PSStore.json(facts), ok ? "success" : (cancelled ? "cancelled" : "failed"), UUID().uuidString.lowercased(), Date().timeIntervalSince1970, aid])
            self.applyLocalOutcomes(aid, oc)
            guard let api = self.session() else { return }        // 下次前台按 settled 重发
            self.reportResult(api, aid)
        }
    }

    // MARK: - 状态、诊断

    /// 桥：phoneSync.status（不排队，直接读账本，长任务进行中也能马上回）。
    func status() -> [String: Any] {
        let c = store.counts(epoch: epoch)
        let lr = PSStore.parse(store.get("lastRound")) as? [String: Any]
        return ["supported": true, "serverEnabled": serverOn, "protocol": protocol2 ? 2 : 1,
                "permission": permissionName(), "syncState": syncState, "epoch": epoch, "deviceRegistered": deviceId != nil,
                "lastSyncedAt": store.get("lastSyncedAt") ?? NSNull(), "phase": phase,
                "lastError": PSStore.parse(store.get("lastError")) ?? NSNull(), "lastRound": lr ?? NSNull(),
                "outboxParts": store.pendingParts().count, "bound": c["bound"] ?? 0, "stale": c["stale"] ?? 0,
                "reportedAbsent": c["reportedAbsent"] ?? 0, "localActionsOpen": c["localActionsOpen"] ?? 0,
                "unsettledActions": store.unsettledActions().count, "noticeAcknowledged": store.get("noticeAck") == "1"]
    }

    /// 写进 nweb-diag.json 的 phoneSync 一节（不含照片内容、localId、令牌、Cookie）。
    func diag() -> [String: Any] {
        var d = status()
        lock.lock(); d["log"] = Array(logLines.suffix(40)); lock.unlock()
        d["releases"] = store.rows("SELECT state, created FROM releases ORDER BY created DESC LIMIT 10").map { ["state": $0["state"] ?? "", "at": Self.iso(Date(timeIntervalSince1970: $0["created"] as? Double ?? 0))] }
        d["actions"] = store.rows("SELECT reason, state, server_state, system FROM actions ORDER BY created DESC LIMIT 10")
        d["ledger"] = store.url.path
        return d
    }

    private func note(_ code: String) {
        store.set("lastError", PSStore.json(["code": code, "at": Self.iso(Date())]))
        log("error \(code)")
    }

    func log(_ s: String) {
        let line = Self.iso(Date()) + " " + s
        NSLog("[NWEB phonesync] %@", s)
        lock.lock(); logLines.append(line); if logLines.count > 300 { logLines.removeFirst(logLines.count - 300) }; lock.unlock()
    }

    private func emit(_ type: String, _ payload: [String: Any]) {
        guard let cb = onEvent else { return }
        DispatchQueue.main.async { cb(type, payload) }
    }

    // MARK: - PhotoKit 小工具（备份引擎的协议 2 也用）

    /// 协议 2 要的资源：原片（.photo / .video / .pairedVideo）＋ 编辑过时的当前版（.fullSizePhoto / .fullSizeVideo / .fullSizePairedVideo）。
    static func picks(for a: PHAsset) -> (resources: [(String, PHAssetResource)], hasAdjustments: Bool, isLive: Bool, isVideo: Bool) {
        let res = PHAssetResource.assetResources(for: a)
        let hasAdj = res.contains { $0.type == .adjustmentData || $0.type == .fullSizePhoto || $0.type == .fullSizeVideo || $0.type == .fullSizePairedVideo }
        let isVideo = a.mediaType == .video
        let isLive = !isVideo && a.mediaSubtypes.contains(.photoLive)
        var out: [(String, PHAssetResource)] = []
        func add(_ base: String, _ orig: PHAssetResourceType, _ cur: PHAssetResourceType) {
            if let r = res.first(where: { $0.type == orig }) { out.append((base, r)) }
            if hasAdj, let r = res.first(where: { $0.type == cur }) { out.append((PSCore.ledgerName(base: base, current: true), r)) }
        }
        if isVideo { add("video", .video, .fullSizeVideo) }
        else if isLive { add("live-photo", .photo, .fullSizePhoto); add("live-video", .pairedVideo, .fullSizePairedVideo) }
        else { add("photo", .photo, .fullSizePhoto) }
        return (out, hasAdj, isLive, isVideo)
    }

    static func resource(for a: PHAsset, ledgerName: String) -> PHAssetResource? {
        picks(for: a).resources.first { $0.0 == ledgerName }?.1
    }

    /// 流式 SHA-1 ＋ 真实字节数（允许从 iCloud 下载原件；下载失败 → nil，不清这张）
    static func hash(_ r: PHAssetResource) -> (String, Int64)? {
        let opt = PHAssetResourceRequestOptions()
        opt.isNetworkAccessAllowed = true
        var h = Insecure.SHA1(); var size: Int64 = 0; var ok = false
        let sem = DispatchSemaphore(value: 0)
        PHAssetResourceManager.default().requestData(for: r, options: opt, dataReceivedHandler: { d in h.update(data: d); size += Int64(d.count) },
                                                     completionHandler: { e in ok = e == nil; sem.signal() })
        if sem.wait(timeout: .now() + 600) == .timedOut { return nil }
        guard ok, size > 0 else { return nil }
        return (h.finalize().map { String(format: "%02x", $0) }.joined(), size)
    }

    static func archive(_ t: PHPersistentChangeToken) -> String? {
        (try? NSKeyedArchiver.archivedData(withRootObject: t, requiringSecureCoding: true))?.base64EncodedString()
    }
    static func unarchive(_ s: String) -> PHPersistentChangeToken? {
        guard let d = Data(base64Encoded: s) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: d)
    }

    static func iso(_ d: Date) -> String { ISO8601DateFormatter().string(from: d) }
}

// MARK: - 相册变化：进程活着时只触发串行补一轮，不以回调建项（§8）

extension PhoneSyncEngine: PHPhotoLibraryChangeObserver {
    func photoLibraryDidChange(_ changeInstance: PHChange) {
        guard serverOn else { return }
        q.asyncAfter(deadline: .now() + 3) { self.sync(reason: "library-change") { _ in } }
    }
}
