import ActivityKit
import Foundation
import Network
import UIKit

/// T-113：把三种后台任务（离线下载、照片备份、视频发布）合成一个实时活动。
///
/// - 各引擎只报自己那一行（`JobActivityHub.post(kind, row)`，任何线程都可以调），这里排序、合并、节流后写进同一个活动。
/// - 只在 App 在前台、且有事在进行时才起活动（系统也只允许前台起）；夜里自动备份不会凭空出现。
/// - 变成「需处理」时响一下（灵动岛展开、手表轻震）；其余更新都是安静的。
/// - 全部做完：灵动岛立刻让出，锁屏卡留 15 分钟写结果，不另发「完成」通知。
@MainActor
final class JobActivityHub {
    static let shared = JobActivityHub()

    nonisolated static func post(_ kind: JobRow.Kind, _ row: JobRow?) {
        DispatchQueue.main.async { MainActor.assumeIsolated { shared.set(kind, row) } }
    }

    /// 锁屏卡上正显示着这一种任务的「需处理」：同一件事不再另发通知。
    nonisolated static func showsNeed(_ kind: JobRow.Kind) -> Bool {
        Activity<JobActivityAttributes>.activities.contains {
            ($0.activityState == .active || $0.activityState == .stale) && $0.content.state.rows.contains { $0.kind == kind && $0.phase == .need }
        }
    }

    /// 这一种任务现在在活动里（不论什么状态）。
    nonisolated static func shows(_ kind: JobRow.Kind) -> Bool {
        Activity<JobActivityAttributes>.activities.contains {
            ($0.activityState == .active || $0.activityState == .stale) && $0.content.state.rows.contains { $0.kind == kind }
        }
    }

    private var rows: [JobRow.Kind: JobRow] = [:]
    private var doneSince: [JobRow.Kind: Date] = [:]
    private var lastSent: [JobRow] = []
    private var lastSentAt = Date.distantPast
    private var working = false
    private var again = false
    private var throttle: DispatchWorkItem?
    private var started = false
    private let monitor = NWPathMonitor()
    private(set) var online = true
    /// 调试演示（只在模拟器的 Debug 构建里）：引擎报的真实行不覆盖演示行。
    private var demo = false

    func start() {
        guard !started else { return }
        started = true
        monitor.pathUpdateHandler = { path in
            let ok = path.status == .satisfied
            DispatchQueue.main.async { MainActor.assumeIsolated {
                guard JobActivityHub.shared.online != ok else { return }
                JobActivityHub.shared.online = ok
                JobActivityHub.shared.kick()
            } }
        }
        monitor.start(queue: DispatchQueue(label: "nweb.jobs.path"))
        for n in [UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification] {
            NotificationCenter.default.addObserver(forName: n, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { JobActivityHub.shared.kick() }
            }
        }
        #if DEBUG && targetEnvironment(simulator)
        JobActivityDemo.startIfAsked()
        #endif
    }

    func set(_ kind: JobRow.Kind, _ row: JobRow?, demo fromDemo: Bool = false) {
        if fromDemo { demo = true } else if demo { return }
        if let row {
            // 做完的结果只写给已经在活动里的那件事；从来没显示过的不为它起一张卡。
            if row.phase == .done, rows[kind] == nil, !Self.shows(kind), !fromDemo { return }
            if row.phase == .done { if doneSince[kind] == nil || rows[kind]?.phase != .done { doneSince[kind] = Date() } }
            else { doneSince[kind] = nil }
            rows[kind] = row
        } else {
            rows[kind] = nil
            doneSince[kind] = nil
        }
        kick()
    }

    private func kick() {
        throttle?.cancel()
        let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.reconcileSoon() } }
        throttle = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: w)
    }

    private func reconcileSoon() {
        guard !working else { again = true; return }
        working = true
        Task { @MainActor in
            repeat {
                again = false
                await reconcile()
            } while again
            working = false
        }
    }

    private var current: Activity<JobActivityAttributes>? {
        Activity<JobActivityAttributes>.activities.first { $0.activityState == .active || $0.activityState == .stale }
    }

    /// 视频发布的网络等待由这里判断（后台上传会自己等网络，系统不另报）。
    private func adjusted(_ r: JobRow) -> JobRow {
        var r = r
        if r.kind == .publish, r.phase == .run, !online { r.phase = .wait; r.note = .network }
        return r
    }

    private func reconcile() async {
        let now = Date()
        for (k, t) in doneSince where now.timeIntervalSince(t) > JobRules.doneLinger { rows[k] = nil; doneSince[k] = nil }
        let list = JobRules.ordered(rows.values.map(adjusted))
        let activity = current
        if list.isEmpty {
            if let activity { await activity.end(nil, dismissalPolicy: .immediate) }
            lastSent = []
            return
        }
        let state = JobActivityAttributes.ContentState(rows: list, at: now.timeIntervalSince1970)
        if list.allSatisfy({ $0.phase == .done }) {
            // 全部做完：灵动岛立刻让出，锁屏卡留 15 分钟写结果。
            if let activity {
                await activity.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .after(now.addingTimeInterval(JobRules.doneLinger)))
            }
            rows.removeAll(); doneSince.removeAll(); lastSent = []
            return
        }
        guard let activity else {
            guard JobRules.mayStart(list), UIApplication.shared.applicationState == .active,
                  ActivityAuthorizationInfo().areActivitiesEnabled else { return }
            do {
                _ = try Activity.request(attributes: JobActivityAttributes(), content: ActivityContent(state: state, staleDate: nil), pushType: nil)
                lastSent = list; lastSentAt = now
            } catch {
                NSLog("[NWEB jobs] activity unavailable: %@", error.localizedDescription)
            }
            return
        }
        // 同样的东西不重写；只是数在变时最多每秒写一次。
        let changedShape = list.map { "\($0.kind)\($0.phase)\($0.note)\($0.counted)" } != lastSent.map { "\($0.kind)\($0.phase)\($0.note)\($0.counted)" }
        if list == lastSent { return }
        if !changedShape, now.timeIntervalSince(lastSentAt) < 1 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in MainActor.assumeIsolated { self?.kick() } }
            return
        }
        let needing = JobRules.newlyNeeding(old: lastSent, new: list)
        var alert: AlertConfiguration?
        if let n = needing.first {
            let copy = JobCopy.system
            alert = AlertConfiguration(title: LocalizedStringResource(stringLiteral: copy.alertTitle(n)),
                                       body: LocalizedStringResource(stringLiteral: copy.note(n)), sound: .default)
        }
        await activity.update(ActivityContent(state: state, staleDate: nil), alertConfiguration: alert)
        lastSent = list; lastSentAt = now
    }
}

#if DEBUG && targetEnvironment(simulator)
/// 模拟器 Debug 构建的演示钩子（截图和对照用，产品包里没有）：
///   -NWEBJobDemo "backup.wait"            一件：任务.状态，状态 run|prep|wait|need|done
///   -NWEBJobDemo "publish.need,download.run,backup.wait"   同时几件
/// 数和句子取原型同场景的演示数据（T-113 原型 data.js）。
enum JobActivityDemo {
    @MainActor
    static func startIfAsked() {
        guard let spec = UserDefaults.standard.string(forKey: "NWEBJobDemo"), !spec.isEmpty else { return }
        JobActivityHub.shared.set(.backup, nil, demo: true)
        Task { @MainActor in
            // 每次演示从一张干净的卡开始（上一次做完留在锁屏上的卡先收掉）。
            for a in Activity<JobActivityAttributes>.activities { await a.end(nil, dismissalPolicy: .immediate) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            MainActor.assumeIsolated {
                let now = Date().timeIntervalSince1970
                let parts = spec.split(separator: ",").compactMap { part -> (JobRow.Kind, String)? in
                    let p = part.split(separator: ".").map(String.init)
                    guard p.count == 2, let k = JobRow.Kind(rawValue: p[0]) else { return nil }
                    return (k, p[1])
                }
                // 「需处理」「已完成」要先有一张在进行的卡（只在有事进行时才起活动，做完、出错只更新已有的那张）：
                // 先报执行中，3 秒后再报目标状态——和真实任务的先后一样。
                let later: Set<String> = ["need", "net", "done"]
                for (k, st) in parts { if let r = row(k, later.contains(st) ? "run" : st, now) { JobActivityHub.shared.set(k, r, demo: true) } }
                guard parts.contains(where: { later.contains($0.1) }) else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    MainActor.assumeIsolated {
                        for (k, st) in parts where later.contains(st) { JobActivityHub.shared.set(k, row(k, st, Date().timeIntervalSince1970), demo: true) }
                    }
                }
            }
        }
    }

    static func row(_ k: JobRow.Kind, _ st: String, _ at: Double) -> JobRow? {
        switch (k, st) {
        case (.download, "run"): return JobRow(kind: .download, phase: .run, note: .downloading, done: 3, total: 8, unit: .episode, title: "小城故事", next: 4, route: JobRules.downloadRoute, at: at)
        case (.download, "prep"): return JobRow(kind: .download, phase: .run, note: .counting, title: "小城故事", route: JobRules.downloadRoute, at: at)
        case (.download, "wait"): return JobRow(kind: .download, phase: .wait, note: .wifi, done: 3, total: 8, unit: .episode, title: "小城故事", next: 4, route: JobRules.downloadRoute, at: at)
        case (.download, "need"): return JobRow(kind: .download, phase: .need, note: .space, done: 3, total: 8, unit: .episode, title: "小城故事", action: .open, route: JobRules.downloadRoute, at: at)
        case (.download, "done"): return JobRow(kind: .download, phase: .done, note: .downloaded, done: 8, total: 8, unit: .episode, title: "小城故事", route: JobRules.downloadRoute, at: at)
        case (.backup, "run"): return JobRow(kind: .backup, phase: .run, note: .backingUp, done: 116, total: 128, percent: 91, route: JobRules.backupRoute, at: at)
        case (.backup, "prep"): return JobRow(kind: .backup, phase: .run, note: .counting, route: JobRules.backupRoute, at: at)
        case (.backup, "wait"): return JobRow(kind: .backup, phase: .wait, note: .power, done: 116, total: 128, percent: 91, route: JobRules.backupRoute, at: at)
        case (.backup, "prepwait"): return JobRow(kind: .backup, phase: .wait, note: .power, route: JobRules.backupRoute, at: at)
        case (.backup, "need"): return JobRow(kind: .backup, phase: .need, note: .failedItems, done: 126, total: 128, percent: 98, failed: 2, action: .open, route: JobRules.backupRoute, at: at)
        case (.backup, "net"): return JobRow(kind: .backup, phase: .need, note: .networkLost, done: 116, total: 128, percent: 91, action: .retry, retryId: "demo", route: JobRules.backupRoute, at: at)
        case (.backup, "done"): return JobRow(kind: .backup, phase: .done, note: .backedUp, done: 128, total: 128, percent: 100, route: JobRules.backupRoute, at: at)
        case (.publish, "run"): return JobRow(kind: .publish, phase: .run, note: .uploading, percent: 72, title: "周末露营", route: JobRules.publishRoute("demo"), at: at)
        case (.publish, "prep"): return JobRow(kind: .publish, phase: .run, note: .counting, title: "周末露营", route: JobRules.publishRoute("demo"), at: at)
        case (.publish, "wait"): return JobRow(kind: .publish, phase: .wait, note: .network, percent: 72, title: "周末露营", route: JobRules.publishRoute("demo"), at: at)
        case (.publish, "need"): return JobRow(kind: .publish, phase: .need, note: .rejected, percent: 72, title: "周末露营", action: .open, route: JobRules.publishRoute("demo"), at: at)
        case (.publish, "done"): return JobRow(kind: .publish, phase: .done, note: .published, percent: 100, title: "周末露营", route: JobRules.publishRoute("demo"), at: at)
        default: return nil
        }
    }
}
#endif
