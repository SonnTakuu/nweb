import ActivityKit
import SwiftUI
import WidgetKit

@available(iOS 16.1, *)
struct VideoPublishActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VideoPublishAttributes.self) { context in
            VideoPublishLockScreenView(context: context)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: iconName(context.state.phase))
                        .foregroundStyle(iconColor(context.state.phase))
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.title)
                        .font(.headline)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(progressText(context.state.progress))
                        .font(.headline.monospacedDigit())
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VideoPublishProgressView(state: context.state)
                }
            } compactLeading: {
                Image(systemName: iconName(context.state.phase))
                    .foregroundStyle(iconColor(context.state.phase))
            } compactTrailing: {
                Text(progressText(context.state.progress))
                    .font(.caption2.monospacedDigit())
            } minimal: {
                Image(systemName: iconName(context.state.phase))
                    .foregroundStyle(iconColor(context.state.phase))
            }
        }
    }
}

@available(iOS 16.1, *)
private struct VideoPublishLockScreenView: View {
    let context: ActivityViewContext<VideoPublishAttributes>

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: iconName(context.state.phase))
                    .foregroundStyle(iconColor(context.state.phase))
                Text(context.state.title)
                    .font(.headline)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(progressText(context.state.progress))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            VideoPublishProgressView(state: context.state)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

@available(iOS 16.1, *)
private struct VideoPublishProgressView: View {
    let state: VideoPublishAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ProgressView(value: state.progress)
                .tint(iconColor(state.phase))
            if let message = state.message, !message.isEmpty {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            } else {
                Text(statusText(state.phase))
                    .font(.caption)
                    .foregroundStyle(iconColor(state.phase))
            }
        }
    }
}

@available(iOS 16.1, *)
@main
struct VideoPublishActivityBundle: WidgetBundle {
    var body: some Widget {
        VideoPublishActivityWidget()
    }
}

@available(iOS 16.1, *)
private func progressText(_ progress: Double) -> String {
    "\(Int((min(max(progress, 0), 1) * 100).rounded()))%"
}

@available(iOS 16.1, *)
private func iconName(_ phase: VideoPublishAttributes.ContentState.Phase) -> String {
    switch phase {
    case .publishing: return "arrow.up.circle.fill"
    case .succeeded: return "checkmark.circle.fill"
    case .failed: return "exclamationmark.triangle.fill"
    }
}

@available(iOS 16.1, *)
private func iconColor(_ phase: VideoPublishAttributes.ContentState.Phase) -> Color {
    switch phase {
    case .publishing: return .blue
    case .succeeded: return .green
    case .failed: return .orange
    }
}

@available(iOS 16.1, *)
private func statusText(_ phase: VideoPublishAttributes.ContentState.Phase) -> String {
    switch phase {
    case .publishing: return "上传中"
    case .succeeded: return "上传完成"
    case .failed: return "上传失败"
    }
}
