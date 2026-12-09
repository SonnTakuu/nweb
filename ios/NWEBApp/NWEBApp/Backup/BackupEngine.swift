import CryptoKit
import Foundation
import Network
import UserNotifications
import Photos
import UIKit

/// 原生照片备份引擎（驱动 A：前台直传 ＋ 后台任务 ＋ 后台传输会话）。
/// 设计：nweb-backend/docs/13-Immich接入-架构与接口约定.md §5.4–§5.8；说明：ios/BACKUP.md。
///
/// 一轮（runOnce）：①按相册选择扫出本机资源（有变化令牌就只看变化）→ ②流式算 SHA-1 → ③成批问服务器「有没有」→
/// ④没有的导出原件到临时目录、交给后台传输会话 `<包名>.backup` → ⑤传完回写账本、删临时文件。
/// 每一步都可以被打断，账本里接着来。上传本身在系统进程里继续，不受这一轮的时间预算限制。
///
/// 线程：所有状态都在串行队列 `q` 上读写。对外的回调不保证在主线程。
final class BackupEngine: NSObject {
    static let shared = BackupEngine()

    /// Keys used by the daily-upload reminder.  The date is deliberately stored
    /// in the device's local calendar: the reminder is a local-day promise, not
    /// a UTC-day promise.  `lastUploadAt` is kept as evidence for diagnostics.
    private static let lastUploadLocalDateKey = "lastUploadLocalDate"
    private static let lastUploadAtKey = "lastUploadAt"

    // MARK: 设置（存在账本的 kv 里）

    struct Settings: Codable {
        struct AlbumSync: Codable {
            /// This is deliberately opt-in.  The ordinary backup album
            /// selection must not create or mutate server albums by itself.
            var enabled = false
            var include: [String] = []

            private enum CodingKeys: String, CodingKey { case enabled, include }

            init() {}

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
                include = try c.decodeIfPresent([String].self, forKey: .include) ?? []
            }
        }

        var enabled = false
        var paused = false
        var include: [String] = ["all"]        // "all" = 整个照片库；否则相册的 localIdentifier
        var exclude: [String] = []
        var wifiOnly = true
        var photosCellular = true
        var videosCellular = false
        var chargingOnly = false
        /// Delay ordinary discovery until this many seconds after the
        /// PhotoKit creation date.  Manual backup.start bypasses this delay.
        var delaySeconds = 0
        var albumSync = AlbumSync()

        private enum CodingKeys: String, CodingKey {
            case enabled, paused, include, exclude, wifiOnly, photosCellular, videosCellular, chargingOnly, delaySeconds, albumSync
        }

        init() {}

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
            paused = try c.decodeIfPresent(Bool.self, forKey: .paused) ?? false
            include = try c.decodeIfPresent([String].self, forKey: .include) ?? ["all"]
            exclude = try c.decodeIfPresent([String].self, forKey: .exclude) ?? []
            wifiOnly = try c.decodeIfPresent(Bool.self, forKey: .wifiOnly) ?? true
            photosCellular = try c.decodeIfPresent(Bool.self, forKey: .photosCellular) ?? true
            videosCellular = try c.decodeIfPresent(Bool.self, forKey: .videosCellular) ?? false
            chargingOnly = try c.decodeIfPresent(Bool.self, forKey: .chargingOnly) ?? false
            delaySeconds = min(max(try c.decodeIfPresent(Int.self, forKey: .delaySeconds) ?? 0, 0), 24 * 60 * 60)
            albumSync = try c.decodeIfPresent(AlbumSync.self, forKey: .albumSync) ?? AlbumSync()
        }
    }

    let q = DispatchQueue(label: "nweb.backup")
    let ledger: BackupLedger
    private(set) var settings = Settings()
    private let dir: URL
    private let tmpDir: URL

    // 状态（只在 q 上）
    // Only a ledger-scoped digest leaves the app. Keep its exact ledger resource and version
    // across process death (background URLSession task identifiers can change).
    private struct PhotoFocus: Codable, Equatable {
        let id: String
        let localId: String
        let resource: String
        let modified: Double
        var waiting: Bool
    }
    private var photoFocus: PhotoFocus?
    private let photoPathMonitor = NWPathMonitor()
    private var photoPath: NWPath?
    private var networkWaitItem: BackupLedger.Item?
    private var hasRun = false
    /// T-113：这一轮扫描、算哈希已结束（之前总量会变：还在清点，不报数）。
    private var countedRound = false
    /// T-113：这张卡出现时账本里已完成的项数（「本轮」从这里数）。
    private var activityBase: Int?
    private var lastPhotoPhase: JobRow.Phase?
    private var phase = "idle"
    private var blockedBy: String?
    private var lastError: (code: String, at: Date)?
    private var delayWake: DispatchWorkItem?
    private var running = false
    private var rerun = false
    private var retryWake: DispatchWorkItem?
    private var retryAttempt = 0
    private var account: (id: String, name: String)?
    private var serverCfg: [String: Any] = [:]
    private var progress: [Int: (sent: Int64, size: Int64, name: String, localId: String)] = [:]
    private var bytesWindow: [(Date, Int64)] = []
    private var logLines: [String] = []
    private var lastStatusEmit = Date.distantPast
    private var statusEmitPending = false
    private var bgCompletion: (() -> Void)?
    private var lastRun: [String: Any] = [:]
    /// 跟随手机相册（docs/34 §7）：服务器打开了原片必传（backup/config 里有 phoneSync.originalRequired）→ 协议 2。
    /// false 时与原来的行为完全一样（不发新头、资源选法不变）。只在 q 上读写。
    private var proto2 = false
    private var albumCacheOrigin = ""
    private var serverAlbumsByName: [String: String] = [:]
    private var albumSyncLastRun: [String: Any] = [:]

    /// 事件出口（桥接到网页：`backup.status`、`backup.item`）。由 WebViewController 设置。
    var onEvent: ((String, [String: Any]) -> Void)?
    /// 进度出口（给快捷指令的长时间动作报进度）：(已处理, 总数)
    var onProgress: ((Int, Int) -> Void)?

    private lazy var session: URLSession = {
        let id = (Bundle.main.bundleIdentifier ?? "app") + ".backup"
        let c = URLSessionConfiguration.background(withIdentifier: id)
        c.sessionSendsLaunchEvents = true
        c.isDiscretionary = false
        c.httpShouldSetCookies = false
        c.httpCookieStorage = nil
        c.httpMaximumConnectionsPerHost = 4
        c.timeoutIntervalForResource = 24 * 3600
        let oq = OperationQueue(); oq.maxConcurrentOperationCount = 1; oq.underlyingQueue = q
        return URLSession(configuration: c, delegate: self, delegateQueue: oq)
    }()

    /// 给调度用（只读一个布尔值）：处理型任务要不要求充电。
    var settingsChargingOnly: Bool { settings.chargingOnly }

    private override init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        dir = base.appendingPathComponent("nweb-backup", isDirectory: true)
        tmpDir = dir.appendingPathComponent("tmp", isDirectory: true)
        ledger = BackupLedger(directory: dir)
        super.init()
        ledger.onFailed = { [weak self] in self?.scheduleFailureNotice() }
        try? FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        if let s = ledger.get("settings"), let d = s.data(using: .utf8), let v = try? JSONDecoder().decode(Settings.self, from: d) { settings = v }
        if let id = ledger.get("accountId") { account = (id, ledger.get("accountName") ?? "") }
        if let s = ledger.get("lastRun"), let o = OfflineStore.jsonObject(s) { lastRun = o }
        // A cold-start reminder may run before the first network config read;
        // retain the last negotiated protocol so its PhotoKit scan does not
        // silently revert an existing phone-sync ledger to protocol 1.
        proto2 = ledger.get("protocol") == "2"
        if let raw = ledger.get("photoActivityFocus") {
            photoFocus = try? JSONDecoder().decode(PhotoFocus.self, from: Data(raw.utf8))
        }
    }

    // MARK: 启动

    /// App 启动时调（AppDelegate）。挂上后台会话（接回上次没传完的任务）、相册变化观察、回到前台就跑一轮。
    func start() {
        // The session can resume queued bodies itself. A failed HEAD or a dropped task
        // has no live transfer, so retry its durable entry when the path becomes usable.
        NotificationCenter.default.addObserver(forName: UploadRoute.usablePathChanged, object: nil, queue: nil) { [weak self] _ in
            self?.kick(reason: "network-available")
        }
        photoPathMonitor.pathUpdateHandler = { [weak self] path in
            self?.photoPath = path
            self?.refreshPhotoActivity()
        }
        photoPathMonitor.start(queue: q)
        _ = UploadRoute.shared
        q.async {
            _ = self.session                                  // 重新连上同名后台会话，接收之前任务的结果
            let queuedAtLaunch = self.ledger.items(where: "state='queued'", limit: 10_000)
            self.session.getAllTasks { tasks in
                self.q.async { self.reconcile(queuedAtLaunch: queuedAtLaunch, tasks: tasks) }
            }
        }
        if PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized || PHPhotoLibrary.authorizationStatus(for: .readWrite) == .limited {
            PHPhotoLibrary.shared().register(self)
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.kick(reason: "foreground")
        }
        #if DEBUG && targetEnvironment(simulator)
        BackupTestPhotos.runIfRequested()
        #endif
        if ShellConfig.launchArgument("NWEBBackupNow") == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in self?.kick(reason: "launch-arg") }
        }
    }

    /// 后台会话有事件时系统唤起 App：把完成回调存下，等会话说「都交完了」再调。
    func attachBackgroundEvents(identifier: String, completion: @escaping () -> Void) {
        q.async {
            self.bgCompletion = completion
            _ = self.session
            self.log("background session events: \(identifier)")
        }
    }

    // MARK: 对外动作

    func kick(reason: String) {
        q.async {
            guard self.settings.enabled, !self.settings.paused else { return }
            self.runLocked(budget: nil, kind: reason, done: nil)
        }
    }

    /// 跑一轮。budget = nil 表示不限时（前台、处理型任务）。回调在 q 上。
    func runOnce(budget: TimeInterval?, kind: String, done: @escaping ([String: Any]) -> Void) {
        q.async { self.runLocked(budget: budget, kind: kind, done: done) }
    }

    func configure(_ p: [String: Any], origin: String?, done: @escaping ([String: Any]) -> Void) {
        q.async {
            if let o = origin { self.ledger.set("origin", o) }
            var s = self.settings
            if let v = p["enabled"] as? Bool {
                s.enabled = v
                // Old device-global settings alone do not prove who enabled local media.
                let binding = v ? origin.flatMap(URL.init(string:)).flatMap { url in
                    self.cookieLocked(for: url, liveOnly: true).flatMap { MomentMedia.scope(url, cookie: $0) }
                } : nil
                self.ledger.set("momentBackupScope", binding?.key)
            }
            if let a = p["albums"] as? [String: Any] {
                if let inc = a["include"] as? [String] { s.include = inc.isEmpty ? ["all"] : inc }
                if let exc = a["exclude"] as? [String] { s.exclude = exc }
            }
            if let n = p["network"] as? [String: Any] {
                if let v = n["wifiOnly"] as? Bool { s.wifiOnly = v }
                if let v = n["photosCellular"] as? Bool { s.photosCellular = v }
                if let v = n["videosCellular"] as? Bool { s.videosCellular = v }
            }
            if let v = p["chargingOnly"] as? Bool { s.chargingOnly = v }
            if let v = p["delaySeconds"] as? NSNumber {
                s.delaySeconds = Self.normalizedDelay(v.intValue)
            } else if let v = p["delaySeconds"] as? Int {
                s.delaySeconds = Self.normalizedDelay(v)
            }
            if let a = p["albumSync"] as? [String: Any] {
                if let v = a["enabled"] as? Bool { s.albumSync.enabled = v }
                if let ids = a["include"] as? [String] {
                    var unique: [String] = []
                    for id in ids where !id.isEmpty && id != "all" && !unique.contains(id) {
                        unique.append(id)
                        if unique.count == 100 { break }
                    }
                    s.albumSync.include = unique
                }
            }
            let networkChanged = s.wifiOnly != self.settings.wifiOnly || s.photosCellular != self.settings.photosCellular || s.videosCellular != self.settings.videosCellular
            if networkChanged {
                self.ledger.exec("UPDATE items SET cellular=CASE WHEN kind='video' THEN ? ELSE ? END WHERE prio=0",
                                 [!s.wifiOnly && s.videosCellular, !s.wifiOnly && s.photosCellular])
                self.session.getAllTasks { tasks in
                    self.q.async {
                        for task in tasks {
                            if let item = self.ledger.item(taskId: task.taskIdentifier),
                               item.cellular != task.originalRequest?.allowsCellularAccess {
                                task.cancel() // the delegate requeues with the new policy and saved offset
                            }
                        }
                    }
                }
            }
            let scopeChanged = s.include != self.settings.include || s.exclude != self.settings.exclude
            let albumChanged = s.albumSync.enabled != self.settings.albumSync.enabled || s.albumSync.include != self.settings.albumSync.include
            self.settings = s
            self.saveSettings()
            if scopeChanged { self.ledger.set("changeToken", nil) }      // 相册选择变了：下一轮全量重扫
            if albumChanged { self.invalidateAlbumCache() }
            BackupExtensionControl.refreshSharedSettings()
            PhotoBackupScheduler.scheduleCatchUp()
            self.refreshPhotoActivity()
            done(self.statusLocked())
            if s.enabled && !s.paused { self.runLocked(budget: nil, kind: "configure", done: nil) }
        }
    }

    func setPaused(_ v: Bool, done: @escaping ([String: Any]) -> Void) {
        q.async {
            self.settings.paused = v
            self.saveSettings()
            if v {
                // 暂停：取消后台会话里还没传完的，账本回到 hashed，下次接着来
                self.session.getAllTasks { tasks in
                    tasks.forEach { $0.cancel() }
                    self.q.async {
                        for it in self.ledger.items(where: "state='queued'", limit: 10_000) { self.requeue(it, error: nil, countAttempt: false) }
                        self.progress = [:]
                        done(self.statusLocked())
                        self.emitStatus(force: true)
                    }
                }
            } else {
                done(self.statusLocked())
                self.runLocked(budget: nil, kind: "resume", done: nil)
            }
        }
    }

    func status(_ done: @escaping ([String: Any]) -> Void) { q.async { done(self.statusLocked()) } }

    func items(state: String?, offset: Int, limit: Int, _ done: @escaping ([String: Any]) -> Void) {
        q.async {
            let lim = max(1, min(limit, 100))
            let rows: [BackupLedger.Item]
            let total: Int
            if let st = state {
                let states = st == "pending" ? ["new", "hashed"] : (st == "uploading" ? ["queued"] : [st])
                let ph = states.map { _ in "?" }.joined(separator: ",")
                rows = self.ledger.items(where: "state IN (\(ph))", states, limit: lim, offset: offset)
                total = self.ledger.count("state IN (\(ph))", states)
            } else {
                rows = self.ledger.items(where: "1", limit: lim, offset: offset)
                total = self.ledger.count()
            }
            done(["items": rows.map { self.itemJSON($0) }, "total": total])
        }
    }

    func retry(ids: [String]?, _ done: @escaping ([String: Any]) -> Void) {
        q.async {
            var n = 0
            let failed = self.ledger.items(where: "state='failed'", limit: 10_000)
            for var it in failed where ids == nil || ids!.contains(it.localId) {
                it.state = it.sha1 == nil ? "new" : "hashed"; it.attempts = 0; it.lastError = nil
                self.ledger.update(it); n += 1
            }
            self.ledger.set(Self.noticedFailedKey, nil)
            done(["queued": n])
            self.runLocked(budget: nil, kind: "retry", done: nil)
        }
    }

    /// 手动上传这几张（不管相册选择）：先入账，再跑一轮。
    func start(ids: [String]?, _ done: @escaping ([String: Any]) -> Void) {
        guard Self.photoAccessGranted else { return done(["queued": 0, "error": "permission_required"]) }
        q.async {
            var n = 0
            if let ids, !ids.isEmpty {
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                assets.enumerateObjects { a, _, _ in n += self.discover(a, manual: true) }
            }
            done(["queued": n])
            self.runLocked(budget: nil, kind: "manual", done: nil)
        }
    }

    func reset(_ done: @escaping ([String: Any]) -> Void) {
        q.async {
            self.session.getAllTasks { tasks in
                tasks.forEach { $0.cancel() }
                self.q.async {
                    self.invalidateAlbumCache()
                    self.ledger.reset()
                    self.photoFocus = nil
                    self.activityBase = nil
                    JobActivityHub.post(.backup, nil)
                    try? FileManager.default.removeItem(at: self.tmpDir)
                    try? FileManager.default.createDirectory(at: self.tmpDir, withIntermediateDirectories: true)
                    self.account = nil; self.blockedBy = nil; self.lastError = nil; self.progress = [:]
                    self.log("ledger reset by user")
                    self.phase = "checking"
                    done(self.statusLocked())
                    // 确认后马上比对、上传一轮，状态卡显示进行中
                    self.kick(reason: "reset")
                }
            }
        }
    }

    /// 服务器条目 id → 哪些在本机也有（给「已备份」角标 / 第二期释放空间用）
    func lookup(assetIds: [String], _ done: @escaping ([String: Any]) -> Void) {
        q.async {
            guard !assetIds.isEmpty else { return done(["local": []]) }
            let ph = assetIds.prefix(500).map { _ in "?" }.joined(separator: ",")
            let found = self.ledger.rows("SELECT DISTINCT asset_id FROM items WHERE asset_id IN (\(ph)) AND state IN ('done','skipped')", Array(assetIds.prefix(500)))
            done(["local": found.compactMap { $0["asset_id"] as? String }])
        }
    }

    /// Reconcile already-uploaded assets into the selected same-name server
    /// albums. This is deliberately a one-way add operation: changing a
    /// selection never removes a server album member.
    func reorganizeAlbums(_ done: @escaping ([String: Any]) -> Void) {
        q.async {
            guard self.settings.albumSync.enabled else {
                return done(["ok": false, "error": "album_sync_disabled"])
            }
            guard let origin = BackupAuth.origin(saved: self.ledger.get("origin")) else {
                return done(["ok": false, "error": "not_logged_in"])
            }
            guard let cookie = self.cookieLocked(for: origin) else {
                return done(["ok": false, "error": "not_logged_in"])
            }
            guard self.sameAlbumAccount(origin: origin, cookie: cookie) else {
                return done(["ok": false, "error": "account_unverified"])
            }
            let access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard access == .authorized || access == .limited else { return done(["ok": false, "error": "permission_required"]) }
            self.invalidateAlbumCache()
            let result = self.reorganizeAlbumsLocked(origin: origin, cookie: cookie)
            done(result)
        }
    }

    // MARK: 权限与相册

    static func permissionName(_ s: PHAuthorizationStatus) -> String {
        switch s {
        case .authorized: return "full"
        case .limited: return "limited"
        case .notDetermined: return "undetermined"
        default: return "denied"
        }
    }

    func requestPermission(_ done: @escaping ([String: Any]) -> Void) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { st in
            if st == .authorized || st == .limited { PHPhotoLibrary.shared().register(self) }
            done(["permission": Self.permissionName(st)])
        }
    }

    /// 没授权就碰 PhotoKit 的 fetch 会让系统当场弹授权框；只有 requestPermission 能弹。
    private static var photoAccessGranted: Bool {
        let s = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return s == .authorized || s == .limited
    }

    func albums(_ done: @escaping ([String: Any]) -> Void) {
        guard Self.photoAccessGranted else {
            return done(["albums": [], "permission": Self.permissionName(PHPhotoLibrary.authorizationStatus(for: .readWrite))])
        }
        q.async {
            var out: [[String: Any]] = []
            let sel: (String) -> String = { id in
                self.settings.exclude.contains(id) ? "exclude" : (self.settings.include.contains(id) ? "include" : "none")
            }
            let syncSel: (String) -> String = { id in
                self.settings.albumSync.include.contains(id) ? "include" : "none"
            }
            let all = PHAsset.fetchAssets(with: Self.mediaOptions()).count
            out.append(["id": "all", "title": "All Photos", "kind": "smart", "count": all, "selection": sel("all"), "syncSelection": "none"])
            let smart = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .any, options: nil)
            smart.enumerateObjects { c, _, _ in
                let n = PHAsset.fetchAssets(in: c, options: Self.mediaOptions()).count
                guard n > 0, c.assetCollectionSubtype != .smartAlbumUserLibrary, c.assetCollectionSubtype != .smartAlbumAllHidden,
                      c.assetCollectionSubtype != .smartAlbumRecentlyAdded else { return }
                out.append(["id": c.localIdentifier, "title": c.localizedTitle ?? "", "kind": "smart", "count": n, "selection": sel(c.localIdentifier), "syncSelection": syncSel(c.localIdentifier)])
            }
            let user = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil)
            user.enumerateObjects { c, _, _ in
                let n = PHAsset.fetchAssets(in: c, options: Self.mediaOptions()).count
                let shared = c.assetCollectionSubtype == .albumCloudShared
                out.append(["id": c.localIdentifier, "title": c.localizedTitle ?? "", "kind": shared ? "shared" : "user", "count": n, "selection": sel(c.localIdentifier), "syncSelection": syncSel(c.localIdentifier)])
            }
            done(["albums": out])
        }
    }

    private static func mediaOptions() -> PHFetchOptions {
        let o = PHFetchOptions()
        o.predicate = NSPredicate(format: "mediaType == %d OR mediaType == %d", PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue)
        o.includeHiddenAssets = false
        return o
    }

    // MARK: 一轮

    private func runLocked(budget: TimeInterval?, kind: String, momentCookie: String? = nil, momentId: String? = nil, target: BackupLedger.Item? = nil, done: (([String: Any]) -> Void)?) {
        if running { rerun = true; done?(["queued": 0, "uploaded": 0, "remaining": pendingCount(), "blockedBy": blockedBy ?? NSNull(), "busy": true]); return }
        running = true
        hasRun = true
        networkWaitItem = nil
        let deadline = budget.map { Date().addingTimeInterval($0) }
        let started = Date()
        let doneBefore = ledger.count("state='done'")
        var queuedNow = 0
        func finish(_ blocked: String?) {
            resetFailureNoticeIfCleared()
            blockedBy = blocked
            phase = blocked == nil ? (ledger.count("state='queued'") > 0 ? "uploading" : "idle") : "blocked"
            let uploadedNow = ledger.count("state='done'") - doneBefore
            running = false
            // A button wake must neither replace nor create whole-library timers.
            if target == nil {
                delayWake?.cancel()
                delayWake = nil
                retryWake?.cancel()
                retryWake = nil
                if blocked == "server_unavailable" {
                    // 前台时按退避自己再试（15 秒起、翻倍、上限 5 分钟）；后台仍按系统调度。
                    retryAttempt += 1
                    let wait = min(300.0, 15.0 * pow(2.0, Double(retryAttempt - 1)))
                    let wake = DispatchWorkItem { [weak self] in
                        guard OfflineStore.appStateName() == "active" else { return }
                        self?.kick(reason: "server-retry")
                    }
                    retryWake = wake
                    q.asyncAfter(deadline: .now() + wait, execute: wake)
                } else {
                    retryAttempt = 0
                }
                if blocked == nil, settings.enabled, !settings.paused, settings.delaySeconds > 0 {
                    let cutoff = started.timeIntervalSince1970 - Double(settings.delaySeconds)
                    if let next = ledger.rows("SELECT MIN(created) AS capture FROM items WHERE state IN ('new','hashed') AND prio=0 AND created > ?", [cutoff]).first?["capture"] as? Double {
                        let wait = next + Double(settings.delaySeconds) - Date().timeIntervalSince1970
                        let wake = DispatchWorkItem { [weak self] in self?.kick(reason: "capture-delay") }
                        delayWake = wake
                        q.asyncAfter(deadline: .now() + max(0.1, wait), execute: wake)
                    }
                }
            }
            let r: [String: Any] = ["queued": queuedNow, "uploaded": uploadedNow,
                                    "remaining": pendingCount(), "blockedBy": blocked ?? NSNull()]
            lastRun = ["at": ISO8601DateFormatter().string(from: Date()), "kind": kind, "queued": queuedNow,
                       "uploaded": uploadedNow, "seconds": Int(Date().timeIntervalSince(started)),
                       "blockedBy": blocked ?? NSNull()]
            ledger.set("lastRun", OfflineStore.jsonString(lastRun))
            log("run \(kind): queued \(queuedNow), remaining \(r["remaining"] ?? 0), blocked \(blocked ?? "-")")
            emitStatus(force: true)
            done?(r)
            if rerun { rerun = false; q.asyncAfter(deadline: .now() + 1) {
                if (self.settings.enabled && !self.settings.paused) || self.ledger.count("prio>0 AND state IN ('new','hashed')") > 0 {
                    self.runLocked(budget: nil, kind: "rerun", done: nil)
                }
            } }
        }

        // 照片智能（I7）：备份没开 / 暂停时，被选去发动态的（prio>0）照样传——只传这几张，不扫相册
        let prioOnly = momentCookie != nil || (!settings.enabled || settings.paused) && ledger.count("prio>0 AND state IN ('new','hashed','queued')") > 0
        // 跟随手机相册（docs/34 §9.2 矩阵）：备份关着 / 暂停时，已备份过的照片换了 epoch 也要重新核实（只问服务器，不扫相册、不上传），删除检测才能继续
        let verifyOnly = (!settings.enabled || settings.paused) && !prioOnly && ledger.get("protocol") == "2"
            && ledger.count("state='hashed' AND receipt IS NULL AND asset_id IS NOT NULL AND (last_error IS NULL OR last_error != 'checked')") > 0
        var pf = prioOnly ? " AND prio>0" : (verifyOnly ? " AND asset_id IS NOT NULL" : "")
        var args: [Any?] = []
        if let target {
            pf += " AND local_id=? AND resource=? AND modified=?"
            args = [target.localId, target.resource, target.modified]
        }
        guard settings.enabled || prioOnly || verifyOnly else { return finish("disabled") }
        guard !settings.paused || prioOnly || verifyOnly else { return finish("paused") }
        let perm = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard perm == .authorized || perm == .limited else { return finish("permission") }
        let active = OfflineStore.appStateName() == "active"
        if settings.chargingOnly && !active && !Self.onPower() { return finish("waiting_power") }
        guard let origin = BackupAuth.origin(saved: ledger.get("origin")) else { return finish("not_logged_in") }

        phase = "checking"; emitStatus(force: false)
        guard let cookie = momentCookie ?? cookieLocked(for: origin) else { return finish("not_logged_in") }

        // 服务器配置：是否可备份、当前绑定的 Immich 账号
        let (code, body, _) = BackupAuth.request("GET", origin, "/api/photos/backup/config", cookie: cookie)
        guard code == 200, let cfg = body as? [String: Any] else {
            note(code == 401 ? "not_logged_in" : "server_\(code)")
            return finish(code == 401 ? "not_logged_in" : "server_unavailable")
        }
        if momentId != nil && (cfg["enabled"] as? Bool != true || PSCore.protocol2(fromConfig: cfg) != proto2) {
            return finish("backup_protocol_changed")
        }
        serverCfg = cfg
        if (cfg["enabled"] as? Bool) != true {
            // A successful config response is authoritative.  Clear the
            // phone-sync capability/protocol when backup is disabled or
            // unbound; do not leave a stale device/epoch available to later
            // reminder or PhotoKit callbacks.
            PhoneSyncEngine.shared.noteServerConfig(cfg)
            if ledger.get("protocol") == "2" { switchProtocol(false) }
            proto2 = false
            rerun = false
            return finish((cfg["reason"] as? String) == "not_bound" ? "not_bound" : "not_configured")
        }
        let accId = OfflineStore.string(cfg["accountId"]) ?? ""
        // Let phone-sync invalidate an old account/device before the backup
        // engine returns its own account_changed block.
        PhoneSyncEngine.shared.noteServerConfig(cfg)
        if let prev = account, prev.id != accId, !prev.id.isEmpty {
            PhoneSyncEngine.shared.noteServerConfig([:])
            log("account changed on server; waiting for user to reset")
            return finish("account_changed")
        }
        account = (accId, cfg["accountName"] as? String ?? "")
        ledger.set("accountId", accId); ledger.set("accountName", account?.name)
        // 跟随手机相册：开关状态交给 PhoneSyncEngine；协议变了 → 全部资源从头来（旧续传作废，§7 第一条）
        let p2 = PSCore.protocol2(fromConfig: cfg)
        if (ledger.get("protocol") ?? "1") != (p2 ? "2" : "1") { switchProtocol(p2); return finish("protocol_switch") }
        proto2 = p2

        // Legacy backup runs may resume after navigation or restart. Bind picker-selected work to
        // the member as well as Immich; do not let a future queue drain use another member's cookie.
        var momentArgs: [Any?] = []
        if momentId != nil || !ledger.rows("SELECT 1 FROM kv WHERE key GLOB 'momentQueue:*' LIMIT 1").isEmpty {
            let current = cookieLocked(for: origin, liveOnly: true) == cookie ? MomentMedia.scope(origin, cookie: cookie) : nil
            let filter = MomentMediaRules.queueFilter(scope: current?.account == accId ? current?.key : nil, selected: momentId)
            pf += filter.sql; momentArgs = filter.args
        }
        // ① 扫描
        phase = "scanning"; emitStatus(force: false)
        // T-113：扫描、算哈希期间总量会变（还在清点，不报数）；轮到上传才算数清了。
        // 在扫描之前就停下的一轮（等充电、没登录…）沿用上一次数清的结果。
        if target == nil && !prioOnly && !verifyOnly { countedRound = false; refreshPhotoActivity(); scan() }
        refreshPhotoActivity() // Start before hashing/export can keep this queue busy in foreground.

        // Discover immediately so the persistent PhotoKit token may advance. The ledger
        // keeps young assets eligible for a later run even across process restarts.
        let automatic = kind != "manual" && !verifyOnly && settings.delaySeconds > 0
        let cutoff = automatic ? started.timeIntervalSince1970 - Double(settings.delaySeconds) : nil
        // ② 算哈希（有时间预算就看时间）
        phase = "hashing"; emitStatus(force: false)
        let maxCheck = (cfg["maxCheck"] as? Int) ?? 200
        while let batch = Optional(ledger.itemsReady(before: cutoff, where: "state='new'" + pf, args + momentArgs, order: "prio DESC, created DESC", limit: 32)), !batch.isEmpty {
            if let d = deadline, Date() > d { break }
            for var it in batch {
                if let d = deadline, Date() > d { break }
                if let (sha, size) = hash(it) { it.sha1 = sha; it.size = size; it.state = "hashed"; it.lastError = nil }
                else { it.attempts += 1; it.lastError = "read_failed"; it.state = it.attempts >= 3 ? "failed" : "new" }
                ledger.update(it)
            }
            reportProgress()
        }

        // ③ 问服务器有没有
        phase = "checking"; emitStatus(force: false)
        // 协议 2：上传与 check 都要带 P 登记的设备与 epoch；还没登记好就先等（PhoneSyncEngine 登记完会再叫一轮）
        let device = proto2 ? PhoneSyncEngine.shared.uploadDevice() : nil
        if proto2 && device == nil { PhoneSyncEngine.shared.sync(reason: "backup-needs-device") { _ in }; return finish("phone_device_pending") }
        let uncheckedWhere = proto2 ? "state='hashed' AND receipt IS NULL AND (last_error IS NULL OR last_error != 'checked')"
                                    : "state='hashed' AND asset_id IS NULL AND (last_error IS NULL OR last_error != 'checked')"
        let unchecked = ledger.itemsReady(before: cutoff, where: uncheckedWhere + pf, args + momentArgs, order: "prio DESC, created DESC", limit: 5000)
        for chunk in stride(from: 0, to: unchecked.count, by: maxCheck).map({ Array(unchecked[$0..<min($0 + maxCheck, unchecked.count)]) }) {
            if let d = deadline, Date() > d { break }
            let payload: [String: Any] = ["items": chunk.map {
                PSCore.checkItem(key: $0.key, sha1: $0.sha1 ?? "", ledgerName: $0.resource, localId: $0.localId,
                                 revision: proto2 ? PhoneSyncEngine.shared.revision($0.localId) : 1, bytes: $0.size, device: device)
            }]
            let (c, b, _) = BackupAuth.request("POST", origin, "/api/photos/backup/check", cookie: cookie, json: payload, protocol2: proto2)
            guard c == 200, let res = (b as? [String: Any])?["results"] as? [[String: Any]] else { note("check_\(c)"); break }
            var byKey: [String: [String: Any]] = [:]
            res.forEach { if let k = $0["id"] as? String { byKey[k] = $0 } }
            for var it in chunk {
                guard let r = byKey[it.key] else { continue }
                if (r["action"] as? String) == "skip", proto2 {
                    // 协议 2：只有服务器核实过（verified:true、不在回收站）的 skip 才算这个资源已备份；否则照样传（重复会回 200 并给真实回执）
                    if r["verified"] as? Bool == true, r["trashed"] as? Bool != true, let dev = device {
                        it.state = "skipped"; it.assetId = OfflineStore.string(r["assetId"]); it.lastError = nil
                        ledger.update(it)
                        ledger.exec("UPDATE items SET receipt=? WHERE local_id=? AND resource=?", ["e\(dev.epoch)r\(PhoneSyncEngine.shared.revision(it.localId))", it.localId, it.resource])
                        if let assetId = it.assetId { self.syncAlbumMembershipLocked(it, assetId: assetId, origin: origin, cookie: cookie) }
                        emit("backup.item", ["localId": it.localId, "state": "skipped", "assetId": it.assetId ?? NSNull()])
                        PhoneSyncEngine.shared.backupProgressed()
                        continue
                    }
                    it.lastError = "checked"
                } else if (r["action"] as? String) == "skip" {
                    it.state = "skipped"; it.assetId = OfflineStore.string(r["assetId"]); it.lastError = nil
                    emit("backup.item", ["localId": it.localId, "state": "skipped", "assetId": it.assetId ?? NSNull()])
                } else if (r["reason"] as? String) == "unsupported" {
                    it.state = "failed"; it.lastError = "unsupported_format"
                } else {
                    it.lastError = "checked"
                }
                if it.state == "skipped", it.tempPath != nil { cleanUpload(it); it.tempPath = nil }
                ledger.update(it)
                if it.state == "skipped", let assetId = it.assetId { syncAlbumMembershipLocked(it, assetId: assetId, origin: origin, cookie: cookie) }
            }
        }

        // ④ 导出并排进后台传输（扩展启用时，驱动 A 只在前台排）
        if verifyOnly { return finish(nil) }
        let fg = active
        if BackupExtensionControl.isActive && !fg { return finish(nil) }
        phase = "uploading"; countedRound = true; emitStatus(force: false)
        let maxConc = max(1, min((cfg["maxConcurrent"] as? Int) ?? 4, 8))
        var inflight = ledger.count("state='queued'")
        let candidates = ledger.itemsReady(before: cutoff, where: "state='hashed' AND last_error='checked'" + pf, args + momentArgs, order: "prio DESC, created DESC", limit: 200)
        for var it in candidates {
            if inflight >= maxConc { break }
            // 照片智能（I7）：还没甄选的组里「不是最佳」的照片先缓传（最多 holdHours，docs/24 §3.4）
            if it.prio == 0, it.kind == "image", PhotoAIEngine.shared.holdsUpload(localId: it.localId, created: it.created) { continue }
            if let d = deadline, Date() > d { break }
            let existing = it.tempPath.flatMap { FileManager.default.fileExists(atPath: $0) ? URL(fileURLWithPath: $0) : nil }
            let extra = cfg["resumable"] as? Bool == true ? min(it.size, BackupUpload.chunkSize) : 0
            guard tempBudgetAllows((existing == nil ? it.size : 0) + extra) else { note("no_space"); return finish("no_space") }
            guard let file = existing ?? export(it) else {
                it.attempts += 1; it.lastError = "export_failed"; it.state = it.attempts >= 3 ? "failed" : "hashed"
                ledger.update(it); continue
            }
            it.tempPath = file.path
            ledger.update(it)
            if let expected = ledger.get("momentQueue:" + it.localId) {
                guard let asset = MomentMedia.asset(it.localId),
                      (asset.modificationDate ?? asset.creationDate)?.timeIntervalSince1970 == it.modified,
                      cookieLocked(for: origin, liveOnly: true) == cookie,
                      let scope = MomentMedia.scope(origin, cookie: cookie), scope.key == expected, scope.sync == proto2,
                      MomentMediaRules.automatic(enabled: settings.enabled, paused: settings.paused, account: account?.id,
                          activeAccount: scope.account, recordedScope: ledger.get("momentBackupScope"), activeScope: scope.key)
                        || MomentMedia.deviceReady(scope, origin: origin, cookie: cookie) else { continue }
            }
            let base: URL
            if ledger.get("proxy:" + it.key) == "1" { base = origin }
            else if cfg["resumable"] as? Bool != true, let saved = ledger.get("uploadBase:" + it.key), let pinned = URL(string: saved) { base = pinned }
            else { base = UploadRoute.shared.base(for: origin) }
            if cfg["resumable"] as? Bool != true { ledger.set("uploadBase:" + it.key, base.absoluteString) }
            var request = uploadRequest(it, origin: base, cookie: cookie)
            var bodyFile = file
            if cfg["resumable"] as? Bool == true {
                let chunk = file.appendingPathExtension("chunk")
                do {
                    let prepared = try BackupUpload.prepare(request, file: file, size: it.size,
                        location: ledger.get("upload:" + it.key), chunk: chunk,
                        persist: { self.ledger.set("upload:" + it.key, $0) })
                    guard let body = prepared.file else {
                        it.state = "done"; it.assetId = prepared.assetId; it.lastError = nil; it.taskId = nil
                        cleanUpload(it); it.tempPath = nil; ledger.update(it)
                        setReceipt(it, from: request)
                        rediscoverIfEditedDuringUpload(it)
                        recordSuccessfulUploadLocked()
                        if let assetId = it.assetId { syncAlbumMembershipLocked(it, assetId: assetId, origin: origin, cookie: cookie) }
                        emit("backup.item", ["localId": it.localId, "state": "done", "assetId": it.assetId ?? NSNull()])
                        continue
                    }
                    request = prepared.request; bodyFile = body
                } catch {
                    let status = (error as? BackupUpload.Failure)?.status ?? 0
                    let xError = (error as? BackupUpload.Failure)?.xError
                    if base != origin && (status == 0 || status >= 500) {
                        UploadRoute.shared.failed(direct: base, origin: origin)
                        ledger.set("proxy:" + it.key, "1")
                    }
                    if status == 404 { ledger.set("upload:" + it.key, nil) }
                    try? FileManager.default.removeItem(at: chunk)
                    let mapped = PSCore.backupError(status: status, xError: xError, protocol2: proto2)
                    let e = [400, 401, 403, 409, 413, 415, 426, 507].contains(status) ? mapped : "prepare_\(status)"
                    let blocked = uploadFailed(it, code: e, sentP2: proto2)
                    if let blocked { rerun = false; return finish(blocked) }
                    // Only retry transient preparation failures; terminal items must stay failed.
                    if e.hasPrefix("prepare_"), target == nil { rerun = rerun || it.attempts + 1 < 3 }
                    continue
                }
            }
            ledger.set("uploadOrigin:" + it.key, origin.absoluteString)
            let task = session.uploadTask(with: request, fromFile: bodyFile)
            task.countOfBytesClientExpectsToSend = Int64(request.value(forHTTPHeaderField: "Content-Length") ?? "") ?? it.size
            task.taskDescription = it.key
            it.state = "queued"; it.taskId = task.taskIdentifier; it.tempPath = file.path; it.driver = fg ? "fg" : "bg"; it.lastError = nil
            ledger.update(it)
            progress[task.taskIdentifier] = (0, it.size, it.name, it.localId)
            task.resume()
            inflight += 1; queuedNow += 1
        }
        if momentId == nil && target == nil { stackEditedLocked(origin: origin, cookie: cookie) }
        finish(nil)
    }

    /// Number of resources which still need a successful upload.  This is kept
    /// separate from the UI's `counts.queued`: `new` and `hashed` are pending
    /// too, even though they have not reached URLSession yet.
    // MARK: 逐张失败的本地通知（Immich 对照表 10.17）

    private var failureNoticeWake: DispatchWorkItem?
    private static let noticedFailedKey = "failedNoticed"

    /// 一轮里可能连着有很多张失败：等 5 秒收齐，只发一条（固定标识，后发的替换先发的，不会堆叠）；
    /// 失败数没有比上次通知时更多就不再发（重试后又失败才会再提醒）。在 q 上调用。
    private func scheduleFailureNotice() {
        failureNoticeWake?.cancel()
        let wake = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.failureNoticeWake = nil
            let failed = self.ledger.count("state='failed'")
            let noticed = Int(self.ledger.get(Self.noticedFailedKey) ?? "") ?? 0
            // T-113：正常完成不通知；有新的失败才提醒。锁屏卡正写着这件事的「需处理」时不再另发一条（记作已告知）。
            let showing = JobActivityHub.showsNeed(.backup)
            guard JobRules.backupFailureNotice(failed: failed, alreadyNoticed: noticed, activityShowsNeed: showing) else {
                if showing, failed > noticed { self.ledger.set(Self.noticedFailedKey, String(failed)) }
                return
            }
            // Only count it as told once the notification was really handed to the system (it may not be allowed yet).
            Self.postFailureNotice(count: failed) { [weak self] sent in
                self?.q.async {
                    self?.log("failure notice: \(failed) failed, \(sent ? "posted" : "not allowed or failed")")
                    if sent { self?.ledger.set(Self.noticedFailedKey, String(failed)) }
                }
            }
        }
        failureNoticeWake = wake
        q.asyncAfter(deadline: .now() + 5, execute: wake)
    }

    /// 失败清空（全部重试成功或被清掉）后，下一轮的失败要重新提醒。在 q 上调用。
    private func resetFailureNoticeIfCleared() {
        let failed = ledger.count("state='failed'")
        if ledger.get(Self.noticedFailedKey) != nil, failed == 0 { ledger.set(Self.noticedFailedKey, nil) }
        // A failure notice that never went out (app suspended inside the 5 s window, or notifications were off) goes out after the next round.
        else if failed > (Int(ledger.get(Self.noticedFailedKey) ?? "") ?? 0), failureNoticeWake == nil { scheduleFailureNotice() }
    }

    private static func postFailureNotice(count: Int, posted: @escaping (Bool) -> Void) {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { s in
            guard [.authorized, .provisional, .ephemeral].contains(s.authorizationStatus) else { return posted(false) }
            let content = UNMutableNotificationContent()
            content.title = "相册同步"
            content.body = "有 \(count) 张照片没同步上，点开看原因，可以重试。"
            content.sound = .default
            content.userInfo = ["kind": "backup.failed", "url": "/photos/library"]
            center.add(UNNotificationRequest(identifier: "backup.failed", content: content, trigger: nil)) { error in
                posted(error == nil)
            }
        }
    }

    func pendingCount() -> Int { ledger.count("state IN ('new','hashed','queued')") }

    /// Cheap, network-free snapshot used by a silent wake/reminder.
    ///
    /// The scan intentionally happens before the result is calculated.  That
    /// makes a newly captured photo visible to the reminder even when no
    /// upload has been attempted yet.  PhotoKit is only read with full/limited
    /// permission; no server request or iCloud download is made here.
    /// `pending` is scoped to an enabled, non-paused backup.  `uploadedToday`
    /// only reflects a real 200/201 upload result; `/check` skips never set it.
    func reminderSnapshot(_ done: @escaping (_ pending: Bool, _ uploadedToday: Bool) -> Void) {
        q.async {
            let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            let canRead = permission == .authorized || permission == .limited
            guard canRead else {
                done(false, self.uploadedTodayLocked())
                return
            }
            if self.settings.enabled, !self.settings.paused {
                // Do this before looking at the count.  `scan` only inspects
                // PhotoKit metadata and updates the local ledger.
                self.scan()
            }
            let pending = self.settings.enabled && !self.settings.paused && self.pendingCount() > 0
            done(pending, self.uploadedTodayLocked())
        }
    }

    private func uploadedTodayLocked() -> Bool {
        let today = Self.localDateKey(Date())
        return ledger.get(Self.lastUploadLocalDateKey) == today
            || BackupExtensionControl.uploadedToday(localDate: today)
    }

    private static func localDateKey(_ date: Date) -> String {
        var calendar = Calendar.autoupdatingCurrent
        calendar.timeZone = .autoupdatingCurrent
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// Record only a server-confirmed upload.  This is called for both a new
    /// 201 and the server's 200 duplicate response, but never for `/check`.
    /// Notification delivery is asynchronous so the upload/session callback is
    /// never held up by an observer running on the main thread.
    private func recordSuccessfulUploadLocked(at date: Date = Date()) {
        ledger.set(Self.lastUploadLocalDateKey, Self.localDateKey(date))
        ledger.set(Self.lastUploadAtKey, ISO8601DateFormatter().string(from: date))
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: Notification.Name("NWEBBackupDidUpload"), object: nil)
        }
    }

    private func reportProgress() {
        let c = ledger.countsByState()
        let total = c.values.reduce(0, +)
        let doneN = (c["done"] ?? 0) + (c["skipped"] ?? 0) + (c["failed"] ?? 0)
        onProgress?(doneN, total)
        emitStatus(force: false)
    }

    // MARK: ① 扫描

    private func scan() {
        let lib = PHPhotoLibrary.shared()
        var full = true
        if let tokS = ledger.get("changeToken"), let data = Data(base64Encoded: tokS),
           let tok = try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: data) {
            do {
                let changes = try lib.fetchPersistentChanges(since: tok)
                var touched = Set<String>()
                for ch in changes {
                    if let d = try? ch.changeDetails(for: PHObjectType.asset) {
                        touched.formUnion(d.insertedLocalIdentifiers); touched.formUnion(d.updatedLocalIdentifiers)
                    }
                }
                if !touched.isEmpty {
                    let excluded = idsIn(settings.exclude)
                    let included = settings.include.contains("all") ? nil : idsIn(settings.include)
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: Array(touched), options: nil)
                    assets.enumerateObjects { a, _, _ in
                        guard a.mediaType == .image || a.mediaType == .video, !excluded.contains(a.localIdentifier) else { return }
                        if let inc = included, !inc.contains(a.localIdentifier) { return }
                        _ = self.discover(a, manual: false)
                    }
                }
                full = false
                log("scan: \(touched.count) changed since last token")
            } catch {
                log("scan: change token unusable (\((error as NSError).code)); full rescan")
            }
        }
        if full {
            let excluded = idsIn(settings.exclude)
            var seen = Set<String>()
            let fetches: [PHFetchResult<PHAsset>]
            if settings.include.contains("all") {
                fetches = [PHAsset.fetchAssets(with: Self.mediaOptions())]
            } else {
                let cols = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: settings.include, options: nil)
                var fs: [PHFetchResult<PHAsset>] = []
                cols.enumerateObjects { c, _, _ in fs.append(PHAsset.fetchAssets(in: c, options: Self.mediaOptions())) }
                fetches = fs
            }
            var n = 0
            for f in fetches {
                f.enumerateObjects { a, _, _ in
                    guard !excluded.contains(a.localIdentifier), seen.insert(a.localIdentifier).inserted else { return }
                    n += self.discover(a, manual: false)
                }
            }
            let removed = ledger.removeMissing(keep: seen, onRemove: cleanUpload)
            log("scan: full, \(seen.count) assets, \(n) resources, \(removed) gone")
        }
        if let data = try? NSKeyedArchiver.archivedData(withRootObject: lib.currentChangeToken, requiringSecureCoding: true) {
            ledger.set("changeToken", data.base64EncodedString())
        }
    }

    private func idsIn(_ collections: [String]) -> Set<String> {
        let ids = collections.filter { $0 != "all" }
        guard !ids.isEmpty else { return [] }
        var out = Set<String>()
        PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: ids, options: nil).enumerateObjects { c, _, _ in
            PHAsset.fetchAssets(in: c, options: nil).enumerateObjects { a, _, _ in out.insert(a.localIdentifier) }
        }
        return out
    }

    /// 把一个本机条目的资源写进账本；返回写了几个资源。
    @discardableResult
    private func discover(_ a: PHAsset, manual: Bool) -> Int {
        let res = PHAssetResource.assetResources(for: a)
        let created = (a.creationDate ?? Date()).timeIntervalSince1970
        let modified = (a.modificationDate ?? a.creationDate ?? Date()).timeIntervalSince1970
        var picks: [(PHAssetResource, String)] = []
        if proto2 {
            // 协议 2（docs/34 §7）：原片必传，编辑过的另传当前版；已完整备份的照片又被改了 → 只标「待核」，不另传成新照片（第二步才跟随编辑）
            if PhoneSyncEngine.shared.isComplete(a.localIdentifier) {
                if let old = ledger.items(where: "local_id=?", [a.localIdentifier], limit: 1).first, old.modified != modified {
                    PhoneSyncEngine.shared.noteModified(a.localIdentifier)
                }
                return 0
            }
            picks = PhoneSyncEngine.picks(for: a).resources.map { ($0.1, $0.0) }
            let names = picks.map { $0.1 }
            if !names.isEmpty {   // 编辑撤销后不再需要的「当前版」行去掉（在传的不动）
                ledger.exec("DELETE FROM items WHERE local_id=? AND state != 'queued' AND resource NOT IN (\(names.map { _ in "?" }.joined(separator: ",")))", [a.localIdentifier] + names)
            }
        } else if a.mediaType == .video {
            if let r = res.first(where: { $0.type == .fullSizeVideo }) ?? res.first(where: { $0.type == .video }) { picks.append((r, "video")) }
        } else if let edited = res.first(where: { $0.type == .fullSizePhoto }), let original = res.first(where: { $0.type == .photo }) {
            // 手机里改过的照片（10.12）：原图和编辑版都传，传完后由 stackEditedLocked 并成一个堆叠（编辑版作主图）。
            // Live Photo：原版的照片+动态视频一对，编辑版（fullSizePairedVideo）也成一对，两对用不同的 X-NWEB-Live 配对，互不串；
            // 编辑版没有动态视频时，编辑版照片就是一张静态图。
            let live = a.mediaSubtypes.contains(.photoLive)
            let origVideo = live ? res.first(where: { $0.type == .pairedVideo }) : nil, editedVideo = live ? res.first(where: { $0.type == .fullSizePairedVideo }) : nil
            picks.append((original, origVideo != nil ? "live-photo" : "photo"))
            picks.append((edited, PSCore.ledgerName(base: origVideo != nil && editedVideo != nil ? "live-photo" : "photo", current: true)))
            if let v = origVideo { picks.append((v, "live-video")) }
            if let v = editedVideo { picks.append((v, PSCore.ledgerName(base: "live-video", current: true))) }
        } else {
            if a.mediaType == .image {   // 编辑撤销后不再需要的编辑版行去掉（在传的不动）
                ledger.exec("DELETE FROM items WHERE local_id=? AND state != 'queued' AND resource IN ('photo~cur','live-photo~cur','live-video~cur')", [a.localIdentifier])
            }
            if let r = res.first(where: { $0.type == .fullSizePhoto }) ?? res.first(where: { $0.type == .photo }) {
                let live = a.mediaSubtypes.contains(.photoLive)
                picks.append((r, live ? "live-photo" : "photo"))
                if live, let v = res.first(where: { $0.type == .fullSizePairedVideo }) ?? res.first(where: { $0.type == .pairedVideo }) {
                    picks.append((v, "live-video"))
                }
            }
        }
        for (r, kindName) in picks {
            if let old = ledger.items(where: "local_id=? AND resource=?", [a.localIdentifier, kindName], limit: 1).first,
               old.modified != modified, old.state != "queued" { cleanUpload(old) }
            let isVideo = PSCore.parse(ledgerName: kindName).role == "video"
            let cellular = !settings.wifiOnly && (isVideo ? settings.videosCellular : settings.photosCellular)
            let size = (r.value(forKey: "fileSize") as? NSNumber)?.int64Value ?? 0
            ledger.upsertDiscovered(.init(localId: a.localIdentifier, resource: kindName, kind: isVideo ? "video" : "image",
                                          name: r.originalFilename, created: created, modified: modified, size: size,
                                          sha1: nil, state: "new", assetId: nil, live: kindName.hasPrefix("live") ? a.localIdentifier : nil,
                                          driver: nil, attempts: 0, lastError: nil, taskId: nil, tempPath: nil, cellular: cellular))
        }
        return picks.count
    }

    // A PhotoKit update can arrive while the old bytes are in URLSession. The
    // incremental scan keeps the queued row intact, so revisit it after receipt.
    private func rediscoverIfEditedDuringUpload(_ item: BackupLedger.Item) {
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [item.localId], options: nil).firstObject,
              let date = asset.modificationDate ?? asset.creationDate,
              date.timeIntervalSince1970 != item.modified else { return }
        _ = discover(asset, manual: false)
    }

    /// 改过的照片：账本里这张有「编辑版」照片行（10.12）。
    private func isEdited(_ localId: String) -> Bool {
        !ledger.items(where: "local_id=? AND resource IN ('photo~cur','live-photo~cur')", [localId], limit: 1).isEmpty
    }
    private func hasEditedSibling(_ it: BackupLedger.Item) -> Bool {
        ["photo", "live-photo", "live-video"].contains(it.resource) && isEdited(it.localId)
    }

    private func resource(for it: BackupLedger.Item) -> PHAssetResource? {
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [it.localId], options: nil).firstObject else { return nil }
        if proto2 { return PhoneSyncEngine.resource(for: a, ledgerName: it.resource) }
        if it.resource.hasSuffix(PSCore.currentSuffix) || isEdited(it.localId) {   // 改过的照片：原版取 .photo/.pairedVideo，编辑版取 fullSize*
            let res = PHAssetResource.assetResources(for: a)
            let pick = { (t: PHAssetResourceType) in res.first(where: { $0.type == t }) }
            switch it.resource {
            case "photo~cur", "live-photo~cur": return pick(.fullSizePhoto)
            case "live-video~cur": return pick(.fullSizePairedVideo)
            case "live-video": return pick(.pairedVideo)
            default: return pick(.photo)
            }
        }
        let res = PHAssetResource.assetResources(for: a)
        switch it.resource {
        case "video": return res.first(where: { $0.type == .fullSizeVideo }) ?? res.first(where: { $0.type == .video })
        case "live-video": return res.first(where: { $0.type == .fullSizePairedVideo }) ?? res.first(where: { $0.type == .pairedVideo })
        default: return res.first(where: { $0.type == .fullSizePhoto }) ?? res.first(where: { $0.type == .photo })
        }
    }

    // MARK: ② 哈希、④ 导出

    private func hash(_ it: BackupLedger.Item) -> (String, Int64)? {
        guard let r = resource(for: it) else { return nil }
        let opt = PHAssetResourceRequestOptions()
        opt.isNetworkAccessAllowed = true                  // iCloud 原件：只对选中的相册拉（候选本来就只来自选中的相册）
        var h = Insecure.SHA1()
        var size: Int64 = 0
        var ok = false
        let sem = DispatchSemaphore(value: 0)
        PHAssetResourceManager.default().requestData(for: r, options: opt, dataReceivedHandler: { d in
            h.update(data: d); size += Int64(d.count)
        }, completionHandler: { e in ok = e == nil; sem.signal() })
        if sem.wait(timeout: .now() + 600) == .timedOut { return nil }
        guard ok else { return nil }
        return (h.finalize().map { String(format: "%02x", $0) }.joined(), size)
    }

    private func export(_ it: BackupLedger.Item) -> URL? {
        guard let r = resource(for: it) else { return nil }
        let ext = (it.name as NSString).pathExtension
        let f = tmpDir.appendingPathComponent(UUID().uuidString + (ext.isEmpty ? "" : "." + ext))
        let opt = PHAssetResourceRequestOptions()
        opt.isNetworkAccessAllowed = true
        var ok = false
        let sem = DispatchSemaphore(value: 0)
        PHAssetResourceManager.default().writeData(for: r, toFile: f, options: opt) { e in ok = e == nil; sem.signal() }
        if sem.wait(timeout: .now() + 900) == .timedOut { return nil }
        return ok ? f : nil
    }

    private func tempBudgetAllows(_ size: Int64) -> Bool {
        let used = (try? FileManager.default.contentsOfDirectory(at: tmpDir, includingPropertiesForKeys: [.fileSizeKey]))?
            .reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) } ?? 0
        let free = (try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? Int64.max
        let cap = min(Int64(2) << 30, max(0, free) / 2)
        return used + size <= cap
    }

    private func uploadRequest(_ it: BackupLedger.Item, origin: URL, cookie: String) -> URLRequest {
        var r = URLRequest(url: origin.appendingPathComponent("api/photos/backup/assets"))
        r.httpMethod = "POST"
        r.httpShouldHandleCookies = false
        r.allowsCellularAccess = it.cellular
        r.allowsExpensiveNetworkAccess = it.cellular
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue(Self.mime(it.name, kind: it.kind), forHTTPHeaderField: "Content-Type")
        r.setValue(String(it.size), forHTTPHeaderField: "Content-Length")
        r.setValue(it.name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file", forHTTPHeaderField: "X-NWEB-Filename")
        let iso = ISO8601DateFormatter()
        r.setValue(iso.string(from: Date(timeIntervalSince1970: it.created)), forHTTPHeaderField: "X-NWEB-Created")
        r.setValue(iso.string(from: Date(timeIntervalSince1970: it.modified)), forHTTPHeaderField: "X-NWEB-Modified")
        r.setValue(it.localId, forHTTPHeaderField: "X-NWEB-Local-Id")
        r.setValue(PSCore.parse(ledgerName: it.resource).base, forHTTPHeaderField: "X-NWEB-Resource")
        if it.resource.hasSuffix(PSCore.currentSuffix) || hasEditedSibling(it) {   // 改过的照片：两个版本（10.12）
            r.setValue(it.resource.hasSuffix(PSCore.currentSuffix) ? "current" : "original", forHTTPHeaderField: "X-NWEB-Version")
            r.setValue("1", forHTTPHeaderField: "X-NWEB-Edited")
        }
        if let l = it.live { r.setValue(it.resource.hasSuffix(PSCore.currentSuffix) ? l + PSCore.currentSuffix : l, forHTTPHeaderField: "X-NWEB-Live") }   // 编辑版的两半另成一对
        if let s = it.sha1 { r.setValue(s, forHTTPHeaderField: "X-NWEB-Sha1") }
        if let a = account?.id { r.setValue(a, forHTTPHeaderField: "X-NWEB-Account") }
        // The server already maps this header to Immich's isFavorite field;
        // keep the ordinary App driver in lockstep with the PhotoKit upload
        // extension.  A false value is omitted, matching the extension.
        if let asset = PHAsset.fetchAssets(withLocalIdentifiers: [it.localId], options: nil).firstObject,
           asset.isFavorite {
            r.setValue("1", forHTTPHeaderField: "X-NWEB-Favorite")
        }
        if let asset = PHAsset.fetchAssets(withLocalIdentifiers: [it.localId], options: nil).firstObject {   // 首页「要不要清理」认截图/录屏用
            if asset.mediaSubtypes.contains(.photoScreenshot) { r.setValue("screenshot", forHTTPHeaderField: "X-NWEB-Subtype") }
            else if asset.mediaSubtypes.contains(.videoScreenRecording) { r.setValue("screen-recording", forHTTPHeaderField: "X-NWEB-Subtype") }
        }
        // 照片智能（I7，PHOTO-AI.md §3.5）：上传顺序的来由、这张的体检到了服务器没有
        r.setValue(it.prio >= 2 ? "post" : (it.prio == 1 ? "kept" : (it.kind == "image" && PhotoAIEngine.shared.isDeferred(localId: it.localId) ? "deferred" : "normal")),
                   forHTTPHeaderField: "X-NWEB-Priority")
        if it.kind == "image", let v = PhotoAIEngine.shared.intelHeader(localId: it.localId) { r.setValue(v, forHTTPHeaderField: "X-NWEB-Intel") }
        r.setValue("backup-engine/1 (\(ShellConfig.shellVersion))", forHTTPHeaderField: "User-Agent")
        // 跟随手机相册（docs/34 §7）：协议 2 的头（服务器开关关着时一个都不加）
        if proto2, let dev = PhoneSyncEngine.shared.uploadDevice() {
            let meta = PSCore.UploadMeta(deviceId: dev.id, epoch: dev.epoch, revision: PhoneSyncEngine.shared.revision(it.localId), bytes: it.size)
            for (k, v) in PSCore.protocol2Headers(ledgerName: it.resource, meta: meta) { r.setValue(v, forHTTPHeaderField: k) }
        }
        return r
    }

    static func mime(_ name: String, kind: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "heic", "heif": return "image/heic"
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "gif": return "image/gif"
        case "dng": return "image/x-adobe-dng"
        case "mov": return "video/quicktime"
        case "mp4", "m4v": return "video/mp4"
        default: return kind == "video" ? "video/quicktime" : "application/octet-stream"
        }
    }

    private func cookieLocked(for origin: URL, liveOnly: Bool = false) -> String? {
        let sem = DispatchSemaphore(value: 0)
        var cookie: String?
        BackupAuth.cookieHeader(for: origin, liveOnly: liveOnly) { value in
            cookie = value
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 6)
        return cookie
    }

    private func selectedLocalAlbumNames(for localId: String) -> [String] {
        let ids = settings.albumSync.include.filter { !$0.isEmpty && $0 != "all" }
        guard !ids.isEmpty else { return [] }
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil).firstObject else { return [] }
        let allowed = Set(ids)
        let collections = PHAssetCollection.fetchAssetCollectionsContaining(asset, with: .album, options: nil)
        var names: [String] = []
        collections.enumerateObjects { collection, _, _ in
            guard allowed.contains(collection.localIdentifier),
                  let title = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty, !names.contains(title) else { return }
            names.append(title)
        }
        return names
    }

    private func loadServerAlbumsLocked(origin: URL, cookie: String) -> Bool {
        let key = OfflineStore.originString(origin) + "|" + (account?.id ?? "")
        if albumCacheOrigin == key, !serverAlbumsByName.isEmpty { return true }
        let (code, body, _) = BackupAuth.request("GET", origin, "/api/photos/albums?scope=mine", cookie: cookie)
        guard code == 200, let rows = (body as? [String: Any])?["items"] as? [[String: Any]] else {
            log("album sync: list server albums failed (\(code))")
            return false
        }
        serverAlbumsByName.removeAll()
        for row in rows {
            guard let name = row["name"] as? String, let id = row["id"] as? String,
                  !name.isEmpty, !id.isEmpty else { continue }
            serverAlbumsByName[name] = id
        }
        albumCacheOrigin = key
        return true
    }

    private func serverAlbumIDLocked(name: String, origin: URL, cookie: String) -> String? {
        guard loadServerAlbumsLocked(origin: origin, cookie: cookie) else { return nil }
        if let id = serverAlbumsByName[name] { return id }
        let (code, body, _) = BackupAuth.request("POST", origin, "/api/photos/albums", cookie: cookie, json: ["name": name])
        guard (code == 200 || code == 201), let row = body as? [String: Any], let id = row["id"] as? String else {
            log("album sync: create '\(name)' failed (\(code))")
            return nil
        }
        serverAlbumsByName[name] = id
        return id
    }

    private func addToServerAlbumLocked(_ albumID: String, assetIds: [String], origin: URL, cookie: String) -> (added: Int, failed: Int) {
        guard !assetIds.isEmpty else { return (0, 0) }
        let escaped = albumID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? albumID
        var added = 0
        var failed = 0
        for start in stride(from: 0, to: assetIds.count, by: 500) {
            let chunk = Array(assetIds[start..<min(start + 500, assetIds.count)])
            let (code, body, _) = BackupAuth.request("PUT", origin, "/api/photos/albums/\(escaped)/items", cookie: cookie, json: ["ids": chunk])
            guard code == 200 else {
                failed += chunk.count
                log("album sync: add to \(albumID) failed (\(code))")
                continue
            }
            let result = BackupAlbumSync.addResult(body, requested: chunk.count)
            guard result.valid else {
                failed += chunk.count
                log("album sync: add to \(albumID) returned an invalid response")
                continue
            }
            added += result.added
            failed += result.failed
        }
        return (added, failed)
    }

    private func sameAlbumAccount(origin: URL, cookie: String) -> Bool {
        guard let id = account?.id, !id.isEmpty else { return false }
        let (status, body, _) = BackupAuth.request("GET", origin, "/api/photos/backup/config", cookie: cookie)
        guard status == 200, let config = body as? [String: Any], config["enabled"] as? Bool == true else { return false }
        return OfflineStore.string(config["accountId"]) == id
    }

    private func syncAlbumMembershipLocked(_ item: BackupLedger.Item, assetId: String, origin: URL, cookie: String) {
        guard settings.albumSync.enabled, !item.resource.hasPrefix("live-video"), !assetId.isEmpty else { return }
        let names = selectedLocalAlbumNames(for: item.localId)
        guard !names.isEmpty else { return }
        guard loadServerAlbumsLocked(origin: origin, cookie: cookie) else { return }
        var added = 0
        var failed = 0
        for name in names {
            guard let albumID = serverAlbumIDLocked(name: name, origin: origin, cookie: cookie) else { failed += 1; continue }
            let r = addToServerAlbumLocked(albumID, assetIds: [assetId], origin: origin, cookie: cookie)
            added += r.added
            failed += r.failed
        }
        albumSyncLastRun = ["at": ISO8601DateFormatter().string(from: Date()), "kind": "asset", "albums": names.count, "added": added, "failed": failed]
        if failed > 0 { log("album sync: \\(item.localId) added \\(added), failed \\(failed)") }
    }

    /// 改过的照片（10.12）：原图和编辑版都已在服务器上 → 请服务器把编辑版（主图）和原图并成一个堆叠。
    /// 账本里记下已处理的一对（编辑版 id|原图 id），再编辑出新的编辑版时才会再调。
    private func stackEditedLocked(origin: URL, cookie: String) {
        let pairs = ledger.rows("""
            SELECT o.local_id AS local_id, o.asset_id AS orig, c.asset_id AS cur FROM items o
            JOIN items c ON c.local_id = o.local_id AND c.resource IN ('photo' || ?, 'live-photo' || ?)
            WHERE o.resource IN ('photo', 'live-photo') AND o.state IN ('done','skipped') AND c.state IN ('done','skipped')
              AND o.asset_id IS NOT NULL AND c.asset_id IS NOT NULL AND o.asset_id != c.asset_id
            """, [PSCore.currentSuffix, PSCore.currentSuffix])
        for row in pairs {
            guard let local = row["local_id"] as? String, let orig = row["orig"] as? String, let cur = row["cur"] as? String else { continue }
            let key = "stacked:" + local, pair = cur + "|" + orig
            if ledger.get(key) == pair { continue }
            let (code, body, _) = BackupAuth.request("POST", origin, "/api/photos/backup/stack", cookie: cookie, json: ["currentId": cur, "originalId": orig])
            // 200：已并好。其它 4xx（照片已不在、没权限）重试也一样，记下不再试；401 / 5xx / 断网下一轮再来
            if code == 200 || (code >= 400 && code < 500 && code != 401 && code != 429) { ledger.set(key, pair) }
            log("stack edited: \(code) \((body as? [String: Any])?["status"] as? String ?? "-")")
        }
    }

    private func reorganizeAlbumsLocked(origin: URL, cookie: String) -> [String: Any] {
        let ids = settings.albumSync.include.filter { !$0.isEmpty && $0 != "all" }
        guard !ids.isEmpty else {
            albumSyncLastRun = ["at": ISO8601DateFormatter().string(from: Date()), "kind": "history", "albums": 0, "assets": 0, "failed": 0]
            return ["ok": true, "albums": 0, "assets": 0, "failed": 0]
        }
        guard loadServerAlbumsLocked(origin: origin, cookie: cookie) else {
            return ["ok": false, "error": "server_unavailable"]
        }
        let rows = ledger.rows("SELECT DISTINCT local_id, asset_id FROM items WHERE state IN ('done','skipped') AND asset_id IS NOT NULL AND resource NOT LIKE 'live-video%'")
        var byLocalID: [String: Set<String>] = [:]
        for row in rows {
            if let local = row["local_id"] as? String, let asset = row["asset_id"] as? String {
                byLocalID[local, default: []].insert(asset)
            }
        }
        var albums = 0
        var assets = 0
        var failed = 0
        let collections = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: ids, options: nil)
        collections.enumerateObjects { collection, _, _ in
            guard let name = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return }
            let options = Self.mediaOptions()
            let local = PHAsset.fetchAssets(in: collection, options: options)
            var serverIDs = Set<String>()
            local.enumerateObjects { asset, _, _ in
                if let matches = byLocalID[asset.localIdentifier] { serverIDs.formUnion(matches) }
            }
            guard !serverIDs.isEmpty else { return }
            guard let albumID = self.serverAlbumIDLocked(name: name, origin: origin, cookie: cookie) else {
                failed += serverIDs.count
                return
            }
            let r = self.addToServerAlbumLocked(albumID, assetIds: serverIDs.sorted(), origin: origin, cookie: cookie)
            albums += 1
            assets += r.added
            failed += r.failed
        }
        albumSyncLastRun = ["at": ISO8601DateFormatter().string(from: Date()), "kind": "history", "albums": albums, "assets": assets, "failed": failed]
        log("album sync: history albums \(albums), assets \(assets), failed \(failed)")
        return ["ok": failed == 0, "albums": albums, "assets": assets, "failed": failed]
    }

    // MARK: ⑤ 结果

    /// 启动时：账本说「在传」，但后台会话里已经没有这个任务了 → 退回去重新排。
    private func reconcile(queuedAtLaunch: [BackupLedger.Item], tasks: [URLSessionTask]) {
        let liveTaskIds = Set(tasks.map { $0.taskIdentifier })
        for task in tasks where task.state == .suspended {
            // Suspension between saving the task id and resume() is recoverable.
            if let it = ledger.item(taskId: task.taskIdentifier), it.state == "queued", !settings.paused { task.resume() }
            else { task.cancel() }
        }
        for old in queuedAtLaunch {
            if let id = old.taskId, liveTaskIds.contains(id) { continue }
            guard let it = ledger.items(where: "local_id=? AND resource=?", [old.localId, old.resource], limit: 1).first,
                  it.taskId == old.taskId, it.state == "queued" else { continue }
            requeue(it, error: "lost_task", countAttempt: false, keepFile: true)
        }
        // Only this engine's export directory; protect every ledger-referenced full/chunk file.
        let paths = ledger.rows("SELECT temp_path FROM items WHERE temp_path IS NOT NULL").compactMap { $0["temp_path"] as? String }
        let keep = Set(paths + paths.map { $0 + ".chunk" })
        for file in (try? FileManager.default.contentsOfDirectory(at: tmpDir, includingPropertiesForKeys: nil)) ?? [] where !keep.contains(file.path) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// 退回「已确认服务器没有、等着排」的状态；失败满 3 次就停在 failed，等用户点重试。
    private func cleanUpload(_ it: BackupLedger.Item) {
        if let p = it.tempPath {
            try? FileManager.default.removeItem(atPath: p)
            try? FileManager.default.removeItem(atPath: p + ".chunk")
        }
        for prefix in ["upload:", "proxy:", "uploadOrigin:", "uploadBase:"] { ledger.set(prefix + it.key, nil) }
    }

    private func requeue(_ it0: BackupLedger.Item, error: String?, countAttempt: Bool, keepFile: Bool = false) {
        var it = it0
        if let p = it.tempPath {
            try? FileManager.default.removeItem(atPath: p + ".chunk")
            if !keepFile { try? FileManager.default.removeItem(atPath: p) }
        }
        if !keepFile { it.tempPath = nil }
        it.taskId = nil
        if countAttempt { it.attempts += 1 }
        if it.attempts >= 3 { cleanUpload(it); it.tempPath = nil; it.state = "failed"; it.lastError = error }
        else {
            it.state = "hashed"
            // A committed POST can lose its response. Use /check before replaying a
            // whole body; resumable transfers use HEAD on their persisted location.
            it.lastError = ledger.get("upload:" + it.key) == nil ? nil : "checked"
        }
        ledger.update(it)
    }

    private func complete(task: URLSessionTask, error: Error?) {
        progress[task.taskIdentifier] = nil
        guard var it = ledger.item(taskId: task.taskIdentifier) else { return }
        let http = task.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        if let p = it.tempPath { try? FileManager.default.removeItem(atPath: p + ".chunk") }
        let incomplete = http?.value(forHTTPHeaderField: "Upload-Complete") == "?0"
            || http?.value(forHTTPHeaderField: "Upload-Incomplete") == "?1"
        if error == nil, code == 204, incomplete {
            requeue(it, error: nil, countAttempt: false, keepFile: true)
        } else if error == nil, code == 200 || code == 201 {
            let albumOrigin = ledger.get("uploadOrigin:" + it.key).flatMap(URL.init(string:))
            cleanUpload(it); it.tempPath = nil
            it.state = "done"
            it.assetId = (http?.value(forHTTPHeaderField: "x-nweb-asset-id")) ?? it.assetId
            it.lastError = nil
            it.taskId = nil
            ledger.update(it)
            if let req = task.originalRequest { setReceipt(it, from: req) }
            rediscoverIfEditedDuringUpload(it)
            recordSuccessfulUploadLocked()
            if settings.albumSync.enabled, let origin = albumOrigin, let assetId = it.assetId,
               let cookie = cookieLocked(for: origin), sameAlbumAccount(origin: origin, cookie: cookie) {
                syncAlbumMembershipLocked(it, assetId: assetId, origin: origin, cookie: cookie)
            }
            if ["photo", "live-photo", "photo~cur", "live-photo~cur"].contains(it.resource),
               let origin = albumOrigin, let cookie = cookieLocked(for: origin) {
                stackEditedLocked(origin: origin, cookie: cookie)
            }
            emit("backup.item", ["localId": it.localId, "state": "done", "assetId": it.assetId ?? NSNull()])
        } else {
            let sentP2 = task.originalRequest?.value(forHTTPHeaderField: PSCore.protocolHeader) == "2"
            let e = Self.errorCode(code: code, error: error, http: http, p2: sentP2)
            if let saved = ledger.get("uploadOrigin:" + it.key), let origin = URL(string: saved),
               let url = task.originalRequest?.url,
               OfflineStore.originString(url) != OfflineStore.originString(origin),
               (ledger.get("upload:" + it.key) != nil && ((error != nil && e != "cancelled") || code >= 500)) || error.map(UploadRoute.canFallback) == true {
                let base = URL(string: OfflineStore.originString(url))!
                UploadRoute.shared.failed(direct: base, origin: origin)
                ledger.set("proxy:" + it.key, "1")
            }
            if code == 404 { ledger.set("upload:" + it.key, nil) }
            _ = uploadFailed(it, code: e, sentP2: sentP2)
        }
        reportProgress()
        // 有空位就继续排下一批（后台唤起时也一样，交给会话继续）
        let prioLeft = ledger.count("prio>0 AND state IN ('new','hashed')") > 0          // 照片智能（I7）：发动态的照片在备份关着时也接着传
        if blockedBy == nil && ((settings.enabled && !settings.paused) || prioLeft) && ledger.count("state='queued'") == 0 && ledger.count("state IN ('new','hashed')") > 0 {
            runLocked(budget: OfflineStore.appStateName() == "active" ? nil : 20, kind: "continue", done: nil)
        }
    }

    private func uploadFailed(_ item: BackupLedger.Item, code e: String, sentP2: Bool = false) -> String? {
        var it = item
        var blocked: String?
        // 跟随手机相册（docs/34 §7）：426 / 设备 / 修订类错误先分流；其余照旧
        switch PSCore.uploadFailureAction(code: e, sentProtocol2: sentP2) {
        case .reloadConfigAndRestart:
            // 旧续传作废；下一轮重读配置、切到协议 2 从头来（切换时次数清零）。计次数：配置一直不说开着却一直 426 时，3 次后停在 failed，不死循环
            cleanUpload(it); requeue(it, error: e, countAttempt: true)
            blockedBy = "upgrade_required"; rerun = true; note(e)
            return "upgrade_required"
        case .failPermanently:
            cleanUpload(it); it.tempPath = nil
            it.state = "failed"; it.lastError = e; it.taskId = nil; ledger.update(it)
            note(e); emit("backup.item", ["localId": it.localId, "state": "failed", "error": e])
            return nil
        case .reregisterDevice:
            PhoneSyncEngine.shared.invalidateDevice()
            requeue(it, error: nil, countAttempt: false)
            note(e); return "phone_device_pending"
        case .bumpRevision:
            PhoneSyncEngine.shared.bumpRevision(it.localId)
            cleanUpload(it); requeue(it, error: nil, countAttempt: false)
            note(e); return nil
        case .other: break
        }
        // Network loss is recoverable.  Keep the exported file and checked
        // state, but do not consume the three-attempt terminal-failure budget
        // and do not immediately spin another request while the path is down.
        // The next foreground/background wake retries the same item.
        if e.hasPrefix("network_") || e == "prepare_0" {
            requeue(it, error: e, countAttempt: false, keepFile: true)
            networkWaitItem = it
            blockedBy = "network_unavailable"
            note(e)
            return "network_unavailable"
        }
        switch e {
        case "account_changed", "immich_not_bound", "not_logged_in":
            requeue(it, error: e, countAttempt: false)
            blocked = e == "immich_not_bound" ? "not_bound" : e
        case "too_large", "unsupported_format", "quota_exceeded":
            cleanUpload(it); it.tempPath = nil
            it.state = "failed"; it.lastError = e; it.taskId = nil; ledger.update(it)
            if e == "quota_exceeded" { blocked = "quota_exceeded" }
        case "cancelled":
            requeue(it, error: nil, countAttempt: false)
        default:
            requeue(it, error: e, countAttempt: true, keepFile: true)
        }
        if let blocked { blockedBy = blocked }
        note(e)
        emit("backup.item", ["localId": it.localId, "state": "failed", "error": e])
        return blocked
    }

    static func errorCode(code: Int, error: Error?, http: HTTPURLResponse?, p2: Bool = false) -> String {
        if let e = error as NSError? {
            if e.code == NSURLErrorCancelled { return "cancelled" }
            return "network_\(e.code)"
        }
        // 状态码 → 错误码（含 426 与协议 2 的 409 按 x-nweb-error 分流）在 PSCore，有单测；协议 1 的结果与原来一致
        return PSCore.backupError(status: code, xError: http?.value(forHTTPHeaderField: "x-nweb-error"), protocol2: p2)
    }

    /// 协议 2 的上传 / 续传成功：记下这个资源在哪个 epoch / 修订下被服务器收下，让 PhoneSyncEngine 去 complete 整张。
    private func setReceipt(_ it: BackupLedger.Item, from req: URLRequest) {
        guard req.value(forHTTPHeaderField: PSCore.protocolHeader) == "2",
              let e = req.value(forHTTPHeaderField: "X-NWEB-Phone-Epoch"),
              let rv = req.value(forHTTPHeaderField: "X-NWEB-Manifest-Revision") else { return }
        ledger.exec("UPDATE items SET receipt=? WHERE local_id=? AND resource=?", ["e\(e)r\(rv)", it.localId, it.resource])
        PhoneSyncEngine.shared.backupProgressed()
    }

    /// 服务器开关变了：协议 1 ⇄ 2 切换。所有资源从头算哈希、重新问、重新传（重复的服务器回 skip / duplicate，不会重复占空间）；
    /// 在传的取消、续传位置作废、变化令牌清掉（下一轮全量扫描，协议 2 会多出「当前版」资源）。
    private func switchProtocol(_ p2: Bool) {
        ledger.set("protocol", p2 ? "2" : "1")
        log("backup protocol -> \(p2 ? 2 : 1): every resource restarts (old resumable uploads are void)")
        session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }          // 回调里找不到 queued 行，直接忽略
        ledger.exec("""
        UPDATE items SET state='new', sha1=NULL, receipt=NULL, task_id=NULL, temp_path=NULL, attempts=0, last_error=NULL
        WHERE NOT (state='failed' AND last_error IN ('unsupported_format','too_large'))
        """)
        ledger.exec("DELETE FROM kv WHERE key LIKE 'upload:%' OR key LIKE 'proxy:%' OR key LIKE 'uploadOrigin:%' OR key LIKE 'uploadBase:%'")
        for f in (try? FileManager.default.contentsOfDirectory(at: tmpDir, includingPropertiesForKeys: nil)) ?? [] { try? FileManager.default.removeItem(at: f) }
        ledger.set("changeToken", nil)
        progress = [:]
        rerun = true
    }

    /// PhoneSyncEngine 换了 epoch（重建基线）：绑定属于 device+epoch，已备份的资源都要按新 epoch 重新向服务器核实（不重传字节）。
    func invalidateReceipts() {
        q.async {
            guard self.ledger.get("protocol") == "2" else { return }
            self.ledger.exec("UPDATE items SET receipt=NULL")
            self.ledger.exec("UPDATE items SET state='hashed', last_error=NULL WHERE state IN ('done','skipped') AND sha1 IS NOT NULL")
            self.log("phone-sync epoch changed: re-verifying backed-up resources")
            self.runLocked(budget: nil, kind: "rebind", done: nil)
        }
    }

    // MARK: 状态

    func statusLocked() -> [String: Any] {
        let c = ledger.countsByState()
        let total = c.values.reduce(0, +)
        let now = Date()
        bytesWindow.removeAll { now.timeIntervalSince($0.0) > 5 }
        let bps = bytesWindow.count > 1 ? Double(bytesWindow.map { $0.1 }.reduce(0, +)) / 5 : 0
        let perm = Self.permissionName(PHPhotoLibrary.authorizationStatus(for: .readWrite))
        return [
            "supported": true,
            "protocol": proto2 ? 2 : 1,
            "enabled": settings.enabled,
            "paused": settings.paused,
            "permission": perm,
            "account": account.map { ["id": $0.id, "name": $0.name] } ?? NSNull(),
            "phase": settings.paused ? "idle" : phase,
            "blockedBy": blockedBy ?? NSNull(),
            "counts": ["total": total, "done": c["done"] ?? 0, "skipped": c["skipped"] ?? 0,
                       "queued": (c["new"] ?? 0) + (c["hashed"] ?? 0), "uploading": c["queued"] ?? 0, "failed": c["failed"] ?? 0],
            "current": progress.map { ["taskId": $0.key, "localId": $0.value.localId, "name": $0.value.name, "sent": $0.value.sent, "size": $0.value.size] },
            "bytesPerSec": Int(bps),
            "background": ["refreshSetting": BackgroundSync.setting, "lastRunAt": lastRun["at"] ?? NSNull(),
                           "lastRunKind": lastRun["kind"] ?? NSNull(), "lastRunUploaded": lastRun["uploaded"] ?? 0,
                           "processingSubmit": PhotoBackupScheduler.lastSubmit],
            "lastUploadAt": ledger.get(Self.lastUploadAtKey) ?? NSNull(),
            "lastUploadLocalDate": ledger.get(Self.lastUploadLocalDateKey) ?? NSNull(),
            "settings": ["include": settings.include, "exclude": settings.exclude, "wifiOnly": settings.wifiOnly,
                         "photosCellular": settings.photosCellular, "videosCellular": settings.videosCellular, "chargingOnly": settings.chargingOnly,
                         "delaySeconds": settings.delaySeconds,
                         "albumSync": ["enabled": settings.albumSync.enabled, "include": settings.albumSync.include]],
            "albumSync": albumSyncLastRun,
            "extension": BackupExtensionControl.statusInfo(),
            "lastError": lastError.map { ["code": $0.code, "at": ISO8601DateFormatter().string(from: $0.at)] } ?? NSNull(),
        ]
    }

    private func itemJSON(_ it: BackupLedger.Item) -> [String: Any] {
        let st: String
        switch it.state { case "queued": st = "uploading"; case "new", "hashed": st = "queued"; default: st = it.state }
        return ["localId": it.localId, "resource": it.resource, "name": it.name, "kind": it.kind, "size": it.size, "state": st,
                "error": (it.lastError == "checked" ? nil : it.lastError) ?? NSNull(), "assetId": it.assetId ?? NSNull(),
                "createdAt": ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: it.created))]
    }

    private func readyPhotoItem(_ focus: PhotoFocus? = nil) -> BackupLedger.Item? {
        let cutoff = settings.delaySeconds > 0 ? Date().timeIntervalSince1970 - Double(settings.delaySeconds) : nil
        var clause = "state IN ('new','hashed','queued')"
        var args: [Any?] = []
        if let focus {
            clause += " AND local_id=? AND resource=? AND modified=?"
            args = [focus.localId, focus.resource, focus.modified]
        }
        if let cutoff {
            clause += " AND (state='queued' OR prio>0 OR created<=?)"
            args.append(cutoff)
        }
        return ledger.items(where: clause, args, order: "(state='queued') DESC, prio DESC, created DESC, local_id, resource", limit: 1).first
    }

    private func setPhotoFocus(_ focus: PhotoFocus?) {
        guard focus != photoFocus else { return }
        photoFocus = focus
        ledger.set("photoActivityFocus", focus.flatMap { try? JSONEncoder().encode($0) }.flatMap { String(data: $0, encoding: .utf8) })
    }

    private var isDisconnected: Bool { photoPath?.status == .unsatisfied }

    /// T-113：报「照片备份」那一行给 JobActivityHub（和下载、发布共用一个活动）。在 q 上调用。
    /// 还在清点（这一轮扫描、算哈希没结束）时不报数；等待中写原因和自动继续的条件；
    /// 断网要重试、没登录、空间不够、有项没传上是需处理；本轮传完写结果，不另发通知。
    private func refreshPhotoActivity() {
        func clear() { setPhotoFocus(nil); activityBase = nil; lastPhotoPhase = nil; JobActivityHub.post(.backup, nil) }
        guard settings.enabled, !settings.paused, Self.photoAccessGranted else { return clear() }
        // A path callback at cold launch is not a new engine outcome. Preserve
        // the last actionable wait until the scheduler (or its retry) runs.
        if !hasRun, let focus = photoFocus, readyPhotoItem(focus) != nil { return }
        let reason = running ? nil : blockedBy
        var item: BackupLedger.Item?
        if reason == "network_unavailable", let waiting = networkWaitItem {
            item = ledger.items(where: "local_id=? AND resource=? AND modified=? AND state IN ('new','hashed','queued')",
                                [waiting.localId, waiting.resource, waiting.modified], limit: 1).first
            if item == nil { return clear() }
        } else {
            item = photoFocus.flatMap({ readyPhotoItem($0) }) ?? readyPhotoItem()
        }
        var focus: PhotoFocus?
        if let item {
            let scope = ledger.get("photoActivityNamespace") ?? {
                let value = UUID().uuidString; ledger.set("photoActivityNamespace", value); return value
            }()
            let identity = "\(scope):\(item.key):\(item.modified.bitPattern)"
            let id = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
            focus = PhotoFocus(id: id, localId: item.localId, resource: item.resource, modified: item.modified, waiting: false)
        }
        let doneNow = ledger.count("state='done'")
        var input = JobRules.BackupInput()
        input.running = running
        input.blockedBy = blockedBy
        input.disconnected = isDisconnected
        input.counted = countedRound
        input.uploading = ledger.count("state='queued'") > 0
        input.left = pendingCount()
        input.failed = ledger.count("state='failed'")
        input.roundDone = max(0, doneNow - (activityBase ?? doneNow))
        input.retryId = focus?.id
        input.at = Date().timeIntervalSince1970
        guard var row = JobRules.backup(input) else { return clear() }
        // 上一件做完（或需处理）后又开始新的一轮：从这里重新数「本轮」。
        if activityBase == nil || (row.phase == .run && (lastPhotoPhase == .done || lastPhotoPhase == .need)) {
            activityBase = doneNow
            input.roundDone = 0
            row = JobRules.backup(input) ?? row
        }
        lastPhotoPhase = row.phase
        if var f = focus {
            f.waiting = row.action == .retry
            setPhotoFocus(f)
        } else {
            setPhotoFocus(nil)
        }
        JobActivityHub.post(.backup, row)
    }

    /// A button is a wake, never a policy override or a replay of an upload.
    /// Resolve its opaque id again on the serial queue, including after relaunch.
    func retryPhotoActivity(id: String) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            q.async {
                defer { continuation.resume() }
                guard self.settings.enabled, !self.settings.paused, Self.photoAccessGranted,
                      let focus = self.photoFocus, focus.waiting, focus.id == id,
                      let item = self.readyPhotoItem(focus), !self.isDisconnected else { return }
                self.runLocked(budget: 20, kind: "activity-retry", target: item, done: nil)
            }
        }
    }

    private func emitStatus(force: Bool) {
        let now = Date()
        if force || now.timeIntervalSince(lastStatusEmit) >= 1 {
            lastStatusEmit = now; statusEmitPending = false
            refreshPhotoActivity()
            emit("backup.status", statusLocked())
        } else if !statusEmitPending {
            statusEmitPending = true
            q.asyncAfter(deadline: .now() + 1) { if self.statusEmitPending { self.emitStatus(force: true) } }
        }
    }

    private func emit(_ type: String, _ payload: [String: Any]) {
        guard let cb = onEvent else { return }
        DispatchQueue.main.async { cb(type, payload) }
    }

    private func saveSettings() {
        if let d = try? JSONEncoder().encode(settings), let s = String(data: d, encoding: .utf8) { ledger.set("settings", s) }
    }

    private static func normalizedDelay(_ value: Int) -> Int {
        min(max(value, 0), 24 * 60 * 60)
    }

    private func invalidateAlbumCache() {
        albumCacheOrigin = ""
        serverAlbumsByName.removeAll()
    }

    private func note(_ code: String) { lastError = (code, Date()); log("error \(code)") }

    private static func onPower() -> Bool {
        var s = UIDevice.BatteryState.unknown
        let read = { UIDevice.current.isBatteryMonitoringEnabled = true; s = UIDevice.current.batteryState }
        if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
        return s == .charging || s == .full
    }

    // MARK: 诊断

    func log(_ s: String) {
        let line = ISO8601DateFormatter().string(from: Date()) + " " + s
        NSLog("[NWEB backup] %@", s)
        logLines.append(line)
        if logLines.count > 300 { logLines.removeFirst(logLines.count - 300) }
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let f = docs.appendingPathComponent("nweb-backup.log")
        if let h = try? FileHandle(forWritingTo: f) {
            _ = try? h.seekToEnd(); try? h.write(contentsOf: Data((line + "\n").utf8)); try? h.close()
            if ((try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) > 256 * 1024, let d = try? Data(contentsOf: f) { try? d.suffix(128 * 1024).write(to: f) }
        } else {
            try? Data((line + "\n").utf8).write(to: f)
        }
    }

    /// 写进 nweb-diag.json 的一节：队列、最近几轮、最近的错误（不含 Cookie / 令牌）。
    func diag(_ done: @escaping ([String: Any]) -> Void) {
        q.async {
            var d = self.statusLocked()
            d["lastRun"] = self.lastRun
            d["failedSample"] = self.ledger.items(where: "state='failed'", limit: 10).map { self.itemJSON($0) }
            d["queue"] = self.ledger.items(where: "state='queued'", limit: 10).map { self.itemJSON($0) }
            d["log"] = Array(self.logLines.suffix(40))
            d["ledger"] = self.ledger.url.path
            done(d)
        }
    }
}

// MARK: - 后台传输会话的回调（都在 q 上）

extension BackupEngine: URLSessionDataDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        if var p = progress[task.taskIdentifier] { p.sent = totalBytesSent; progress[task.taskIdentifier] = p }
        bytesWindow.append((Date(), bytesSent))
        emitStatus(force: false)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        complete(task: task, error: error)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let c = bgCompletion; bgCompletion = nil
        log("background session finished delivering events")
        if let c { DispatchQueue.main.async { c() } }
    }
}

// MARK: - 相册变化：App 在运行时有新照片就跑一轮（App 没在运行时系统不会因为拍照唤起我们）

extension BackupEngine: PHPhotoLibraryChangeObserver {
    func photoLibraryDidChange(_ changeInstance: PHChange) {
        q.asyncAfter(deadline: .now() + 3) {
            guard self.settings.enabled, !self.settings.paused else { return }
            self.runLocked(budget: 20, kind: "library-change", done: nil)
        }
    }
}

// MARK: - 照片智能（I7）：优先上传、撤队列、发动态的上传状态（PHOTO-AI.md §3.5）

extension BackupEngine {
    /// 把这几张排到最前面。level：2 = 发动态、1 = 甄选后保留。allowCellular = 只对这几张、这一次允许走流量。
    /// 不管备份有没有打开、选没选这个相册都会传（发动态要用）。已经在传、却还不许走流量的，撤下来按新设置重排。
    func prioritize(localIds: [String], level: Int, allowCellular: Bool, done: @escaping ([String: Any]) -> Void) {
        q.async { self.prioritizeLocked(localIds: localIds, level: level, allowCellular: allowCellular, done: done) }
    }

    private func prioritizeLocked(localIds: [String], level: Int, allowCellular: Bool, momentCookie: String? = nil, done: @escaping ([String: Any]) -> Void) {
        let ids = Array(Set(localIds)).prefix(500)
        var known = Set(self.ledger.rows("SELECT DISTINCT local_id FROM items WHERE local_id IN (\(ids.map { _ in "?" }.joined(separator: ",")))", Array(ids)).compactMap { $0["local_id"] as? String })
        let missing = ids.filter { !known.contains($0) }
        if !missing.isEmpty {
            PHAsset.fetchAssets(withLocalIdentifiers: Array(missing), options: nil).enumerateObjects { a, _, _ in
                if self.discover(a, manual: true) > 0 { known.insert(a.localIdentifier) }
            }
        }
        var requeueTasks = Set<Int>()
        for id in ids {
            if allowCellular {
                for it in self.ledger.items(where: "local_id=? AND state='queued' AND cellular=0", [id], limit: 4) { if let t = it.taskId { requeueTasks.insert(t) } }
            }
            self.ledger.exec("""
            UPDATE items SET prio=MAX(prio, ?),
              cellular=CASE WHEN ? THEN 1 WHEN kind='video' THEN ? ELSE ? END,
              attempts=CASE WHEN state='failed' AND last_error NOT IN ('unsupported_format','too_large') THEN 0 ELSE attempts END,
              state=CASE WHEN state='failed' AND last_error NOT IN ('unsupported_format','too_large') THEN (CASE WHEN sha1 IS NULL THEN 'new' ELSE 'hashed' END) ELSE state END
            WHERE local_id=?
            """, [level, allowCellular, !self.settings.wifiOnly && self.settings.videosCellular,
                  !self.settings.wifiOnly && self.settings.photosCellular, id])      // 没同意走流量：按「现在的」备份设置重算（旧行可能是关仅 Wi‑Fi 时记下的）
        }
        self.log("prioritize \(ids.count) (level \(level), cellular \(allowCellular)); requeue \(requeueTasks.count)")
        let go = {
            done(self.postStatus(localIds: Array(ids)))
            self.runLocked(budget: nil, kind: "priority", momentCookie: momentCookie, momentId: momentCookie == nil ? nil : ids.first, done: nil)
        }
        guard !requeueTasks.isEmpty else { return go() }
        self.session.getAllTasks { tasks in
            tasks.filter { requeueTasks.contains($0.taskIdentifier) }.forEach { $0.cancel() }     // 回调里按 cancelled 退回重排
            self.q.asyncAfter(deadline: .now() + 0.5) { go() }
        }
    }

    /// Resolves on receipt, without overriding cellular settings or asking for Photos access.
    func momentMedia(_ type: String, _ payload: [String: Any], origin: URL, confirm: @escaping (MomentMedia.Scope, @escaping (Bool) -> Void) -> Void, done: @escaping ([String: Any]) -> Void) {
        let deadline = Date().addingTimeInterval(90)
        func attempt(expected: String?, prioritized: Bool, confirmed: Bool = false) {
            guard MomentMedia.authorized else { return done(["error": "permission_required"]) }
            let storedOrigin = self.ledger.get("origin").flatMap(URL.init(string:))
            guard let saved = BackupAuth.origin(saved: self.ledger.get("origin")),
                  OfflineStore.originString(saved) == OfflineStore.originString(origin),
                  let cookie = self.cookieLocked(for: origin, liveOnly: true),
                  let scope = MomentMedia.scope(origin, cookie: cookie), self.account == nil || scope.account == self.account?.id,
                  expected == nil || expected == scope.key else { return done(["error": "account_unverified"]) }
            guard self.proto2 == scope.sync, (self.ledger.get("protocol") == "2") == scope.sync else {
                return done(["error": "backup_protocol_changed"])
            }
            let probe = type == "moment.mediaList" && payload["probe"] as? Bool == true
            guard probe || payload["scope"] as? String == scope.key else { return done(["error": "account_unverified"]) }
            let legacy = storedOrigin.map(OfflineStore.originString) == OfflineStore.originString(origin) && MomentMediaRules.needsConfirmation(enabled: self.settings.enabled, paused: self.settings.paused,
                account: self.account?.id, activeAccount: scope.account, recordedScope: self.ledger.get("momentBackupScope"))
            let extensionMatches = legacy ? MomentMedia.legacyExtension(scope, origin: origin, cookie: cookie) : nil
            if legacy && (extensionMatches == true || (extensionMatches == nil && confirmed)) {
                self.ledger.set("momentBackupScope", scope.key)
            }
            let automatic = MomentMediaRules.automatic(enabled: self.settings.enabled, paused: self.settings.paused,
                account: self.account?.id, activeAccount: scope.account, recordedScope: self.ledger.get("momentBackupScope"), activeScope: scope.key)
            guard automatic || MomentMedia.deviceReady(scope, origin: origin, cookie: cookie) else {
                guard legacy, extensionMatches == nil, type == "moment.mediaList" else { return done(["error": "backup_disabled"]) }
                if probe { return done(["scope": scope.key]) } // No PhotoKit identifiers or previews yet.
                return confirm(scope) { ok in
                    guard ok else { return done(["error": "backup_disabled"]) }
                    self.q.async { attempt(expected: scope.key, prioritized: false, confirmed: true) }
                }
            }
            func stillCurrent() -> Bool {
                guard MomentMedia.authorized, self.cookieLocked(for: origin, liveOnly: true) == cookie,
                      let fresh = MomentMedia.scope(origin, cookie: cookie), fresh.key == scope.key, fresh.sync == scope.sync else { return false }
                return automatic || MomentMedia.deviceReady(fresh, origin: origin, cookie: cookie)
            }
            if let expected = payload["scope"] as? String, expected != scope.key { return done(["error": "account_unverified"]) }
            if type == "moment.mediaList" {
                if payload["probe"] as? Bool == true { return done(["scope": scope.key]) }
                let (assets, next) = MomentMedia.page(offset: payload["offset"] as? Int ?? 0, limit: payload["limit"] as? Int ?? 24)
                let ids = MomentMedia.checked(assets.compactMap { MomentMedia.candidate($0, ledger: self.ledger, protocol2: scope.sync) }, origin: origin, cookie: cookie)
                // Detail verification is opportunistic on list; do not hold a page for N network requests.
                let until = Date().addingTimeInterval(1)
                let rows = assets.map { a in autoreleasepool {
                    let remote = Date() < until ? ids[a.localIdentifier].flatMap { MomentMedia.visible($0, for: a, origin: origin, cookie: cookie) ? $0 : nil } : nil
                    return MomentMedia.row(a, remoteId: remote)
                } }
                guard stillCurrent(), assets.allSatisfy({ a in MomentMedia.asset(a.localIdentifier).map { $0.modificationDate == a.modificationDate } == true }) else { return done(["error": "library_changed"]) }
                return done(["items": rows, "scope": scope.key, "nextOffset": next as Any? ?? NSNull()])
            }
            guard let id = payload["localId"] as? String, !id.isEmpty, id.utf8.count < 500,
                  let a = MomentMedia.asset(id), let role = MomentMedia.displayResource(a, protocol2: scope.sync) else { return done(["error": "missing_asset"]) }
            if let item = MomentMedia.candidate(a, ledger: self.ledger, protocol2: scope.sync) {
                guard let remote = MomentMedia.checked([item], origin: origin, cookie: cookie, requirePhoneReceipt: scope.sync)[id],
                      MomentMedia.visible(remote, for: a, origin: origin, cookie: cookie), stillCurrent(), let fresh = MomentMedia.asset(id),
                      fresh.modificationDate == a.modificationDate else { return done(["error": "asset_unverified"]) }
                return done(["localId": id, "remoteId": remote])
            }
            guard Date() < deadline else { return done(["error": "backup_pending"]) }
            func poll() { self.q.asyncAfter(deadline: .now() + 2) { attempt(expected: scope.key, prioritized: true) } }
            if !prioritized {
                guard stillCurrent(), let fresh = MomentMedia.asset(id), fresh.modificationDate == a.modificationDate else { return done(["error": "library_changed"]) }
                self.ledger.set("momentQueue:" + id, scope.key)
                guard self.ledger.get("momentQueue:" + id) == scope.key else { return done(["error": "backup_failed"]) }
                _ = self.discover(a, manual: true)
                self.prioritizeLocked(localIds: [id], level: 2, allowCellular: false, momentCookie: cookie) { _ in poll() }
            } else if self.ledger.items(where: "local_id=? AND resource=?", [id, role], limit: 1).first?.state == "failed" {
                done(["error": "backup_failed"])
            } else { poll() }
        }
        q.async { attempt(expected: nil, prioritized: false) }
    }

    /// 发动态的这几张传到哪了（直接读账本，不等引擎的队列）
    func postStatus(localIds: [String]) -> [String: Any] {
        let ids = Array(localIds.prefix(500))
        guard !ids.isEmpty else { return ["items": [], "remaining": 0] }
        let ph = ids.map { _ in "?" }.joined(separator: ",")
        var out: [[String: Any]] = []
        var remaining = 0
        for r in ledger.rows("SELECT local_id, resource, state, asset_id, prio, cellular, last_error, size FROM items WHERE local_id IN (\(ph)) AND resource IN ('photo','live-photo','video')", ids) {
            let st = r["state"] as? String ?? ""
            let s = st == "queued" ? "uploading" : (st == "new" || st == "hashed" ? "queued" : (st == "skipped" ? "done" : st))
            if s == "queued" || s == "uploading" { remaining += 1 }
            out.append(["localId": r["local_id"] ?? "", "state": s, "assetId": r["asset_id"] ?? NSNull(), "prio": r["prio"] ?? 0,
                        "cellular": (r["cellular"] as? Int64 ?? 0) != 0, "size": r["size"] ?? 0,
                        "error": (r["last_error"] as? String).flatMap { $0 == "checked" ? nil : $0 } ?? NSNull()])
        }
        let found = Set(out.compactMap { $0["localId"] as? String })
        for id in ids where !found.contains(id) { out.append(["localId": id, "state": "none"]) }
        return ["items": out, "remaining": remaining]
    }

    /// 甄选删掉的照片：从账本去掉，在传的撤下（直接写账本，在传的任务异步撤）。返回撤了几个资源。
    @discardableResult
    func forget(localIds: [String]) -> Int {
        guard !localIds.isEmpty else { return 0 }
        let ph = localIds.map { _ in "?" }.joined(separator: ",")
        let rows = ledger.rows("SELECT local_id, resource, state, task_id, temp_path FROM items WHERE local_id IN (\(ph))", localIds)
        let tasks = Set(rows.compactMap { ($0["task_id"] as? Int64).map(Int.init) })
        for row in rows {
            if let path = row["temp_path"] as? String {
                try? FileManager.default.removeItem(atPath: path)
                try? FileManager.default.removeItem(atPath: path + ".chunk")
            }
            if let id = row["local_id"] as? String, let resource = row["resource"] as? String {
                for prefix in ["upload:", "proxy:", "uploadOrigin:", "uploadBase:"] { ledger.set(prefix + id + "|" + resource, nil) }
            }
        }
        ledger.exec("DELETE FROM items WHERE local_id IN (\(ph))", localIds)
        let n = rows.filter { ["new", "hashed", "queued", "failed"].contains($0["state"] as? String ?? "") }.count
        if !tasks.isEmpty { q.async { self.session.getAllTasks { all in all.filter { tasks.contains($0.taskIdentifier) }.forEach { $0.cancel() } } } }
        log("forget \(localIds.count) culled photos, \(n) were pending")
        return n
    }

    /// 跟随手机相册：经「释放本地空间」删掉的照片。已备份的行留着（给「已备份」角标），没传完的撤掉（正常情况下没有：只有完整备份的才能释放）。
    @discardableResult
    func forgetReleased(localIds: [String]) -> Int {
        guard !localIds.isEmpty else { return 0 }
        let ph = localIds.map { _ in "?" }.joined(separator: ",")
        let n = ledger.count("local_id IN (\(ph)) AND state IN ('new','hashed','failed')", localIds)
        ledger.exec("DELETE FROM items WHERE local_id IN (\(ph)) AND state IN ('new','hashed','failed')", localIds)
        log("released \(localIds.count) photos from this phone (\(n) leftover pending rows dropped)")
        return n
    }

    /// 已经传上去的那些的服务器条目 id（甄选删本机后，网页再让后端把它们进回收站）
    func assetIds(localIds: [String]) -> [[String: Any]] {
        guard !localIds.isEmpty else { return [] }
        let ph = localIds.map { _ in "?" }.joined(separator: ",")
        return ledger.rows("SELECT DISTINCT local_id, asset_id FROM items WHERE local_id IN (\(ph)) AND asset_id IS NOT NULL AND state IN ('done','skipped')", localIds)
            .map { ["localId": $0["local_id"] ?? "", "assetId": $0["asset_id"] ?? ""] }
    }
}
