import AVFoundation
import CryptoKit
import Foundation
import Network
import UIKit

/// 视频离线仓库（I5）：手动缓存（一部电影 / 一季 / 整部剧）＋智能缓存（按推荐片单自动存，默认关）。
/// 设计、桥接口、iOS 的限制、测试方法见 `kit-staging/ios/VIDEO-OFFLINE.md`。
///
/// 和套图离线（`OfflineStore`）共用的：登录态（`BackupAuth`：Cookie 库＋钥匙串兜底，同一个钥匙串条目）、
/// 通道地址规则（`ShellConfig.isAppOrigin`）、后台刷新任务（`BackgroundSync` 里多跑一段）、长时间运行的动作、诊断、桥的形状。
/// 自己的：两个后台下载会话（手动＝不择机；智能＝择机，系统挑插电＋Wi‑Fi 的时候下），`Application Support/OfflineVideos/`
/// （手动的，不进备份）与 `Library/Caches/OfflineVideos/`（只被智能缓存要的，系统空间紧张时可以清掉）。
///
/// 一条「条目」（Item）＝一个要下的视频文件（电影 / 一集 / 家庭视频）。「任务」（Job）＝用户点的那一下：
/// 这一部、这一季、整部剧；一个条目可以被几个任务和智能缓存同时引用，都不要它了才删文件。
final class VideoStore: NSObject, URLSessionDownloadDelegate {
    static let shared = VideoStore()

    // MARK: 存盘的状态

    struct Item: Codable {
        var id: String
        var kind = "movie"              // movie / episode / video
        var title = ""
        var seriesId: String?
        var seriesName: String?
        var season: Int?
        var episode: Int?
        var durationSec: Double?
        var thumb: String?              // 接口给的图片地址（相对通道）
        var expected: Int64 = 0         // 预计大小：推荐片单的 sizeBytes / 码率估算 / 下载时的 Content-Length
        var estimated = true
        var bytes: Int64 = 0            // 下完后的实际大小
        var state = "queued"            // queued / resolving / preparing / downloading / verifying / done / failed / unsupported
        var why: String?
        var url: String?                // 下载地址（相对通道）；nil = 还没问过
        var ext = "mp4"
        var tries = 0
        var retryAt: Double?
        var manual = false              // 有手动任务引用（派生，pump 时重算）
        var smart = false               // 智能缓存要它（派生）
        var addedAt: Double = 0
        var doneAt: Double?
        var lastPlayedAt: Double?
        var positionSec: Double?
        var watched = false
        var thumbDone = false
        var thumbTries = 0
        var sha256: String?             // 服务器给了摘要才校验
        var validator: String?          // ETag / Last-Modified（只记，便于诊断）
        var played = false              // 服务器说已看过
    }

    struct Job: Codable {
        var id: String                  // item:<id> / season:<剧 id>:<季 id> / series:<剧 id>
        var kind: String                // item / season / series
        var target: String              // 条目 id 或剧 id
        var seasonId: String?
        var seasonIndex: Int?
        var title = ""
        var paused = false
        var skipWatched = false
        var items: [String] = []
        var excluded: [String] = []     // 用户单独删掉的集：之后刷新剧集时不再加回来
        var createdAt: Double = 0
        var expandedAt: Double?
        var expandTries = 0
    }

    struct Report: Codable {            // 离线播放的进度，联网后补报
        var id: String
        var positionSec: Double
        var ended: Bool
        var at: Double
        var tries = 0
    }

    struct State: Codable {
        var gen = 1
        var origin: String?
        var uid: String?
        var items: [String: Item] = [:]
        var jobs: [String: Job] = [:]
        var jobOrder: [String] = []
        var cellular = false            // 手动缓存是否允许移动网络（智能缓存永远只用 Wi‑Fi）
        var manualMaxMB = 16384
        var smartOn = false
        var smartMB = 2048
        var smartList: [SmartPlanner.Entry] = []    // 上次拿到的推荐片单（调预算时不用联网就能重排）
        var smartOrder: [String] = []               // 现在智能缓存要的（按价值从高到低）
        var smartSkipped: [String: String] = [:]    // 片单里有、但没要的：原因
        var smartDismissed: [String: Double] = [:]  // 用户亲手删掉的智能条目：14 天内不再自动加
        var lastFillAt: Double?
        var lastFillResult: String?
        var lastListAt: Double?
        var lastExpandAt: Double?
        var outbox: [Report] = []
        var authFailed = false
        var sessionWakes = 0
        var bgRuns = 0
        var lastBgAt: Double?
        var lastBgKind: String?
        var lastBgResult: String?
    }

    // MARK: 常量（都可以改，见 VIDEO-OFFLINE.md §4）

    static let MB: Int64 = 1024 * 1024
    static let smartMinMB = 500
    static let smartMaxMB = 30 * 1024
    static let manualMinMB = 1024
    static let manualMaxMBLimit = 256 * 1024
    static let minFreeManual: Int64 = 1024 * MB         // 设备可用空间低于 1 GB：手动缓存暂停
    static let minFreeSmart: Int64 = 2048 * MB          // 低于 2 GB：智能缓存暂停（给别的 App 留余地）
    static let maxTries = 6
    static let manualInFlight = 6                       // 同时交给系统的文件数（系统再按每主机 2 个排）
    static let smartInFlight = 2
    static let fillEvery: TimeInterval = 3 * 3600       // 回到前台时，距上次取片单超过这么久才再取
    static let expandEvery: TimeInterval = 6 * 3600     // 「整部 / 这一季」多久检查一次新出的集
    static let keepWatchingDays: Double = 7             // 智能缓存里看到一半的：7 天内不删
    static let watchedRatio = 0.92                      // 看到这个比例算看完

    // MARK: 运行时

    let q = DispatchQueue(label: "nweb.video.offline")
    private(set) var state = State()
    private var loaded = false
    private var tasksLoaded = 0                         // 两个会话都接回在途任务后才开始排
    private var inflight: [String: URLSessionDownloadTask] = [:]
    private var received: [String: (Int64, Int64)] = [:]
    private var cancelling: [String: String] = [:]      // 我们自己撤掉的：原因（pause / move / cell / remove）
    private var resolving = Set<String>()
    private var fetchingThumb = Set<String>()
    private var expanding = Set<String>()
    private var flushing = false
    private var filling = false
    private var cookieCache: (value: String, at: Date)?
    private var bgEvents: [String: () -> Void] = [:]
    private var notifyPending = false
    private var saveScheduled = false
    private var idleWaiters: [() -> Void] = []
    private var fullWhy: String?
    private var logLines: [String] = []
    private var retryTimer = false
    private var lastProgressEmit = Date.distantPast

    private let monitor = NWPathMonitor()
    private(set) var pathOK = true
    private(set) var pathExpensive = false
    private(set) var pathConstrained = false

    /// 原生 → 网页（主线程回调）：外壳当 `video.offline.progress` 事件发给网页。
    var onChange: (([String: Any]) -> Void)?

    let root: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("OfflineVideos", isDirectory: true)
    let cacheRoot: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("OfflineVideos", isDirectory: true)
    private var manualDir: URL { root.appendingPathComponent("files", isDirectory: true) }
    private var smartDir: URL { cacheRoot.appendingPathComponent("files", isDirectory: true) }
    private var thumbDir: URL { root.appendingPathComponent("thumbs", isDirectory: true) }
    private var resumeDir: URL { root.appendingPathComponent("resume", isDirectory: true) }
    private var stateURL: URL { root.appendingPathComponent("state.json") }

    static var sessionBase: String { (Bundle.main.bundleIdentifier ?? "app") + ".offline.video" }

    /// 模拟器 Debug 构建里 `-NWEBVideoSmartEager 1`：智能缓存的会话也不择机（模拟器上验证用）。
    static var smartEager: Bool {
        #if DEBUG && targetEnvironment(simulator)
        return ShellConfig.launchArgument("NWEBVideoSmartEager") == "1"
        #else
        return false
        #endif
    }

    private lazy var manualSession: URLSession = makeSession(smart: false)
    private lazy var smartSession: URLSession = makeSession(smart: true)

    private func makeSession(smart: Bool) -> URLSession {
        let c = URLSessionConfiguration.background(withIdentifier: Self.sessionBase + (smart ? ".smart" : ""))
        c.sessionSendsLaunchEvents = true
        c.isDiscretionary = smart && !Self.smartEager        // 智能缓存：让系统挑插电、Wi‑Fi 的时候下
        c.httpMaximumConnectionsPerHost = smart ? 1 : 2
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.allowsExpensiveNetworkAccess = !smart
        c.allowsConstrainedNetworkAccess = !smart
        c.timeoutIntervalForRequest = 120
        c.timeoutIntervalForResource = 7 * 24 * 3600
        let oq = OperationQueue()
        oq.maxConcurrentOperationCount = 1
        oq.underlyingQueue = q
        return URLSession(configuration: c, delegate: self, delegateQueue: oq)
    }

    private lazy var api: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.timeoutIntervalForRequest = 20
        c.timeoutIntervalForResource = 45
        return URLSession(configuration: c)
    }()

    // MARK: 启动

    func start() {
        monitor.pathUpdateHandler = { [weak self] p in
            guard let self else { return }
            self.q.async {
                let was = (self.pathOK, self.pathExpensive, self.pathConstrained)
                self.pathOK = p.status == .satisfied
                self.pathExpensive = p.isExpensive
                self.pathConstrained = p.isConstrained
                if was != (self.pathOK, self.pathExpensive, self.pathConstrained) {
                    if self.pathOK { self.pump("network") } else { self.notify() }
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "nweb.video.offline.path"))
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.q.async { self?.foreground() }
        }
        q.async {
            self.load()
            self.log("start gen=\(self.state.gen) items=\(self.state.items.count) jobs=\(self.state.jobs.count) smart=\(self.state.smartOn ? "on" : "off")")
            for s in [self.manualSession, self.smartSession] {
                s.getAllTasks { tasks in
                    self.q.async {
                        for t in tasks {
                            guard let d = t as? URLSessionDownloadTask, let id = self.taskItem(t), t.state == .running || t.state == .suspended, self.state.items[id] != nil else {
                                t.cancel(); continue
                            }
                            self.inflight[id] = d
                            self.mutate(id) { $0.state = "downloading" }
                        }
                        self.tasksLoaded += 1
                        if self.tasksLoaded == 2 {
                            self.reconcileDisk()
                            self.log("reattached \(self.inflight.count) background downloads")
                            self.pump("launch")
                        }
                    }
                }
            }
        }
    }

    private func foreground() {
        load()
        for (k, var it) in state.items where it.state == "failed" && it.why != "gone" && !(it.why ?? "").hasPrefix("corrupt") {
            it.tries = 0; it.retryAt = nil; it.state = "queued"; state.items[k] = it
        }
        state.authFailed = false
        cookieCache = nil
        reconcileDisk()
        let now = Date().timeIntervalSince1970 * 1000
        if state.smartOn, (state.lastFillAt ?? 0) < now - Self.fillEvery * 1000 { smartRefresh("foreground") { _ in } }
        if (state.lastExpandAt ?? 0) < now - Self.expandEvery * 1000 { expandAll(force: false) }
        pump("foreground")
    }

    /// `application(_:handleEventsForBackgroundURLSession:completionHandler:)`
    func attachBackgroundEvents(identifier: String, completion: @escaping () -> Void) {
        q.async {
            self.load()
            self.state.sessionWakes += 1
            self.save()
            self.log("woken for background session events (\(identifier))")
            self.bgEvents[identifier] = completion
            _ = identifier.hasSuffix(".smart") ? self.smartSession : self.manualSession
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        q.async {
            let id = session.configuration.identifier ?? ""
            let done = self.bgEvents.removeValue(forKey: id)
            self.log("background session events drained (\(id))")
            self.pump("drained")
            self.save()
            DispatchQueue.main.async { done?() }
        }
    }

    // MARK: 对外（桥、动作、后台刷新）。都切到 q 上做；回调回主线程

    /// 手动缓存：`kind` = item / season / series。
    func enqueue(origin: URL?, payload: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            guard let kind = payload["kind"] as? String, ["item", "season", "series"].contains(kind),
                  let target = Self.str(payload["id"]), Self.safeID(target) else { return self.finish(completion, error: "bad_request") }
            if let err = self.adopt(origin: origin, uid: Self.str(payload["uid"])) { return self.finish(completion, error: err) }
            let seasonId = Self.str(payload["seasonId"])
            if kind == "season", seasonId == nil, payload["season"] == nil { return self.finish(completion, error: "bad_request") }
            let jid = kind == "item" ? "item:\(target)" : kind == "season" ? "season:\(target):\(seasonId ?? "#\(Self.int(payload["season"]) ?? 0)")" : "series:\(target)"
            if var j = self.state.jobs[jid] {
                j.paused = false
                self.state.jobs[jid] = j
                self.log("enqueue \(jid): already there; resumed")
            } else {
                var j = Job(id: jid, kind: kind, target: target)
                j.seasonId = seasonId
                j.seasonIndex = Self.int(payload["season"])
                j.title = Self.str(payload["title"]) ?? ""
                j.skipWatched = payload["skipWatched"] as? Bool ?? (kind == "series")
                j.createdAt = Self.nowMs()
                if kind == "item" {
                    j.items = [target]
                    var it = self.state.items[target] ?? Item(id: target)
                    if it.addedAt == 0 { it.addedAt = Self.nowMs() }
                    Self.applyMeta(&it, payload)
                    if it.state == "failed" || it.state == "unsupported" { it.state = "queued"; it.tries = 0; it.url = nil }
                    self.state.items[target] = it
                }
                self.state.jobs[jid] = j
                self.state.jobOrder.append(jid)
                self.log("enqueue \(jid)")
            }
            self.save()
            if kind != "item" { self.expand(jid) }
            self.pump("enqueue")
            self.finish(completion, extra: ["job": jid])
        }
    }

    func pause(jobs: [String]?, paused: Bool, completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            for k in jobs ?? self.state.jobOrder { self.state.jobs[k]?.paused = paused }
            self.save()
            self.pump(paused ? "pause" : "resume")
            self.finish(completion)
        }
    }

    /// 取消任务（下好的也一起删，除非别的任务或智能缓存还要它）。
    func cancel(jobs: [String], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            for k in jobs { self.state.jobs.removeValue(forKey: k) }
            let alive = Set(self.state.jobs.keys); self.state.jobOrder.removeAll { !alive.contains($0) }
            self.log("cancel jobs \(jobs)")
            self.save()
            self.pump("cancel")
            self.finish(completion)
        }
    }

    /// 删掉单独几个条目（一集、一部）：从所有任务里拿掉、记成「别再加回来」；是智能缓存的，14 天内不再自动缓存它。
    func delete(items ids: [String], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            for id in ids {
                for k in self.state.jobOrder {
                    guard var j = self.state.jobs[k], j.items.contains(id) else { continue }
                    j.items.removeAll { $0 == id }
                    if !j.excluded.contains(id) { j.excluded.append(id) }
                    if j.kind == "item" { self.state.jobs.removeValue(forKey: k) } else { self.state.jobs[k] = j }
                }
                if self.state.smartOrder.contains(id) || self.state.items[id]?.smart == true {
                    self.state.smartOrder.removeAll { $0 == id }
                    self.state.smartDismissed[id] = Self.nowMs()
                }
                self.removeItem(id, reason: "deleted by user")
            }
            let alive = Set(self.state.jobs.keys); self.state.jobOrder.removeAll { !alive.contains($0) }
            self.save()
            self.pump("delete")
            self.finish(completion)
        }
    }

    func settings(_ p: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            if let c = p["cellular"] as? Bool, c != self.state.cellular {
                self.state.cellular = c
                // 「允许移动网络」是建任务时定死的：手动的在途任务撤掉（留着续传数据）重排
                for (id, _) in self.inflight where self.state.items[id]?.manual == true { self.stopTask(id, reason: "cell") }
            }
            if let m = Self.int(p["manualMaxMB"]) { self.state.manualMaxMB = max(Self.manualMinMB, min(m, Self.manualMaxMBLimit)) }
            var replan = false
            if let s = p["smart"] as? [String: Any] {
                if let on = s["enabled"] as? Bool, on != self.state.smartOn {
                    self.state.smartOn = on
                    replan = true
                    self.log("smart cache \(on ? "on" : "off")")
                    if !on { self.state.smartOrder = []; self.state.smartSkipped = [:] }
                }
                if let mb = Self.int(s["budgetMB"]) {
                    let v = max(Self.smartMinMB, min(mb, Self.smartMaxMB))
                    if v != self.state.smartMB { self.state.smartMB = v; replan = true }
                }
            }
            if replan, self.state.smartOn {
                self.replanSmart("settings")            // 先按上次的片单重排（调小预算时立刻删，不等网络）
                self.smartRefresh("settings") { _ in }  // 再取一次最新片单
            }
            self.save()
            self.pump("settings")
            self.finish(completion)
        }
    }

    func clear(scope: String, completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            if scope == "all" {
                self.wipe(reason: "cleared by user (all)", keepSettings: true)
            } else {
                self.state.smartOrder = []
                self.state.smartList = []
                self.state.smartSkipped = [:]
                self.log("smart cache cleared by user")
            }
            self.save()
            self.pump("clear")
            self.finish(completion)
        }
    }

    func status(completion: @escaping ([String: Any]) -> Void) {
        q.async { self.load(); self.finish(completion) }
    }

    func list(completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            let jobs = self.state.jobOrder.compactMap { self.state.jobs[$0] }.map { j -> [String: Any] in
                let its = j.items.compactMap { self.state.items[$0] }
                return [
                    "id": j.id, "kind": j.kind, "target": j.target, "seasonId": j.seasonId ?? NSNull(), "season": j.seasonIndex ?? NSNull(),
                    "title": j.title, "paused": j.paused, "skipWatched": j.skipWatched,
                    "n": its.count, "d": its.filter { $0.state == "done" }.count,
                    "bytes": its.reduce(Int64(0)) { $0 + ($1.state == "done" ? $1.bytes : 0) },
                    "expected": its.reduce(Int64(0)) { $0 + self.sizeOf($1) },
                    "items": j.items, "expanded": j.kind == "item" || j.expandedAt != nil,
                ] as [String: Any]
            }
            let order = self.state.items.values.sorted { ($0.seriesName ?? $0.title, $0.season ?? 0, $0.episode ?? 0) < ($1.seriesName ?? $1.title, $1.season ?? 0, $1.episode ?? 0) }
            var s = self.statusLocked()
            s["jobs"] = jobs
            s["items"] = order.map { self.itemDict($0) }
            s["smartOrder"] = self.state.smartOrder
            DispatchQueue.main.async { completion(s) }
        }
    }

    /// 给网页的封面角标：每个 id 现在是什么状态。
    func lookup(ids: [String], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            var out: [String: Any] = [:]
            for id in ids.prefix(500) {
                guard let it = self.state.items[id] else { continue }
                out[id] = ["state": it.state, "progress": self.progressOf(it), "manual": it.manual, "smart": it.smart, "watched": it.watched]
            }
            DispatchQueue.main.async { completion(["items": out]) }
        }
    }

    /// 已经下好的本机文件；没有回 nil。
    func localFile(_ id: String, completion: @escaping (URL?, Item?) -> Void) {
        q.async {
            self.load()
            guard let it = self.state.items[id], it.state == "done", let f = self.fileURL(it), FileManager.default.fileExists(atPath: f.path) else {
                let it = self.state.items[id]
                return DispatchQueue.main.async { completion(nil, it) }
            }
            DispatchQueue.main.async { completion(f, it) }
        }
    }

    /// 读封面（`part` 现在只有 thumb）。
    func read(id: String, part: String, completion: @escaping (Data?, String) -> Void) {
        q.async {
            self.load()
            var data: Data?
            if part == "thumb", let n = Self.fileName(id) { data = try? Data(contentsOf: self.thumbDir.appendingPathComponent(n + ".img")) }
            let mime = data.map { OfflineStore.sniff($0) } ?? "application/octet-stream"
            DispatchQueue.main.async { completion(data, mime) }
        }
    }

    // MARK: 播放器回报（主线程）

    /// 外壳每个 `video.state` 都先给这里看一眼：是本机离线文件的，记进度、看完标记、离线时攒着联网后补报。回 true = 是离线播放。
    @discardableResult
    func observePlayer(_ p: [String: Any]) -> Bool {
        guard let u = p["url"] as? String, u.hasPrefix("file://"), u.contains("/OfflineVideos/"), let id = Self.str(p["id"]) else { return false }
        let st = p["state"] as? String ?? ""
        let pos = (p["position"] as? NSNumber)?.doubleValue ?? 0
        let dur = (p["duration"] as? NSNumber)?.doubleValue
        q.async {
            guard var it = self.state.items[id] else { return }
            if st == "ready" || st == "failed" { return }
            it.lastPlayedAt = Self.nowMs()
            let d = dur ?? it.durationSec ?? 0
            let ended = st == "ended" || (d > 0 && pos >= d * Self.watchedRatio)
            if pos > 0 || ended { it.positionSec = ended ? d : pos }
            if ended { it.watched = true }
            self.state.items[id] = it
            if st != "playing" || ended {
                self.state.outbox.removeAll { $0.id == id && !$0.ended }
                if !self.state.outbox.contains(where: { $0.id == id && $0.ended }) {
                    self.state.outbox.append(Report(id: id, positionSec: ended ? d : pos, ended: ended, at: Self.nowMs()))
                }
                self.save()
                self.flushOutbox()
            } else {
                self.saveSoon()
            }
        }
        return true
    }

    // MARK: 后台刷新 / 动作的钩子

    /// 系统后台唤起时（BackgroundSync）：检查「整部 / 这一季」有没有新集、智能缓存取片单、补报进度、排下载。
    /// `wait`：等这一轮下完再回调（处理型任务）。
    func backgroundRun(kind: String, wait: Bool, completion: @escaping (Bool) -> Void) {
        q.async {
            self.load()
            if kind != "manual" && kind != "intent" {
                self.state.bgRuns += 1
                self.state.lastBgAt = Self.nowMs()
                self.state.lastBgKind = kind
            }
            self.cookieCache = nil
            self.expandAll(force: kind != "refresh")    // 普通后台刷新只有几十秒：到期的才查；其余（插电、手动、动作）全查
            let go = {
                self.flushOutbox()
                self.pump("bg-" + kind)
                if wait { self.whenIdle { DispatchQueue.main.async { completion(true) } } } else { DispatchQueue.main.async { completion(true) } }
            }
            if self.state.smartOn, kind == "process" || (self.state.lastFillAt ?? 0) < Self.nowMs() - Self.fillEvery * 1000 {
                self.smartRefresh("bg-" + kind) { r in
                    self.state.lastBgResult = r
                    go()
                }
            } else {
                self.state.lastBgResult = "no fill"
                go()
            }
        }
    }

    /// 立刻向推荐接口要一次片单并重排（桥 `video.offline.smart.refresh`、调试菜单、动作）。
    func smartRefreshNow(completion: @escaping (String) -> Void) {
        q.async {
            self.load()
            self.smartRefresh("manual") { r in DispatchQueue.main.async { completion(r) } }
        }
    }

    /// 动作用的计数：（已下的字节, 共要下的字节, 在下的个数）
    func progressCounts(completion: @escaping (Int64, Int64, Int, String) -> Void) {
        q.async {
            self.load()
            var d: Int64 = 0, n: Int64 = 0
            for it in self.state.items.values where it.manual || it.smart {
                guard it.state != "unsupported" else { continue }
                let size = self.sizeOf(it)
                n += size
                if it.state == "done" { d += it.bytes } else if let r = self.received[it.id] { d += min(r.0, size) }
            }
            let st = self.statusLocked()["st"] as? String ?? "idle"
            let a = self.inflight.count + self.resolving.count
            DispatchQueue.main.async { completion(d, n, a, st) }
        }
    }

    // MARK: 计划 → 下载

    /// 记下通道和用户；换了通道 / 换了人，旧的整个删掉（同套图离线）。回错误码或 nil。
    private func adopt(origin: URL?, uid: String?) -> String? {
        let o = origin ?? state.origin.flatMap(URL.init(string:)) ?? BackupAuth.origin(saved: nil)
        guard let o, ShellConfig.isAppOrigin(scheme: o.scheme ?? "", host: o.host ?? "", port: o.port) else { return "no_origin" }
        let os = OfflineStore.originString(o)
        if ShellConfig.devOrigin == nil, Channel.proto.isAvailable, os == OfflineStore.originString(Channel.proto.origin) { return "demo_channel" }
        if let old = state.origin, old != os {
            wipe(reason: "another channel", keepSettings: true)
        }
        if let uid, !uid.isEmpty, uid != "-", let old = state.uid, old != uid {
            wipe(reason: "another user", keepSettings: true)
        }
        state.origin = os
        if let uid, !uid.isEmpty, uid != "-" { state.uid = uid }
        state.authFailed = false
        cookieCache = nil
        return nil
    }

    private func originURL() -> URL? { state.origin.flatMap(URL.init(string:)) }

    func pump(_ why: String) {
        guard loaded, tasksLoaded == 2 else { return }
        recomputeOwners()
        // 没人要的：删
        for (id, it) in state.items where !it.manual && !it.smart { removeItem(id, reason: "no longer wanted (\(why))") }
        guard let origin = originURL() else { save(); return notify() }
        if !state.outbox.isEmpty { flushOutbox() }
        guard !state.authFailed else { save(); return notify() }

        let free = freeBytes()
        fullWhy = free < Self.minFreeManual ? "device" : nil

        // 手动缓存的上限：按任务顺序往下数，超出的不排（不删已经下好的）
        let cap = Int64(state.manualMaxMB) * Self.MB
        var used: Int64 = 0
        var manualOK = Set<String>()
        var seen = Set<String>()
        var active = Set<String>()                      // 至少有一个没暂停的任务引用它
        for j in state.jobs.values where !j.paused { active.formUnion(j.items) }
        for k in state.jobOrder {
            guard let j = state.jobs[k] else { continue }
            for id in j.items where !seen.contains(id) {
                seen.insert(id)
                guard let it = state.items[id] else { continue }
                let size = sizeOf(it)
                if it.state == "done" || used + size <= cap {
                    used += size
                    if active.contains(id) || it.state == "done" { manualOK.insert(id) }
                    if it.why == "limit" { mutate(id) { $0.why = nil } }
                } else {
                    if fullWhy == nil { fullWhy = "limit" }
                    if inflight[id] == nil { mutate(id) { $0.why = "limit" } }
                }
            }
        }
        // 只被暂停的任务引用、而且智能缓存不要它的：撤下在途的（留续传数据）
        for (id, _) in inflight {
            guard let it = state.items[id] else { continue }
            if it.manual && !manualOK.contains(id) && !it.smart { stopTask(id, reason: "pause") }
        }
        // 智能缓存：实际大小比估计的大时，从价值最低的开始挪出预算
        enforceSmartBudget()

        // 排下载：手动的优先，再是智能缓存（按价值）
        var manualTodo: [String] = []
        var smartTodo: [String] = []
        let now = Self.nowMs()
        var seen2 = Set<String>()
        for k in state.jobOrder {
            for id in state.jobs[k]?.items ?? [] where manualOK.contains(id) && !seen2.contains(id) {
                seen2.insert(id)
                if let it = state.items[id], wantsWork(it, now) { manualTodo.append(id) }
            }
        }
        if free >= Self.minFreeSmart {
            for id in state.smartOrder where !seen2.contains(id) {
                if let it = state.items[id], !it.manual, wantsWork(it, now) { smartTodo.append(id) }
            }
        }
        if fullWhy == "device" { manualTodo = [] }

        // 下载地址还没问过的先问（一次最多 3 个）
        for id in (manualTodo + smartTodo) where state.items[id]?.url == nil && !resolving.contains(id) && resolving.count < 3 {
            resolve(id, origin)
        }
        // 封面（小文件，用普通请求）
        for it in state.items.values where !it.thumbDone && it.thumb != nil && it.thumbTries < 3 && !fetchingThumb.contains(it.id) && fetchingThumb.count < 2 {
            fetchThumb(it.id, origin)
        }
        let mInflight = inflight.keys.filter { state.items[$0]?.manual == true }.count
        let sInflight = inflight.count - mInflight
        let startM = manualTodo.filter { state.items[$0]?.url != nil && inflight[$0] == nil }.prefix(max(0, Self.manualInFlight - mInflight))
        let startS = smartTodo.filter { state.items[$0]?.url != nil && inflight[$0] == nil }.prefix(max(0, Self.smartInFlight - sInflight))
        if startM.isEmpty && startS.isEmpty {
            save(); notify(); checkIdle(); scheduleRetry(); return
        }
        withCookie(origin) { cookie in
            guard let cookie else {
                self.state.authFailed = true
                self.log("no sign-in cookie; stopping")
                self.save()
                return self.notify()
            }
            for id in Array(startM) + Array(startS) { self.startDownload(id, origin, cookie) }
            self.save()
            self.notify()
        }
    }

    private func wantsWork(_ it: Item, _ now: Double) -> Bool {
        guard ["queued", "resolving", "downloading", "preparing", "failed"].contains(it.state) else { return false }
        if it.state == "failed" && (it.tries >= Self.maxTries || it.why == "gone") { return false }
        if let r = it.retryAt, r > now { return false }
        return true
    }

    private func recomputeOwners() {
        var manual = Set<String>()
        for j in state.jobs.values { manual.formUnion(j.items) }
        let smart = state.smartOn ? Set(state.smartOrder) : []
        for (id, var it) in state.items {
            let m = manual.contains(id), s = smart.contains(id)
            if m != it.manual || s != it.smart {
                let wasManualFile = it.manual
                it.manual = m
                it.smart = s
                state.items[id] = it
                // 存放位置跟着「谁要它」走：手动 → Application Support；只剩智能缓存 → Caches
                if (m || s), wasManualFile != m { relocate(id, toManual: m) }
                // 在途的会话也要跟着换（手动＝不择机，智能＝择机）
                if inflight[id] != nil, (m || s), wasManualFile != m { stopTask(id, reason: "move") }
            }
        }
    }

    private func relocate(_ id: String, toManual: Bool) {
        guard let it = state.items[id], it.state == "done", let n = Self.fileName(id) else { return }
        let name = n + "." + it.ext
        let from = (toManual ? smartDir : manualDir).appendingPathComponent(name)
        let to = (toManual ? manualDir : smartDir).appendingPathComponent(name)
        let fm = FileManager.default
        guard fm.fileExists(atPath: from.path) else { return }
        try? fm.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.removeItem(at: to)
        do { try fm.moveItem(at: from, to: to); log("moved \(id) to \(toManual ? "manual" : "smart") storage") } catch { log("move \(id) failed: \(error.localizedDescription)") }
    }

    private func resolve(_ id: String, _ origin: URL) {
        resolving.insert(id)
        mutate(id) { if $0.state == "queued" || $0.state == "failed" { $0.state = "resolving" } }
        withCookie(origin) { cookie in
            guard let cookie else {
                self.resolving.remove(id)
                self.state.authFailed = true
                return self.notify()
            }
            self.getJSON(origin, "/api/videos/item/\(Self.pathID(id))", cookie) { code, obj in
                guard var it = self.state.items[id] else { self.resolving.remove(id); return }
                let o = obj as? [String: Any]
                if code == 200, let o {
                    Self.applyMeta(&it, o)
                    let media = o["media"] as? [String: Any] ?? [:]
                    if let bitrate = (media["bitrate"] as? NSNumber)?.doubleValue, let d = it.durationSec, it.expected == 0 {
                        it.expected = Int64(bitrate * d / 8)
                        it.estimated = true
                    }
                    if let off = o["offline"] as? [String: Any], let ticket = off["url"] as? String {
                        // 后端有「离线版本」接口（VIDEO-OFFLINE.md §6）：问它要文件地址；没准备好就过一会儿再问
                        self.state.items[id] = it
                        return self.resolveTicket(id, origin, cookie, ticket)
                    }
                    let pb = o["playback"] as? [String: Any] ?? [:]
                    if Self.nativePlayable(media), let direct = pb["direct"] as? String {
                        it.url = direct
                        it.ext = Self.ext(media["container"] as? String)
                        it.state = "queued"
                        it.why = nil
                    } else {
                        it.state = "unsupported"
                        it.why = "format"
                        self.log("item \(id): \(media["container"] ?? "?")/\(media["videoCodec"] ?? "?") cannot be saved as is; needs the server's offline version")
                    }
                } else if code == 401 {
                    self.state.authFailed = true
                    it.state = "queued"
                } else if code == 404 || code == 403 {
                    it.state = "failed"; it.why = "gone"
                } else {
                    self.backoff(&it, why: code == 0 ? "network" : "http_\(code)")
                }
                self.state.items[id] = it
                self.resolving.remove(id)
                self.save()
                self.pump("resolved")
            }
        }
    }

    /// `GET <ticket>?quality=orig` → 200 {state:"ready", url, bytes, sha256?, container} / 202 {state:"preparing", progress, retryAfterSec}
    private func resolveTicket(_ id: String, _ origin: URL, _ cookie: String, _ ticket: String) {
        let path = ticket + (ticket.contains("?") ? "&" : "?") + "quality=orig"
        getJSON(origin, path, cookie) { code, obj in
            guard var it = self.state.items[id] else { self.resolving.remove(id); return }
            let o = obj as? [String: Any] ?? [:]
            if code == 200, let u = o["url"] as? String {
                it.url = u
                it.ext = Self.ext(o["container"] as? String)
                if let b = (o["bytes"] as? NSNumber)?.int64Value, b > 0 { it.expected = b; it.estimated = false }
                it.sha256 = o["sha256"] as? String
                it.state = "queued"; it.why = nil
            } else if code == 202 {
                it.state = "preparing"
                it.why = (o["progress"] as? NSNumber).map { "server \(Int($0.doubleValue * 100))%" } ?? "server"
                let after = max(10, min((o["retryAfterSec"] as? NSNumber)?.doubleValue ?? 30, 600))
                it.retryAt = Self.nowMs() + after * 1000
            } else if code == 401 {
                self.state.authFailed = true
            } else if code == 415 || code == 422 {
                it.state = "unsupported"; it.why = "format"
            } else {
                self.backoff(&it, why: code == 0 ? "network" : "http_\(code)")
            }
            self.state.items[id] = it
            self.resolving.remove(id)
            self.save()
            self.pump("ticket")
        }
    }

    private func startDownload(_ id: String, _ origin: URL, _ cookie: String) {
        guard inflight[id] == nil, let it = state.items[id], let u = it.url.flatMap({ OfflineStore.resolve($0, origin) }) else { return }
        let smartOnly = !it.manual
        let session = smartOnly ? smartSession : manualSession
        let t: URLSessionDownloadTask
        if let n = Self.fileName(id), let rd = try? Data(contentsOf: resumeDir.appendingPathComponent(n + ".data")), !rd.isEmpty {
            t = session.downloadTask(withResumeData: rd)
            try? FileManager.default.removeItem(at: resumeDir.appendingPathComponent(n + ".data"))
            log("resume \(id) from saved data (\(smartOnly ? "smart" : "manual"))")
        } else {
            var r = URLRequest(url: u)
            r.setValue(cookie, forHTTPHeaderField: "Cookie")
            r.setValue("video/*, application/octet-stream;q=0.9", forHTTPHeaderField: "Accept")
            r.httpShouldHandleCookies = false
            let cell = !smartOnly && state.cellular
            r.allowsExpensiveNetworkAccess = cell             // 关着 = 只在 Wi‑Fi 下
            r.allowsConstrainedNetworkAccess = cell           // 低数据模式同样
            t = session.downloadTask(with: r)
            log("download \(id) (\(smartOnly ? "smart" : "manual"))")
        }
        t.taskDescription = "\(state.gen)|\(id)"
        t.countOfBytesClientExpectsToSend = 800
        if it.expected > 0 { t.countOfBytesClientExpectsToReceive = it.expected }
        t.priority = smartOnly ? URLSessionTask.lowPriority : URLSessionTask.defaultPriority
        t.resume()
        inflight[id] = t
        mutate(id) { $0.state = "downloading"; $0.why = nil }
    }

    /// 撤下在途下载并留住续传数据（暂停、换会话、网络规则变了）。
    private func stopTask(_ id: String, reason: String) {
        guard let t = inflight[id] else { return }
        cancelling[id] = reason
        t.cancel { data in
            self.q.async {
                if let data, let n = Self.fileName(id) {
                    try? FileManager.default.createDirectory(at: self.resumeDir, withIntermediateDirectories: true)
                    try? data.write(to: self.resumeDir.appendingPathComponent(n + ".data"))
                }
            }
        }
    }

    private func backoff(_ it: inout Item, why: String) {
        it.tries += 1
        it.state = "failed"
        it.why = why
        let wait = min(30 * pow(2, Double(it.tries - 1)), 1800)
        it.retryAt = Self.nowMs() + wait * 1000
    }

    private func scheduleRetry() {
        guard !retryTimer else { return }
        let now = Self.nowMs()
        let next = state.items.values.compactMap { it -> Double? in
            guard it.manual || it.smart, let r = it.retryAt, r > now, it.tries < Self.maxTries, it.why != "gone" else { return nil }
            return r
        }.min()
        guard let next else { return }
        retryTimer = true
        q.asyncAfter(deadline: .now() + max(1, (next - now) / 1000)) {
            self.retryTimer = false
            self.pump("retry")
        }
    }

    // MARK: 剧集展开（这一季 / 整部）

    private func expandAll(force: Bool) {
        state.lastExpandAt = Self.nowMs()
        for k in state.jobOrder {
            guard let j = state.jobs[k], j.kind != "item" else { continue }
            if force || j.expandedAt == nil || (j.expandedAt ?? 0) < Self.nowMs() - Self.expandEvery * 1000 { expand(k) }
        }
    }

    private func expand(_ jid: String) {
        guard let j = state.jobs[jid], !expanding.contains(jid), let origin = originURL() else { return }
        expanding.insert(jid)
        withCookie(origin) { cookie in
            guard let cookie else { self.expanding.remove(jid); self.state.authFailed = true; return self.notify() }
            self.getJSON(origin, "/api/videos/series/\(Self.pathID(j.target))", cookie) { code, obj in
                self.expanding.remove(jid)
                guard var j = self.state.jobs[jid] else { return }
                guard code == 200, let o = obj as? [String: Any], let seasons = o["seasons"] as? [[String: Any]] else {
                    j.expandTries += 1
                    if code == 401 { self.state.authFailed = true }
                    self.state.jobs[jid] = j
                    self.log("expand \(jid) failed: \(code)")
                    return self.notify()
                }
                let series = o["series"] as? [String: Any] ?? [:]
                if j.title.isEmpty { j.title = Self.str(series["title"]) ?? "" }
                var picked: [[String: Any]] = []
                for s in seasons {
                    if j.kind == "season" {
                        let sid = Self.str(s["id"]), idx = Self.int(s["index"])
                        guard (j.seasonId != nil && sid == j.seasonId) || (j.seasonId == nil && idx == j.seasonIndex) else { continue }
                        if j.seasonIndex == nil { j.seasonIndex = idx }
                        if j.seasonId == nil { j.seasonId = sid }
                    }
                    picked += s["episodes"] as? [[String: Any]] ?? []
                }
                let first = j.expandedAt == nil
                var added = 0
                for ep in picked {
                    guard let eid = Self.str(ep["id"]), Self.safeID(eid), !j.excluded.contains(eid), !j.items.contains(eid) else { continue }
                    let played = ep["played"] as? Bool ?? false
                    if j.skipWatched && played { continue }
                    j.items.append(eid)
                    var it = self.state.items[eid] ?? Item(id: eid)
                    if it.addedAt == 0 { it.addedAt = Self.nowMs() }
                    Self.applyMeta(&it, ep)
                    if it.seriesName == nil { it.seriesName = Self.str(series["title"]) }
                    if it.seriesId == nil { it.seriesId = j.target }
                    self.state.items[eid] = it
                    added += 1
                }
                j.expandedAt = Self.nowMs()
                j.expandTries = 0
                self.state.jobs[jid] = j
                self.log("expand \(jid): \(picked.count) episodes, \(added) \(first ? "queued" : "new")")
                self.save()
                self.pump("expanded")
            }
        }
    }

    // MARK: 智能缓存

    private func smartRefresh(_ why: String, done: @escaping (String) -> Void) {
        guard state.smartOn else { return done("off") }
        guard !filling else { return done("busy") }
        guard let origin = originURL() else { return done("no_origin") }
        filling = true
        let finish: (String) -> Void = { r in
            self.filling = false
            self.state.lastFillAt = Self.nowMs()
            self.state.lastFillResult = r
            self.log("smart refresh (\(why)) → \(r)")
            self.save()
            self.pump("smart")
            done(r)
        }
        withCookie(origin) { cookie in
            guard let cookie else { self.state.authFailed = true; return finish("no_cookie") }
            let device = Self.isPad ? "tablet" : "phone"
            // 服务器按预算截断片单时不知道本机已经手动存了哪些（会把预算算在它们头上）：要两倍预算的量，本机自己再装箱
            let ask = min(65536, max(self.state.smartMB * 2, self.state.smartMB + 2048))
            self.getJSON(origin, "/api/videos/reco/offline?budgetMb=\(ask)&limit=60&device=\(device)", cookie) { code, obj in
                guard code == 200, let o = obj as? [String: Any], let entries = o["entries"] as? [[String: Any]] else {
                    if code == 401 { self.state.authFailed = true }
                    // 推荐关着 / 服务器没有这个接口：已经存好的先留着，不加新的
                    return finish(code == 0 ? "network" : "list_\(code)")
                }
                self.state.smartList = entries.enumerated().compactMap { SmartPlanner.Entry(json: $1, rank: $0) }
                self.state.lastListAt = Self.nowMs()
                self.replanSmart(why)
                finish("ok entries=\(entries.count) want=\(self.state.smartOrder.count)")
            }
        }
    }

    /// 用上次的片单按现在的预算重排：要哪些（smartOrder）、哪些不要了（pump 会删）。
    private func replanSmart(_ why: String) {
        guard state.smartOn else { state.smartOrder = []; return }
        let now = Self.nowMs()
        state.smartDismissed = state.smartDismissed.filter { $0.value > now - 14 * 86_400_000 }
        var have: [String: Int64] = [:]
        var watched = Set<String>(state.smartDismissed.keys)
        var keep: [String] = []
        for it in state.items.values {
            if it.state == "done" { have[it.id] = it.bytes }
            if it.watched || it.played { watched.insert(it.id) }
            // 智能缓存里看到一半、7 天内看过的：留着（排在最前）
            if it.smart, !it.manual, !it.watched, (it.positionSec ?? 0) > 0, (it.lastPlayedAt ?? 0) > now - Self.keepWatchingDays * 86_400_000 { keep.append(it.id) }
        }
        let manual = Set(state.items.values.filter { $0.manual }.map { $0.id })
        let plan = SmartPlanner.plan(entries: state.smartList, budget: Int64(state.smartMB) * Self.MB, have: have, manual: manual, watched: watched, keep: keep)
        let old = Set(state.smartOrder)
        state.smartOrder = plan.want
        state.smartSkipped = plan.skipped
        for e in state.smartList where plan.want.contains(e.id) {
            var it = state.items[e.id] ?? Item(id: e.id)
            if it.addedAt == 0 { it.addedAt = now }
            if it.title.isEmpty { it.title = e.title }
            it.kind = e.kind
            it.seriesId = it.seriesId ?? e.seriesId
            it.seriesName = it.seriesName ?? e.seriesName
            it.season = it.season ?? e.season
            it.episode = it.episode ?? e.episode
            it.durationSec = it.durationSec ?? e.durationSec
            if it.state != "done", e.sizeBytes > 0 { it.expected = e.sizeBytes; it.estimated = e.estimated }
            if it.thumb == nil { it.thumb = "/api/videos/item/\(Self.pathID(e.id))/image/Primary?w=480" }
            state.items[e.id] = it
        }
        let added = plan.want.filter { !old.contains($0) }.count, dropped = old.subtracting(plan.want).count
        log("smart plan (\(why)): want \(plan.want.count) (+\(added) −\(dropped)), \(plan.used / Self.MB) MB of \(state.smartMB) MB")
    }

    /// 下好的智能条目实际大小超过预算时，从价值最低的开始不要。
    private func enforceSmartBudget() {
        guard state.smartOn, !state.smartOrder.isEmpty else { return }
        let budget = Int64(state.smartMB) * Self.MB
        var used: Int64 = 0
        var keep: [String] = []
        for id in state.smartOrder {
            guard let it = state.items[id] else { continue }
            if it.manual { keep.append(id); continue }       // 手动的不算智能缓存的预算
            let s = sizeOf(it)
            if used + s <= budget { used += s; keep.append(id) } else { state.smartSkipped[id] = "budget"; log("smart over budget: dropping \(id)") }
        }
        if keep.count != state.smartOrder.count {
            state.smartOrder = keep
            recomputeOwners()
            for (id, it) in state.items where !it.manual && !it.smart { removeItem(id, reason: "smart budget") }
        }
    }

    // MARK: 离线进度补报

    private func flushOutbox() {
        guard !flushing, !state.outbox.isEmpty, pathOK, !state.authFailed, let origin = originURL() else { return }
        flushing = true
        withCookie(origin) { cookie in
            guard let cookie else { self.flushing = false; return }
            func next() {
                guard let r = self.state.outbox.first else { self.flushing = false; self.save(); return }
                let body: [String: Any] = ["positionSec": (r.positionSec * 10).rounded() / 10, "paused": true, "ended": r.ended, "playMethod": "native",
                                           "offline": true, "playedAt": r.at]
                self.postJSON(origin, "/api/videos/item/\(Self.pathID(r.id))/progress", cookie, body) { code in
                    if code == 200 || code == 204 || code == 400 || code == 404 {
                        self.state.outbox.removeAll { $0.id == r.id && $0.at == r.at }
                        self.log("progress report \(r.id) pos=\(Int(r.positionSec)) ended=\(r.ended) → \(code)")
                        next()
                    } else {
                        if code == 401 { self.state.authFailed = true }
                        if let i = self.state.outbox.firstIndex(where: { $0.id == r.id && $0.at == r.at }) {
                            self.state.outbox[i].tries += 1
                            if self.state.outbox[i].tries > 20 { self.state.outbox.remove(at: i) }
                        }
                        self.flushing = false
                        self.save()
                    }
                }
            }
            next()
        }
    }

    // MARK: URLSession 委托（都在 q 上）

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let id = taskItem(downloadTask) else { return }
        received[id] = (totalBytesWritten, totalBytesExpectedToWrite)
        if totalBytesExpectedToWrite > 0, state.items[id]?.expected != totalBytesExpectedToWrite {
            mutate(id) { $0.expected = totalBytesExpectedToWrite; $0.estimated = false }
        }
        if Date().timeIntervalSince(lastProgressEmit) > 0.5 { lastProgressEmit = Date(); notify() }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let id = taskItem(downloadTask), var it = state.items[id] else { return }
        let http = downloadTask.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        let mime = (http?.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        guard code == 200 || code == 206 else { it.why = "http_\(code)"; state.items[id] = it; return }
        guard !mime.hasPrefix("text/"), !mime.contains("json") else { it.why = "not_video"; state.items[id] = it; return }
        guard it.manual || it.smart, let dest = fileURL(it, mustExist: false) else { return }
        let fm = FileManager.default
        try? fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.removeItem(at: dest)
        do { try fm.moveItem(at: location, to: dest) } catch { it.why = "move_failed"; state.items[id] = it; return }
        if dest.path.hasPrefix(root.path) { Self.excludeFromBackup(dest) }
        let size = Int64((try? dest.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        // 完整性 ①：大小。服务器说了总长（Content-Length / Content-Range 的总长）就必须对上
        let total = Self.totalLength(http) ?? (received[id]?.1 ?? -1)
        if total > 0, size != total {
            log("download \(id): size \(size) != expected \(total); discarding")
            try? fm.removeItem(at: dest)
            it.why = "size_mismatch"
            state.items[id] = it
            return
        }
        it.bytes = size
        it.expected = size
        it.estimated = false
        it.validator = http?.value(forHTTPHeaderField: "ETag") ?? http?.value(forHTTPHeaderField: "Last-Modified")
        it.state = "verifying"
        it.why = nil
        state.items[id] = it
        saveSoon()
        verify(id, dest)
    }

    /// 完整性 ②：服务器给了 sha256 就算一遍；③：系统播放器能打开，片长和接口说的对得上（差 3% 或 5 秒以内）。
    private func verify(_ id: String, _ file: URL) {
        let expectSha = state.items[id]?.sha256
        let expectDur = state.items[id]?.durationSec
        Task.detached(priority: .utility) {
            var ok = true, why = ""
            if let s = expectSha, !s.isEmpty {
                let got = Self.sha256(file)
                if got?.lowercased() != s.lowercased() { ok = false; why = "sha256" }
            }
            if ok {
                let asset = AVURLAsset(url: file)
                let playable = (try? await asset.load(.isPlayable)) ?? false
                let d = (try? await asset.load(.duration))?.seconds ?? .nan
                if !playable { ok = false; why = "not_playable" }
                else if let e = expectDur, e > 0, d.isFinite, abs(d - e) > max(5, e * 0.03) { ok = false; why = "duration \(Int(d))s vs \(Int(e))s" }
            }
            self.q.async {
                guard var it = self.state.items[id] else { return }
                if ok {
                    it.state = "done"
                    it.doneAt = Self.nowMs()
                    it.tries = 0
                    it.retryAt = nil
                    self.log("done \(id) \(it.bytes / Self.MB) MB")
                } else {
                    try? FileManager.default.removeItem(at: file)
                    it.bytes = 0
                    self.backoff(&it, why: "corrupt: " + why)
                    if it.tries >= 2 { it.tries = Self.maxTries }      // 视频大：坏两次就不再自动重下（用户再点一次下载才重来）
                    self.log("verify \(id) failed: \(why)")
                }
                self.state.items[id] = it
                self.save()
                self.pump("verified")
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let id = taskItem(task) else { return }
        if inflight[id] === task { inflight.removeValue(forKey: id) }
        received.removeValue(forKey: id)
        let reason = cancelling.removeValue(forKey: id)
        let code = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        guard var it = state.items[id] else { return }
        if let e = error as NSError? {
            if let rd = e.userInfo[NSURLSessionDownloadTaskResumeData] as? Data, let n = Self.fileName(id) {
                try? FileManager.default.createDirectory(at: resumeDir, withIntermediateDirectories: true)
                try? rd.write(to: resumeDir.appendingPathComponent(n + ".data"))
            }
            if e.code == NSURLErrorCancelled {
                if reason == "remove" { return }
                // 我们自己撤的（暂停 / 换会话 / 网络规则）或系统撤的（用户上划关掉 App）：留着续传数据，回到排队
                it.state = reason == "pause" ? "queued" : "queued"
                it.why = reason == "pause" ? "paused" : nil
                if reason == nil { log("download \(id) cancelled by the system; will resume") }
            } else {
                backoff(&it, why: "\(e.domain) \(e.code)")
                log("download \(id) failed: \(e.domain) \(e.code)")
            }
        } else if it.state == "downloading" {
            // 正常结束但没收进来（状态码 / 类型不对，见 didFinishDownloadingTo）
            if code == 401 || code == 403 {
                state.authFailed = true
                it.state = "queued"
                log("download \(id): \(code) — sign-in needed")
            } else if code == 404 || code == 410 {
                it.state = "failed"; it.why = "gone"
            } else if code == 416 {
                it.url = nil; it.state = "queued"
            } else {
                backoff(&it, why: it.why ?? "http_\(code)")
            }
            if let n = Self.fileName(id) { try? FileManager.default.removeItem(at: resumeDir.appendingPathComponent(n + ".data")) }
            log("download \(id) not accepted: http \(code) \(it.why ?? "")")
        }
        state.items[id] = it
        save()
        pump("task done")
    }

    // MARK: 状态

    func statusLocked() -> [String: Any] {
        let items = Array(state.items.values)
        let manual = items.filter { $0.manual }
        let smartOnly = items.filter { $0.smart && !$0.manual }
        let pending = items.filter { ($0.manual || $0.smart) && $0.state != "done" && $0.state != "unsupported" && !($0.state == "failed" && ($0.tries >= Self.maxTries || $0.why == "gone")) }
        let pausedOnly = pending.allSatisfy { it in !it.smart && state.jobs.values.filter { $0.items.contains(it.id) }.allSatisfy { $0.paused } }
        var st = "idle", why = ""
        if state.origin == nil && items.isEmpty { st = state.smartOn ? "idle" : "off" }
        else if state.authFailed { st = "auth" }
        else if pending.isEmpty { st = items.isEmpty ? "idle" : "done" }
        else if pausedOnly { st = "paused"; why = "user" }
        else if fullWhy == "device" { st = "full"; why = "device" }
        else if !pathOK { st = "offline" }
        else if pathExpensive && !state.cellular { st = "paused"; why = "cell" }
        else if pathConstrained && !state.cellular { st = "paused"; why = "save" }
        else if !inflight.isEmpty || !resolving.isEmpty { st = "run" }
        else if fullWhy == "limit" { st = "full"; why = "limit" }
        else if pending.contains(where: { $0.state == "preparing" }) { st = "run"; why = "server" }
        let active = inflight.keys.sorted().map { id -> [String: Any] in
            let r = received[id] ?? (0, state.items[id]?.expected ?? 0)
            return ["id": id, "title": state.items[id]?.title ?? "", "received": r.0, "total": r.1 > 0 ? r.1 : (state.items[id]?.expected ?? 0), "smart": state.items[id]?.manual == false]
        }
        return [
            "uid": state.uid ?? NSNull(),
            "st": st, "why": why,
            "manual": [
                "jobs": state.jobOrder.count, "items": manual.count, "done": manual.filter { $0.state == "done" }.count,
                "bytes": manual.reduce(Int64(0)) { $0 + ($1.state == "done" ? $1.bytes : 0) },
                "expected": manual.reduce(Int64(0)) { $0 + sizeOf($1) },
                "max": Int64(state.manualMaxMB) * Self.MB, "cellular": state.cellular,
            ] as [String: Any],
            "smart": [
                "on": state.smartOn, "budget": Int64(state.smartMB) * Self.MB,
                "min": Int64(Self.smartMinMB) * Self.MB, "max": Int64(Self.smartMaxMB) * Self.MB,
                "items": smartOnly.count, "done": smartOnly.filter { $0.state == "done" }.count,
                "bytes": smartOnly.reduce(Int64(0)) { $0 + ($1.state == "done" ? $1.bytes : 0) },
                "planned": smartOnly.reduce(Int64(0)) { $0 + sizeOf($1) },
                "lastFill": state.lastFillAt ?? NSNull(), "lastResult": state.lastFillResult ?? NSNull(),
            ] as [String: Any],
            "active": active,
            "free": freeBytes(),
            "outbox": state.outbox.count,
            "bg": BackgroundSync.setting,
        ]
    }

    private func itemDict(_ it: Item) -> [String: Any] {
        let jobs = state.jobOrder.filter { state.jobs[$0]?.items.contains(it.id) == true }
        return [
            "id": it.id, "kind": it.kind, "title": it.title, "seriesId": it.seriesId ?? NSNull(), "seriesName": it.seriesName ?? NSNull(),
            "season": it.season ?? NSNull(), "episode": it.episode ?? NSNull(), "durationSec": it.durationSec ?? NSNull(),
            "state": it.state, "why": it.why ?? NSNull(), "bytes": it.bytes, "expected": sizeOf(it), "estimated": it.estimated,
            "received": received[it.id]?.0 ?? 0, "progress": progressOf(it),
            "manual": it.manual, "smart": it.smart, "jobs": jobs,
            "positionSec": it.positionSec ?? NSNull(), "watched": it.watched, "lastPlayedAt": it.lastPlayedAt ?? NSNull(),
            "addedAt": it.addedAt, "doneAt": it.doneAt ?? NSNull(),
            "thumb": it.thumbDone ? "nweb-offline://videos/\(it.id)/thumb" : NSNull(),
        ]
    }

    private func progressOf(_ it: Item) -> Double {
        if it.state == "done" { return 1 }
        let size = sizeOf(it)
        guard size > 0, let r = received[it.id] else { return 0 }
        return min(1, (Double(r.0) / Double(r.1 > 0 ? r.1 : size) * 1000).rounded() / 1000)
    }

    /// 算预算用的大小：下好的用实际大小；估计的多算 10%；什么都不知道按 1.5 GB。
    private func sizeOf(_ it: Item) -> Int64 {
        if it.state == "done" { return it.bytes }
        if it.expected > 0 { return it.estimated ? it.expected + it.expected / 10 : it.expected }
        if let d = it.durationSec, d > 0 { return Int64(d * 5_000_000 / 8) }
        return 1536 * Self.MB
    }

    private func finish(_ completion: @escaping ([String: Any]) -> Void, error: String? = nil, extra: [String: Any] = [:]) {
        var s = statusLocked()
        if let error { s["error"] = error }
        extra.forEach { s[$0.key] = $0.value }
        DispatchQueue.main.async { completion(s) }
    }

    private func notify() {
        guard !notifyPending else { return }
        notifyPending = true
        q.asyncAfter(deadline: .now() + 0.3) {
            self.notifyPending = false
            let s = self.statusLocked()
            self.postJobRowLocked(s)
            DispatchQueue.main.async { self.onChange?(s) }
        }
    }

    /// T-113：报「离线下载」那一行给 JobActivityHub。只算你手动点的那一批（智能缓存是自动补下载，不上灵动岛）。
    /// 数＝这一批里已可离线看的集数／这次要下的总数；单部电影写百分比（已收到的字节／服务器报的总字节，没有可靠总量就不写数）。在 q 上调用。
    private var jobBatchStart: Double?
    private func postJobRowLocked(_ status: [String: Any]) {
        let dead: (Item) -> Bool = { $0.state == "unsupported" || ($0.state == "failed" && ($0.tries >= Self.maxTries || $0.why == "gone")) }
        let manual = state.items.values.filter { $0.manual && !dead($0) }
        let pending = manual.filter { $0.state != "done" }
        if !pending.isEmpty, jobBatchStart == nil { jobBatchStart = pending.map(\.addedAt).min() }
        guard let start = jobBatchStart else { JobActivityHub.post(.download, nil); return }
        let batch = manual.filter { $0.addedAt >= start || $0.state != "done" }
            .sorted { ($0.seriesName ?? "", $0.season ?? 0, $0.episode ?? 0, $0.addedAt) < ($1.seriesName ?? "", $1.season ?? 0, $1.episode ?? 0, $1.addedAt) }
        if pending.isEmpty { jobBatchStart = nil }
        let names = Set(batch.compactMap(\.seriesName))
        let input = JobRules.DownloadInput(
            st: status["st"] as? String ?? "idle", why: status["why"] as? String ?? "",
            batch: batch.map { it in
                let r = received[it.id]
                return JobRules.DownloadItem(done: it.state == "done", episode: it.kind == "episode" ? it.episode : nil, title: it.title,
                                             progress: r.flatMap { $0.1 > 0 ? Double($0.0) / Double($0.1) : nil })
            },
            series: names.count == 1 ? names.first : nil,
            at: Date().timeIntervalSince1970)
        JobActivityHub.post(.download, JobRules.download(input))
    }

    private func whenIdle(_ f: @escaping () -> Void) {
        idleWaiters.append(f)
        q.asyncAfter(deadline: .now() + 1) { self.checkIdle() }
    }

    private func checkIdle() {
        guard inflight.isEmpty, resolving.isEmpty, expanding.isEmpty, !filling, !idleWaiters.isEmpty else { return }
        let w = idleWaiters
        idleWaiters = []
        w.forEach { $0() }
    }

    // MARK: 诊断

    func diag(completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            var d = self.statusLocked()
            var byState: [String: Int] = [:]
            for it in self.state.items.values { byState[it.state, default: 0] += 1 }
            d["byState"] = byState
            d["jobs"] = self.state.jobOrder.compactMap { self.state.jobs[$0] }.map { j in
                ["id": j.id, "paused": j.paused, "n": j.items.count, "d": j.items.filter { self.state.items[$0]?.state == "done" }.count,
                 "excluded": j.excluded.count, "expandedAt": Self.iso(j.expandedAt)] as [String: Any]
            }
            d["itemsBrief"] = self.state.items.values.sorted { $0.addedAt < $1.addedAt }.prefix(80).map { it in
                ["id": it.id, "st": it.state, "why": it.why ?? "", "mb": Double(it.bytes) / Double(Self.MB), "m": it.manual, "s": it.smart,
                 "tries": it.tries, "pos": it.positionSec ?? 0, "watched": it.watched] as [String: Any]
            }
            d["smartPlan"] = ["order": self.state.smartOrder, "skipped": self.state.smartSkipped, "listCount": self.state.smartList.count,
                              "lastListAt": Self.iso(self.state.lastListAt), "dismissed": self.state.smartDismissed.count, "eager": Self.smartEager] as [String: Any]
            d["background"] = [
                "runs": self.state.bgRuns, "lastRunAt": Self.iso(self.state.lastBgAt), "lastRunKind": self.state.lastBgKind ?? NSNull(),
                "lastResult": self.state.lastBgResult ?? NSNull(), "sessionWakes": self.state.sessionWakes, "sessions": [Self.sessionBase, Self.sessionBase + ".smart"],
                "inflight": self.inflight.count, "resolving": self.resolving.count,
            ] as [String: Any]
            d["network"] = ["ok": self.pathOK, "expensive": self.pathExpensive, "constrained": self.pathConstrained]
            d["origin"] = self.state.origin ?? NSNull()
            d["gen"] = self.state.gen
            d["dirs"] = ["manual": self.manualDir.path, "smart": self.smartDir.path]
            d["log"] = Array(self.logLines.suffix(80))
            DispatchQueue.main.async { completion(d) }
        }
    }

    // MARK: 文件

    func fileURL(_ it: Item, mustExist: Bool = true) -> URL? {
        guard let n = Self.fileName(it.id) else { return nil }
        let f = (it.manual ? manualDir : smartDir).appendingPathComponent(n + "." + it.ext)
        if mustExist && !FileManager.default.fileExists(atPath: f.path) { return nil }
        return f
    }

    private func removeItem(_ id: String, reason: String) {
        if inflight[id] != nil {
            cancelling[id] = "remove"
            inflight[id]?.cancel()
            inflight.removeValue(forKey: id)
        }
        received.removeValue(forKey: id)
        if let n = Self.fileName(id), let it = state.items[id] {
            let fm = FileManager.default
            for d in [manualDir, smartDir] { try? fm.removeItem(at: d.appendingPathComponent(n + "." + it.ext)) }
            try? fm.removeItem(at: resumeDir.appendingPathComponent(n + ".data"))
            try? fm.removeItem(at: thumbDir.appendingPathComponent(n + ".img"))
        }
        if state.items.removeValue(forKey: id) != nil { log("removed \(id): \(reason)") }
        state.outbox.removeAll { $0.id == id && !$0.ended }
    }

    /// 启动 / 回到前台时对一遍磁盘：系统清掉了 Caches 里的智能缓存文件 → 记成没下；状态里在下、其实已经在盘上的 → 记成已完成。
    private func reconcileDisk() {
        var lost = 0
        for (id, var it) in state.items {
            if it.state == "done", fileURL(it) == nil {
                it.state = "queued"; it.bytes = 0; it.doneAt = nil; it.url = nil
                state.items[id] = it
                lost += 1
            }
        }
        if lost > 0 { log("reconcile: \(lost) downloaded files are gone (system cleared the cache?); will download again if still wanted"); save() }
    }

    private func wipe(reason: String, keepSettings: Bool) {
        log("wipe: \(reason)")
        let fm = FileManager.default
        for d in [manualDir, smartDir, thumbDir, resumeDir] { try? fm.removeItem(at: d) }
        for (_, t) in inflight { t.cancel() }
        let old = state
        state = State()
        state.gen = old.gen + 1
        if keepSettings {
            state.cellular = old.cellular
            state.manualMaxMB = old.manualMaxMB
            state.smartOn = old.smartOn
            state.smartMB = old.smartMB
            state.bgRuns = old.bgRuns
            state.sessionWakes = old.sessionWakes
            state.origin = old.origin
            state.uid = old.uid
        }
        inflight = [:]
        received = [:]
        resolving = []
        cookieCache = nil
        for s in [manualSession, smartSession] {
            s.getAllTasks { tasks in self.q.async { for t in tasks where self.taskItem(t) == nil { t.cancel() } } }
        }
    }

    private func fetchThumb(_ id: String, _ origin: URL) {
        guard let it = state.items[id], let path = it.thumb, let n = Self.fileName(id) else { return }
        fetchingThumb.insert(id)
        withCookie(origin) { cookie in
            guard let cookie else { self.fetchingThumb.remove(id); return }
            self.getData(origin, path, cookie, accept: "image/*") { code, data in
                self.fetchingThumb.remove(id)
                guard self.state.items[id] != nil else { return }
                if code == 200, let data, data.count > 32 {
                    try? FileManager.default.createDirectory(at: self.thumbDir, withIntermediateDirectories: true)
                    try? data.write(to: self.thumbDir.appendingPathComponent(n + ".img"), options: .atomic)
                    self.mutate(id) { $0.thumbDone = true }
                } else {
                    self.mutate(id) { $0.thumbTries += 1 }
                }
                self.saveSoon()
                self.notify()
            }
        }
    }

    private func freeBytes() -> Int64 {
        let v = try? root.deletingLastPathComponent().resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return v?.volumeAvailableCapacityForImportantUsage ?? Int64.max
    }

    private func load() {
        guard !loaded else { return }
        loaded = true
        let fm = FileManager.default
        for d in [root, manualDir, thumbDir, resumeDir] { try? fm.createDirectory(at: d, withIntermediateDirectories: true) }
        try? fm.createDirectory(at: smartDir, withIntermediateDirectories: true)
        Self.excludeFromBackup(root)                   // 不进 iCloud / 电脑备份（Caches 本来就不进）
        if let d = try? Data(contentsOf: stateURL) {
            if let s = try? JSONDecoder().decode(State.self, from: d) {
                state = s
            } else {
                log("state file unreadable; starting over")
                for d in [manualDir, smartDir, resumeDir] { try? fm.removeItem(at: d) }
                state = State()
                state.gen = Int(Date().timeIntervalSince1970) % 1_000_000
            }
        }
    }

    func save() {
        guard loaded, let d = try? JSONEncoder().encode(state) else { return }
        try? d.write(to: stateURL, options: .atomic)
    }

    private func saveSoon() {
        guard !saveScheduled else { return }
        saveScheduled = true
        q.asyncAfter(deadline: .now() + 2) { self.saveScheduled = false; self.save() }
    }

    private func mutate(_ id: String, _ f: (inout Item) -> Void) {
        guard var it = state.items[id] else { return }
        f(&it)
        state.items[id] = it
    }

    /// `taskDescription` = "代|条目 id"；代对不上（整个清过）就不认。
    private func taskItem(_ t: URLSessionTask) -> String? {
        guard let d = t.taskDescription else { return nil }
        let p = d.split(separator: "|", maxSplits: 1).map(String.init)
        guard p.count == 2, Int(p[0]) == state.gen else { return nil }
        return p[1]
    }

    // MARK: 网络小工具（回调都在 q 上）

    private func withCookie(_ origin: URL, _ done: @escaping (String?) -> Void) {
        if let c = cookieCache, Date().timeIntervalSince(c.at) < 120 { return done(c.value) }
        BackupAuth.cookieHeader(for: origin) { h in
            self.q.async {
                if let h { self.cookieCache = (h, Date()) }
                done(h)
            }
        }
    }

    private func getData(_ origin: URL, _ path: String, _ cookie: String, accept: String = "application/json", _ done: @escaping (Int, Data?) -> Void) {
        guard let u = OfflineStore.resolve(path, origin) else { return q.async { done(0, nil) } }
        var r = URLRequest(url: u)
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue(accept, forHTTPHeaderField: "Accept")
        r.httpShouldHandleCookies = false
        r.cachePolicy = .reloadIgnoringLocalCacheData
        api.dataTask(with: r) { data, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            self.q.async { done(code, data) }
        }.resume()
    }

    private func getJSON(_ origin: URL, _ path: String, _ cookie: String, _ done: @escaping (Int, Any?) -> Void) {
        getData(origin, path, cookie) { code, data in done(code, data.flatMap { try? JSONSerialization.jsonObject(with: $0) }) }
    }

    private func postJSON(_ origin: URL, _ path: String, _ cookie: String, _ body: [String: Any], _ done: @escaping (Int) -> Void) {
        guard let u = OfflineStore.resolve(path, origin) else { return q.async { done(0) } }
        var r = URLRequest(url: u)
        r.httpMethod = "POST"
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(OfflineStore.originString(origin), forHTTPHeaderField: "Origin")
        r.httpShouldHandleCookies = false
        r.httpBody = try? JSONSerialization.data(withJSONObject: body)
        api.dataTask(with: r) { _, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            self.q.async { done(code) }
        }.resume()
    }

    // MARK: 杂项

    func log(_ s: String) {
        let line = ISO8601DateFormatter().string(from: Date()) + " " + s
        NSLog("[NWEB video-offline] %@", s)
        logLines.append(line)
        if logLines.count > 300 { logLines.removeFirst(logLines.count - 300) }
        guard let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let f = dir.appendingPathComponent("nweb-video-offline.log")
        if let h = try? FileHandle(forWritingTo: f) {
            let end = (try? h.seekToEnd()) ?? 0
            try? h.write(contentsOf: Data((line + "\n").utf8))
            try? h.close()
            if end > 256 * 1024, let d = try? Data(contentsOf: f) { try? d.suffix(128 * 1024).write(to: f) }
        } else {
            try? Data((line + "\n").utf8).write(to: f)
        }
    }

    static var isPad: Bool {
        var pad = false
        let read = { pad = UIDevice.current.userInterfaceIdiom == .pad }
        if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
        return pad
    }

    /// 系统播放器能直接放的原文件：mp4 / m4v / mov 容器，H.264 或 HEVC，常见音频。MKV、AVI、VP9、AV1(老设备) 等要后端转。
    static func nativePlayable(_ m: [String: Any]) -> Bool {
        let c = (m["container"] as? String ?? "").lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        let v = (m["videoCodec"] as? String ?? "").lowercased()
        let a = (m["audioCodec"] as? String ?? "").lowercased()
        let okC = c.contains { ["mp4", "m4v", "mov"].contains($0) }
        let okV = ["h264", "avc", "avc1", "hevc", "h265", "hvc1", "hev1"].contains(v)
        let okA = a.isEmpty || ["aac", "mp3", "ac3", "eac3", "alac", "flac"].contains(a)
        return okC && okV && okA
    }

    static func ext(_ container: String?) -> String {
        let c = (container ?? "").lowercased().split(separator: ",").map(String.init)
        if c.contains("m4v") { return "m4v" }
        if c.contains("mov") && !c.contains("mp4") { return "mov" }
        return "mp4"
    }

    /// 接口对象 / 桥 payload 里的元数据补到条目上（有就覆盖）。
    static func applyMeta(_ it: inout Item, _ o: [String: Any]) {
        if let s = str(o["title"]), !s.isEmpty { it.title = s }
        if let s = str(o["kind"]), ["movie", "episode", "video"].contains(s) { it.kind = s }
        if let s = str(o["seriesId"]) { it.seriesId = s }
        if let s = str(o["seriesName"]) { it.seriesName = s }
        if let n = int(o["season"]) { it.season = n }
        if let n = int(o["episode"]) { it.episode = n }
        if let d = (o["durationSec"] as? NSNumber)?.doubleValue, d > 0 { it.durationSec = d }
        if let t = str(o["thumb"]) ?? str(o["poster"]), t.hasPrefix("/") { it.thumb = t }
        if let p = o["played"] as? Bool { it.played = p }
        if let s = (o["sizeBytes"] as? NSNumber)?.int64Value, s > 0, it.state != "done" { it.expected = s; it.estimated = o["sizeEstimated"] as? Bool ?? true }
    }

    static func totalLength(_ h: HTTPURLResponse?) -> Int64? {
        guard let h else { return nil }
        if let cr = h.value(forHTTPHeaderField: "Content-Range"), let slash = cr.lastIndex(of: "/"), let n = Int64(cr[cr.index(after: slash)...]) { return n }
        if h.statusCode == 200, let cl = h.value(forHTTPHeaderField: "Content-Length"), let n = Int64(cl) { return n }
        return nil
    }

    static func sha256(_ f: URL) -> String? {
        guard let h = try? FileHandle(forReadingFrom: f) else { return nil }
        defer { try? h.close() }
        var hasher = SHA256()
        while let chunk = try? h.read(upToCount: 4 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func excludeFromBackup(_ u: URL) {
        var u = u
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? u.setResourceValues(rv)
    }

    /// Emby 的条目 id：字母数字和 `-_`，最长 64。
    static func safeID(_ s: String) -> Bool {
        !s.isEmpty && s.utf8.count <= 64 && s.allSatisfy { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "-" || $0 == "_" }
    }

    static func fileName(_ id: String) -> String? { safeID(id) ? id : nil }
    static func pathID(_ id: String) -> String { safeID(id) ? id : "invalid" }

    static func str(_ v: Any?) -> String? { OfflineStore.string(v) }
    static func int(_ v: Any?) -> Int? { (v as? NSNumber)?.intValue ?? (v as? String).flatMap { Int($0) } }
    static func nowMs() -> Double { OfflineStore.nowMs() }
    static func iso(_ ms: Double?) -> Any { OfflineStore.iso(ms) }
}
