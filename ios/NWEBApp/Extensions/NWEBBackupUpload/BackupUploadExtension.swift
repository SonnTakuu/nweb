import ExtensionFoundation
import Foundation
import Photos

/// 苹果的「照片后台上传扩展」（PhotoKit Background Resource Upload，iOS 27 协议）。
/// 文档：https://developer.apple.com/documentation/photokit/uploading-asset-resources-in-the-background
///
/// 系统挑时机（网络、电量、设备空闲）叫我们起来；我们只「登记要传哪些资源、传到哪、带什么头」，真正的上传由系统做，
/// 锁屏、切到别的 App 时也继续；iCloud 原件由系统先下载。每次被叫起来有运行时限（苹果没给数字），所以每次只做一点：
/// ① 确认（acknowledge）已结束的任务、记下结果 → ② 重试可重试的失败 → ③ 补登记新任务，直到在途上限（jobLimit）。
///
/// 凭据：App 在开启扩展时向 NWEB 后端换的「设备备份令牌」，放在 App 与扩展共享的钥匙串分组里（account = 本扩展的上传根地址），
/// 同一条里还有相册选择。扩展读不到 App 的账本：自己在容器里记一份很小的状态（变化令牌、待登记清单、任务 ↔ 资源）。
/// 服务器要求（续传协议、OPTIONS 探测、104 响应）见 nweb-backend/docs/17-照片后台上传-服务端要求.md。
@main
final class BackupUploadExtension: PHBackgroundResourceUploadJobExtension {
    required init() {}

    private let stopFlag = StopFlag()

    func processJobs() async -> PHBackgroundResourceUploadProcessingResult {
        let log = ExtLog()
        guard let base = Bundle.main.object(forInfoDictionaryKey: "BackgroundUploadURLBase") as? String,
              let baseURL = URL(string: base) else { log.write("no BackgroundUploadURLBase"); return .failure }
        guard let cfg = ExtKeychain.config(account: base), let token = cfg["token"] as? String, !token.isEmpty else {
            log.write("no device token in shared keychain; nothing to do")
            return .completed
        }
        let settings = cfg["settings"] as? [String: Any] ?? [:]
        guard (settings["enabled"] as? Bool) ?? true else { return .completed }
        // 跟随手机相册（docs/34 §7）：主 App 换令牌时服务器开着原片必传 → 钥匙串里有 protocol=2 与 P 登记的设备 / epoch
        Self.p2 = (cfg["protocol"] as? Int) == 2 ? (cfg["phoneDevice"] as? String ?? "", (cfg["phoneEpoch"] as? Int) ?? 1) : nil
        // Apple only grants the background resource-upload path for the full
        // library.  If permission was later reduced, do not silently enqueue
        // a partial set; the App can ask the user to restore access next time.
        guard PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized else {
            log.write("full photo-library access required")
            return .completed
        }
        var st = ExtState.load()
        let lib = PHPhotoLibrary.shared()
        var progressed = false
        defer { st.save() }

        do {
            // ① 确认已结束的任务（成功 / 失败都要确认，否则占着在途名额）
            let ack = PHAssetResourceUploadJob.fetchJobs(action: .acknowledge, options: nil)
            if ack.count > 0 {
                var jobs: [PHAssetResourceUploadJob] = []
                for i in 0..<ack.count { jobs.append(ack.object(at: i)) }
                for j in jobs {
                    let key = st.jobs.removeValue(forKey: j.localIdentifier)
                    if j.state == .succeeded {
                        st.uploaded += 1
                        ExtKeychain.markUpload(account: base)
                        log.write("ok \(key ?? "?") asset=\(j.responseHeaderFields?["x-nweb-asset-id"] ?? "-") status=\(j.responseHeaderFields?["x-nweb-status"] ?? "-")")
                    } else {
                        st.failed += 1
                        let code = (j.error as NSError?)?.code ?? 0
                        log.write("failed \(key ?? "?") err=\(code)")
                        if let key, Self.transient(j.error) { st.pending.append(key) }   // 可恢复的：放回待登记，下次换新目标再传
                    }
                }
                try await lib.performChanges {
                    for j in jobs { PHAssetResourceUploadJobChangeRequest(for: j)?.acknowledge() }
                }
                progressed = true
            }

            // ② 重试（系统只给每个失败任务一次重试机会；带上新的请求头）
            let retry = PHAssetResourceUploadJob.fetchJobs(action: .retry, options: nil)
            if retry.count > 0 {
                var jobs: [PHAssetResourceUploadJob] = []
                for i in 0..<retry.count { jobs.append(retry.object(at: i)) }
                try await lib.performChanges {
                    for j in jobs {
                        guard let req = PHAssetResourceUploadJobChangeRequest(for: j) else { continue }
                        if Self.transient(j.error), let res = PHAssetResource.assetResource(forUploadJob: j),
                           let key = st.jobs[j.localIdentifier] {
                            req.retry(destination: Self.request(baseURL, token: token, resource: res, key: key))
                        } else {
                            req.acknowledge()
                        }
                    }
                }
                progressed = true
            }

            // ③ 补待登记清单：第一次全量（按相册选择），之后只看变化令牌之后的新增 / 修改
            if st.pending.isEmpty {
                st.pending = Self.collect(lib: lib, settings: settings, state: &st, log: log)
            }

            // ④ 登记新任务，直到在途上限
            while !st.pending.isEmpty, !stopFlag.isSet {
                let key = st.pending.removeFirst()
                guard let (_, res) = Self.resolve(key) else { continue }
                let dest = Self.request(baseURL, token: token, resource: res, key: key)
                do {
                    var jobId: String?
                    try await lib.performChanges {
                        let r = PHAssetResourceUploadJobChangeRequest.creationRequestForJob(destination: dest, resource: res)
                        jobId = r.placeholderForCreatedAssetResourceUploadJob?.localIdentifier
                    }
                    guard let jobId else {
                        // A nil placeholder means the system did not retain the
                        // registration.  Keep the resource for the next wake;
                        // losing it here would be a silent, permanent gap.
                        st.pending.insert(key, at: 0)
                        return .processing
                    }
                    st.jobs[jobId] = key
                    progressed = true
                } catch let e as NSError where e.domain == PHPhotosErrorDomain && e.code == PHPhotosError.Code.limitExceeded.rawValue {
                    st.pending.insert(key, at: 0)                 // 名额满了：放回去，等系统传完再叫我们
                    return .processing
                }
            }
        } catch let e as NSError where e.domain == PHPhotosErrorDomain && e.code == PHPhotosError.Code.limitExceeded.rawValue {
            return .processing
        } catch {
            log.write("error \((error as NSError).domain) \((error as NSError).code)")
            return progressed ? .processing : .failure
        }
        if stopFlag.isSet { return .processing }
        return (st.pending.isEmpty && st.jobs.isEmpty) ? .completed : .processing
    }

    func willTerminate() async {
        stopFlag.set()
    }

    // MARK: 辅助

    /// 协议 2 的设备与 epoch（nil = 协议 1，行为与原来一样）。只在 processJobs 里设置。
    nonisolated(unsafe) static var p2: (device: String, epoch: Int)?

    static func transient(_ error: Error?) -> Bool {
        guard let e = error as NSError?, e.domain == NSURLErrorDomain else { return false }
        switch e.code {
        case NSURLErrorBadServerResponse, NSURLErrorUserAuthenticationRequired, NSURLErrorUserCancelledAuthentication: return false
        default: return true
        }
    }

    /// 本机资源键（与 App 的账本同一格式：localIdentifier|种类）→ 资源。
    static func resolve(_ key: String) -> (PHAsset, PHAssetResource)? {
        let parts = key.split(separator: "|", maxSplits: 1).map(String.init)
        guard parts.count == 2, let a = PHAsset.fetchAssets(withLocalIdentifiers: [parts[0]], options: nil).firstObject else { return nil }
        let res = PHAssetResource.assetResources(for: a)
        let r: PHAssetResource?
        if p2 != nil {
            // 协议 2：不带后缀 = 原片（.photo / .video / .pairedVideo），「~cur」= 编辑过的当前版（fullSize*）
            let cur = parts[1].hasSuffix("~cur"), base = cur ? String(parts[1].dropLast(4)) : parts[1]
            let t: PHAssetResourceType
            switch base {
            case "video": t = cur ? .fullSizeVideo : .video
            case "live-video": t = cur ? .fullSizePairedVideo : .pairedVideo
            default: t = cur ? .fullSizePhoto : .photo
            }
            return res.first(where: { $0.type == t }).map { (a, $0) }
        }
        switch parts[1] {
        case "video": r = res.first(where: { $0.type == .fullSizeVideo }) ?? res.first(where: { $0.type == .video })
        case "live-video": r = res.first(where: { $0.type == .fullSizePairedVideo }) ?? res.first(where: { $0.type == .pairedVideo })
        default: r = res.first(where: { $0.type == .fullSizePhoto }) ?? res.first(where: { $0.type == .photo })
        }
        return r.map { (a, $0) }
    }

    static func keys(for a: PHAsset) -> [String] {
        var base: [String]
        if a.mediaType == .video { base = [a.localIdentifier + "|video"] }
        else if a.mediaType != .image { return [] }
        else if a.mediaSubtypes.contains(.photoLive) { base = [a.localIdentifier + "|live-photo", a.localIdentifier + "|live-video"] }
        else { base = [a.localIdentifier + "|photo"] }
        guard p2 != nil else { return base }
        // 协议 2：编辑过的另传当前版（与主 App 的 PhoneSyncEngine.picks 同口径）
        let res = PHAssetResource.assetResources(for: a)
        let edited = res.contains { [.adjustmentData, .fullSizePhoto, .fullSizeVideo, .fullSizePairedVideo].contains($0.type) }
        if edited { base += base.map { $0 + "~cur" } }
        return base.filter { resolve($0) != nil }
    }

    static func collect(lib: PHPhotoLibrary, settings: [String: Any], state st: inout ExtState, log: ExtLog) -> [String] {
        let include = settings["include"] as? [String] ?? ["all"]
        let exclude = Set(idsIn(settings["exclude"] as? [String] ?? []))
        // The containing App may pass this while the backup worker is rolling
        // out "wait N seconds after capture".  Keep the change token moving,
        // but retain not-yet-eligible resources in the extension's state so a
        // later system wake cannot lose them.
        let delay = max(0, min((settings["delaySeconds"] as? NSNumber)?.doubleValue ?? 0, 7 * 24 * 3600))
        let now = Date().timeIntervalSince1970
        let includeSet: Set<String>? = include.contains("all") ? nil : Set(idsIn(include))
        var out: [(Double, String)] = []
        var queued = Set(st.pending).union(st.jobs.values)
        var delayed = st.delayed

        func add(_ key: String, asset: PHAsset) {
            guard !queued.contains(key), !exclude.contains(asset.localIdentifier) else { return }
            if let inc = includeSet, !inc.contains(asset.localIdentifier) { return }
            // "拍完多久" is measured from the capture timestamp.  A few
            // imported assets have no creationDate; only then fall back to
            // modificationDate, rather than letting an edit restart the wait.
            let captured = asset.creationDate?.timeIntervalSince1970
                ?? asset.modificationDate?.timeIntervalSince1970
                ?? now
            if delay > 0, captured + delay > now {
                // Store the capture time, not a readyAt value.  If the user
                // shortens the delay before the next wake, the new setting is
                // effective immediately on that wake.
                delayed[key] = captured
                return
            }
            queued.insert(key)
            out.append((captured, key))
        }

        // A previous pass may have seen the asset but deliberately kept it
        // behind the delay.  Re-check those keys on every wake, independently
        // of the persistent-change token.
        for (key, captured) in Array(delayed) where captured + delay <= now {
            delayed.removeValue(forKey: key)
            guard let (asset, _) = resolve(key) else { continue }
            add(key, asset: asset)
        }

        var usedToken = false
        if let tok = st.changeToken() {
            if let changes = try? lib.fetchPersistentChanges(since: tok) {
                var touched = Set<String>()
                for ch in changes {
                    if let d = try? ch.changeDetails(for: PHObjectType.asset) { touched.formUnion(d.insertedLocalIdentifiers); touched.formUnion(d.updatedLocalIdentifiers) }
                }
                PHAsset.fetchAssets(withLocalIdentifiers: Array(touched), options: nil).enumerateObjects { a, _, _ in
                    for k in keys(for: a) { add(k, asset: a) }
                }
                usedToken = true
            }
        }
        if !usedToken {
            let opts = PHFetchOptions()
            opts.predicate = NSPredicate(format: "mediaType == %d OR mediaType == %d", PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue)
            var fetches: [PHFetchResult<PHAsset>] = []
            if include.contains("all") { fetches = [PHAsset.fetchAssets(with: opts)] }
            else { PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: include, options: nil).enumerateObjects { c, _, _ in fetches.append(PHAsset.fetchAssets(in: c, options: opts)) } }
            var seen = Set<String>()
            for f in fetches {
                f.enumerateObjects { a, _, _ in
                    guard !exclude.contains(a.localIdentifier), seen.insert(a.localIdentifier).inserted else { return }
                    for k in keys(for: a) { add(k, asset: a) }
                }
            }
        }
        st.delayed = delayed
        st.setChangeToken(lib.currentChangeToken)
        log.write("collect: \(out.count) resources (\(usedToken ? "changes" : "full"))")
        return out.sorted { $0.0 > $1.0 }.map { $0.1 }                     // 新的在前
    }

    static func idsIn(_ collections: [String]) -> [String] {
        let ids = collections.filter { $0 != "all" }
        guard !ids.isEmpty else { return [] }
        var out: [String] = []
        PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: ids, options: nil).enumerateObjects { c, _, _ in
            PHAsset.fetchAssets(in: c, options: nil).enumerateObjects { a, _, _ in out.append(a.localIdentifier) }
        }
        return out
    }

    /// 上传请求：与 App 的驱动 A 同一个接口（13 §6.7），凭据换成设备令牌。请求体由系统填（资源的原始字节）。
    static func request(_ base: URL, token: String, resource r: PHAssetResource, key: String) -> URLRequest {
        var q = URLRequest(url: base.appendingPathComponent("api/photos/backup/assets"))
        q.httpMethod = "POST"
        q.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        q.setValue(r.uniformTypeIdentifier, forHTTPHeaderField: "X-NWEB-UTI")
        q.setValue((r.filename ?? "file").addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file", forHTTPHeaderField: "X-NWEB-Filename")
        let parts = key.split(separator: "|", maxSplits: 1).map(String.init)
        if parts.count == 2 {
            q.setValue(parts[0], forHTTPHeaderField: "X-NWEB-Local-Id")
            q.setValue(parts[1], forHTTPHeaderField: "X-NWEB-Resource")
            if parts[1].hasPrefix("live") { q.setValue(parts[0], forHTTPHeaderField: "X-NWEB-Live") }
            if let a = PHAsset.fetchAssets(withLocalIdentifiers: [parts[0]], options: nil).firstObject {
                let iso = ISO8601DateFormatter()
                q.setValue(iso.string(from: a.creationDate ?? Date()), forHTTPHeaderField: "X-NWEB-Created")
                q.setValue(iso.string(from: a.modificationDate ?? a.creationDate ?? Date()), forHTTPHeaderField: "X-NWEB-Modified")
                if a.isFavorite { q.setValue("1", forHTTPHeaderField: "X-NWEB-Favorite") }
                if a.mediaSubtypes.contains(.photoScreenshot) { q.setValue("screenshot", forHTTPHeaderField: "X-NWEB-Subtype") }   // 首页「要不要清理」认截图/录屏用
                else if a.mediaSubtypes.contains(.videoScreenRecording) { q.setValue("screen-recording", forHTTPHeaderField: "X-NWEB-Subtype") }
            }
        }
        q.setValue("ext", forHTTPHeaderField: "X-NWEB-Driver")
        if let p2, parts.count == 2 {
            // 协议 2 的头。扩展拿不到账本里的修订号，固定发 1（主 App complete 时以自己的修订为准，旧修订只记资源回执，§7）；
            // 也拿不到「实际字节数」（请求体由系统读、PhotoKit 的 fileSize 是私有的）：X-NWEB-Resource-Bytes 不发——见 PHONESYNC-NATIVE.md「约定问题」
            let cur = parts[1].hasSuffix("~cur")
            q.setValue("2", forHTTPHeaderField: "X-NWEB-Backup-Protocol")
            q.setValue(cur ? String(parts[1].dropLast(4)) : parts[1], forHTTPHeaderField: "X-NWEB-Resource")
            q.setValue(cur ? "current" : "original", forHTTPHeaderField: "X-NWEB-Version")
            q.setValue(p2.device, forHTTPHeaderField: "X-NWEB-Phone-Device")
            q.setValue(String(p2.epoch), forHTTPHeaderField: "X-NWEB-Phone-Epoch")
            q.setValue("1", forHTTPHeaderField: "X-NWEB-Manifest-Revision")
            if parts[1].hasPrefix("live") { q.setValue(parts[0], forHTTPHeaderField: "X-NWEB-Live") }
        }
        return q
    }
}

// MARK: - 小件

final class StopFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var v = false
    func set() { lock.lock(); v = true; lock.unlock() }
    var isSet: Bool { lock.lock(); defer { lock.unlock() }; return v }
}

/// 扩展自己的状态（容器里一个小 JSON）。
struct ExtState: Codable {
    var token: String?
    var pending: [String] = []
    var jobs: [String: String] = [:]          // 系统任务 id → 资源键
    /// Resource key → capture Unix time; the current delay setting is applied
    /// again on every wake so a shortened setting takes effect immediately.
    /// Kept separately from `pending` so the persistent-change token can move
    /// without dropping a new photo during a delayed window.
    var delayed: [String: Double] = [:]
    var uploaded = 0
    var failed = 0

    private enum CodingKeys: String, CodingKey {
        case token, pending, jobs, delayed, uploaded, failed
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = try c.decodeIfPresent(String.self, forKey: .token)
        pending = try c.decodeIfPresent([String].self, forKey: .pending) ?? []
        jobs = try c.decodeIfPresent([String: String].self, forKey: .jobs) ?? [:]
        delayed = try c.decodeIfPresent([String: Double].self, forKey: .delayed) ?? [:]
        uploaded = try c.decodeIfPresent(Int.self, forKey: .uploaded) ?? 0
        failed = try c.decodeIfPresent(Int.self, forKey: .failed) ?? 0
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(token, forKey: .token)
        try c.encode(pending, forKey: .pending)
        try c.encode(jobs, forKey: .jobs)
        try c.encode(delayed, forKey: .delayed)
        try c.encode(uploaded, forKey: .uploaded)
        try c.encode(failed, forKey: .failed)
    }

    static var url: URL {
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d.appendingPathComponent("nweb-backup-ext.json")
    }

    static func load() -> ExtState {
        guard let d = try? Data(contentsOf: url), let s = try? JSONDecoder().decode(ExtState.self, from: d) else { return ExtState() }
        return s
    }

    func save() { if let d = try? JSONEncoder().encode(self) { try? d.write(to: Self.url, options: .atomic) } }

    func changeToken() -> PHPersistentChangeToken? {
        guard let t = token, let d = Data(base64Encoded: t) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: d)
    }

    mutating func setChangeToken(_ t: PHPersistentChangeToken) {
        token = (try? NSKeyedArchiver.archivedData(withRootObject: t, requiringSecureCoding: true))?.base64EncodedString()
    }
}

/// 只读：App 开启扩展时写进共享钥匙串的那一条（令牌 + 相册选择）。值不写日志。
enum ExtKeychain {
    static func config(account: String) -> [String: Any]? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "NWEBSharedKeychainGroup") as? String, !g.isEmpty, !g.hasPrefix(".") else { return nil }
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "nweb.backup.device",
                                kSecAttrAccount as String: account, kSecAttrAccessGroup as String: g,
                                kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }

    /// Record a real PhotoKit success beside the shared token.  The containing
    /// app reads this when deciding whether today's reminder has already been
    /// satisfied; `/check` skips never call this method.
    static func markUpload(account: String, date: Date = Date()) {
        guard var value = config(account: account),
              let group = Bundle.main.object(forInfoDictionaryKey: "NWEBSharedKeychainGroup") as? String,
              !group.isEmpty, !group.hasPrefix(".") else { return }
        var calendar = Calendar.autoupdatingCurrent
        calendar.timeZone = .autoupdatingCurrent
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        value["lastUploadLocalDate"] = String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
        value["lastUploadAt"] = ISO8601DateFormatter().string(from: date)
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "nweb.backup.device",
                                    kSecAttrAccount as String: account,
                                    kSecAttrAccessGroup as String: group]
        SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    }
}

/// 扩展的文本日志（容器里，超过 128 KB 截半）。只记资源键、状态码，不记令牌。
struct ExtLog {
    func write(_ s: String) {
        NSLog("[NWEB backup-ext] %@", s)
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let f = d.appendingPathComponent("nweb-backup-ext.log")
        let line = Data((ISO8601DateFormatter().string(from: Date()) + " " + s + "\n").utf8)
        if let h = try? FileHandle(forWritingTo: f) { _ = try? h.seekToEnd(); try? h.write(contentsOf: line); try? h.close() }
        else { try? line.write(to: f) }
        if ((try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) > 128 * 1024, let all = try? Data(contentsOf: f) { try? all.suffix(64 * 1024).write(to: f) }
    }
}
