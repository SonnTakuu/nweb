import AppIntents
import Foundation

/// 视频离线的「长时间运行」动作（产品决定：iOS 27 的长时间运行的动作用于离线下载）。和套图的
/// `DownloadOfflineSetsIntent`（OfflineDownloadIntent.swift）是兄弟，形状一样：
/// - iOS 27+：放进 `performBackgroundTask`，灵动岛 / 锁屏显示进度（已下的 MB / 共要下的 MB），可以取消；一轮最多等 30 分钟。
/// - iOS 26：约 30 秒。只做「补新集、取智能片单、把文件交给系统的后台下载」，然后返回；下载由系统接着做。
/// 不传视频 = 把已经排着的（手动＋智能）下完；传了视频 = 先把它（这一部 / 这一季 / 整部剧）加进手动缓存。
/// 快捷指令的 provider 在 Intents/NWEBIntents.swift（全 App 唯一），这里不另建；要 Siri 口令时在那边加一条。
enum VideoDownloads {
    struct Outcome: Sendable {
        let code: String        // done / running / timeout / nothing / auth / offline / paused / full / failed / demo_channel / no_origin
        let doneMB: Int
        let totalMB: Int
    }

    /// 钩子：刷新一次（补新集、按需取智能片单、排下载），然后在预算内等，每秒回报（已下 MB, 共 MB）。
    static func run(budget: TimeInterval, refreshSmart: Bool, report: @escaping @Sendable (Int, Int) -> Void) async -> Outcome {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            VideoStore.shared.backgroundRun(kind: "intent", wait: false) { _ in c.resume() }
        }
        if refreshSmart {
            _ = await withCheckedContinuation { (c: CheckedContinuation<String, Never>) in
                VideoStore.shared.smartRefreshNow { c.resume(returning: $0) }
            }
        }
        let deadline = Date().addingTimeInterval(budget)
        var last = (Int64(0), Int64(0), 0, "idle")
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        while true {
            last = await counts()
            report(Int(last.0 / VideoStore.MB), Int(last.1 / VideoStore.MB))
            if last.2 == 0 && last.3 != "run" { break }
            if Date() >= deadline || Task.isCancelled { break }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
        let code: String
        switch last.3 {
        case "done": code = "done"
        case "idle": code = last.1 == 0 ? "nothing" : (last.0 >= last.1 ? "done" : "running")
        case "run": code = Date() >= deadline ? "timeout" : "running"
        case "auth", "offline", "paused", "full": code = last.3
        default: code = last.3
        }
        return Outcome(code: code, doneMB: Int(last.0 / VideoStore.MB), totalMB: Int(last.1 / VideoStore.MB))
    }

    /// 把一个视频（及它所在的季 / 整部剧）加进手动缓存。剧集的 id 要先问一次条目详情才知道。
    static func enqueue(itemId: String, scope: VideoOfflineScope) async -> String? {
        guard VideoStore.safeID(itemId) else { return "bad_request" }
        if scope == .item {
            return await call(["kind": "item", "id": itemId])
        }
        // 季 / 整部：用条目详情找到剧 id 和第几季（VideoEntity 里只有剧名）
        guard let api = try? await NWEBAPI.current(), let d = try? await api.get("api/videos/item/\(itemId)") else { return "auth" }
        let kind = d["kind"] as? String
        let seriesId = kind == "series" ? itemId : (d["seriesId"] as? String)
        guard let sid = seriesId else { return await call(["kind": "item", "id": itemId]) }
        if scope == .series { return await call(["kind": "series", "id": sid, "title": d["seriesName"] as? String ?? d["title"] as? String ?? ""]) }
        guard let season = (d["season"] as? NSNumber)?.intValue else { return await call(["kind": "series", "id": sid]) }
        return await call(["kind": "season", "id": sid, "season": season, "title": d["seriesName"] as? String ?? ""])
    }

    private static func call(_ p: [String: Any]) async -> String? {
        await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
            VideoStore.shared.enqueue(origin: nil, payload: p) { c.resume(returning: $0["error"] as? String) }
        }
    }

    private static func counts() async -> (Int64, Int64, Int, String) {
        await withCheckedContinuation { c in
            VideoStore.shared.progressCounts { d, n, a, st in c.resume(returning: (d, n, a, st)) }
        }
    }
}

enum VideoOfflineScope: String, AppEnum {
    case item, season, series
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Download Scope"
    static let caseDisplayRepresentations: [VideoOfflineScope: DisplayRepresentation] = [
        .item: "Just This Video",
        .season: "The Whole Season",
        .series: "The Whole Series",
    ]
}

struct DownloadVideosForOfflineIntent: AppIntent, ProgressReportingIntent {
    static let title: LocalizedStringResource = "Download Videos for Offline"
    static let description = IntentDescription(
        "Saves videos to this device so they play without a connection: the video you pass (or its season, or the whole series), plus everything already queued and, if Smart Downloads is on, what NWEB recommends. On iOS 27 it keeps running with a progress bar you can cancel; on earlier versions it hands the downloads to the system and they finish in the background.",
        categoryName: "Offline",
        searchKeywords: ["offline", "download", "video", "movie", "episode", "season", "smart"],
        resultValueName: "Offline Result")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Video", description: "A video from Search Videos. Leave empty to finish what is already queued.")
    var video: VideoEntity?

    @Parameter(title: "Download", description: "Just this video, its season, or the whole series.", default: .item)
    var scope: VideoOfflineScope

    @Parameter(title: "Refresh Smart Downloads", description: "Also ask NWEB for fresh recommendations when Smart Downloads is on.", default: true)
    var refreshSmart: Bool

    static var parameterSummary: some ParameterSummary {
        When(\.$video, .hasAnyValue) {
            Summary("Download \(\.$video) for offline") { \.$scope; \.$refreshSmart }
        } otherwise: {
            Summary("Download queued videos for offline") { \.$video; \.$refreshSmart }
        }
    }

    static let shortBudget: TimeInterval = 25
    static let longBudget: TimeInterval = 1800

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        if let v = video, let err = await VideoDownloads.enqueue(itemId: v.id, scope: scope) {
            if err == "demo_channel" { throw NWEBIntentError.demoChannel }
            if err == "auth" || err == "no_origin" { throw NWEBIntentError.notSignedIn }
            throw NWEBIntentError.server(err)
        }
        let outcome: VideoDownloads.Outcome
        if #available(iOS 27.0, *) {
            outcome = try await performBackgroundTask { await run(budget: Self.longBudget) }
        } else {
            outcome = await run(budget: Self.shortBudget)
        }
        return .result(value: outcome.code, dialog: IntentDialog(stringLiteral: Self.dialog(outcome)))
    }

    func run(budget: TimeInterval) async -> VideoDownloads.Outcome {
        progress.localizedDescription = String(localized: "Saving videos")
        progress.totalUnitCount = 1
        let p = progress
        return await VideoDownloads.run(budget: budget, refreshSmart: refreshSmart) { d, n in
            p.totalUnitCount = Int64(max(n, 1))
            p.completedUnitCount = Int64(min(d, max(n, 1)))
        }
    }

    static func dialog(_ o: VideoDownloads.Outcome) -> String {
        let size = String(localized: "\(o.doneMB) of \(o.totalMB) MB")
        switch o.code {
        case "done": return String(localized: "All queued videos are saved on this device.")
        case "running", "timeout": return String(localized: "Saved so far: \(size). The rest keeps downloading in the background.")
        case "nothing": return String(localized: "Nothing to download. Add a video, a season or a series, or turn on Smart Downloads.")
        case "auth": return String(localized: "Sign in again in NWEB to continue saving.")
        case "offline": return String(localized: "No connection to the server.")
        case "paused": return String(localized: "Waiting for Wi‑Fi, or the downloads are paused.")
        case "full": return String(localized: "Not enough space: the download limit or the device is full.")
        default: return o.code
        }
    }
}

@available(iOS 27.0, *)
extension DownloadVideosForOfflineIntent: LongRunningIntent {}
