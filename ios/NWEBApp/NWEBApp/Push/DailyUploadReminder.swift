import Network
import UIKit
import UserNotifications

@MainActor
final class DailyUploadReminder {
    static let shared = DailyUploadReminder()
    private let defaults = UserDefaults.standard
    private let center = UNUserNotificationCenter.current()
    private let stateKey = "NWEBUploadReminderDay"
    private let fallbackKey = "NWEBUploadReminderFallback"
    private let kind = "backup.reminder"
    private var authorized = false
    private var state: UploadReminderRules.DayState {
        didSet { defaults.set(try? JSONEncoder().encode(state), forKey: stateKey) }
    }
    private var fallback: UploadReminderRules.Fallback? {
        didSet { defaults.set(fallback.flatMap { try? JSONEncoder().encode($0) }, forKey: fallbackKey) }
    }
    private var settings: CandidateNotificationSettings { UploadReminderRules.settings(defaults) }

    private init() {
        state = UserDefaults.standard.data(forKey: "NWEBUploadReminderDay").flatMap {
            try? JSONDecoder().decode(UploadReminderRules.DayState.self, from: $0)
        } ?? .init()
        fallback = UserDefaults.standard.data(forKey: "NWEBUploadReminderFallback").flatMap {
            try? JSONDecoder().decode(UploadReminderRules.Fallback.self, from: $0)
        }
    }

    func start() {
        let nc = NotificationCenter.default
        for name in [UIApplication.didBecomeActiveNotification, UIApplication.significantTimeChangeNotification,
                     Notification.Name("NWEBCandidateNotificationSettingsChanged")] {
            nc.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { self.refreshPermission() }
            }
        }
        nc.addObserver(forName: Notification.Name("NWEBBackupDidUpload"), object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                self.state.uploaded = Date()
                self.updateFallback()
            }
        }
        refreshPermission()
    }

    private func refreshPermission() {
        if !settings.upload { updateFallback() }
        Task {
            let auth = await center.notificationSettings().authorizationStatus
            authorized = [.authorized, .provisional, .ephemeral].contains(auth)
            updateFallback()
        }
    }

    private func accountForFallback(_ now: Date) {
        if fallback?.due(on: now, calendar: .current) == true { state.notified = now }
    }

    private func updateFallback() {
        let now = Date()
        accountForFallback(now)
        let plan = authorized ? UploadReminderRules.nextFallback(now: now, settings: settings, state: state, calendar: .current) : nil
        let app = UIApplication.shared
        // This UIKit trigger accepts BOTH a future first fire and an indefinite daily repeat.
        // A repeating UNCalendarNotificationTrigger(hour:minute:) would also fire tonight
        // after an earlier silent wake; a series of one-shot UN requests eventually runs out.
        let existing = (app.scheduledLocalNotifications ?? []).filter { $0.userInfo?["kind"] as? String == kind }
        if let plan, plan == fallback, existing.count == 1 { return }
        for item in existing { app.cancelLocalNotification(item) }
        fallback = nil
        guard let plan else { return }
        let item = UILocalNotification()
        item.fireDate = plan.first
        item.timeZone = .current
        item.repeatCalendar = .current
        item.repeatInterval = .day
        item.alertTitle = "照片备份"
        item.alertBody = "打开 App，看看有没有照片需要上传。"
        item.soundName = UILocalNotificationDefaultSoundName
        item.userInfo = ["kind": kind, "url": "/photos/library"]
        app.scheduleLocalNotification(item)
        fallback = plan
    }

    func receiveWake(completion: @escaping (UIBackgroundFetchResult) -> Void) {
        let now = Date()
        guard UIApplication.shared.applicationState != .active,
              UploadReminderRules.inWindow(now, settings, .current) else { completion(.noData); return }
        accountForFallback(now)
        state.woke = now
        // Cancel today's fallback before waiting for a path update, a scan, or authorization.
        // On cold start, keep scheduling tomorrow using the already registered permission.
        if fallback != nil { authorized = true }
        updateFallback()

        let monitor = NWPathMonitor()
        var finished = false
        func finish(_ result: UIBackgroundFetchResult) {
            guard !finished else { return }
            finished = true
            monitor.cancel()
            completion(result)
        }
        // PhotoKit/backup may be busy. Never send a stale notification after returning the wake.
        DispatchQueue.main.asyncAfter(deadline: .now() + 22) { finish(.noData) }
        monitor.pathUpdateHandler = { path in
            Task { @MainActor in
                guard !finished else { return }
                monitor.pathUpdateHandler = nil
                guard path.status == .satisfied, path.usesInterfaceType(.wifi) else { finish(.noData); return }
                BackupEngine.shared.reminderSnapshot { pending, uploaded in
                    Task { @MainActor in
                        let allowed = await self.center.notificationSettings().authorizationStatus
                        guard !finished, [.authorized, .provisional, .ephemeral].contains(allowed),
                              Calendar.current.isDateInToday(now) else { finish(.noData); return }
                        if uploaded { self.state.uploaded = Date() }
                        let reservation = Date()
                        let current = monitor.currentPath
                        guard self.state.reserve(reservation, calendar: .current,
                                                 wifi: current.status == .satisfied && current.usesInterfaceType(.wifi),
                                                 pending: pending, settings: self.settings) else { finish(.noData); return }
                        let content = UNMutableNotificationContent()
                        content.title = "照片备份"
                        content.body = "还有照片没传完，点开继续备份。"
                        content.sound = .default
                        content.userInfo = ["kind": self.kind, "url": "/photos/library"]
                        do {
                            try await self.center.add(UNNotificationRequest(identifier: self.kind + ".now", content: content, trigger: nil))
                            finish(.newData)
                        } catch {
                            if self.state.notified == reservation { self.state.notified = nil }
                            finish(.failed)
                        }
                    }
                }
            }
        }
        monitor.start(queue: .main)
    }
}
