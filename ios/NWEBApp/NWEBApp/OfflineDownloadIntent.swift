import AppIntents
import Foundation

/// 离线下载的「长时间运行」入口（产品决定：iOS 27 的长时间运行的动作用于离线下载——现在是刷图套图，以后是视频离线）。
///
/// - iOS 27+：动作放进 `performBackgroundTask`，系统显示实时活动进度条、用户可取消；我们每秒上报进度（不报会被系统提前结束）。
/// - iOS 26：只有约 30 秒。这时动作只做一件事——让仓库取最新书架并把文件全部交给后台下载会话，然后返回；
///   之后的下载由系统的后台传输进程代做，不受动作时限约束（见 ios/OFFLINE.md）。
///
/// 和快捷指令那条线（ios-wt/intents）的约定：那边的 `AppShortcutsProvider` 是全 App 唯一的，这里**不**另建 provider；
/// 合并时如要给 Siri 口令，在那边的 provider 里加一条指向 `DownloadOfflineSetsIntent`。也可以直接调下面的
/// `OfflineDownloads.run(budget:report:)`（钩子），比如「打开刷图前先下一轮」。
enum OfflineDownloads {
    struct Outcome: Sendable {
        let code: String        // done / running / disabled / no_plan / auth / offline / paused / full / timeout
        let saved: Int          // 已存好的套数
        let wanted: Int         // 计划里的套数
    }

    /// 钩子：刷新一次计划并排下载，然后在预算内等它下完，期间每秒回报（已存好的文件数, 共几个文件）。
    /// 预算用完就返回 `running`——已经排进后台会话的下载照样继续。
    static func run(budget: TimeInterval, report: @escaping @Sendable (Int, Int) -> Void) async -> Outcome {
        _ = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            DispatchQueue.main.async { OfflineStore.shared.refresh(kind: "manual", wait: false) { c.resume(returning: $0) } }
        }
        let deadline = Date().addingTimeInterval(budget)
        var last: [String: Any] = [:]
        while true {
            last = await status()
            let (d, n) = counts(last)
            report(d, n)
            let st = last["st"] as? String ?? "idle"
            if st != "run" { break }
            if Date() >= deadline { break }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if Task.isCancelled { break }
        }
        let st = last["st"] as? String ?? "idle"
        let code: String
        switch st {
        case "done": code = "done"
        case "idle":                    // 没在下，但可能还有没齐的套（等重试）：交给后台会话 / 下一轮
            let want = last["want"] as? Int ?? 0, ok = last["okCount"] as? Int ?? 0
            code = want == 0 ? "no_plan" : (ok < want ? "running" : "done")
        case "run": code = Date() >= deadline ? "timeout" : "running"
        case "off": code = "disabled"
        case "auth": code = "auth"
        case "offline": code = "offline"
        case "paused": code = "paused"
        case "full": code = "full"
        default: code = st
        }
        return Outcome(code: code, saved: last["okCount"] as? Int ?? 0, wanted: last["want"] as? Int ?? 0)
    }

    private static func status() async -> [String: Any] {
        await withCheckedContinuation { c in
            DispatchQueue.main.async { OfflineStore.shared.status(uid: nil) { c.resume(returning: $0) } }
        }
    }

    /// 状态里每套的 d / n 加总（文件数）。
    private static func counts(_ s: [String: Any]) -> (Int, Int) {
        var d = 0, n = 0
        if let sets = s["sets"] as? [String: Any] {
            for case let v as [String: Any] in sets.values { d += v["d"] as? Int ?? 0; n += v["n"] as? Int ?? 0 }
        } else if let sets = s["sets"] as? [[String: Any]] {
            for v in sets { d += v["d"] as? Int ?? 0; n += v["n"] as? Int ?? 0 }
        }
        return (d, n)
    }
}

struct DownloadOfflineSetsIntent: AppIntent, ProgressReportingIntent {
    static let title: LocalizedStringResource = "Download Photo Sets for Offline"
    static let description = IntentDescription(
        "Saves the unfinished photo sets to this device so they can be browsed without a connection. On iOS 27 it keeps running with a progress bar you can cancel; on earlier versions it hands the downloads to the system and finishes them in the background.",
        categoryName: "Offline",
        searchKeywords: ["offline", "download", "photo sets", "cache"],
        resultValueName: "Offline Result")
    static let supportedModes: IntentModes = .background

    static var parameterSummary: some ParameterSummary { Summary("Download photo sets for offline") }

    /// iOS 26：留 5 秒收尾。
    static let shortBudget: TimeInterval = 25
    /// iOS 27 长时间运行：一轮最多等这么久（苹果没给上限数字；之后的由后台会话继续）。
    static let longBudget: TimeInterval = 1800

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let outcome: OfflineDownloads.Outcome
        if #available(iOS 27.0, *) {
            outcome = try await performBackgroundTask { await run(budget: Self.longBudget) }
        } else {
            outcome = await run(budget: Self.shortBudget)
        }
        return .result(value: outcome.code, dialog: IntentDialog(stringLiteral: Self.dialog(outcome)))
    }

    func run(budget: TimeInterval) async -> OfflineDownloads.Outcome {
        progress.localizedDescription = String(localized: "Saving photo sets")
        progress.totalUnitCount = 1
        let p = progress
        return await OfflineDownloads.run(budget: budget) { d, n in
            p.totalUnitCount = Int64(max(n, 1))
            p.completedUnitCount = Int64(min(d, max(n, 1)))
        }
    }

    static func dialog(_ o: OfflineDownloads.Outcome) -> String {
        switch o.code {
        case "done": return String(localized: "All \(o.wanted) photo sets are saved on this device.")
        case "running", "timeout": return String(localized: "\(o.saved) of \(o.wanted) photo sets saved; the rest keep downloading in the background.")
        case "no_plan": return String(localized: "Open Photos › 刷图 once so NWEB knows which sets to save.")
        case "disabled": return String(localized: "Automatic offline caching is turned off in settings.")
        case "auth": return String(localized: "Sign in again in NWEB to continue saving.")
        case "offline": return String(localized: "No connection to the server.")
        case "paused": return String(localized: "Waiting for Wi‑Fi.")
        case "full": return String(localized: "The offline cache is full.")
        default: return o.code
        }
    }
}

@available(iOS 27.0, *)
extension DownloadOfflineSetsIntent: LongRunningIntent {}
