import ActivityKit
import Foundation
import UserNotifications

/// App 侧的视频发布反馈。
///
/// T-113 起视频发布不再自己开一个活动：它报「视频发布」那一行给 JobActivityHub，
/// 和离线下载、照片备份共用一个活动（同一张面孔）。三个发布入口仍是同步的，不阻塞上传任务。
/// 结束时结果写在锁屏卡上；只有系统里关了实时活动（卡显示不出来）时才退回发一条本地通知，同一件事不报两遍。
@available(iOS 16.1, *)
enum VideoPublishFeedback {
    /// 开始或重新接回一个发布。
    static func start(id: String, title: String) {
        DispatchQueue.main.async { MainActor.assumeIsolated { VideoPublishRows.shared.start(id: id, title: title) } }
    }

    /// 更新发布进度（0–1，上传占到 95%，合并、封面、提交占最后 5%）。合并与节流在 JobActivityHub 里做。
    static func update(id: String, title: String, progress: Double) {
        DispatchQueue.main.async { MainActor.assumeIsolated { VideoPublishRows.shared.update(id: id, title: title, progress: progress) } }
    }

    static func finish(id: String, title: String, success: Bool, message: String) {
        Task { await finish(id: id, title: title, success: success, message: message) }
    }

    /// 后台上传回调可 await 这个重载，直到结果交给活动（或退回的本地通知已交给系统排队）。
    /// 通知排队失败不会抛出，也不会改变上传结果。
    static func finish(id: String, title: String, success: Bool, message: String) async {
        let shown = await MainActor.run { VideoPublishRows.shared.finish(id: id, title: title, success: success, message: message) }
        guard JobRules.publishNotice(activityShown: shown) else { return }
        await postLocalNotification(id: id, title: title, success: success, message: message)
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

    private static func isNotificationAllowed(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    private static func postLocalNotification(id: String, title: String, success: Bool, message: String) async {
        let content = UNMutableNotificationContent()
        content.title = success ? "上传完成" : "上传失败"
        let trimmedTitle = title.isEmpty ? "视频" : title
        let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        content.body = trimmedMessage.isEmpty ? trimmedTitle : trimmedTitle + "：" + trimmedMessage
        content.sound = .default
        content.threadIdentifier = "video.publish"
        content.userInfo = ["kind": "video.publish", "id": id, "success": success, "url": JobRules.publishRoute(id)]
        let request = UNNotificationRequest(identifier: "video.publish." + id, content: content, trigger: nil)
        do {
            try await UNUserNotificationCenter.current().add(request)
        } catch {
            // Permission may be denied or the request may be too large. The upload result
            // has already been committed and must not be changed by notification failure.
            NSLog("[NWEB video publish] local notification failed for %@: %@", id, error.localizedDescription)
        }
    }
}

/// 同时有几个发布时合成「视频发布」一行：有需处理的先报它，否则报最早开始、还没做完的那个。
@MainActor
final class VideoPublishRows {
    static let shared = VideoPublishRows()
    private struct One { var title: String; var progress: Double; var started: Date; var row: JobRow? }
    private var items: [String: One] = [:]

    func start(id: String, title: String) {
        guard !id.isEmpty else { NSLog("[NWEB video publish] ignored start with empty id"); return }
        // 重新发起（在发布记录里重试）后，之前那条「需处理」就不再挂在卡上。
        items = items.filter { $0.value.row?.phase != .need }
        if items[id] == nil { items[id] = One(title: title, progress: 0, started: Date(), row: nil) }
        push()
    }

    func update(id: String, title: String, progress: Double) {
        guard items[id] != nil else { return }
        items[id]?.title = title
        items[id]?.progress = progress.isFinite ? min(max(progress, 0), 1) : 0
        push()
    }

    /// 返回 true＝结果已写在活动上（不用再发通知）。
    func finish(id: String, title: String, success: Bool, message: String) -> Bool {
        let wasShown = JobActivityHub.shows(.publish)
        let now = Date().timeIntervalSince1970
        // 「已发布」只在服务器确认入库后才写；服务器只是先收下时写「已上传，入库后家人可见」。
        let confirmed = message.contains("服务器已确认发布")
        let row = success
            ? JobRow(kind: .publish, phase: .done, note: confirmed ? .published : .accepted, percent: 100,
                     title: JobRules.clip(title), route: JobRules.publishRoute(id), at: now)
            : JobRow(kind: .publish, phase: .need, note: .rejected,
                     percent: items[id].map { JobRules.percentOf(Int($0.progress * 1000), 1000) },
                     title: JobRules.clip(title), action: .open, route: JobRules.publishRoute(id), at: now)
        if items[id] == nil { items[id] = One(title: title, progress: success ? 1 : 0, started: Date(), row: row) }
        items[id]?.row = row
        push()
        if success { items[id] = nil }
        return wasShown
    }

    private func push() {
        let now = Date().timeIntervalSince1970
        if let need = items.values.compactMap(\.row).first(where: { $0.phase == .need }) {
            JobActivityHub.post(.publish, need); return
        }
        let active = items.filter { $0.value.row == nil }.sorted { $0.value.started < $1.value.started }
        if let (id, one) = active.first {
            JobActivityHub.post(.publish, JobRow(kind: .publish, phase: .run, note: .uploading,
                                                 percent: JobRules.percentOf(Int(one.progress * 1000), 1000),
                                                 title: JobRules.clip(one.title), route: JobRules.publishRoute(id), at: now))
            return
        }
        if let done = items.values.compactMap(\.row).first { JobActivityHub.post(.publish, done); return }
        JobActivityHub.post(.publish, nil)
    }
}
