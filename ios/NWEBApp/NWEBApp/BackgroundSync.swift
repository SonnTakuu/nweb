import BackgroundTasks
import UIKit

/// App 代理：SwiftUI 生命周期下只为这几件事——启动离线仓库等模块、接住系统「后台下载完成」的唤起、接住 APNs 登记结果（PNA）。
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        BackgroundSync.register()               // 必须在启动结束前登记
        JobActivityHub.shared.start()           // T-113：下载、备份、发布共用的那一个实时活动
        if PhotoModules.enabled { PhotoBackupScheduler.register() }
        HealthStore.shared.start()             // HealthKit观察查询必须在启动完成前注册
        OfflineStore.shared.start()
        if PhotoModules.enabled {
            BackupEngine.shared.start()         // 照片备份引擎（N1）：接回后台会话、观察相册变化
            PhoneSyncEngine.shared.start()
        }
        DailyUploadReminder.shared.start()
        VideoStore.shared.start()               // 视频离线（I5）：接回两个后台下载会话
        VideoPublishUpload.shared.start()
        if PhotoModules.enabled { PhotoAIEngine.shared.start() }   // 照片智能（I7）：登记自己的后台任务、观察相册变化、回到前台就分析新照片
        NWEBPushCenter.shared.start()               // 原生推送（PNA）：通知处理对象必须在启动结束前设好，否则漏掉「点通知冷启动」
        return true
    }

    // 原生推送（PNA）：系统登记 APNs 的结果。没有 aps-environment 权限时走失败回调（NSCocoaErrorDomain 3000）。
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NWEBPushCenter.shared.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NWEBPushCenter.shared.didFailToRegister(error: error)
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        guard UploadReminderRules.isWake(userInfo) else { completionHandler(.noData); return }
        DailyUploadReminder.shared.receiveWake(completion: completionHandler)
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        if VideoPublishUpload.handlesBackgroundSession(identifier) {
            VideoPublishUpload.shared.attachBackgroundEvents(identifier: identifier, completion: completionHandler)
        } else if identifier.hasSuffix(".backup") {    // 照片备份的后台传输会话（N1）
            BackupEngine.shared.attachBackgroundEvents(identifier: identifier, completion: completionHandler)
        } else if identifier.hasPrefix(VideoStore.sessionBase) {   // 视频离线的两个会话（I5）：….offline.video / ….offline.video.smart
            VideoStore.shared.attachBackgroundEvents(identifier: identifier, completion: completionHandler)
        } else {
            OfflineStore.shared.attachBackgroundEvents(identifier: identifier, completion: completionHandler)
        }
    }
}

/// 后台刷新（BGTaskScheduler）：系统挑时间唤起 App 几十秒，我们不经过网页直接问服务器要最新书架，
/// 把新的套图排进后台下载，然后约下一次。什么时候唤起由系统决定（见 ios/OFFLINE.md）。
///
/// 两个任务（标识符写在 Info.plist 的 `BGTaskSchedulerPermittedIdentifiers`，前缀是 Bundle ID）：
/// - `….offline.refresh`  普通后台刷新：取书架、取详情、排下载，约 30 秒内结束。
/// - `….offline.process`  处理型任务：接着电源且有网络时才跑，可以一直等到这一轮下完。
enum BackgroundSync {
    /// 给状态 / 诊断用（主线程更新，别的线程只读）：on / off / restricted。
    private(set) static var setting = "unknown"
    private(set) static var lastSubmit = "never"

    static func identifiers() -> [String] {
        Bundle.main.infoDictionary?["BGTaskSchedulerPermittedIdentifiers"] as? [String] ?? []
    }

    private static func id(_ suffix: String) -> String? {
        identifiers().first { $0.hasSuffix(suffix) }
    }

    static func register() {
        refreshSettingNow()
        if let rid = id(".offline.refresh") {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: rid, using: nil) { run($0, kind: "refresh") }
        }
        if let pid = id(".offline.process") {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: pid, using: nil) { run($0, kind: "process") }
        }
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in schedule() }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in refreshSettingNow() }
        nc.addObserver(forName: UIApplication.backgroundRefreshStatusDidChangeNotification, object: nil, queue: .main) { _ in refreshSettingNow() }
    }

    private static func refreshSettingNow() {
        switch UIApplication.shared.backgroundRefreshStatus {
        case .available: setting = "on"
        case .denied: setting = "off"
        case .restricted: setting = "restricted"
        @unknown default: setting = "unknown"
        }
    }

    /// 约下一次。同一个标识符只保留最新的一条请求。
    static func schedule() {
        var notes: [String] = []
        if let rid = id(".offline.refresh") {
            let r = BGAppRefreshTaskRequest(identifier: rid)
            r.earliestBeginDate = Date(timeIntervalSinceNow: 30 * 60)
            do { try BGTaskScheduler.shared.submit(r); notes.append("refresh ok") } catch { notes.append("refresh \(Self.describe(error))") }
        }
        if let pid = id(".offline.process") {
            let p = BGProcessingTaskRequest(identifier: pid)
            p.requiresNetworkConnectivity = true
            p.requiresExternalPower = true
            p.earliestBeginDate = Date(timeIntervalSinceNow: 60 * 60)
            do { try BGTaskScheduler.shared.submit(p); notes.append("process ok") } catch { notes.append("process \(Self.describe(error))") }
        }
        lastSubmit = ISO8601DateFormatter().string(from: Date()) + " " + notes.joined(separator: ", ")
        NSLog("[NWEB offline] background tasks scheduled: %@", lastSubmit)
    }

    private static func describe(_ error: Error) -> String {
        let e = error as NSError
        // BGTaskScheduler.Error：1 = unavailable（模拟器、或用户关了后台 App 刷新），2 = 排得太多，3 = 标识符没登记
        return "failed(\(e.domain) \(e.code))"
    }

    private static func run(_ task: BGTask, kind: String) {
        schedule()
        var finished = false                    // 只在主线程读写
        let finish: (Bool) -> Void = { ok in
            DispatchQueue.main.async {
                guard !finished else { return }
                finished = true
                task.setTaskCompleted(success: ok)
            }
        }
        task.expirationHandler = { finish(false) }      // 系统收回时间：已经排进后台会话的下载照样继续
        // 套图与照片备份（N1）共用这一个刷新任务（全 App 只能挂一个）：两边同时跑，都结束了才交还。
        // 刷新任务只有几十秒：备份给 10 秒预算（13 §5.5），处理型任务不限时。
        let group = DispatchGroup()
        var okAll = true
        group.enter()
        OfflineStore.shared.refresh(kind: kind, wait: kind == "process") { ok in okAll = okAll && ok; group.leave() }
        if PhotoModules.enabled {
            group.enter()
            BackupEngine.shared.runOnce(budget: kind == "refresh" ? 10 : nil, kind: "bg-" + kind) { _ in group.leave() }
        }
        // 视频离线（I5）：整部 / 这一季补新集、智能缓存取片单（处理型任务＝插电＋有网时每次都取）、补报离线进度、排下载
        group.enter()
        VideoStore.shared.backgroundRun(kind: kind, wait: kind == "process") { _ in group.leave() }
        if PhotoModules.enabled {
            group.enter()
            PhoneSyncEngine.shared.backgroundRun(budget: kind == "refresh" ? 10 : nil) { group.leave() }
        }
        group.notify(queue: .main) { finish(okAll) }
    }
}
