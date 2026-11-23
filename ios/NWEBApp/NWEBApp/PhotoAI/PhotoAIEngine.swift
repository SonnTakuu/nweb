import BackgroundTasks
import CoreLocation
import Foundation
import Network
import Photos
import UIKit

/// 手机端照片智能（I7）：扫描 → 体检 → 分组选优 → 卡片 → 把体检结果报给服务器。说明：ios/PHOTO-AI.md。
///
/// 线程：状态在串行队列 `q`；一轮分析在 `work` 队列上跑（一次只有一轮，可中断：`cancelRun`，下次从账本接着来）。
/// 账本 `PhotoAIStore` 是 FULLMUTEX 的 SQLite，备份引擎在它自己的队列上读「这张要不要缓传」也安全。
/// 内存：一次只解码一张小图（长边 1024），分组一次只读一天的照片。
final class PhotoAIEngine: NSObject {
    static let shared = PhotoAIEngine()

    struct Settings: Codable {
        var enabled = true
        /// 打开 App / 相册有变化时自动跑；切后台时约后台任务。
        /// 默认关（11-17 合并时定：手机上还没验证过，先只在网页调 photoai.run 时跑；验证后网页用 photoai.settings {autoRun:true} 打开）
        var autoRun = false
        /// 第一次（以及之后的全量重扫）看多少天以内的照片
        var backfillDays = 90
        /// 「还没甄选的组里不是最佳的那些」最多缓传多少小时（0 = 不缓传；docs/24 §3.4）
        var holdHours = 72.0
        /// 卡片只给最近多少天的事
        var cardDays = 14
        /// 本机没有小图（只在 iCloud）时，是否联网取小图来体检（只在 Wi‑Fi 或备份允许流量时）
        var networkThumbs = true
        /// 把体检结果报给服务器
        var uploadIntel = true
    }

    let q = DispatchQueue(label: "nweb.photoai")
    private let work = DispatchQueue(label: "nweb.photoai.work", qos: .utility)
    private let thumbQ: OperationQueue = { let o = OperationQueue(); o.maxConcurrentOperationCount = 3; o.qualityOfService = .userInitiated; return o }()
    let store: PhotoAIStore
    private let lock = NSLock()
    private var _settings = Settings()
    private var _rules = PhotoAIRules.defaults
    var settings: Settings { lock.lock(); defer { lock.unlock() }; return _settings }
    var rules: PhotoAIRules { lock.lock(); defer { lock.unlock() }; return _rules }
    let installId: String

    // 状态（只在 q 上）
    private var phase = "idle"
    private var blockedBy: String?
    private var running = false
    private var rerun = false
    private var cancelFlag = false
    private var runDone = 0
    private var runTotal = 0
    private var runStarted: Date?
    private var lastRun: [String: Any] = [:]
    private var msTotal: [Double] = []
    private var msDecode: [Double] = []
    private var msByState: [String: [Double]] = [:]
    private var devSeen = Set<String>()
    private var logLines: [String] = []
    private var lastEmit = Date.distantPast
    private var emitPending = false
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var processingTask: BGTask?
    private var continuedTask: BGTask?
    private var intelState = "never"
    private var lastIntelAt: Date?

    /// 事件出口（`photoai.status`、`photoai.cards.changed`、`photoai.cellular`）。由 WebViewController 设置。
    var onEvent: ((String, [String: Any]) -> Void)?

    // 网络
    private let pathMonitor = NWPathMonitor()
    private var _net = "unknown"
    var network: String {
        #if DEBUG && targetEnvironment(simulator)
        // 只在模拟器 Debug 构建：模拟器永远是 Wi‑Fi，测「流量确认」时用 -NWEBPhotoAINet cellular|none 假装
        if let o = ShellConfig.launchArgument("NWEBPhotoAINet") { return o }
        #endif
        lock.lock(); defer { lock.unlock() }; return _net
    }

    /// 启动参数 `-NWEBPhotoAIAuto 0`：这次运行不自动分析，即使设置里打开了（测试时用）
    static let autoOffByLaunchArg = ShellConfig.launchArgument("NWEBPhotoAIAuto") == "0"
    /// 现在该不该自动跑（设置打开、且没被启动参数关掉）
    var autoAllowed: Bool { settings.enabled && settings.autoRun && !Self.autoOffByLaunchArg }
    static let processSuffix = ".photoai.process"
    static let continuedSuffix = ".photoai.continued"
    static let examRev: String = PhotoExaminer.pinnedRevisions.sorted { $0.key < $1.key }.map { "\($0.key)\($0.value)" }.joined(separator: ".")

    private override init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        store = PhotoAIStore(directory: base.appendingPathComponent("nweb-photoai", isDirectory: true))
        if let id = store.get("installId") { installId = id } else { installId = UUID().uuidString.lowercased(); store.set("installId", installId) }
        super.init()
        if let s = store.get("settings"), let v = try? JSONDecoder().decode(Settings.self, from: Data(s.utf8)) { _settings = v }
        if let s = store.get("rules"), let v = try? JSONDecoder().decode(PhotoAIRules.self, from: Data(s.utf8)) { _rules = v }
        if let s = store.get("lastRun"), let o = PhotoAIStore.parse(s) as? [String: Any] { lastRun = o }
        intelState = store.get("intelState") ?? "never"
    }

    // MARK: 启动

    /// App 启动时调（AppDelegate，必须在启动结束前：登记后台任务）。
    func start() {
        Self.registerBackgroundTasks()
        pathMonitor.pathUpdateHandler = { [weak self] p in
            guard let self else { return }
            let k = p.status != .satisfied ? "none" : ((p.isExpensive || p.usesInterfaceType(.cellular)) ? "cellular" : "wifi")
            self.lock.lock(); let changed = self._net != k; self._net = k; self.lock.unlock()
            if changed { self.q.async { self.emitStatus(force: true) } }
        }
        pathMonitor.start(queue: DispatchQueue(label: "nweb.photoai.net"))
        let st = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if st == .authorized || st == .limited { PHPhotoLibrary.shared().register(self) }
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, self.autoAllowed else { return }
            self.kick(reason: "foreground")
        }
        nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.enteredBackground() }
    }

    // MARK: 对外动作

    /// 跑一轮（已经在跑就记一笔，跑完再来一轮）。maxPhotos：这一轮最多分析几张（nil = 不限）。
    func kick(reason: String, maxPhotos: Int? = nil, budget: TimeInterval? = nil, done: (([String: Any]) -> Void)? = nil) {
        q.async {
            guard self.settings.enabled else { done?(["started": false, "blockedBy": "disabled"]); return }
            if self.running { self.rerun = true; done?(["started": false, "busy": true]); return }
            self.running = true; self.cancelFlag = false; self.runDone = 0; self.runTotal = 0; self.runStarted = Date()
            self.work.async { self.runLoop(reason: reason, maxPhotos: maxPhotos, budget: budget) }
            done?(["started": true])
        }
    }

    func cancelRun(reason: String) {
        q.async { if self.running { self.cancelFlag = true; self.log("cancel: \(reason)") } }
    }

    private var isCancelled: Bool { q.sync { cancelFlag } }

    func configure(_ p: [String: Any], done: @escaping ([String: Any]) -> Void) {
        lock.lock()
        var s = _settings
        if let v = p["enabled"] as? Bool { s.enabled = v }
        if let v = p["autoRun"] as? Bool { s.autoRun = v }
        if let v = (p["backfillDays"] as? NSNumber)?.intValue { s.backfillDays = max(1, min(v, 3650)) }
        if let v = (p["holdHours"] as? NSNumber)?.doubleValue { s.holdHours = max(0, min(v, 720)) }
        if let v = (p["cardDays"] as? NSNumber)?.intValue { s.cardDays = max(1, min(v, 90)) }
        if let v = p["networkThumbs"] as? Bool { s.networkThumbs = v }
        if let v = p["uploadIntel"] as? Bool { s.uploadIntel = v }
        let widened = s.backfillDays > _settings.backfillDays
        _settings = s
        lock.unlock()
        if let d = try? JSONEncoder().encode(s) { store.set("settings", String(data: d, encoding: .utf8)) }
        if widened { store.set("changeToken", nil) }          // 时间窗放大：下一轮全量扫
        if !s.enabled { cancelRun(reason: "disabled") }
        q.async { done(self.statusLocked()); if self.autoAllowed { self.kick(reason: "configure") } }
    }

    func setRules(_ patch: [String: Any]?, reset: Bool, done: @escaping ([String: Any]) -> Void) {
        lock.lock()
        _rules = reset ? .defaults : _rules.merged(with: patch ?? [:])
        let r = _rules
        lock.unlock()
        store.set("rules", (try? JSONEncoder().encode(r)).flatMap { String(data: $0, encoding: .utf8) })
        // 规则变了：分组和卡片按新规则重算（不用重新体检）
        work.async {
            self.regroupAll()
            self.rebuildCards()
            done(["rules": self.rulesJSON()])
        }
    }

    func rulesJSON() -> Any { (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(rules))) ?? [:] }

    func status(_ done: @escaping ([String: Any]) -> Void) { q.async { done(self.statusLocked()) } }

    func reset(_ done: @escaping ([String: Any]) -> Void) {
        cancelRun(reason: "reset")
        work.async {
            self.store.reset()
            self.q.async { self.msTotal = []; self.msDecode = []; self.msByState = [:]; self.lastRun = [:]; done(self.statusLocked()) }
        }
    }

    func requestPermission(_ done: @escaping ([String: Any]) -> Void) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { st in
            if st == .authorized || st == .limited { PHPhotoLibrary.shared().register(self) }
            done(["permission": BackupEngine.permissionName(st)])
            if (st == .authorized || st == .limited) && self.autoAllowed { self.kick(reason: "permission") }
        }
    }

    // MARK: 一轮

    private func runLoop(reason: String, maxPhotos: Int?, budget: TimeInterval?) {
        let started = Date()
        let deadline = budget.map { started.addingTimeInterval($0) }
        var analyzed = 0
        var stoppedBy: String?
        var touchedDays = Set<String>()
        let r = rules

        func setPhase(_ p: String) { q.async { self.phase = p; self.emitStatus(force: false) } }

        let perm = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if perm != .authorized && perm != .limited {
            stoppedBy = "permission"
        } else {
            setPhase("scanning")
            let changedDays = scan()
            touchedDays.formUnion(changedDays)

            setPhase("analyzing")
            let total = store.count("state='new'")
            q.async { self.runTotal = maxPhotos.map { min($0, total) } ?? total; self.emitStatus(force: true) }
            let examiner = PhotoExaminer()
            outer: while true {
                let batch = store.photos(where: "state='new'", order: "taken DESC", limit: 8)
                if batch.isEmpty { break }
                for row in batch {
                    if isCancelled { stoppedBy = "cancelled"; break outer }
                    if let d = deadline, Date() > d { stoppedBy = "budget"; break outer }
                    if let m = maxPhotos, analyzed >= m { stoppedBy = "max"; break outer }
                    if ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue { stoppedBy = "thermal"; break outer }
                    autoreleasepool { analyze(row, examiner: examiner) }
                    analyzed += 1
                    touchedDays.insert(Self.dayKey(row.taken, r.dayStartHour))
                    let n = analyzed
                    q.async { self.runDone = n; self.emitStatus(force: false); self.updateContinued() }
                    if analyzed % 100 == 0 { regroup(days: touchedDays); touchedDays = [] }
                }
            }
            setPhase("grouping")
            regroup(days: touchedDays)
            let cardsChanged = rebuildCards()
            if cardsChanged { emit("photoai.cards.changed", [:]) }
            if stoppedBy == nil || stoppedBy == "max" || stoppedBy == "budget" {
                setPhase("uploading")
                uploadIntel(force: false)
                geocodeCards()
            }
        }

        let secs = Date().timeIntervalSince(started)
        q.async {
            self.running = false
            self.phase = "idle"
            self.blockedBy = stoppedBy == "permission" ? "permission" : nil
            self.lastRun = ["at": ISO8601DateFormatter().string(from: Date()), "kind": reason, "analyzed": analyzed,
                            "seconds": Int(secs.rounded()), "stoppedBy": stoppedBy ?? NSNull(), "appState": OfflineStore.appStateName()]
            self.store.set("lastRun", PhotoAIStore.json(self.lastRun))
            self.log("run \(reason): analyzed \(analyzed) in \(Int(secs))s, stopped \(stoppedBy ?? "-")")
            self.emitStatus(force: true)
            self.finishBackgroundWork(success: stoppedBy == nil || stoppedBy == "max")
            if self.rerun && !self.cancelFlag { self.rerun = false; self.q.asyncAfter(deadline: .now() + 1) { self.kick(reason: "rerun") } }
            self.rerun = false
        }
    }

    // MARK: 扫描

    /// 有变化令牌就只看变化；否则（第一次、令牌失效、时间窗放大）扫时间窗里的全部。返回有变化的那些天。
    private func scan() -> Set<String> {
        let lib = PHPhotoLibrary.shared()
        let r = rules
        var days = Set<String>()
        let cutoff = Date().addingTimeInterval(-Double(settings.backfillDays) * 86400)
        var full = true
        if let tokS = store.get("changeToken"), let data = Data(base64Encoded: tokS),
           let tok = try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: data) {
            do {
                let changes = try lib.fetchPersistentChanges(since: tok)
                var touched = Set<String>(), deleted = Set<String>()
                for ch in changes {
                    if let d = try? ch.changeDetails(for: PHObjectType.asset) {
                        touched.formUnion(d.insertedLocalIdentifiers); touched.formUnion(d.updatedLocalIdentifiers)
                        deleted.formUnion(d.deletedLocalIdentifiers)
                    }
                }
                for id in deleted { if let row = store.photo(id) { days.insert(Self.dayKey(row.taken, r.dayStartHour)) } }
                store.remove(Array(deleted))
                if !touched.isEmpty {
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: Array(touched), options: nil)
                    store.transaction {
                        assets.enumerateObjects { a, _, _ in
                            guard a.mediaType == .image, (a.creationDate ?? .distantPast) >= cutoff else { return }
                            if self.upsert(a) { days.insert(Self.dayKey((a.creationDate ?? Date()).timeIntervalSince1970, r.dayStartHour)) }
                        }
                    }
                }
                full = false
                if !touched.isEmpty || !deleted.isEmpty { log("scan: \(touched.count) changed, \(deleted.count) deleted") }
            } catch {
                log("scan: change token unusable (\((error as NSError).code)); full rescan")
            }
        }
        if full {
            let o = PHFetchOptions()
            o.predicate = NSPredicate(format: "mediaType == %d AND creationDate >= %@", PHAssetMediaType.image.rawValue, cutoff as NSDate)
            o.includeHiddenAssets = false
            let f = PHAsset.fetchAssets(with: o)
            var seen = Set<String>()
            var i = 0
            store.exec("BEGIN IMMEDIATE")
            f.enumerateObjects { a, _, stop in
                seen.insert(a.localIdentifier)
                if self.upsert(a) { days.insert(Self.dayKey((a.creationDate ?? Date()).timeIntervalSince1970, r.dayStartHour)) }
                i += 1
                if i % 500 == 0 { self.store.exec("COMMIT"); self.store.exec("BEGIN IMMEDIATE") }
            }
            store.exec("COMMIT")
            let gone = store.removeMissing(since: cutoff.timeIntervalSince1970, keep: seen)
            log("scan: full, \(seen.count) photos in \(settings.backfillDays) days, \(gone.count) gone")
        }
        if let data = try? NSKeyedArchiver.archivedData(withRootObject: lib.currentChangeToken, requiringSecureCoding: true) {
            store.set("changeToken", data.base64EncodedString())
        }
        return days
    }

    /// 写进账本；返回这张是新的 / 改过的（要重新分组）
    @discardableResult
    private func upsert(_ a: PHAsset) -> Bool {
        let modified = (a.modificationDate ?? a.creationDate ?? Date()).timeIntervalSince1970
        let old = store.photo(a.localIdentifier)
        if let old, old.modified == modified, old.favorite == a.isFavorite, old.hidden == a.isHidden { return false }
        let screenshot = a.mediaSubtypes.contains(.photoScreenshot)
        var pick: String?
        if a.burstSelectionTypes.contains(.userPick) { pick = "user" } else if a.burstSelectionTypes.contains(.autoPick) { pick = "auto" }
        // 粗略的「哪台相机」：原始文件名的字母前缀＋扩展名（IMG_…HEIC / DSC…JPG / PXL_…）。不读 EXIF（要读整张原图）
        var camera = old?.camera ?? ""
        if old == nil || camera.isEmpty, let res = PHAssetResource.assetResources(for: a).first(where: { $0.type == .photo || $0.type == .fullSizePhoto }) {
            let n = res.originalFilename.uppercased()
            let prefix = n.prefix { $0.isLetter || $0 == "_" }
            camera = String(prefix.prefix(6)) + "." + (n as NSString).pathExtension
        }
        store.upsertScanned(.init(localId: a.localIdentifier, modified: modified, taken: (a.creationDate ?? Date()).timeIntervalSince1970,
                                  lat: a.location?.coordinate.latitude, lng: a.location?.coordinate.longitude, w: a.pixelWidth, h: a.pixelHeight,
                                  sub: Int(a.mediaSubtypes.rawValue), favorite: a.isFavorite, hidden: a.isHidden,
                                  burst: a.burstIdentifier, burstPick: pick, camera: camera, state: screenshot ? "skip" : "new", exam: nil, fp: nil,
                                  rev: nil, ms: nil, attempts: 0, err: nil, sentRev: nil, assetId: nil))
        return true
    }

    // MARK: 体检一张

    private func analyze(_ row: PhotoAIStore.Row, examiner: PhotoExaminer) {
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [row.localId], options: nil).firstObject else {
            store.remove([row.localId]); return
        }
        let t0 = PhotoExaminer.now()
        let allowNet = settings.networkThumbs && (network == "wifi" || (network == "cellular" && !Self.backupWifiOnly()))
        guard let (cg, orient) = Self.smallImage(a, maxEdge: PhotoExaminer.examLongEdge, network: allowNet) else {
            store.saveExam(localId: row.localId, state: row.attempts >= 2 ? "noimage" : "new", exam: nil, fp: nil, rev: nil, ms: nil,
                           err: allowNet ? "no_image" : "no_local_image", countAttempt: true)
            return
        }
        let decodeMs = (PhotoExaminer.now() - t0) * 1000
        var ex = examiner.examine(cg, orientation: orient)
        ex.ms["decode"] = PhotoExaminer.r1(decodeMs)
        let total = (ex.ms["total"] ?? 0) + decodeMs
        ex.ms["all"] = PhotoExaminer.r1(total)
        let fp = ex.fp
        ex.fp = nil
        let failed = ex.aes == nil && ex.fp == nil && fp == nil
        store.saveExam(localId: row.localId, state: failed ? (row.attempts >= 2 ? "failed" : "new") : "done", exam: ex.jsonString(), fp: fp,
                       rev: Self.examRev, ms: total, err: ex.errors.map { PhotoAIStore.json($0) }, countAttempt: failed)
        let app = OfflineStore.appStateName()
        q.async {
            self.msTotal.append(total); self.msDecode.append(decodeMs)
            self.msByState[app, default: []].append(total)
            if self.msTotal.count > 500 { self.msTotal.removeFirst(100); self.msDecode.removeFirst(100) }
            if (self.msByState[app]?.count ?? 0) > 500 { self.msByState[app]?.removeFirst(100) }
            self.devSeen.insert(ex.dev)
        }
    }

    /// 系统相册给的小图（长边 ≈ maxEdge，再按需缩到 maxEdge），连同方向。nil = 本机没有（且不让联网）
    static func smallImage(_ a: PHAsset, maxEdge: Int, network: Bool) -> (CGImage, CGImagePropertyOrientation)? {
        guard let img = requestUIImage(a, maxEdge: maxEdge, network: network), let cg = img.cgImage else { return nil }
        return (fit(cg, maxEdge), CGImagePropertyOrientation(img.imageOrientation))
    }

    static func requestUIImage(_ a: PHAsset, maxEdge: Int, network: Bool) -> UIImage? {
        let o = PHImageRequestOptions()
        o.isSynchronous = true
        o.deliveryMode = .highQualityFormat
        o.resizeMode = .fast
        o.isNetworkAccessAllowed = network
        o.version = .current
        var out: UIImage?
        PHImageManager.default().requestImage(for: a, targetSize: CGSize(width: maxEdge, height: maxEdge), contentMode: .aspectFit, options: o) { img, _ in out = img }
        return out
    }

    static func fit(_ cg: CGImage, _ maxEdge: Int) -> CGImage {
        let m = max(cg.width, cg.height)
        guard m > maxEdge + maxEdge / 10 else { return cg }
        let s = Double(maxEdge) / Double(m)
        let w = max(1, Int(Double(cg.width) * s)), h = max(1, Int(Double(cg.height) * s))
        guard let c = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return cg }
        c.interpolationQuality = .high
        c.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        return c.makeImage() ?? cg
    }

    // MARK: 分组（按天）

    static func dayKey(_ t: Double, _ dayStartHour: Int) -> String {
        let d = Date(timeIntervalSince1970: t - Double(dayStartHour) * 3600)
        var cal = Calendar(identifier: .gregorian); cal.timeZone = .current
        let c = cal.dateComponents([.year, .month, .day], from: d)
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    static func dayRange(_ day: String, _ dayStartHour: Int) -> (Double, Double)? {
        let p = day.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3 else { return nil }
        var cal = Calendar(identifier: .gregorian); cal.timeZone = .current
        guard let d = cal.date(from: DateComponents(year: p[0], month: p[1], day: p[2], hour: dayStartHour)) else { return nil }
        return (d.timeIntervalSince1970, d.timeIntervalSince1970 + 86400)
    }

    func photos(from: Double, to: Double) -> [PAPhoto] {
        store.examined(from: from, to: to).map(Self.paPhoto)
    }

    static func paPhoto(_ r: PhotoAIStore.Row) -> PAPhoto {
        PAPhoto(id: r.localId, t: Date(timeIntervalSince1970: r.taken), exam: PhotoExam.from(json: r.exam), feature: r.fp.map(PhotoFeature.decode),
                cameraKey: r.camera, burst: r.burst, burstPick: r.burstPick, favorite: r.favorite,
                screenshot: (r.sub & Int(PHAssetMediaSubtype.photoScreenshot.rawValue)) != 0, lat: r.lat, lng: r.lng)
    }

    private func regroup(days: Set<String>) {
        let r = rules
        for day in days {
            guard let (a, b) = Self.dayRange(day, r.dayStartHour) else { continue }
            let gs = PhotoGrouping.groups(photos(from: a, to: b), rules: r)
            store.replaceGroups(day: day, with: gs)
        }
    }

    private func regroupAll() {
        let cutoff = Date().addingTimeInterval(-Double(settings.backfillDays + 1) * 86400).timeIntervalSince1970
        regroup(days: Set(store.days(from: cutoff, to: Date().timeIntervalSince1970 + 86400, dayStartHour: rules.dayStartHour)))
    }

    // MARK: 卡片（docs/24 §3.1：甄选卡、回忆卡）

    /// 重算最近 cardDays 天的卡。返回有没有变化（有就发 photoai.cards.changed）
    @discardableResult
    func rebuildCards() -> Bool {
        let r = rules
        let now = Date().timeIntervalSince1970
        var changed = false
        for day in store.days(from: now - Double(settings.cardDays) * 86400, to: now + 86400, dayStartHour: r.dayStartHour) {
            guard let (a, b) = Self.dayRange(day, r.dayStartHour) else { continue }
            // 甄选卡：这一天还有待甄选的组
            let open = store.groupRows(where: "day=? AND status='open'", [day], limit: 500)
            var cullIds = Set<String>()
            if !open.isEmpty {
                let groups = open.map(Self.groupJSON)
                let drop = groups.reduce(0) { $0 + (($1["members"] as? [String])?.count ?? 0) - (($1["keep"] as? [String])?.count ?? 0) }
                let picks = groups.compactMap { ($0["picks"] as? [String])?.first }
                let start = open.compactMap { $0["start"] as? Double }.min() ?? a, end = open.compactMap { $0["end"] as? Double }.max() ?? a
                let id = "cull-" + day
                cullIds.insert(id)
                let data: [String: Any] = ["groups": groups.compactMap { $0["id"] }, "drop": drop, "groupCount": groups.count, "cover": Array(picks.prefix(3)),
                                           "geo": centroid(open.flatMap { ($0["members"] as? String).flatMap { PhotoAIStore.parse($0) as? [String] } ?? [] })]
                if store.upsertCard(id: id, kind: "cull", day: day, start: start, end: end, sig: PhotoAIStore.json(data["groups"]!) + "|\(drop)", data: PhotoAIStore.json(data)) { changed = true }
            }
            store.dropCards(kind: "cull", day: day, keep: cullIds)
            // 回忆卡：这一天里「值得推」的每一件事
            let ps = photos(from: a, to: b)
            let gs = PhotoGrouping.groups(ps, rules: r)
            var memIds = Set<String>()
            for m in PhotoGrouping.moments(ps, groups: gs, by: "segment", rules: r) where m.worthy {
                memIds.insert(m.id)
                let data: [String: Any] = ["picks": m.picks, "cover": m.cover ?? NSNull(), "count": m.count, "why": m.why,
                                           "geo": m.lat.map { ["lat": $0, "lng": m.lng ?? 0] } ?? NSNull(), "scores": m.scores]
                if store.upsertCard(id: m.id, kind: "memory", day: day, start: m.start.timeIntervalSince1970, end: m.end.timeIntervalSince1970,
                                    sig: PhotoAIStore.json(m.picks), data: PhotoAIStore.json(data)) { changed = true }
            }
            store.dropCards(kind: "memory", day: day, keep: memIds)
        }
        return changed
    }

    private func centroid(_ ids: [String]) -> Any {
        let rows = ids.prefix(50).compactMap { store.photo($0) }.filter { $0.lat != nil }
        guard !rows.isEmpty else { return NSNull() }
        let la = rows.compactMap(\.lat).sorted(), lo = rows.compactMap(\.lng).sorted()
        return ["lat": la[la.count / 2], "lng": lo[lo.count / 2]]
    }

    /// 卡片列表（网页的卡堆）。排序：回忆在前，甄选在后；同种从新到旧（docs/24 §3.1）
    func cards(_ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let now = Date().timeIntervalSince1970
            let rows = self.store.cardRows(where: "status IN ('new','seen') OR (status='snoozed' AND snoozed_until < ?)", [now], limit: 60)
            let cards = rows.map(self.cardJSON).sorted {
                let ka = ($0["kind"] as? String) == "memory" ? 0 : 1, kb = ($1["kind"] as? String) == "memory" ? 0 : 1
                return ka != kb ? ka < kb : (($0["start"] as? String) ?? "") > (($1["start"] as? String) ?? "")
            }
            done(["cards": cards, "analyzing": self.q.sync { self.running }])
        }
    }

    func cardJSON(_ r: [String: Any]) -> [String: Any] {
        let data = PhotoAIStore.parse(r["data"]) as? [String: Any] ?? [:]
        let kind = r["kind"] as? String ?? ""
        let start = r["start"] as? Double ?? 0, end = r["end"] as? Double ?? 0
        let place = (data["geo"] as? [String: Any]).flatMap { g in self.placeName(g["lat"] as? Double, g["lng"] as? Double) }
        var c: [String: Any] = ["id": r["id"] ?? "", "kind": kind, "day": r["day"] ?? "", "status": r["status"] ?? "new",
                                "version": r["version"] ?? 1, "start": Self.iso(start), "end": Self.iso(end),
                                "place": place ?? NSNull(), "geo": data["geo"] ?? NSNull()]
        let date = Self.zhDate(start)
        if kind == "cull" {
            let n = data["groupCount"] as? Int ?? 0, drop = data["drop"] as? Int ?? 0
            c["cover"] = data["cover"] ?? []
            c["counts"] = ["groups": n, "drop": drop]
            c["title"] = "你有照片要甄选哦"
            c["subtitle"] = [place, date, "\(n) 组相似照片", "可以省下 \(drop) 张"].compactMap { $0 }.joined(separator: " · ")
        } else {
            let picks = data["picks"] as? [String] ?? []
            c["cover"] = (data["cover"] as? String).map { [$0] } ?? Array(picks.prefix(1))
            c["counts"] = ["picks": picks.count, "photos": data["count"] ?? 0]
            c["why"] = data["why"] ?? []
            c["title"] = "有美好回忆要记录哦"
            c["subtitle"] = [place, date, "选好了 \(picks.count) 张"].compactMap { $0 }.joined(separator: " · ")
        }
        return c
    }

    /// 打开一张卡：甄选卡给各组；回忆卡给推荐的几张＋这件事的全部照片（「调整照片」用）
    func openCard(_ id: String, _ done: @escaping ([String: Any]?) -> Void) {
        work.async {
            guard let r = self.store.cardRows(where: "id=?", [id], limit: 1).first else { return done(nil) }
            var c = self.cardJSON(r)
            let data = PhotoAIStore.parse(r["data"]) as? [String: Any] ?? [:]
            if (r["status"] as? String) == "new" { self.store.setCard(id, status: "seen") }
            if c["kind"] as? String == "cull" {
                let ids = data["groups"] as? [String] ?? []
                c["groups"] = ids.compactMap { gid in self.store.groupRows(where: "id=?", [gid], limit: 1).first }.map(Self.groupJSON)
            } else {
                c["picks"] = data["picks"] ?? []
                c["scores"] = data["scores"] ?? [:]
                let start = r["start"] as? Double ?? 0, end = r["end"] as? Double ?? 0
                c["pool"] = self.store.examined(from: start, to: end + 1).map(\.localId)
            }
            done(c)
        }
    }

    func setCardStatus(_ id: String, status: String, hours: Double?, _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let until = status == "snoozed" ? Date().timeIntervalSince1970 + (hours ?? 72) * 3600 : nil
            self.store.setCard(id, status: status, snoozedUntil: until)
            done(["ok": true])
            self.emit("photoai.cards.changed", [:])
        }
    }

    // MARK: 组 / 回忆 查询

    static func groupJSON(_ r: [String: Any]) -> [String: Any] {
        let reasons = PhotoAIStore.parse(r["reasons"]) as? [String: [String]] ?? [:]
        return ["id": r["id"] ?? "", "kind": r["kind"] ?? "", "day": r["day"] ?? "", "status": r["status"] ?? "open",
                "start": iso(r["start"] as? Double ?? 0), "end": iso(r["end"] as? Double ?? 0),
                "members": PhotoAIStore.parse(r["members"]) ?? [], "picks": PhotoAIStore.parse(r["picks"]) ?? [],
                "keep": PhotoAIStore.parse(r["keep"]) ?? [], "scores": PhotoAIStore.parse(r["scores"]) ?? [:], "reasons": reasons]
    }

    func groups(from: Double?, to: Double?, status: String?, limit: Int, offset: Int, _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            var clause = "start >= ? AND start < ?"
            var args: [Any?] = [from ?? 0, to ?? 4_000_000_000]
            if let s = status, s != "all" { clause += " AND status=?"; args.append(s) }
            let rows = self.store.groupRows(where: clause, args, limit: max(1, min(limit, 200)), offset: offset)
            done(["groups": rows.map(Self.groupJSON), "total": self.store.groupCount(clause, args)])
        }
    }

    func moments(from: Double, to: Double, by: String, _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let r = self.rules
            let span = min(to - from, 62 * 86400)                       // 一次最多两个月，免得一次读太多
            let ps = self.photos(from: from, to: from + span)
            let gs = PhotoGrouping.groups(ps, rules: r)
            let ms = PhotoGrouping.moments(ps, groups: gs, by: by, rules: r)
            done(["moments": ms.map { m in
                ["id": m.id, "start": Self.iso(m.start.timeIntervalSince1970), "end": Self.iso(m.end.timeIntervalSince1970), "day": m.day,
                 "count": m.count, "picks": m.picks, "cover": m.cover ?? NSNull(), "worthy": m.worthy, "why": m.why,
                 "geo": m.lat.map { ["lat": $0, "lng": m.lng ?? 0] } ?? NSNull(), "place": self.placeName(m.lat, m.lng) ?? NSNull(), "scores": m.scores] as [String: Any]
            }])
        }
    }

    /// 一张的原始体检（调试 / 网页想显示「为什么」时用）
    func exam(_ localId: String) -> [String: Any]? {
        guard let r = store.photo(localId) else { return nil }
        var o: [String: Any] = ["localId": r.localId, "state": r.state, "takenAt": Self.iso(r.taken), "rev": r.rev ?? NSNull(), "ms": r.ms ?? NSNull(),
                                "err": r.err ?? NSNull(), "camera": r.camera, "burst": r.burst ?? NSNull(), "burstPick": r.burstPick ?? NSNull()]
        if let e = r.exam, let j = PhotoAIStore.parse(e) { o["exam"] = j }
        return o
    }

    // MARK: 甄选：删本机（系统确认）＋撤备份队列（docs/24 §4.2 第 4 条）

    /// keep：留下的；drop：删的。drop 必须都在「待甄选」的组里；收藏的不删（除非 allowFavorites）。
    func cull(keep: [String], drop: [String], allowFavorites: Bool, cardId: String?, _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let dropSet = Set(drop), keepSet = Set(keep)
            guard dropSet.isDisjoint(with: keepSet) else { return done(["error": "bad_request"]) }
            // 安全：只删在待甄选组里的
            let open = self.store.groupRows(where: "status='open'", limit: 5000)
            var inOpen = Set<String>(), touchedGroups: [[String: Any]] = []
            for g in open {
                let m = Set(PhotoAIStore.parse(g["members"]) as? [String] ?? [])
                inOpen.formUnion(m)
                if !m.isDisjoint(with: dropSet) || !m.isDisjoint(with: keepSet) { touchedGroups.append(g) }
            }
            let notInGroup = dropSet.subtracting(inOpen)
            guard notInGroup.isEmpty else { return done(["error": "not_in_group", "ids": Array(notInGroup)]) }
            let favs = dropSet.filter { self.store.photo($0)?.favorite == true }
            guard allowFavorites || favs.isEmpty else { return done(["error": "favorite_protected", "ids": Array(favs)]) }

            let finish: ([String]) -> Void = { deleted in
                // 删掉的：撤备份队列、出账本；留下的：记成处理过、备份优先级「甄选后保留」
                let uploaded = BackupEngine.shared.assetIds(localIds: deleted)
                let unqueued = BackupEngine.shared.forget(localIds: deleted)
                self.store.remove(deleted)
                let deletedSet = Set(deleted)
                for g in touchedGroups {
                    let m = PhotoAIStore.parse(g["members"]) as? [String] ?? []
                    // 这一组每张都有了结论（留或删）才算处理完；只处理了一部分的，等重新分组
                    guard Set(m).isSubset(of: keepSet.union(dropSet)) else { continue }
                    let gone = m.filter(deletedSet.contains)
                    self.store.markGroup(g["id"] as? String ?? "", status: gone.isEmpty ? "kept" : "resolved", deleted: gone, kept: m.filter { !deletedSet.contains($0) })
                }
                if !keep.isEmpty { BackupEngine.shared.prioritize(localIds: keep, level: 1, allowCellular: false) { _ in } }
                self.regroup(days: Set(touchedGroups.compactMap { $0["day"] as? String }))
                self.rebuildCards()
                if let cid = cardId, cid.hasPrefix("cull-"), self.store.groupCount("day=? AND status='open'", [String(cid.dropFirst(5))]) == 0 {
                    self.store.setCard(cid, status: "done")
                }
                self.emit("photoai.cards.changed", [:])
                done(["deleted": deleted, "unqueued": unqueued, "uploaded": uploaded, "kept": keep])
            }
            guard !dropSet.isEmpty else { return finish([]) }
            let assets = PHAsset.fetchAssets(withLocalIdentifiers: Array(dropSet), options: nil)
            var present: [String] = []
            assets.enumerateObjects { a, _, _ in present.append(a.localIdentifier) }
            let alreadyGone = Array(dropSet.subtracting(present))
            guard assets.count > 0 else { return finish(alreadyGone) }
            // 跟随手机相册（docs/34 §6.2 reason=cull、§9.1）：系统删除前先记甄选删除标记（开关关着时直接放行），免得这些删除进「待确认」清单
            PhoneSyncEngine.shared.prepareCull(localIds: present) { cullAction, perr in
              self.work.async {
                if let perr { self.log("cull: phone-sync mark failed (\(perr)); not deleting"); done(["error": perr]); return }
                self.log("cull: deleting \(assets.count) (system confirm)")
                PHPhotoLibrary.shared().performChanges({ PHAssetChangeRequest.deleteAssets(assets) }) { ok, err in
                    self.work.async {
                        let e = err as NSError?
                        let cancelled = e?.domain == PHPhotosErrorDomain && e?.code == PHPhotosError.userCancelled.rawValue
                        PhoneSyncEngine.shared.settleCull(actionId: cullAction, localIds: present, ok: ok, cancelled: cancelled)
                        if ok { self.log("cull: deleted \(present.count)"); finish(present + alreadyGone); return }
                        if cancelled {
                            self.log("cull: user cancelled"); done(["denied": true, "deleted": [], "unqueued": 0]); return
                        }
                        self.log("cull: failed \(e?.domain ?? "") \(e?.code ?? 0)")
                        done(["error": "delete_failed", "code": e?.code ?? 0])
                    }
                }
              }
            }
        }
    }

    // MARK: 发动态：流量确认、小图、优先上传（docs/24 §3.4）

    /// 备份的「仅 Wi‑Fi」。读备份账本里存的设置（SQLite 跨线程安全），不去等备份引擎的队列——它可能正在算大文件的哈希
    static func backupWifiOnly() -> Bool {
        guard let s = BackupEngine.shared.ledger.get("settings"), let o = PhotoAIStore.parse(s) as? [String: Any] else { return true }
        return o["wifiOnly"] as? Bool ?? true
    }

    func publishPrep(_ ids: [String], _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
            var bytes: Int64 = 0, n = 0
            assets.enumerateObjects { a, _, _ in
                n += 1
                for r in PHAssetResource.assetResources(for: a) where r.type == .photo || r.type == .fullSizePhoto || r.type == .video || r.type == .pairedVideo {
                    bytes += (r.value(forKey: "fileSize") as? NSNumber)?.int64Value ?? 0
                }
            }
            let net = self.network, wifiOnly = Self.backupWifiOnly()
            let post = BackupEngine.shared.postStatus(localIds: ids)
            let pending = (post["items"] as? [[String: Any]] ?? []).filter { ($0["state"] as? String) != "done" }.count
            done(["network": net, "wifiOnly": wifiOnly, "count": n, "notUploaded": pending, "bytesOriginal": bytes,
                  "bytesPreview": n * 400_000, "needsConsent": net == "cellular" && wifiOnly && pending > 0])
        }
    }

    /// mode：original（原图这次允许按 allowCellular 走流量）/ preview（先传 1600px 小图，原图按优先级等 Wi‑Fi）
    func publish(_ ids: [String], mode: String, allowCellular: Bool, origin: URL?, _ done: @escaping ([String: Any]) -> Void) {
        work.async {
            let net = self.network, wifiOnly = Self.backupWifiOnly()
            let onCell = net == "cellular" && wifiOnly
            // 原图都已经在服务器上了：不用确认、不用小图，直接告诉网页（items 里有 assetId）
            let post = BackupEngine.shared.postStatus(localIds: ids)
            let items = post["items"] as? [[String: Any]] ?? []
            if !items.isEmpty && items.allSatisfy({ ($0["state"] as? String) == "done" }) {
                return done(["queued": 0, "previews": [], "allUploaded": true, "items": items, "network": net])
            }
            if onCell && !allowCellular {
                // 不擅自走流量：原图排到最前面等 Wi‑Fi，并告诉网页要用户确认
                BackupEngine.shared.prioritize(localIds: ids, level: 2, allowCellular: false) { _ in }
                self.publishPrep(ids) { prep in
                    self.emit("photoai.cellular", prep.merging(["localIds": ids]) { a, _ in a })
                    done(prep.merging(["needsConsent": true, "queued": ids.count, "previews": []]) { _, b in b })
                }
                return
            }
            BackupEngine.shared.prioritize(localIds: ids, level: 2, allowCellular: mode == "original" && allowCellular) { _ in }
            var previews: [[String: Any]] = []
            var errors: [String: String] = [:]
            if mode == "preview" {
                if net == "none" { return done(["offline": true, "queued": ids.count, "previews": []]) }
                for id in ids.prefix(50) {
                    let (att, err) = self.uploadPreview(id, origin: origin, cellular: allowCellular || !wifiOnly)
                    if let att { previews.append(["localId": id, "attachmentId": att]) } else { errors[id] = err ?? "failed" }
                }
            }
            done(["queued": ids.count, "previews": previews, "errors": errors, "network": net,
                  "originalsWaitForWifi": onCell && mode != "original"])
        }
    }

    /// 1600px JPEG → POST /api/photos/preview（multipart：localId, deviceId, file）→ {attachmentId}
    private func uploadPreview(_ localId: String, origin o: URL?, cellular: Bool) -> (String?, String?) {
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil).firstObject else { return (nil, "gone") }
        guard let img = Self.requestUIImage(a, maxEdge: 1600, network: true), let jpeg = Self.jpeg(img, maxEdge: 1600, quality: 0.82) else { return (nil, "no_image") }
        guard let origin = o ?? BackupAuth.origin(saved: BackupEngine.shared.ledger.get("origin")) else { return (nil, "no_origin") }
        let sem = DispatchSemaphore(value: 0)
        var cookie: String?
        BackupAuth.cookieHeader(for: origin) { cookie = $0; sem.signal() }
        _ = sem.wait(timeout: .now() + 6)
        guard let cookie else { return (nil, "not_logged_in") }
        let boundary = "nweb-" + UUID().uuidString
        var body = Data()
        func field(_ k: String, _ v: String) { body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(k)\"\r\n\r\n\(v)\r\n".utf8)) }
        field("localId", localId); field("deviceId", installId)
        field("takenAt", Self.iso((a.creationDate ?? Date()).timeIntervalSince1970))
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"preview.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n".utf8))
        body.append(jpeg); body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        let base = UploadRoute.shared.base(for: origin)
        var r = URLRequest(url: base.appendingPathComponent("api/photos/preview"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        r.httpMethod = "POST"; r.httpShouldHandleCookies = false
        r.allowsCellularAccess = cellular; r.allowsExpensiveNetworkAccess = cellular
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        var out: (String?, String?) = (nil, "network")
        let resultLock = NSLock()
        for attempt in 0..<2 {
            let s2 = DispatchSemaphore(value: 0)
            var failedToConnect = false
            let task = Self.http.uploadTask(with: r, from: body) { data, resp, err in
                resultLock.lock(); defer { resultLock.unlock() }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code == 200 || code == 201, let d = data, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let id = OfflineStore.string(o["attachmentId"]) {
                    out = (id, nil)
                } else { out = (nil, err != nil ? "network" : "http_\(code)") }
                failedToConnect = err.map(UploadRoute.canFallback) ?? false
                if base != origin, attempt == 0,
                   let err, failedToConnect || UploadRoute.isTimeout(err) {
                    UploadRoute.shared.failed(direct: base, origin: origin)
                }
                s2.signal()
            }
            task.resume()
            if s2.wait(timeout: .now() + 70) == .timedOut {
                task.cancel()
                if attempt == 0, base != origin { UploadRoute.shared.failed(direct: base, origin: origin) }
                break
            }
            guard attempt == 0, base != origin, failedToConnect else { break }
            r = UploadRoute.rehost(r, base: origin)
        }
        resultLock.lock(); defer { resultLock.unlock() }
        log("preview \(localId.prefix(8)): \(out.0 != nil ? "ok" : out.1 ?? "?") (\(jpeg.count / 1024) KB)")
        return out
    }

    private static let http: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil; c.httpShouldSetCookies = false; c.urlCache = nil
        return URLSession(configuration: c)
    }()

    // MARK: 缩略图给网页（data:，现在的内容安全策略放行 data:）

    func thumbs(_ ids: [String], size: Int, _ done: @escaping ([String: Any]) -> Void) {
        let px = max(64, min(size, 2048))
        let allowNet = network == "wifi" || (network == "cellular" && !Self.backupWifiOnly())
        var out: [String: Any] = [:]
        let lk = NSLock()
        let ops = ids.prefix(60).map { id in
            BlockOperation {
                autoreleasepool {
                    guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
                          let img = Self.requestUIImage(a, maxEdge: px, network: allowNet), let d = Self.jpeg(img, maxEdge: px, quality: 0.8) else {
                        lk.lock(); out[id] = ["missing": true]; lk.unlock(); return
                    }
                    lk.lock(); out[id] = ["b64": d.base64EncodedString(), "type": "image/jpeg", "size": d.count]; lk.unlock()
                }
            }
        }
        let fin = BlockOperation { done(["thumbs": out]) }
        ops.forEach { fin.addDependency($0) }
        thumbQ.addOperations(ops, waitUntilFinished: false)
        thumbQ.addOperation(fin)
    }

    static func jpeg(_ img: UIImage, maxEdge: Int, quality: CGFloat) -> Data? {
        let s = img.size, m = max(s.width, s.height)
        guard m > 0 else { return nil }
        let k = min(1, CGFloat(maxEdge) / m)
        let size = CGSize(width: (s.width * k).rounded(), height: (s.height * k).rounded())
        let f = UIGraphicsImageRendererFormat.default(); f.scale = 1; f.opaque = true
        return UIGraphicsImageRenderer(size: size, format: f).image { _ in img.draw(in: CGRect(origin: .zero, size: size)) }.jpegData(compressionQuality: quality)
    }

    // MARK: 体检结果报给服务器（POST /api/photos/intel；PHOTO-AI.md §3.4）

    func uploadIntel(force: Bool, done: (([String: Any]) -> Void)? = nil) {
        guard settings.uploadIntel else { done?(["skipped": "off"]); return }
        if !force, let until = store.get("intelRetryAt").flatMap(Double.init), until > Date().timeIntervalSince1970 { done?(["skipped": "backoff"]); return }
        let net = network
        if net == "none" { done?(["skipped": "offline"]); return }
        if net == "cellular" && Self.backupWifiOnly() && !force { done?(["skipped": "wifi_only"]); return }
        guard let origin = BackupAuth.origin(saved: BackupEngine.shared.ledger.get("origin")) else { done?(["skipped": "no_origin"]); return }
        if ShellConfig.channel == .proto && ShellConfig.devOrigin == nil { done?(["skipped": "demo_channel"]); return }
        let sem = DispatchSemaphore(value: 0)
        var cookie: String?
        BackupAuth.cookieHeader(for: origin) { cookie = $0; sem.signal() }
        _ = sem.wait(timeout: .now() + 6)
        guard let cookie else { done?(["skipped": "not_logged_in"]); return }
        var sent = 0, bound = 0
        var result = "ok"
        for _ in 0..<20 {                                                    // 一轮最多 20 批 × 200 条
            let rows = store.photos(where: "state='done' AND (sent_rev IS NULL OR (sent_rev != rev AND sent_rev != ('x' || rev)))", order: "taken DESC", limit: 200)
            if rows.isEmpty { break }
            let groupOf = groupIndex(for: rows.map(\.localId))
            let payload: [String: Any] = ["v": 1, "deviceId": installId, "src": "ios", "examPx": PhotoExaminer.examLongEdge,
                                          "items": rows.map { intelItem($0, group: groupOf[$0.localId]) }]
            let (code, body, _) = BackupAuth.request("POST", origin, "/api/photos/intel", cookie: cookie, json: payload, timeout: 30)
            if code == 200 || code == 201 || code == 202 {
                // 服务器按条拒收：只把收下的记成已报；被拒的记成「这个修订被拒」，不再整批重发（照片改过 / 修订变了才再报）
                let rej = Set(((body as? [String: Any])?["rejected"] as? [Any] ?? []).compactMap { ($0 as? String) ?? (($0 as? [String: Any])?["localId"] as? String) })
                store.markSent(rows.map(\.localId).filter { !rej.contains($0) }, rev: nil)
                if !rej.isEmpty {
                    store.transaction { for id in rej { store.exec("UPDATE photos SET sent_rev='x' || rev WHERE local_id=?", [id]) } }
                    log("intel: server rejected \(rej.count): \(rej.prefix(3).map { String($0.prefix(12)) })")
                }
                sent += rows.count - rej.count
                for b in ((body as? [String: Any])?["bound"] as? [[String: Any]] ?? []) {
                    if let l = b["localId"] as? String, let a = OfflineStore.string(b["assetId"]) { store.bindAsset(localId: l, assetId: a); bound += 1 }
                }
            } else {
                result = code == 404 || code == 405 || code == 501 ? "unsupported" : (code == 401 ? "not_logged_in" : "http_\(code)")
                let wait: Double = result == "unsupported" ? 6 * 3600 : 15 * 60
                store.set("intelRetryAt", String(Date().timeIntervalSince1970 + wait))
                break
            }
        }
        if result == "ok" { syncCards(origin: origin, cookie: cookie) }
        let res = result
        q.async { self.intelState = res; self.lastIntelAt = Date(); self.store.set("intelState", res) }
        log("intel upload: \(result), sent \(sent), bound \(bound)")
        done?(["result": result, "sent": sent, "bound": bound])
    }

    /// localId → 它在哪个组、是不是建议保留（随体检一起报，服务器画同样的甄选卡用）
    private func groupIndex(for ids: [String]) -> [String: [String: Any]] {
        var out: [String: [String: Any]] = [:]
        let want = Set(ids)
        for g in store.groupRows(where: "1", limit: 2000) {
            let m = PhotoAIStore.parse(g["members"]) as? [String] ?? []
            guard !want.isDisjoint(with: m) else { continue }
            let picks = PhotoAIStore.parse(g["picks"]) as? [String] ?? [], keep = PhotoAIStore.parse(g["keep"]) as? [String] ?? []
            for id in m where want.contains(id) {
                out[id] = ["id": g["id"] ?? "", "kind": g["kind"] ?? "", "size": m.count, "pick": picks.firstIndex(of: id).map { $0 + 1 } ?? 0,
                           "keep": keep.contains(id), "status": g["status"] ?? "open"]
            }
        }
        return out
    }

    func intelItem(_ r: PhotoAIStore.Row, group: [String: Any]?) -> [String: Any] {
        let e = PhotoExam.from(json: r.exam) ?? PhotoExam()
        let rr = rules
        var subtypes: [String] = []
        let sub = PHAssetMediaSubtype(rawValue: UInt(r.sub))
        if sub.contains(.photoLive) { subtypes.append("live") }
        if sub.contains(.photoPanorama) { subtypes.append("panorama") }
        if sub.contains(.photoHDR) { subtypes.append("hdr") }
        if sub.contains(.photoDepthEffect) { subtypes.append("portrait") }
        var o: [String: Any] = [
            "localId": r.localId, "resource": "photo", "takenAt": Self.isoLocal(r.taken), "w": r.w, "h": r.h,
            "burst": r.burst ?? NSNull(), "burstPick": r.burstPick ?? NSNull(), "subtypes": subtypes, "favorite": r.favorite,
            "rev": PhotoExaminer.pinnedRevisions.merging(e.rev) { _, b in b }, "dev": e.dev,
            "aes": e.aes ?? NSNull(), "utility": e.utility ?? NSNull(), "utilityLike": PhotoGrouping.isUtility(e, rr),
            "fp": r.fp?.base64EncodedString() ?? NSNull(), "fpDim": e.fpDim ?? NSNull(), "fpEnc": "f16le",
            "ph": e.ph ?? NSNull(), "sharp": e.sharp ?? NSNull(),
            "faces": e.faces.map { f -> [String: Any] in
                // 再截一次 0–1（旧版本存下的体检可能略超出）
                let x = min(max(f.x, 0), 1), y = min(max(f.y, 0), 1)
                return ["x": x, "y": y, "w": min(max(f.w, 0), 1 - x), "h": min(max(f.h, 0), 1 - y), "q": f.q ?? NSNull(), "ear": f.ear ?? NSNull(),
                 "closed": f.ear.map { $0.map { $0 < rr.earClosed } } ?? NSNull(), "ciClosed": f.ciClosed ?? NSNull(), "smile": f.smile ?? NSNull(),
                 "yaw": f.yaw ?? NSNull(), "roll": f.roll ?? NSNull()]
            },
            "faceCount": e.faceCount, "humans": e.humans ?? NSNull(), "backs": e.backs ?? NSNull(),
            "labels": e.labels.map { [$0.id, $0.c] as [Any] }, "ms": e.ms["all"] ?? NSNull(),
            "errors": e.errors ?? [:],              // 哪个请求算失败了（键同 rev）；空对象 = 全部成功
        ]
        if let la = r.lat, let lo = r.lng { o["lat"] = la; o["lng"] = lo }
        if let g = group { o["group"] = g }
        return o
    }

    /// 卡片摘要 → POST /api/photos/cards/sync（后端按「用户＋时间段」去重；docs/24 §4.3）
    private func syncCards(origin: URL, cookie: String) {
        let rows = store.cardRows(where: "version != synced_version", limit: 100)
        guard !rows.isEmpty else { return }
        if let until = store.get("cardsRetryAt").flatMap(Double.init), until > Date().timeIntervalSince1970 { return }
        let cards: [[String: Any]] = rows.map { r in
            let data = PhotoAIStore.parse(r["data"]) as? [String: Any] ?? [:]
            var ids = data["picks"] as? [String] ?? []
            if r["kind"] as? String == "cull" {
                ids = (data["groups"] as? [String] ?? []).flatMap { gid in self.store.groupRows(where: "id=?", [gid], limit: 1).first.flatMap { PhotoAIStore.parse($0["members"]) as? [String] } ?? [] }
            }
            return ["id": r["id"] ?? "", "kind": r["kind"] ?? "", "eventId": r["id"] ?? "", "start": Self.iso(r["start"] as? Double ?? 0),
                    "end": Self.iso(r["end"] as? Double ?? 0), "localIds": ids, "status": r["status"] ?? "new", "version": r["version"] ?? 1]
        }
        let (code, _, _) = BackupAuth.request("POST", origin, "/api/photos/cards/sync", cookie: cookie, json: ["deviceId": installId, "cards": cards])
        if code == 200 || code == 201 || code == 204 {
            store.transaction { for r in rows { store.exec("UPDATE cards SET synced_version=version WHERE id=?", [r["id"] as? String]) } }
        } else {
            store.set("cardsRetryAt", String(Date().timeIntervalSince1970 + (code == 404 ? 6 * 3600 : 900)))
        }
    }

    // MARK: 给备份引擎的两个钩子（在备份引擎的队列上被调；只读账本）

    /// 这张要不要先缓着（还没甄选的组里不是建议保留的，拍摄后 holdHours 小时内）
    func holdsUpload(localId: String, created: Double) -> Bool {
        let s = settings
        guard s.enabled, s.holdHours > 0, Date().timeIntervalSince1970 - created < s.holdHours * 3600 else { return false }
        return store.isUnpickedInOpenGroup(localId)
    }

    /// 上传头 X-NWEB-Intel：sent（服务器已有这张的体检）/ ready（体检好了、马上报）/ pending（还没体检，会做）/ nil（照片智能关着）
    func intelHeader(localId: String) -> String? {
        guard settings.enabled, let r = store.photo(localId) else { return nil }
        switch r.state {
        case "done":
            if let sr = r.sentRev, let rv = r.rev, sr == "x" + rv { return nil }      // 服务器拒收了这张的体检：让服务器自己做
            return r.sentRev != nil && r.sentRev == r.rev ? "sent" : "ready"
        case "new": return "pending"
        default: return nil
        }
    }

    /// 上传头 X-NWEB-Priority 的 deferred 判断：是不是还在待甄选组里当「非最佳」
    func isDeferred(localId: String) -> Bool { settings.enabled && store.isUnpickedInOpenGroup(localId) }

    // MARK: 地名（卡片标题用；本机反查、按 1 公里格子缓存；没网就没有）

    func placeName(_ lat: Double?, _ lng: Double?) -> String? {
        guard let lat, let lng else { return nil }
        return store.get(String(format: "geo:%.2f,%.2f", lat, lng))
    }

    private func geocodeCards() {
        guard network != "none" else { return }
        var n = 0
        for r in store.cardRows(where: "status IN ('new','seen')", limit: 30) {
            guard n < 5, let g = (PhotoAIStore.parse(r["data"]) as? [String: Any])?["geo"] as? [String: Any],
                  let lat = g["lat"] as? Double, let lng = g["lng"] as? Double, placeName(lat, lng) == nil else { continue }
            n += 1
            let sem = DispatchSemaphore(value: 0)
            var name: String?
            CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: lat, longitude: lng), preferredLocale: Locale(identifier: "zh-Hans")) { pm, _ in
                let p = pm?.first
                name = p?.locality ?? p?.subAdministrativeArea ?? p?.administrativeArea
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 8)
            if let name { store.set(String(format: "geo:%.2f,%.2f", lat, lng), name) }
        }
    }

    // MARK: 后台（PHOTO-AI.md §6）

    static func registerBackgroundTasks() {
        let ids = BackgroundSync.identifiers()
        if let pid = ids.first(where: { $0.hasSuffix(processSuffix) }) {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: pid, using: nil) { t in shared.runProcessing(t) }
        }
        if #available(iOS 26.0, *), let cid = ids.first(where: { $0.hasSuffix(continuedSuffix) }) {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: cid, using: nil) { t in shared.runContinued(t) }
        }
    }

    private(set) static var lastProcessingSubmit = "never"
    private(set) static var lastContinuedSubmit = "never"

    /// 切到后台：给当前这张做完的时间（系统给几秒），然后停；有没做完的就约一个处理型后台任务。
    private func enteredBackground() {
        q.async {
            guard self.running, self.continuedTask == nil, self.processingTask == nil else { return }
            DispatchQueue.main.async {
                self.bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "nweb.photoai") {
                    self.cancelRun(reason: "background-expired")
                    self.q.async { if self.bgTaskId != .invalid { let id = self.bgTaskId; self.bgTaskId = .invalid; DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(id) } } }
                }
            }
        }
        scheduleProcessing()
    }

    func scheduleProcessing() {
        let ids = BackgroundSync.identifiers()
        guard let pid = ids.first(where: { $0.hasSuffix(Self.processSuffix) }) else { Self.lastProcessingSubmit = "no identifier"; return }
        let pending = store.count("state='new'")
        guard pending > 0, autoAllowed else { return }             // 默认不约后台任务（autoRun 关着）
        let r = BGProcessingTaskRequest(identifier: pid)
        r.requiresNetworkConnectivity = false
        r.requiresExternalPower = pending > 300                   // 一大批（第一次补做）等充电；几十张随时可以
        r.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do { try BGTaskScheduler.shared.submit(r); Self.lastProcessingSubmit = Self.iso(Date().timeIntervalSince1970) + " ok (\(pending), power \(r.requiresExternalPower))" }
        catch { let e = error as NSError; Self.lastProcessingSubmit = Self.iso(Date().timeIntervalSince1970) + " failed(\(e.domain) \(e.code))" }
    }

    private func runProcessing(_ t: BGTask) {
        q.async {
            self.processingTask = t
            t.expirationHandler = { self.cancelRun(reason: "processing-expired") }
            self.log("processing task started (app \(OfflineStore.appStateName()))")
        }
        kick(reason: "bg-process") { r in
            if (r["started"] as? Bool) != true && (r["busy"] as? Bool) != true { self.finishBackgroundWork(success: true) }
        }
    }

    /// 用户在前台点「现在整理」时调：iOS 26 的持续处理任务，切到后台也接着做，系统显示进度、用户可取消
    func startContinued(_ done: @escaping ([String: Any]) -> Void) {
        guard #available(iOS 26.0, *) else { return done(["continued": false, "reason": "ios"]) }
        guard let cid = BackgroundSync.identifiers().first(where: { $0.hasSuffix(Self.continuedSuffix) }) else { return done(["continued": false, "reason": "no_identifier"]) }
        let pending = store.count("state='new'")
        let r = BGContinuedProcessingTaskRequest(identifier: cid, title: "整理照片", subtitle: "还有 \(pending) 张")
        r.strategy = .fail
        do {
            try BGTaskScheduler.shared.submit(r)
            Self.lastContinuedSubmit = Self.iso(Date().timeIntervalSince1970) + " ok"
            done(["continued": true])
        } catch {
            let e = error as NSError
            Self.lastContinuedSubmit = Self.iso(Date().timeIntervalSince1970) + " failed(\(e.domain) \(e.code))"
            // 模拟器、或系统不让：照样在前台跑
            kick(reason: "manual") { _ in }
            done(["continued": false, "reason": "submit_failed", "code": e.code])
        }
    }

    @available(iOS 26.0, *)
    private func runContinued(_ t: BGTask) {
        q.async {
            self.continuedTask = t
            t.expirationHandler = { self.cancelRun(reason: "continued-expired") }
            if let c = t as? BGContinuedProcessingTask { c.progress.totalUnitCount = Int64(max(1, self.store.count("state='new'"))) }
        }
        kick(reason: "continued") { r in
            if (r["started"] as? Bool) != true && (r["busy"] as? Bool) != true { self.finishBackgroundWork(success: true) }
        }
    }

    /// 在 q 上调
    private func updateContinued() {
        guard #available(iOS 26.0, *), let c = continuedTask as? BGContinuedProcessingTask else { return }
        c.progress.completedUnitCount = Int64(runDone)
        c.updateTitle("整理照片", subtitle: "\(runDone) / \(runTotal)")
    }

    /// 在 q 上调：一轮结束时交还后台时间
    private func finishBackgroundWork(success: Bool) {
        if let t = processingTask { processingTask = nil; t.setTaskCompleted(success: success); if store.count("state='new'") > 0 { scheduleProcessing() } }
        if let t = continuedTask { continuedTask = nil; t.setTaskCompleted(success: success) }
        if bgTaskId != .invalid { let id = bgTaskId; bgTaskId = .invalid; DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(id) } }
    }

    // MARK: 状态

    func statusLocked() -> [String: Any] {
        let c = store.countsByState()
        let total = c.values.reduce(0, +)
        func med(_ v: [Double]) -> Any { v.isEmpty ? NSNull() : PhotoExaminer.r1(v.sorted()[v.count / 2]) }
        func p90(_ v: [Double]) -> Any { v.isEmpty ? NSNull() : PhotoExaminer.r1(v.sorted()[min(v.count - 1, Int(Double(v.count) * 0.9))]) }
        let s = settings
        return [
            "supported": true,
            "enabled": s.enabled,
            "permission": BackupEngine.permissionName(PHPhotoLibrary.authorizationStatus(for: .readWrite)),
            "phase": phase,
            "blockedBy": blockedBy ?? NSNull(),
            "progress": ["done": runDone, "total": runTotal],
            "counts": ["total": total, "done": c["done"] ?? 0, "pending": c["new"] ?? 0, "skipped": c["skip"] ?? 0,
                       "noImage": c["noimage"] ?? 0, "failed": c["failed"] ?? 0],
            "groups": ["open": store.groupCount("status='open'")],
            "timing": ["n": msTotal.count, "medianMs": med(msTotal), "p90Ms": p90(msTotal), "decodeMedianMs": med(msDecode),
                       "byAppState": msByState.mapValues { ["n": $0.count, "medianMs": med($0)] }, "dev": Array(devSeen)],
            "rev": PhotoExaminer.pinnedRevisions, "examPx": PhotoExaminer.examLongEdge,
            "lastRun": lastRun.isEmpty ? NSNull() : lastRun,
            "background": ["processingSubmit": Self.lastProcessingSubmit, "continuedSubmit": Self.lastContinuedSubmit,
                           "continuedActive": continuedTask != nil, "processingActive": processingTask != nil],
            "server": ["intel": intelState, "lastUploadAt": lastIntelAt.map { Self.iso($0.timeIntervalSince1970) } ?? NSNull()],
            "network": network,
            "installId": installId,
            "settings": ["enabled": s.enabled, "autoRun": s.autoRun, "backfillDays": s.backfillDays, "holdHours": s.holdHours,
                         "cardDays": s.cardDays, "networkThumbs": s.networkThumbs, "uploadIntel": s.uploadIntel],
        ]
    }

    private func emitStatus(force: Bool) {
        let now = Date()
        if force || now.timeIntervalSince(lastEmit) >= 0.5 {
            lastEmit = now; emitPending = false
            emit("photoai.status", statusLocked())
        } else if !emitPending {
            emitPending = true
            q.asyncAfter(deadline: .now() + 0.5) { if self.emitPending { self.emitStatus(force: true) } }
        }
    }

    func emit(_ type: String, _ payload: [String: Any]) {
        guard let cb = onEvent else { return }
        DispatchQueue.main.async { cb(type, payload) }
    }

    // MARK: 诊断

    func log(_ s: String) {
        NSLog("[NWEB photoai] %@", s)
        let line = ISO8601DateFormatter().string(from: Date()) + " " + s
        q.async { self.logLines.append(line); if self.logLines.count > 200 { self.logLines.removeFirst(self.logLines.count - 200) } }
    }

    func diag(_ done: @escaping ([String: Any]) -> Void) {
        q.async {
            var d = self.statusLocked()
            d["log"] = Array(self.logLines.suffix(40))
            d["store"] = self.store.url.path
            d["failedSample"] = self.store.photos(where: "state IN ('failed','noimage')", limit: 5).map { ["localId": $0.localId, "err": $0.err ?? ""] }
            done(d)
        }
    }

    static func iso(_ t: Double) -> String { ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: t)) }

    /// 带本机时区偏移的时间（docs/24 的 takenAt 写法：2026-11-15T10:21:33+09:00）
    static func isoLocal(_ t: Double) -> String {
        let f = ISO8601DateFormatter(); f.timeZone = .current
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: Date(timeIntervalSince1970: t))
    }

    static func zhDate(_ t: Double) -> String {
        var cal = Calendar(identifier: .gregorian); cal.timeZone = .current
        let c = cal.dateComponents([.month, .day], from: Date(timeIntervalSince1970: t))
        return "\(c.month ?? 0)月\(c.day ?? 0)日"
    }
}

// MARK: - 相册变化：App 在运行时有新照片 / 删了照片就补一轮（防抖 3 秒）

extension PhotoAIEngine: PHPhotoLibraryChangeObserver {
    func photoLibraryDidChange(_ changeInstance: PHChange) {
        q.asyncAfter(deadline: .now() + 3) {
            guard self.autoAllowed else { return }
            self.kick(reason: "library-change")
        }
    }
}

extension CGImagePropertyOrientation {
    init(_ o: UIImage.Orientation) {
        switch o {
        case .up: self = .up
        case .down: self = .down
        case .left: self = .left
        case .right: self = .right
        case .upMirrored: self = .upMirrored
        case .downMirrored: self = .downMirrored
        case .leftMirrored: self = .leftMirrored
        case .rightMirrored: self = .rightMirrored
        @unknown default: self = .up
        }
    }
}
