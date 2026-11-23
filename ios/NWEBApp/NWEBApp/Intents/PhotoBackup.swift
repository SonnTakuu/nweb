import AppIntents
import BackgroundTasks
import Foundation
import Photos
import UIKit

/// 「备份照片」动作 + 备份引擎的接口。
///
/// 时间上的事实（详见 ios/SHORTCUTS-BACKGROUND-POLICY.md）：
/// - 动作在后台运行，系统给约 30 秒；iOS 27 起可以用「长时间运行」的写法延长（要一直报进度，上限苹果没写）。
/// - 所以动作只做「找出新照片 → 导出 → 交给系统排队上传 → 报告排了几张」，上传本身由后台 URLSession 在动作结束后继续。
/// - 没排完的：登记一个「充电且空闲时」的处理型任务来补。
///
/// 引擎（读相册、去重、导出、传到哪里、怎么传）取决于 Immich 接入的设计（nweb-backend/docs/12–14），
/// 接口照那份设计的 §5.9；这里只有一个**占位实现**，不发明上传协议。

enum PhotoBackupOutcome: Equatable {
    case queued(count: Int, remaining: Int)
    case nothingNew
    case needsPermission            // 还没允许访问照片，或被拒绝
    case needsUnlock                // 设备锁着，读不到
    case notSignedIn
    case notConfigured              // 还没在 NWEB 里开备份 / 没绑定照片账号
    case demoChannel
    case engineNotReady(newItems: Int)   // 占位引擎：只数了数，没传
    case blocked(String)            // 引擎报的其它阻塞原因（no_space、account_changed…）

    /// 给快捷指令后续步骤判断用的代码。
    var code: String {
        switch self {
        case .queued: return "queued"
        case .nothingNew: return "nothing_new"
        case .needsPermission: return "needs_permission"
        case .needsUnlock: return "needs_unlock"
        case .notSignedIn: return "not_signed_in"
        case .notConfigured: return "not_configured"
        case .demoChannel: return "demo_channel"
        case .engineNotReady: return "engine_not_ready"
        case .blocked(let why): return "blocked_" + why
        }
    }

    var count: Int {
        switch self {
        case .queued(let n, _): return n
        case .engineNotReady(let n): return n
        default: return 0
        }
    }

    var dialog: IntentDialog {
        switch self {
        case .queued(let n, let rest):
            return rest > 0 ? "Queued \(n) items for backup. \(rest) more will follow." : "Queued \(n) items for backup."
        case .nothingNew: return "Nothing new to back up."
        case .needsPermission: return "NWEB can't read your photos yet. Open NWEB and allow photo access."
        case .needsUnlock: return "The device is locked, so photos can't be read. Backup will run after you unlock."
        case .notSignedIn: return "You're not signed in. Open NWEB and sign in first."
        case .notConfigured: return "Photo backup isn't set up yet. Open NWEB and turn it on in settings."
        case .demoChannel: return "This copy of NWEB is on the demo channel, which has no real server."
        case .engineNotReady(let n): return "Found \(n) new items, but the backup uploader isn't connected yet."
        case .blocked: return "Backup can't run right now. Open NWEB to see why."
        }
    }
}

// MARK: - 引擎接口：照 nweb-backend/docs/13-Immich接入-架构与接口约定.md §5.9 写的，名字和形状不要在这边改

/// 引擎状态里我用到的那几项。完整的 `BackupStatus`（13 §5.8）由备份引擎那条线定义；它接进来时用它的结构体替换这个。
struct BackupStatus {
    var supported: Bool
    var enabled: Bool
    /// full | limited | denied | undetermined
    var permission: String
    /// nil | not_logged_in | not_bound | permission | no_space | account_changed
    var blockedBy: String?
}

struct BackupRunResult {
    let queued: Int
    let uploaded: Int
    let remaining: Int
    let blockedBy: String?
}

protocol PhotoBackupEngine {
    func status() async -> BackupStatus
    /// 扫一遍、把候选排进后台传输；budget = nil 表示调用方不限时。
    func runOnce(budget: TimeInterval?) async -> BackupRunResult
    func pause() async
    func resume() async
}

/// ⚠️ 占位实现：只数「相册里有几项」，**不算哈希、不去重、不导出、不上传**，并用 blockedBy = "engine_not_ready" 明说。
/// 真引擎来了把 `PhotoBackup.engine` 换掉即可，动作和调度都不用改。
struct PlaceholderPhotoBackupEngine: PhotoBackupEngine {
    static let notReady = "engine_not_ready"

    func status() async -> BackupStatus {
        let p: String
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: p = "full"
        case .limited: p = "limited"
        case .notDetermined: p = "undetermined"
        default: p = "denied"
        }
        return BackupStatus(supported: true, enabled: true, permission: p, blockedBy: nil)
    }

    func runOnce(budget: TimeInterval?) async -> BackupRunResult {
        let n = PHAsset.fetchAssets(with: PHFetchOptions()).count
        return BackupRunResult(queued: 0, uploaded: 0, remaining: n, blockedBy: n == 0 ? nil : Self.notReady)
    }

    func pause() async {}
    func resume() async {}
}

enum PhotoBackup {
    static var engine: PhotoBackupEngine = BackupEngine.shared      // 真引擎（N1）；占位实现留着给调试对照
    static let lastResultKey = "NWEBBackupLastResult"

    /// 调试用：替换权限 / 解锁状态的读取。
    static var permissionOverride: String?
    static var unlockedOverride: Bool?

    /// 动作和后台任务共用的入口。不抛错：所有情况都变成一个结果。
    static func run(budget: TimeInterval?, source: String) async -> PhotoBackupOutcome {
        let outcome = await decide(budget: budget)
        UserDefaults.standard.set(["time": ISO8601DateFormatter().string(from: Date()), "source": source, "code": outcome.code, "count": outcome.count],
                                  forKey: lastResultKey)
        NSLog("[NWEB backup] %@ -> %@ (%ld)", source, outcome.code, outcome.count)
        if case .queued(_, let rest) = outcome, rest > 0 { PhotoBackupScheduler.scheduleCatchUp() }
        return outcome
    }

    static func map(blockedBy: String) -> PhotoBackupOutcome {
        switch blockedBy {
        case "not_logged_in": return .notSignedIn
        case "not_bound": return .notConfigured
        case "permission": return .needsPermission
        default: return .blocked(blockedBy)
        }
    }

    private static func decide(budget: TimeInterval?) async -> PhotoBackupOutcome {
        if (NWEBAPI.channelOverride ?? ShellConfig.channel) == .proto { return .demoChannel }
        let unlocked: Bool
        if let o = unlockedOverride { unlocked = o } else { unlocked = await MainActor.run { NWEBHost.unlocked } }
        guard unlocked else { return .needsUnlock }
        do { _ = try await NWEBAPI.current() } catch { return .notSignedIn }
        let st = await engine.status()
        guard st.supported, st.enabled else { return .notConfigured }
        // 「部分照片」权限不拦：按 13 §5.7，只备份用户勾选的那部分，由引擎处理。
        let permission = permissionOverride ?? st.permission
        guard permission == "full" || permission == "limited" else { return .needsPermission }
        if let b = st.blockedBy { return map(blockedBy: b) }
        let r = await engine.runOnce(budget: budget)
        if r.blockedBy == PlaceholderPhotoBackupEngine.notReady { return .engineNotReady(newItems: r.remaining) }
        if let b = r.blockedBy { return map(blockedBy: b) }
        if r.queued == 0 && r.remaining == 0 { return .nothingNew }
        return .queued(count: r.queued, remaining: r.remaining)
    }
}

/// 补漏：一个「接着电源、有网络、手机空闲」时才跑的处理型任务。什么时候跑由系统定，能跑几分钟苹果没给数字。
/// 需要（共享文件，见 ios/SHORTCUTS.md「要合并的改动」）：Info.plist 的 `BGTaskSchedulerPermittedIdentifiers` 里加
/// `$(PRODUCT_BUNDLE_IDENTIFIER).backup.process`，`UIBackgroundModes` 里有 `processing`，并在启动时调 `register()`。
enum PhotoBackupScheduler {
    static let suffix = ".backup.process"
    private(set) static var lastSubmit = "never"

    static var identifier: String? {
        (Bundle.main.infoDictionary?["BGTaskSchedulerPermittedIdentifiers"] as? [String] ?? []).first { $0.hasSuffix(suffix) }
    }

    /// 必须在 App 启动结束前调。标识符没登记在 Info.plist 里就什么都不做。
    static func register() {
        guard let id = identifier else { return }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: nil) { task in
            let work = Task {
                // 处理型任务没有固定时限：不给预算，由系统的到期回调来叫停。
                let o = await PhotoBackup.run(budget: nil, source: "bgprocessing")
                task.setTaskCompleted(success: o != .needsUnlock)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    static func scheduleCatchUp() {
        guard let id = identifier else { lastSubmit = "no identifier in Info.plist"; return }
        let r = BGProcessingTaskRequest(identifier: id)
        r.requiresNetworkConnectivity = true
        // 13 §5.5：备份的处理型任务默认不要求充电，成员打开「仅充电时备份」才要求（N1）
        r.requiresExternalPower = BackupEngine.shared.settingsChargingOnly
        do {
            try BGTaskScheduler.shared.submit(r)
            lastSubmit = ISO8601DateFormatter().string(from: Date()) + " ok"
        } catch {
            let e = error as NSError
            lastSubmit = ISO8601DateFormatter().string(from: Date()) + " failed(\(e.domain) \(e.code))"   // 模拟器上总是失败（code 1）
        }
    }
}

// MARK: - 6. 备份照片（给自动化用）

struct BackUpPhotosIntent: AppIntent, ProgressReportingIntent {
    static let title: LocalizedStringResource = "Back Up Photos"
    static let description = IntentDescription(
        "Finds photos and videos added since the last backup and queues them for upload in the background. Made for a daily automation: NWEB doesn't open. Returns what happened so later steps can react.",
        categoryName: "Backup",
        searchKeywords: ["backup", "upload", "photos", "sync"],
        resultValueName: "Backup Result")
    static let supportedModes: IntentModes = .background

    static var parameterSummary: some ParameterSummary {
        Summary("Back up new photos")
    }

    /// 没有延长时：给自己留 5 秒收尾。
    static let shortBudget: TimeInterval = 25
    /// 延长后也不无限跑：一轮最多排这么久，剩下的交给下一次触发和补漏任务。【暂定 10 分钟；苹果没有给上限数字】
    static let longBudget: TimeInterval = 600

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let outcome: PhotoBackupOutcome
        if #available(iOS 27.0, *) {
            outcome = try await performBackgroundTask { await run(budget: Self.longBudget) }
        } else {
            outcome = await run(budget: Self.shortBudget)
        }
        return .result(value: outcome.code, dialog: outcome.dialog)
    }

    func run(budget: TimeInterval) async -> PhotoBackupOutcome {
        progress.localizedDescription = String(localized: "Backing up photos")
        progress.totalUnitCount = 2
        progress.completedUnitCount = 1
        // 【待引擎接入】引擎的 runOnce 目前不回报进度；真引擎来了以后，把它的 backup.status 事件接到这里的 progress 上
        // （长时间运行的动作必须持续报进度，否则系统会提前结束它）。
        let outcome = await PhotoBackup.run(budget: budget, source: "shortcut")
        progress.completedUnitCount = 2
        return outcome
    }
}

/// iOS 27 起：同一个动作可以超过 30 秒（长时间运行的动作；系统显示进度，用户可取消）。
@available(iOS 27.0, *)
extension BackUpPhotosIntent: LongRunningIntent {}
