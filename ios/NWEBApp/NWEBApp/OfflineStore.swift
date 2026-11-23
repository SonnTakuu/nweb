import Foundation
import Network
import Security
import UIKit
import WebKit

/// 套图（刷图）的原生离线仓库（I1）：把没看完的套图的预览图下载到本机，App 不在前台时也继续。
/// 设计、iOS 的限制、测试方法见 `kit-staging/ios/OFFLINE.md`。
///
/// 分工
/// - 网页（b48）在外壳里不再自己往 Cache Storage 存，而是把「计划」交给这里：桥消息 `offline.plan`
///   `{uid, enabled, cellular, maxMB, reading, sets:[书架上没看完的套的摘要，按书架顺序]}`。
/// - 这里对每一套取 `GET /api/sets/<id>`（和网页同一个接口），把封面 / 厚度的缩略图和每张照片的 `preview`
///   （阅读页显示的就是这个尺寸）用后台 `URLSession` 下载到 `Application Support/OfflineSets/`（不进 iCloud 备份）。
/// - 后台刷新（`BackgroundSync`）不经过网页：直接 `GET /api/sets` 取最新书架，同样的流程。
/// - 网页读：桥消息 `offline.read {set, part}` → `{b64, type}`；另有 `nweb-offline://sets/<uid>/<套>/<part>`（后端的 CSP 现在不放行，网页暂不用）。
/// - 登录态：只对当前通道的主机，从 WKWebView 的 Cookie 库取出匹配的 Cookie 拼成请求头（同 `NativePlayer`）；
///   另存一份在钥匙串里（设备解锁过一次后可读、不随备份迁移），给系统在后台唤起、Cookie 库读不到时用。值不写日志。
///
/// 只保留一个通道、一个用户的缓存：换通道或换人，旧的整个删掉。
final class OfflineStore: NSObject, URLSessionDownloadDelegate {
    static let shared = OfflineStore()

    // MARK: 存盘的状态

    struct FileEntry: Codable {
        var part: String            // "t/<照片 id>"（缩略图）或 "p/<照片 id>"（预览图）
        var url: String             // 接口给的地址（相对通道）
        var done = false
        var bytes = 0
        var tries = 0
        var gone = false            // 服务器说这张没有了（404）：跳过，不挡住整套
        var queued = false          // 已经交给后台会话、结果还没回来（App 被关掉期间下完的，要等系统把结果送回来）
    }

    struct SetEntry: Codable {
        var id: Int
        var sum: String             // 书架摘要（JSON 原文，原样还给网页）
        var total = 0
        var files: [FileEntry]?     // nil = 详情还没取
        var ok = false
        var at: Double = 0
        var detailTries = 0
    }

    struct State: Codable {
        var gen = 1                 // 整个清掉一次加 1；旧的下载任务回来时对不上就丢掉
        var origin: String?
        var uid: String?
        var enabled = true
        var cellular = false
        var maxMB = 500
        var reading: Int?
        var order: [Int] = []
        var sets: [String: SetEntry] = [:]
        var lastSync: Double?       // 上次成功拿到书架（网页交计划，或后台自己取）的时间，毫秒
        var lastPlanAt: Double?
        var lastRefreshAt: Double?
        var lastRefreshResult: String?
        var lastBgAt: Double?
        var lastBgKind: String?
        var bgRuns = 0
        var sessionWakes = 0        // 系统因为后台下载完成而唤起 App 的次数
        var authFailed = false
    }

    static let defaultAvg = 400 * 1024          // 还没有样本时按每张 400 KB 估
    static let minFreeBytes: Int64 = 300 * 1024 * 1024
    static let maxTries = 5

    private let q = DispatchQueue(label: "nweb.offline")
    private var state = State()
    private var loaded = false
    private var activeLoaded = false
    private var active = Set<String>()          // "套 id|part"：已经交给后台会话的下载
    private var httpStatus: [Int: Int] = [:]    // taskIdentifier → 非 200 的状态码
    private var fetchingDetail = false
    private var fullWhy: String?
    private var cookieCache: (value: String, at: Date)?
    private var bgEvents: (() -> Void)?
    private var notifyPending = false
    private var idleWaiters: [() -> Void] = []
    private var logLines: [String] = []
    private var retryScheduled = false
    private var graceUntil = Date.distantPast   // 启动后的一小段时间：等系统把「App 不在时下完的」结果送回来，先不重排那些文件
    private var saveScheduled = false

    private let monitor = NWPathMonitor()
    private var pathOK = true
    private var pathExpensive = false
    private var pathConstrained = false

    /// 状态变了（主线程回调）：外壳把它当 `offline.progress` 事件发给网页。
    var onChange: (([String: Any]) -> Void)?

    let root: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("OfflineSets", isDirectory: true)
    }()

    private lazy var bg: URLSession = {
        let c = URLSessionConfiguration.background(withIdentifier: (Bundle.main.bundleIdentifier ?? "app") + ".offline")
        c.sessionSendsLaunchEvents = true           // 下载完成时系统可以在后台唤起 App
        c.isDiscretionary = false
        c.httpMaximumConnectionsPerHost = 3         // 同时最多 3 张
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.timeoutIntervalForRequest = 60
        c.timeoutIntervalForResource = 3 * 24 * 3600
        let oq = OperationQueue()
        oq.maxConcurrentOperationCount = 1
        oq.underlyingQueue = q
        return URLSession(configuration: c, delegate: self, delegateQueue: oq)
    }()

    private lazy var api: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.timeoutIntervalForRequest = 20
        c.timeoutIntervalForResource = 40
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    // MARK: 启动

    /// App 启动时调一次（前台启动、系统后台唤起都走这里）。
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
        monitor.start(queue: DispatchQueue(label: "nweb.offline.path"))
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.q.async {
                // 回到前台：接着排（失败的重试、这期间网络规则变了的）
                for (k, var e) in self.state.sets {
                    guard var files = e.files else { continue }
                    for i in files.indices where !files[i].done { files[i].tries = 0 }
                    e.files = files
                    if e.detailTries < 99 { e.detailTries = 0 }
                    self.state.sets[k] = e
                }
                self.state.authFailed = false           // 再试一次；真的没登录会马上又停下
                self.cookieCache = nil
                self.pump("foreground")
            }
        }
        q.async {
            self.load()
            self.log("start gen=\(self.state.gen) sets=\(self.state.sets.count) order=\(self.state.order.count) appState=\(Self.appStateName())")
            self.bg.getAllTasks { tasks in
                // 回调在会话的委托队列（就是 q）上
                for t in tasks {
                    if let k = self.taskKey(t), t.state == .running || t.state == .suspended {
                        self.active.insert(k.set + "|" + k.part)
                    } else if t.state == .running || t.state == .suspended {
                        t.cancel()
                    }
                }
                self.activeLoaded = true
                self.reconcileDisk()
                let waiting = self.state.sets.values.reduce(0) { $0 + ($1.files ?? []).filter { $0.queued && !$0.done }.count } - self.active.count
                self.log("reattached background tasks: \(self.active.count); finished while away, waiting for delivery: \(max(0, waiting))")
                if waiting > 0 {
                    self.graceUntil = Date().addingTimeInterval(25)
                    self.q.asyncAfter(deadline: .now() + 25.5) { self.pump("grace over") }
                }
                self.pump("launch")
            }
        }
    }

    /// `application(_:handleEventsForBackgroundURLSession:completionHandler:)`
    func attachBackgroundEvents(identifier: String, completion: @escaping () -> Void) {
        q.async {
            self.load()
            self.state.sessionWakes += 1
            self.save()
            self.log("woken for background session events (\(identifier))")
            self.bgEvents = completion
            _ = self.bg
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        q.async {
            let done = self.bgEvents
            self.bgEvents = nil
            self.log("background session events drained")
            self.graceUntil = .distantPast          // 结果都送回来了：还缺的现在就重排
            self.pump("drained")
            self.save()
            DispatchQueue.main.async { done?() }
        }
    }

    // MARK: 桥（都在主线程调，结果回主线程）

    func setPlan(origin: URL, payload: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            guard let uid = Self.string(payload["uid"]), !uid.isEmpty, uid != "-" else {
                return self.finish(completion)
            }
            let originS = Self.originString(origin)
            if self.state.origin != originS || self.state.uid != uid {
                self.wipe(reason: "plan for another channel or user")
                self.state.origin = originS
                self.state.uid = uid
            }
            self.state.enabled = payload["enabled"] as? Bool ?? true
            let cell = payload["cellular"] as? Bool ?? false
            if cell != self.state.cellular {
                // 请求里的「允许移动网络」是建任务时定死的：规则变了就把在途的撤掉重排
                self.state.cellular = cell
                self.cancelAll()
            }
            if let m = payload["maxMB"] as? NSNumber { self.state.maxMB = max(50, min(m.intValue, 16384)) }
            self.state.reading = (payload["reading"] as? NSNumber)?.intValue
            if let sets = payload["sets"] as? [[String: Any]] {
                self.applyShelf(sets.compactMap { s in
                    guard let id = (s["id"] as? NSNumber)?.intValue, Self.string(s["state"]) != "done" else { return nil }
                    return (id, s)
                })
                self.state.lastSync = Self.nowMs()
            }
            self.state.lastPlanAt = Self.nowMs()
            self.state.authFailed = false           // 网页能交计划 = 现在是登录着的
            self.cookieCache = nil
            self.save()
            self.pump("plan")
            self.finish(completion)
        }
    }

    func status(uid: String?, completion: @escaping ([String: Any]) -> Void) {
        q.async { self.load(); self.finish(completion) }
    }

    func drop(set id: Int, completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            self.state.order.removeAll { $0 == id }
            self.removeSet(String(id))
            self.save()
            self.finish(completion)
        }
    }

    /// 清空已下载的文件；计划留着，开着自动缓存的话会重新下。
    func clear(completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            let origin = self.state.origin, uid = self.state.uid
            let keep = self.state
            self.wipe(reason: "cleared by user")
            self.state.origin = origin
            self.state.uid = uid
            self.state.enabled = keep.enabled
            self.state.cellular = keep.cellular
            self.state.maxMB = keep.maxMB
            self.state.order = keep.order
            for (k, e) in keep.sets { self.state.sets[k] = SetEntry(id: e.id, sum: e.sum, total: e.total) }
            self.state.lastSync = keep.lastSync
            self.state.bgRuns = keep.bgRuns
            self.state.lastBgAt = keep.lastBgAt
            self.state.lastBgKind = keep.lastBgKind
            self.state.sessionWakes = keep.sessionWakes
            self.save()
            self.pump("clear")
            self.finish(completion)
        }
    }

    /// 读一个已下载的文件。part：`detail`、`t/<照片 id>`、`p/<照片 id>`。
    func read(uid: String?, set id: Int, part: String, completion: @escaping (Data?, String) -> Void) {
        q.async {
            self.load()
            var data: Data?
            var mime = "application/octet-stream"
            if uid == nil || uid == self.state.uid, let f = self.fileURL(set: id, part: part) {
                data = try? Data(contentsOf: f)
                if let d = data { mime = part == "detail" ? "application/json" : Self.sniff(d) }
            }
            DispatchQueue.main.async { completion(data, mime) }
        }
    }

    /// 给诊断数据用（「写出诊断数据」）。
    func diag(completion: @escaping ([String: Any]) -> Void) {
        q.async {
            self.load()
            var d = self.statusLocked()
            var files = 0, filesDone = 0, failed = 0
            for e in self.state.sets.values {
                for f in e.files ?? [] {
                    files += 1
                    if f.done { filesDone += 1 } else if f.tries >= Self.maxTries { failed += 1 }
                }
            }
            d["files"] = ["total": files, "done": filesDone, "gaveUp": failed, "inFlight": self.active.count]
            d["plan"] = [
                "origin": self.state.origin ?? NSNull(), "enabled": self.state.enabled, "cellular": self.state.cellular,
                "maxMB": self.state.maxMB, "order": self.state.order, "gen": self.state.gen,
                "lastPlanAt": Self.iso(self.state.lastPlanAt), "lastSync": Self.iso(self.state.lastSync),
            ] as [String: Any]
            d["background"] = [
                "refreshSetting": BackgroundSync.setting,
                "taskIdentifiers": BackgroundSync.identifiers(),
                "lastSubmit": BackgroundSync.lastSubmit,
                "runs": self.state.bgRuns, "lastRunAt": Self.iso(self.state.lastBgAt), "lastRunKind": self.state.lastBgKind ?? NSNull(),
                "lastRefreshAt": Self.iso(self.state.lastRefreshAt), "lastRefreshResult": self.state.lastRefreshResult ?? NSNull(),
                "sessionWakes": self.state.sessionWakes,
            ] as [String: Any]
            d["network"] = ["ok": self.pathOK, "expensive": self.pathExpensive, "constrained": self.pathConstrained]
            d["root"] = self.root.path
            d["log"] = Array(self.logLines.suffix(60))
            d.removeValue(forKey: "sets")
            d["setsBrief"] = self.state.order.map { id -> [String: Any] in
                let e = self.state.sets[String(id)]
                let p = (e?.files ?? []).filter { $0.part.hasPrefix("p/") }
                return ["id": id, "ok": e?.ok ?? false, "d": p.filter { $0.done }.count, "n": p.count, "detail": e?.files != nil]
            }
            DispatchQueue.main.async { completion(d) }
        }
    }

    // MARK: 后台刷新（不经过网页）

    /// 取最新书架 → 更新计划 → 排下载。`wait`：等这一轮的下载排完 / 下完再回调（处理型后台任务用）。
    func refresh(kind: String, wait: Bool, completion: @escaping (Bool) -> Void) {
        q.async {
            self.load()
            if kind != "manual" {
                self.state.bgRuns += 1
                self.state.lastBgAt = Self.nowMs()
                self.state.lastBgKind = kind
            }
            self.state.lastRefreshAt = Self.nowMs()
            let done: (Bool, String) -> Void = { ok, why in
                self.state.lastRefreshResult = why
                self.save()
                self.log("refresh(\(kind)) → \(why)")
                self.notify()
                if ok && wait {
                    self.whenIdle { DispatchQueue.main.async { completion(true) } }
                } else {
                    DispatchQueue.main.async { completion(ok) }
                }
            }
            guard let originS = self.state.origin, let origin = URL(string: originS), let uid = self.state.uid else { return done(false, "no_plan") }
            guard self.state.enabled else { return done(true, "disabled") }
            self.cookieCache = nil
            self.withCookie(origin) { cookie in
                guard let cookie else { self.state.authFailed = true; return done(false, "no_cookie") }
                // 先确认 Cookie 还是这个用户的（网页里可能已经换人）
                self.getJSON(origin, "/api/auth/me", cookie) { code, obj in
                    guard code == 200, let user = (obj as? [String: Any])?["user"] as? [String: Any], let id = Self.string(user["id"]) else {
                        if code == 401 || code == 200 { self.state.authFailed = true }
                        return done(false, code == 0 ? "network" : "auth_\(code)")
                    }
                    guard id == uid else { return done(false, "other_user") }
                    self.getJSON(origin, "/api/sets", cookie) { code, obj in
                        guard code == 200, let modes = (obj as? [String: Any])?["modes"] as? [[String: Any]] else {
                            return done(false, code == 0 ? "network" : "shelf_\(code)")
                        }
                        var want: [(Int, [String: Any])] = []
                        for m in ["surprise", "random", "mixed", "smart"] {       // 和网页同一个顺序
                            guard let row = modes.first(where: { Self.string($0["mode"]) == m }), let sets = row["sets"] as? [[String: Any]] else { continue }
                            for s in sets {
                                if let sid = (s["id"] as? NSNumber)?.intValue, Self.string(s["state"]) != "done" { want.append((sid, s)) }
                            }
                        }
                        self.applyShelf(want)
                        self.state.lastSync = Self.nowMs()
                        self.state.authFailed = false
                        self.save()
                        self.pump("refresh")
                        done(true, "ok sets=\(want.count)")
                    }
                }
            }
        }
    }

    // MARK: 计划 → 详情 → 下载

    private func applyShelf(_ want: [(Int, [String: Any])]) {
        state.order = want.map { $0.0 }
        for (id, s) in want {
            let key = String(id)
            let sum = Self.jsonString(s)
            let total = (s["total"] as? NSNumber)?.intValue ?? 0
            if var e = state.sets[key] {
                e.sum = sum
                e.total = total
                state.sets[key] = e
            } else {
                state.sets[key] = SetEntry(id: id, sum: sum, total: total)
            }
        }
    }

    private func pump(_ why: String) {
        guard loaded, activeLoaded else { return }
        guard let originS = state.origin, let origin = URL(string: originS), state.uid != nil else { return notify() }

        // 不在计划里的（看完、放弃、换了库）：随即删掉
        let keep = Set(state.order.map { String($0) })
        for k in state.sets.keys where !keep.contains(k) { removeSet(k) }

        guard state.enabled, !state.authFailed else {
            cancelAll()
            save()
            return notify()
        }

        // 上限：按书架顺序往下数，装不下的那些不下载；已经下了的（调小上限后）删掉
        fullWhy = nil
        let cap = Int64(state.maxMB) * 1024 * 1024
        let avg = Int64(averageBytes())
        var used: Int64 = 0
        var fit = Set<Int>()
        for id in state.order {
            guard let e = state.sets[String(id)] else { continue }
            let files = e.files
            let have = Int64((files ?? []).reduce(0) { $0 + ($1.done ? $1.bytes : 0) })
            let left = files.map { Int64($0.filter { !$0.done }.count) } ?? Int64(max(e.total, 1) + 3)
            let need = have + left * avg
            if used + need <= cap || id == state.reading && have > 0 {
                used += need
                fit.insert(id)
            } else {
                if !e.ok { fullWhy = "limit" }
                if have > 0, id != state.reading {
                    log("over the cap: evicting set \(id)")
                    removeFiles(String(id))
                }
            }
        }
        if freeBytes() < Self.minFreeBytes { fullWhy = "device" }

        guard fullWhy != "device" else { save(); return notify() }

        // 详情一套一套取（小 JSON）
        if !fetchingDetail, let id = state.order.first(where: { fit.contains($0) && state.sets[String($0)]?.files == nil && (state.sets[String($0)]?.detailTries ?? 0) < 4 }) {
            fetchDetail(id, origin)
        }

        // 排下载：计划里放得下的套，全部交给后台会话（App 被挂起后只有已经排进去的还会继续）
        var todo: [(Int, FileEntry)] = []
        let inGrace = Date() < graceUntil
        for id in state.order where fit.contains(id) {
            for f in state.sets[String(id)]?.files ?? [] where !f.done && f.tries < Self.maxTries && !active.contains("\(id)|\(f.part)") {
                if inGrace && f.queued { continue }
                todo.append((id, f))
            }
        }
        if todo.isEmpty { save(); notify(); checkIdle(); return }
        withCookie(origin) { cookie in
            guard let cookie else {
                self.state.authFailed = true
                self.save()
                return self.notify()
            }
            var n = 0
            for (id, f) in todo {
                let key = "\(id)|\(f.part)"
                guard !self.active.contains(key), let u = Self.resolve(f.url, origin) else { continue }
                var r = URLRequest(url: u)
                r.setValue(cookie, forHTTPHeaderField: "Cookie")
                r.setValue("image/*", forHTTPHeaderField: "Accept")
                r.httpShouldHandleCookies = false
                r.allowsExpensiveNetworkAccess = self.state.cellular       // 关着 = 只在 Wi‑Fi 下
                r.allowsConstrainedNetworkAccess = self.state.cellular     // 低数据模式同样
                let t = self.bg.downloadTask(with: r)
                t.taskDescription = "\(self.state.gen)|\(id)|\(f.part)"
                t.countOfBytesClientExpectsToSend = 600
                t.countOfBytesClientExpectsToReceive = Int64(Self.defaultAvg)
                t.resume()
                self.active.insert(key)
                self.mutateFile(String(id), f.part) { $0.queued = true }
                n += 1
            }
            if n > 0 { self.log("queued \(n) downloads (\(why)); in flight \(self.active.count)") }
            self.save()
            self.notify()
        }
    }

    private func fetchDetail(_ id: Int, _ origin: URL) {
        fetchingDetail = true
        withCookie(origin) { cookie in
            guard let cookie else {
                self.fetchingDetail = false
                self.state.authFailed = true
                self.save()
                return self.notify()
            }
            self.getData(origin, "/api/sets/\(id)", cookie) { code, data in
                self.fetchingDetail = false
                let key = String(id)
                guard var e = self.state.sets[key] else { return self.pump("detail-gone") }
                if code == 200, let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    var files: [FileEntry] = []
                    var seen = Set<String>()
                    let old = Dictionary((e.files ?? []).map { ($0.part, $0) }, uniquingKeysWith: { a, _ in a })
                    func add(_ part: String, _ url: String?) {
                        guard let url, !url.isEmpty, !seen.contains(part), Self.fileName(part) != nil else { return }
                        seen.insert(part)
                        if let o = old[part], o.url == url { files.append(o) } else { files.append(FileEntry(part: part, url: url)) }
                    }
                    if let sum = Self.jsonObject(e.sum) {
                        if let c = sum["cover"] as? [String: Any], let cid = Self.string(c["id"]) { add("t/" + cid, Self.string(c["thumb"])) }
                        for p in sum["peek"] as? [[String: Any]] ?? [] {
                            if let pid = Self.string(p["id"]) { add("t/" + pid, Self.string(p["thumb"])) }
                        }
                    }
                    for it in obj["items"] as? [[String: Any]] ?? [] where Self.string(it["kind"]) != "video" {
                        if let iid = Self.string(it["id"]) { add("p/" + iid, Self.string(it["preview"])) }
                    }
                    let dir = self.dir(id)
                    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    try? data.write(to: dir.appendingPathComponent("detail.json"), options: .atomic)
                    e.files = files
                    e.ok = !files.isEmpty && files.allSatisfy { $0.done }
                    e.at = Self.nowMs()
                    self.state.sets[key] = e
                    self.log("detail \(id): \(files.count) files")
                } else if code == 401 {
                    self.state.authFailed = true
                    self.log("detail \(id): 401")
                } else {
                    e.detailTries += code == 404 ? 99 : 1
                    self.state.sets[key] = e
                    self.log("detail \(id): failed \(code)")
                }
                self.save()
                self.pump("detail")
            }
        }
    }

    // MARK: URLSession 委托（都在 q 上）

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let k = taskKey(downloadTask), let id = Int(k.set) else { return }
        let http = downloadTask.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        let mime = (http?.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        let known = state.sets[k.set]?.files?.contains { $0.part == k.part } ?? false
        guard known else { return }                     // 这一套已经不在计划里了
        guard code == 200, mime.hasPrefix("image/"), let dest = fileURL(set: id, part: k.part, mustExist: false) else {
            httpStatus[downloadTask.taskIdentifier] = code == 200 ? -1 : code
            return
        }
        let fm = FileManager.default
        try? fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.removeItem(at: dest)
        do {
            try fm.moveItem(at: location, to: dest)
        } catch {
            httpStatus[downloadTask.taskIdentifier] = -2
            return
        }
        let size = (try? dest.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        mutateFile(k.set, k.part) { f in
            f.done = true
            f.bytes = size
        }
        saveSoon()
    }

    /// 完成一个文件就该存盘（App 随时可能被关掉），但不必每个都写：最多 2 秒写一次。
    private func saveSoon() {
        guard !saveScheduled else { return }
        saveScheduled = true
        q.asyncAfter(deadline: .now() + 2) {
            self.saveScheduled = false
            self.save()
        }
    }

    /// 启动时对一遍磁盘：文件已经在、状态里却没记上的（上次没来得及存盘就被关掉），直接记成已完成。
    private func reconcileDisk() {
        var fixed = 0
        for (k, var e) in state.sets {
            guard var files = e.files, let id = Int(k) else { continue }
            var changed = false
            for i in files.indices where !files[i].done {
                guard let f = fileURL(set: id, part: files[i].part), let size = try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else { continue }
                files[i].done = true
                files[i].bytes = size
                files[i].queued = false
                changed = true
                fixed += 1
            }
            if changed {
                e.files = files
                e.ok = !files.isEmpty && files.allSatisfy { $0.done }
                state.sets[k] = e
            }
        }
        if fixed > 0 {
            log("reconciled \(fixed) files already on disk")
            save()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let k = taskKey(task) else { return }
        active.remove(k.set + "|" + k.part)
        mutateFile(k.set, k.part) { $0.queued = false }
        let bad = httpStatus.removeValue(forKey: task.taskIdentifier)
        if let bad {
            if bad == 401 || bad == 403 {
                state.authFailed = true
                log("download got \(bad): sign-in needed; stopping")
                cancelAll()
            } else if bad == 404 {
                mutateFile(k.set, k.part) { f in
                    f.done = true
                    f.gone = true
                    f.bytes = 0
                }
            } else {
                mutateFile(k.set, k.part) { $0.tries += 1 }
                log("download \(k.set)/\(k.part) failed: http \(bad)")
            }
        } else if let e = error as NSError? {
            if e.code != NSURLErrorCancelled {
                mutateFile(k.set, k.part) { $0.tries += 1 }
                log("download \(k.set)/\(k.part) failed: \(e.domain) \(e.code)")
            }
        }
        if var e = state.sets[k.set], let files = e.files {
            let ok = !files.isEmpty && files.allSatisfy { $0.done }
            if ok != e.ok {
                e.ok = ok
                e.at = Self.nowMs()
                state.sets[k.set] = e
                if ok { log("set \(k.set) complete") }
            }
        }
        // 这一轮都回来了：存盘；有失败的过一会儿再排一次
        if active.isEmpty {
            save()
            checkIdle()
            let retry = state.sets.values.contains { ($0.files ?? []).contains { !$0.done && $0.tries > 0 && $0.tries < Self.maxTries } }
            if retry, !retryScheduled, !state.authFailed {
                retryScheduled = true
                q.asyncAfter(deadline: .now() + 20) {
                    self.retryScheduled = false
                    self.pump("retry")
                }
            }
        } else {
            saveSoon()
        }
        notify()
    }

    // MARK: 状态

    private func statusLocked() -> [String: Any] {
        var sets: [String: Any] = [:]
        var okCount = 0
        var bytes = 0
        var cur: [String: Any]?
        for id in state.order {
            guard let e = state.sets[String(id)] else { continue }
            let p = (e.files ?? []).filter { $0.part.hasPrefix("p/") }
            let d = p.filter { $0.done }.count
            let b = (e.files ?? []).reduce(0) { $0 + ($1.done ? $1.bytes : 0) }
            bytes += b
            if e.ok { okCount += 1 }
            if cur == nil, !e.ok, e.files != nil { cur = ["id": id, "d": d, "n": p.count] }
            sets[String(id)] = [
                "ok": e.ok, "d": d, "n": p.count, "bytes": b,
                "sum": Self.jsonObject(e.sum) ?? [:] as [String: Any],
            ] as [String: Any]
        }
        var st = "idle"
        var why = ""
        let pending = state.order.contains { !(state.sets[String($0)]?.ok ?? false) }
        if state.uid == nil { st = "idle" }
        else if !state.enabled { st = "off" }
        else if state.authFailed { st = "auth" }
        else if !pending { st = "done" }
        else if fullWhy == "device" { st = "full"; why = "device" }
        else if !pathOK { st = "offline" }
        else if pathExpensive && !state.cellular { st = "paused"; why = "cell" }
        else if pathConstrained && !state.cellular { st = "paused"; why = "save" }
        else if !active.isEmpty || fetchingDetail { st = "run" }
        else if fullWhy == "limit" { st = "full"; why = "limit" }
        if st != "run" { cur = nil }
        return [
            "uid": state.uid ?? NSNull(),
            "st": st, "why": why,
            "cur": cur ?? NSNull(),
            "sets": sets,
            "want": state.order.count,
            "okCount": okCount,
            "bytes": bytes,
            "max": state.maxMB * 1024 * 1024,
            "free": freeBytes(),
            "lastSync": state.lastSync ?? NSNull(),
            "bg": BackgroundSync.setting,
        ]
    }

    private func finish(_ completion: @escaping ([String: Any]) -> Void) {
        let s = statusLocked()
        DispatchQueue.main.async { completion(s) }
    }

    private func notify() {
        guard !notifyPending else { return }
        notifyPending = true
        q.asyncAfter(deadline: .now() + 0.3) {
            self.notifyPending = false
            let s = self.statusLocked()
            DispatchQueue.main.async { self.onChange?(s) }
        }
    }

    private func whenIdle(_ f: @escaping () -> Void) {
        idleWaiters.append(f)
        q.asyncAfter(deadline: .now() + 1) { self.checkIdle() }
    }

    private func checkIdle() {
        guard active.isEmpty, !fetchingDetail, !idleWaiters.isEmpty else { return }
        let w = idleWaiters
        idleWaiters = []
        w.forEach { $0() }
    }

    // MARK: 文件

    private func dir(_ id: Int) -> URL {
        root.appendingPathComponent("sets", isDirectory: true).appendingPathComponent(String(id), isDirectory: true)
    }

    /// part → 文件名。只收 `detail`、`t/<id>`、`p/<id>`；id 里字母数字和 `-_.` 以外的字符转成 %XX。
    static func fileName(_ part: String) -> String? {
        if part == "detail" { return "detail.json" }
        let seg = part.split(separator: "/", omittingEmptySubsequences: false)
        guard seg.count == 2, seg[0] == "t" || seg[0] == "p", !seg[1].isEmpty, seg[1].utf8.count <= 200 else { return nil }
        var out = String(seg[0]) + "_"
        for b in seg[1].utf8 {
            let c = Character(UnicodeScalar(b))
            if (b < 128 && (c.isLetter || c.isNumber)) || c == "-" || c == "_" { out.append(c) } else { out += String(format: "%%%02X", b) }
        }
        return out
    }

    private func fileURL(set id: Int, part: String, mustExist: Bool = true) -> URL? {
        guard let name = Self.fileName(part) else { return nil }
        let f = dir(id).appendingPathComponent(name)
        if mustExist && !FileManager.default.fileExists(atPath: f.path) { return nil }
        return f
    }

    private func removeSet(_ key: String) {
        removeFiles(key)
        state.sets.removeValue(forKey: key)
    }

    private func removeFiles(_ key: String) {
        guard let id = Int(key) else { return }
        cancelTasks { $0.set == key }
        try? FileManager.default.removeItem(at: dir(id))
        if var e = state.sets[key] {
            e.files = nil
            e.ok = false
            e.detailTries = 0
            state.sets[key] = e
        }
    }

    private func wipe(reason: String) {
        log("wipe: \(reason)")
        try? FileManager.default.removeItem(at: root.appendingPathComponent("sets", isDirectory: true))
        let gen = state.gen + 1
        state = State()
        state.gen = gen
        active = []
        fullWhy = nil
        cookieCache = nil
        bg.getAllTasks { tasks in
            for t in tasks where self.taskKey(t) == nil { t.cancel() }
        }
    }

    /// 撤掉所有在途下载：代加 1（之后新排的任务带新的代），旧代的任务全部取消。
    private func cancelAll() {
        guard !active.isEmpty else { return }
        state.gen += 1
        active = []
        for (k, var e) in state.sets {
            guard var files = e.files else { continue }
            for i in files.indices { files[i].queued = false }
            e.files = files
            state.sets[k] = e
        }
        bg.getAllTasks { tasks in
            for t in tasks where self.taskKey(t) == nil { t.cancel() }
        }
    }

    private func cancelTasks(_ match: @escaping ((set: String, part: String)) -> Bool) {
        active = active.filter { k in
            let p = k.split(separator: "|", maxSplits: 1).map(String.init)
            return !(p.count == 2 && match((p[0], p[1])))
        }
        bg.getAllTasks { tasks in
            for t in tasks {
                if let k = self.taskKey(t) { if match(k) { t.cancel() } } else { t.cancel() }
            }
        }
    }

    /// 任务的 `taskDescription` 是 "代|套 id|part"；代对不上（缓存整个清过）就不认。
    private func taskKey(_ t: URLSessionTask) -> (set: String, part: String)? {
        guard let d = t.taskDescription else { return nil }
        let p = d.split(separator: "|", maxSplits: 2).map(String.init)
        guard p.count == 3, Int(p[0]) == state.gen else { return nil }
        return (p[1], p[2])
    }

    private func mutateFile(_ set: String, _ part: String, _ f: (inout FileEntry) -> Void) {
        guard var e = state.sets[set], var files = e.files, let i = files.firstIndex(where: { $0.part == part }) else { return }
        f(&files[i])
        e.files = files
        state.sets[set] = e
    }

    private func averageBytes() -> Int {
        var n = 0, b = 0
        for e in state.sets.values {
            for f in e.files ?? [] where f.done && f.part.hasPrefix("p/") && f.bytes > 0 {
                n += 1
                b += f.bytes
            }
        }
        return n >= 5 ? b / n : Self.defaultAvg
    }

    private func freeBytes() -> Int64 {
        let v = try? root.deletingLastPathComponent().resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return v?.volumeAvailableCapacityForImportantUsage ?? Int64.max
    }

    private var stateURL: URL { root.appendingPathComponent("state.json") }

    private func load() {
        guard !loaded else { return }
        loaded = true
        let fm = FileManager.default
        try? fm.createDirectory(at: root, withIntermediateDirectories: true)
        var dirURL = root
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true                  // 不进 iCloud / 电脑备份
        try? dirURL.setResourceValues(rv)
        if let d = try? Data(contentsOf: stateURL) {
            if let s = try? JSONDecoder().decode(State.self, from: d) {
                state = s
            } else {
                // 读不懂（格式变了）：从头来，旧文件删掉
                try? fm.removeItem(at: root.appendingPathComponent("sets", isDirectory: true))
                state = State()
                state.gen = Int(Date().timeIntervalSince1970) % 1_000_000
            }
        }
    }

    private func save() {
        guard loaded, let d = try? JSONEncoder().encode(state) else { return }
        try? d.write(to: stateURL, options: .atomic)
    }

    // MARK: 网络小工具

    private func getData(_ origin: URL, _ path: String, _ cookie: String, _ done: @escaping (Int, Data?) -> Void) {
        guard let u = Self.resolve(path, origin) else { return q.async { done(0, nil) } }
        var r = URLRequest(url: u)
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.httpShouldHandleCookies = false
        r.cachePolicy = .reloadIgnoringLocalCacheData
        api.dataTask(with: r) { data, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            self.q.async { done(code, data) }
        }.resume()
    }

    private func getJSON(_ origin: URL, _ path: String, _ cookie: String, _ done: @escaping (Int, Any?) -> Void) {
        getData(origin, path, cookie) { code, data in
            done(code, data.flatMap { try? JSONSerialization.jsonObject(with: $0) })
        }
    }

    /// 这个通道的登录 Cookie 拼成的请求头；回调在 q 上。取不到回 nil。
    private func withCookie(_ origin: URL, _ done: @escaping (String?) -> Void) {
        if let c = cookieCache, Date().timeIntervalSince(c.at) < 120 { return done(c.value) }
        let host = origin.host ?? ""
        guard ShellConfig.isAppOrigin(scheme: origin.scheme ?? "", host: host, port: origin.port) else { return done(nil) }
        let account = Self.originString(origin)
        DispatchQueue.main.async {
            var finished = false
            let finish: (String?) -> Void = { h in
                guard !finished else { return }
                finished = true
                self.q.async {
                    if let h { self.cookieCache = (h, Date()) }
                    done(h)
                }
            }
            let inBackground = UIApplication.shared.applicationState == .background
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in
                let probe = origin.appendingPathComponent("api/sets")
                let picked = NativePlayer.cookies(all, matching: probe)
                if !picked.isEmpty {
                    let h = picked.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
                    Keychain.set(h, account: account)
                    self.q.async { self.log("cookies: \(picked.count) from the web view store, names=\(picked.map { $0.name }.sorted())") }
                    finish(h)
                } else if inBackground {
                    // 后台唤起时 Cookie 库偶尔还没读进来：用上次存在钥匙串里的那份
                    let k = Keychain.get(account: account)
                    self.q.async { self.log("cookies: store empty in background; keychain copy \(k == nil ? "missing" : "used")") }
                    finish(k)
                } else {
                    // 前台、库里确实没有：已经退出登录了，钥匙串那份也删掉
                    Keychain.remove(account: account)
                    self.q.async { self.log("cookies: none (signed out)") }
                    finish(nil)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                if !finished {
                    let k = Keychain.get(account: account)
                    self.q.async { self.log("cookies: store did not answer in 4s; keychain copy \(k == nil ? "missing" : "used")") }
                    finish(k)
                }
            }
        }
    }

    // MARK: 杂项

    private func log(_ s: String) {
        let line = ISO8601DateFormatter().string(from: Date()) + " " + s
        NSLog("[NWEB offline] %@", s)
        logLines.append(line)
        if logLines.count > 300 { logLines.removeFirst(logLines.count - 300) }
        // 后台唤起时没有网页可写诊断：另留一份文本日志（Documents/nweb-offline.log，超过 256 KB 截半）
        guard let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let f = dir.appendingPathComponent("nweb-offline.log")
        if let h = try? FileHandle(forWritingTo: f) {
            let end = (try? h.seekToEnd()) ?? 0
            if end > 256 * 1024 {
                try? h.close()
                if let d = try? Data(contentsOf: f) { try? d.suffix(128 * 1024).write(to: f) }
                if let h2 = try? FileHandle(forWritingTo: f) {
                    _ = try? h2.seekToEnd()
                    try? h2.write(contentsOf: Data((line + "\n").utf8))
                    try? h2.close()
                }
            } else {
                try? h.write(contentsOf: Data((line + "\n").utf8))
                try? h.close()
            }
        } else {
            try? Data((line + "\n").utf8).write(to: f)
        }
    }

    static func originString(_ u: URL) -> String {
        var s = (u.scheme ?? "https") + "://" + (u.host ?? "")
        if let p = u.port { s += ":\(p)" }
        return s
    }

    /// 接口给的地址（一般是相对的）→ 绝对地址；只收和通道同源的。
    static func resolve(_ s: String, _ origin: URL) -> URL? {
        guard let u = URL(string: s, relativeTo: origin)?.absoluteURL else { return nil }
        return originString(u) == originString(origin) ? u : nil
    }

    static func string(_ v: Any?) -> String? {
        if let s = v as? String { return s }
        if let n = v as? NSNumber { return n.stringValue }
        return nil
    }

    static func jsonString(_ o: Any) -> String {
        guard JSONSerialization.isValidJSONObject(o), let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) else { return "{}" }
        return s
    }

    static func jsonObject(_ s: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any]
    }

    static func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    static func iso(_ ms: Double?) -> Any {
        guard let ms else { return NSNull() }
        return ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    static func sniff(_ d: Data) -> String {
        let b = [UInt8](d.prefix(12))
        if b.count >= 3, b[0] == 0xFF, b[1] == 0xD8, b[2] == 0xFF { return "image/jpeg" }
        if b.count >= 4, b[0] == 0x89, b[1] == 0x50, b[2] == 0x4E, b[3] == 0x47 { return "image/png" }
        if b.count >= 12, b[0] == 0x52, b[1] == 0x49, b[2] == 0x46, b[3] == 0x46, b[8] == 0x57, b[9] == 0x45, b[10] == 0x42, b[11] == 0x50 { return "image/webp" }
        if b.count >= 4, b[0] == 0x47, b[1] == 0x49, b[2] == 0x46 { return "image/gif" }
        if b.count >= 12, b[4] == 0x66, b[5] == 0x74, b[6] == 0x79, b[7] == 0x70 { return "image/heic" }
        return "image/jpeg"
    }

    static func appStateName() -> String {
        var s = "?"
        let read = {
            switch UIApplication.shared.applicationState {
            case .active: s = "active"
            case .inactive: s = "inactive"
            case .background: s = "background"
            @unknown default: s = "unknown"
            }
        }
        if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
        return s
    }
}

/// 钥匙串里的一小段文字（通道的登录 Cookie 请求头）。设备解锁过一次后可读；不随备份迁移到别的设备。
enum Keychain {
    private static let service = "nweb.offline.cookie"

    private static func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func set(_ value: String, account: String) {
        let data = Data(value.utf8)
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let st = SecItemUpdate(base(account) as CFDictionary, attrs as CFDictionary)
        if st == errSecItemNotFound {
            var q = base(account)
            attrs.forEach { q[$0.key] = $0.value }
            SecItemAdd(q as CFDictionary, nil)
        }
    }

    static func get(account: String) -> String? {
        var q = base(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    static func remove(account: String) {
        SecItemDelete(base(account) as CFDictionary)
    }
}
