import ActivityKit
import Foundation

/// 视频发布的 Live Activity 数据模型。
///
/// 这个文件同时加入 App target 和Widget target；Widget target 不要复制一份
/// Attributes，否则 ActivityKit 会把两份类型视为不同的活动协议。
@available(iOS 16.1, *)
struct VideoPublishAttributes: ActivityAttributes {
    let id: String
    let title: String

    struct ContentState: Codable, Hashable {
        enum Phase: String, Codable, Hashable {
            case publishing
            case succeeded
            case failed
        }

        var title: String
        var progress: Double
        var phase: Phase
        var message: String?
        var updatedAt: Date

        init(title: String, progress: Double, phase: Phase = .publishing, message: String? = nil,
             updatedAt: Date = Date()) {
            self.title = title
            self.progress = progress
            self.phase = phase
            self.message = message
            self.updatedAt = updatedAt
        }
    }
}
