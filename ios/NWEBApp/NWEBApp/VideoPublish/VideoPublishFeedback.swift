import ActivityKit
import Foundation
import UserNotifications

/// App 侧的视频发布反馈。
///
/// 三个发布入口是同步的：它们只把操作放入主线程 FIFO 队列，不会阻塞上传任务。
/// 队列会在 App 被系统重启后从 ActivityKit 找回仍在运行的活动，因此调用方不需要
/// 保存 Activity 的系统 id。
@available(iOS 16.1, *)
enum VideoPublishFeedback {
    fileprivate enum Command: Sendable {
        case start(id: String, title: String)
        case update(id: String, title: String, progress: Double)
        case finish(id: String, title: String, success: Bool, message: String)
    }

    /// 开始或重新接回一个发布活动。
    static func start(id: String, title: String) {
        enqueue(.start(id: id, title: title))
    }

    /// 更新发布进度。连续的更新会合并，实际写入 Live Activity 的频率不超过约每秒一次。
    static func update(id: String, title: String, progress: Double) {
        enqueue(.update(id: id, title: title, progress: progress))
    }

    /// 结束发布活动，并排一条成功或失败的本地通知；不会因为通知权限未开而阻挡上传结果。
    static func finish(id: String, title: String, success: Bool, message: String) {
        enqueue(.finish(id: id, title: title, success: success, message: message))
    }

    /// 后台上传回调可 await 这个重载，直到 Activity 结束且本地通知已交给系统排队。
    /// 通知排队失败不会抛出，也不会改变上传结果。
    static func finish(id: String, title: String, success: Bool, message: String) async {
        await enqueueAndWait(.finish(id: id, title: title, success: success, message: message))
    }

    /// 仅在用户确认发布时询问一次；拒绝提醒不妨碍上传。
    @discardableResult
    static func requestNotificationPermission() async -> Bool {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if isNotificationAllowed(settings.authorizationStatus) {
            return true
        }
        guard settings.authorizationStatus == .notDetermined else { return false }
        do {
            return try await center.requestAuthorization(options: [.alert, .sound])
        } catch {
            NSLog("[NWEB video publish] notification permission failed: %@", error.localizedDescription)
            return false
        }
    }

    private static func enqueue(_ command: Command) {
        DispatchQueue.main.async { VideoPublishFeedbackCoordinator.shared.enqueue(command) }
    }

    private static func enqueueAndWait(_ command: Command) async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async {
                VideoPublishFeedbackCoordinator.shared.enqueue(command) { continuation.resume() }
            }
        }
    }

    private static func isNotificationAllowed(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }
}

@available(iOS 16.1, *)
@MainActor
private final class VideoPublishFeedbackCoordinator {
    static let shared = VideoPublishFeedbackCoordinator()

    typealias Command = VideoPublishFeedback.Command
    private struct QueueItem {
        let command: Command
        let completion: (() -> Void)?
    }

    private let notificationCenter = UNUserNotificationCenter.current()
    private var lastUpdateAt: [String: Date] = [:]
    private var pending: [QueueItem] = []
    private var isRunning = false

    func enqueue(_ command: Command, completion: (() -> Void)? = nil) {
        if case let .update(id, _, _) = command {
            // Keep only the latest undelivered sample for this file. A busy upload
            // must not delay a completion notification for a different file.
            pending.removeAll {
                if case let .update(oldID, _, _) = $0.command { return oldID == id }
                return false
            }
        }
        pending.append(QueueItem(command: command, completion: completion))
        guard !isRunning else { return }
        isRunning = true
        Task {
            while !pending.isEmpty {
                let item = pending.removeFirst()
                switch item.command {
                case let .start(id, title): startActivity(id: id, title: title)
                case let .update(id, title, progress): await updateActivity(id: id, title: title, progress: progress)
                case let .finish(id, title, success, message):
                    await finishActivity(id: id, title: title, success: success, message: message)
                }
                item.completion?()
            }
            isRunning = false
        }
    }

    // ActivityKit owns the list across launches. There is no second local registry to restore.
    private func activity(for id: String) -> Activity<VideoPublishAttributes>? {
        Activity<VideoPublishAttributes>.activities.first {
            $0.attributes.id == id && ($0.activityState == .active || $0.activityState == .stale)
        }
    }

    private func startActivity(id: String, title: String) {
        guard !id.isEmpty else {
            NSLog("[NWEB video publish] ignored start with empty id")
            return
        }
        if activity(for: id) != nil { return }

        let state = VideoPublishAttributes.ContentState(title: title, progress: 0)
        do {
            _ = try Activity<VideoPublishAttributes>.request(
                attributes: VideoPublishAttributes(id: id, title: title),
                content: ActivityContent(state: state, staleDate: nil),
                pushType: nil
            )
        } catch {
            NSLog("[NWEB video publish] activity start failed for %@: %@", id, error.localizedDescription)
        }
    }

    private func updateActivity(id: String, title: String, progress: Double) async {
        guard let activity = activity(for: id) else { return }
        let now = Date()
        if let last = lastUpdateAt[id], now.timeIntervalSince(last) < 0.9 { return }

        let state = VideoPublishAttributes.ContentState(
            title: title,
            progress: Self.normalizedProgress(progress)
        )
        await activity.update(ActivityContent(state: state, staleDate: nil))
        lastUpdateAt[id] = Date()
    }

    private func finishActivity(id: String, title: String, success: Bool, message: String) async {
        let activity = activity(for: id)
        let finalState = VideoPublishAttributes.ContentState(
            title: title,
            progress: success ? 1 : activity?.content.state.progress ?? 0,
            phase: success ? .succeeded : .failed,
            message: message.isEmpty ? nil : message
        )
        if let activity {
            await activity.end(ActivityContent(state: finalState, staleDate: nil), dismissalPolicy: .default)
            lastUpdateAt.removeValue(forKey: id)
        }
        await postLocalNotification(id: id, title: title, success: success, message: message)
    }

    private func postLocalNotification(id: String, title: String, success: Bool, message: String) async {
        let content = UNMutableNotificationContent()
        content.title = success ? "上传完成" : "上传失败"
        let trimmedTitle = title.isEmpty ? "视频" : title
        let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        content.body = trimmedMessage.isEmpty ? trimmedTitle : trimmedTitle + "：" + trimmedMessage
        content.sound = .default
        content.threadIdentifier = "video.publish"
        content.userInfo = [
            "kind": "video.publish",
            "id": id,
            "success": success
        ]
        let request = UNNotificationRequest(
            identifier: "video.publish." + id,
            content: content,
            trigger: nil
        )
        do {
            try await notificationCenter.add(request)
        } catch {
            // Permission may be denied or the request may be too large. The upload result
            // has already been committed and must not be changed by notification failure.
            NSLog("[NWEB video publish] local notification failed for %@: %@", id, error.localizedDescription)
        }
    }

    private static func normalizedProgress(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(max(value, 0), 1)
    }
}
