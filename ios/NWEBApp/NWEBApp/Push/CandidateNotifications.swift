import DigitaqNativeKit
import UIKit
import UserNotifications

@MainActor
enum CandidateNotifications {
    private static let settingsKey = UploadReminderRules.settingsKey
    private static let quota = HealthNotificationQuota(defaults: .standard)
    private static var center: UNUserNotificationCenter { .current() }

    private static var settings: CandidateNotificationSettings {
        UploadReminderRules.settings(.standard)
    }

    static func handle(type: String, payload: [String: Any],
                       reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("notifications.") else { return false }
        switch type {
        case "notifications.get":
            reply(settings.payload)
        case "notifications.set":
            guard let next = settings.applying(payload) else { fail("bad_request"); return true }
            UserDefaults.standard.set(next.payload, forKey: settingsKey)
            NotificationCenter.default.post(name: Notification.Name(settingsKey + "Changed"), object: nil)
            reply(next.payload)
        case "notifications.authorize":
            guard UIApplication.shared.applicationState == .active else { fail("foreground_required"); return true }
            Task {
                do {
                    let status = await center.notificationSettings().authorizationStatus
                    if status == .notDetermined {
                        let allowed = try await center.requestAuthorization(options: [.alert, .sound, .badge])
                        if allowed { UIApplication.shared.registerForRemoteNotifications() }
                        NotificationCenter.default.post(name: Notification.Name(settingsKey + "Changed"), object: nil)
                        reply(["allowed": allowed])
                    } else {
                        if allowed(status) { UIApplication.shared.registerForRemoteNotifications() }
                        reply(["allowed": allowed(status)])
                    }
                } catch { fail("notification_failed") }
            }
        default:
            fail("unknown_type")
        }
        return true
    }

    private static func allowed(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    static func notifyHealth(id: String) async {
        guard UIApplication.shared.applicationState == .background, settings.health else { return }
        let status = await center.notificationSettings().authorizationStatus
        guard allowed(status), UIApplication.shared.applicationState == .background, settings.health,
              let cards = try? HealthStore.shared.candidates(),
              cards.contains(where: { $0["id"] as? String == id }) else { return }

        let now = Date()
        guard quota.reserve(at: now, calendar: .current) else { return }
        let content = UNMutableNotificationContent()
        content.title = "有个好消息"
        content.body = "帮你写好了一条动态，点开看看，要不要和家人分享？"
        content.sound = .default
        content.userInfo = PushRules.healthCandidateInfo(id: id)
        let request = UNNotificationRequest(identifier: "health.candidate." + id, content: content, trigger: nil)
        do { try await center.add(request) }
        catch { quota.release(now) }
    }

    static func removeHealth(id: String) {
        let identifiers = ["health.candidate." + id]
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }
}
