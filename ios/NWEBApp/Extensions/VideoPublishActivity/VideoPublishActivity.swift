import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

// T-113 后台任务实时活动（素材库 ui.live-activity.job 的原生写法）：离线下载、照片备份、视频发布共用这一张面孔。
// 原来视频发布自己那套（系统图标＋百分比＋「上传中」字）已换成这一份，不留两套。
// 结构和数值照 digitaq-kit/components/job-activity/job-activity.css：记号 28、外圈 3.6、进度线高 3 角 2、按钮胶囊高 36、卡片边距 14。

struct JobActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: JobActivityAttributes.self) { context in
            JobLockSurface(state: context.state)
                .widgetURL(JobLink.url(JobFace.lead(context.state.rows)?.route ?? JobRules.backupRoute))
        } dynamicIsland: { context in
            let rows = context.state.rows
            let lead = JobFace.lead(rows)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    JobCardBody(rows: rows, at: context.state.at, palette: .dark, dense: true)
                        .padding(.horizontal, 4)
                }
            } compactLeading: {
                if let lead { JobMark(row: lead, palette: .dark) }
            } compactTrailing: {
                if let lead { JobCompactValue(row: lead) }
            } minimal: {
                if let lead { JobMark(row: lead, palette: .dark) }
            }
            .widgetURL(JobLink.url(lead?.route ?? JobRules.backupRoute))
            .keylineTint(lead.map { JobPalette.dark.tint($0) } ?? .white)
        }
        .supplementalActivityFamilies([.small])
    }
}

/// 收起时只显示第一件；第一件做完了而后面还有在进行的，就显示后面那件。
enum JobFace {
    static func lead(_ rows: [JobRow]) -> JobRow? { rows.first { $0.phase != .done } ?? rows.first }

    static func symbol(_ r: JobRow) -> String {
        switch r.phase {
        case .need: return "exclamationmark.triangle"
        case .wait: return "pause.fill"
        case .done: return "checkmark"
        case .run:
            switch r.kind {
            case .download: return "arrow.down"
            case .backup: return "icloud.and.arrow.up"
            case .publish: return "movieclapper"
            }
        }
    }
}

/// 四种意思四个颜色，和 Developer 看板活动同一套。黑底（灵动岛、展开、手表）上的绿色提到 #59d898（原型定的两处之一）。
struct JobPalette {
    let run: Color, wait: Color, need: Color, done: Color, ink: Color, ink2: Color, onButton: Color

    static let dark = JobPalette(run: Color(hex: 0x3B9BFF), wait: Color(hex: 0xAEAEB2), need: Color(hex: 0xFF9500), done: Color(hex: 0x59D898),
                                 ink: .white, ink2: Color(white: 0.92).opacity(0.62), onButton: .black)
    static let light = JobPalette(run: Color(hex: 0x0A84FF), wait: Color(hex: 0x48484D), need: Color(hex: 0xB35900), done: Color(hex: 0x1F7A4C),
                                  ink: Color(hex: 0x111111), ink2: Color(red: 60 / 255, green: 60 / 255, blue: 67 / 255).opacity(0.72), onButton: .white)

    func tint(_ r: JobRow) -> Color {
        switch r.phase { case .run: run; case .wait: wait; case .need: need; case .done: done }
    }
}

private extension Color {
    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}

/// 记号：28 的圆。外圈＝完成比例；还在清点画虚线；需处理是橙色三角、不画圈。
struct JobMark: View {
    let row: JobRow
    let palette: JobPalette
    var size: CGFloat = 28

    var body: some View {
        let tint = palette.tint(row)
        let line = size * 3.6 / 28
        ZStack {
            if row.phase == .need {
                Image(systemName: JobFace.symbol(row)).font(.system(size: size * 23 / 28, weight: .semibold))
            } else {
                if row.counted {
                    Circle().stroke(tint.opacity(0.32), lineWidth: line)
                    Circle().trim(from: 0, to: row.phase == .done ? 1 : (row.fraction ?? 0))
                        .stroke(tint, style: StrokeStyle(lineWidth: line, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                } else {
                    // 还不知道总量：虚线圈，不表示任何比例。
                    Circle().stroke(tint, style: StrokeStyle(lineWidth: line, dash: [size * 5.4 / 28, size * 4.2 / 28]))
                }
                Image(systemName: JobFace.symbol(row))
                    .font(.system(size: size * (row.phase == .wait ? 13 : 14) / 28, weight: .bold))
            }
        }
        .padding(line / 2)
        .frame(width: size, height: size)
        .foregroundStyle(tint)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JobCopy.system.title(row))
        .accessibilityValue(row.value ?? "")
    }
}

/// 收起时右边的数；还在清点时不写。限宽（Duo、横屏、同时有别的活动）时只留左边的记号。
struct JobCompactValue: View {
    let row: JobRow

    var body: some View {
        if #available(iOS 27.0, *) { Limited(row: row) } else { Value(row: row) }
    }

    @available(iOS 27.0, *)
    private struct Limited: View {
        let row: JobRow
        @Environment(\.isDynamicIslandLimitedInWidth) private var limited
        var body: some View { if !limited { Value(row: row) } }
    }

    private struct Value: View {
        let row: JobRow
        var body: some View {
            if let v = row.value {
                Text(v).font(.system(size: 16, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(JobPalette.dark.tint(row))
                    .lineLimit(1).fixedSize()
            }
        }
    }
}

/// 锁屏、通知中心和手表智能叠放（.small）。
struct JobLockSurface: View {
    let state: JobActivityAttributes.ContentState
    @Environment(\.activityFamily) private var family
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if family == .small {
            JobWatchFace(row: JobFace.lead(state.rows))
        } else {
            JobCardBody(rows: state.rows, at: state.at, palette: scheme == .dark ? .dark : .light)
                .padding(14)
                .frame(minHeight: 84)
        }
    }
}

/// 手表：记号＋两行（数、短句）。只能看；点了在 iPhone 上打开。
struct JobWatchFace: View {
    let row: JobRow?

    var body: some View {
        if let row {
            let copy = JobCopy.system
            HStack(spacing: 9) {
                JobMark(row: row, palette: .dark)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.value.map { $0 + copy.unit(row) } ?? copy.title(row))
                        .font(.system(size: row.value == nil ? 15 : 18, weight: .bold)).monospacedDigit()
                        .foregroundStyle(.white).lineLimit(1).minimumScaleFactor(0.8)
                    Text(copy.note(row, short: true))
                        .font(.system(size: 13)).foregroundStyle(JobPalette.dark.ink2)
                        .lineLimit(1).truncationMode(.tail)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
        }
    }
}

/// 展开（黑底）和锁屏卡共用的正文：一件时是标题行＋大字＋进度线＋一句话（需处理时右边一个按钮）；几件时每种任务一行，最多三行。
struct JobCardBody: View {
    let rows: [JobRow]
    let at: Double
    let palette: JobPalette
    /// 展开的灵动岛高度有上限：几件同时时每件压成两行单行字，三件也不被裁掉底边。
    var dense = false

    var body: some View {
        let copy = JobCopy.system
        if rows.count > 1 {
            VStack(alignment: .leading, spacing: dense ? 2 : 4) {
                ForEach(rows, id: \.kind) { r in
                    Link(destination: JobLink.url(r.route)) { JobRowLine(row: r, palette: palette, copy: copy, dense: dense) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else if let r = rows.first {
            JobSingle(row: r, palette: palette, copy: copy)
        }
    }
}

private struct JobSingle: View {
    let row: JobRow
    let palette: JobPalette
    let copy: JobCopy

    var body: some View {
        let tint = palette.tint(row)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                JobMark(row: row, palette: palette).accessibilityHidden(true)
                // 有量时标题只写哪种任务；还在清点时写「哪种任务 · 状态」，因为下面没有大字。
                Text(row.counted ? copy.kind(row.kind) : copy.title(row))
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Text(Date(timeIntervalSince1970: row.at), format: .dateTime.hour().minute())
                    .font(.system(size: 13)).foregroundStyle(palette.ink2).monospacedDigit()
            }
            if let v = row.value {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(v + copy.unit(row)).font(.system(size: 22, weight: .bold)).monospacedDigit()
                        .foregroundStyle(palette.ink).lineLimit(1).fixedSize()
                    if let res = copy.result(row) {
                        Text(res).font(.system(size: 15, weight: .semibold)).foregroundStyle(palette.ink2).lineLimit(1)
                    }
                }
            }
            if let f = row.fraction {
                JobBar(fraction: row.phase == .done ? 1 : f, tint: tint)
            }
            HStack(spacing: 10) {
                Text(copy.lineSafe(copy.note(row)))
                    .font(.system(size: 14, weight: row.phase == .need ? .semibold : .regular))
                    .foregroundStyle(row.phase == .need ? tint : palette.ink2)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if row.phase == .need, let a = row.action {
                    JobButton(row: row, action: a, palette: palette, copy: copy)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 同时几件时的一行：记号、任务名＋一句短话、数；需处理的那行右边一个按钮。
private struct JobRowLine: View {
    let row: JobRow
    let palette: JobPalette
    let copy: JobCopy
    var dense = false

    var body: some View {
        HStack(spacing: 8) {
            JobMark(row: row, palette: palette, size: dense ? 22 : 24)
            // 任务名一行、短句一行：需处理的原因不被截成半句（「收下」也不会被拆开）。
            VStack(alignment: .leading, spacing: dense ? 0 : 1) {
                Text(copy.kind(row.kind)).font(.system(size: dense ? 14 : 15, weight: .semibold)).foregroundStyle(palette.ink).lineLimit(1)
                Text(copy.lineSafe(copy.note(row, short: true))).font(.system(size: dense ? 12 : 13, weight: row.phase == .need ? .semibold : .regular))
                    .foregroundStyle(row.phase == .need ? palette.tint(row) : palette.ink2)
                    .lineLimit(dense ? 1 : 2).minimumScaleFactor(dense ? 0.85 : 1).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let v = row.value {
                Text(v).font(.system(size: 16, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(palette.tint(row)).fixedSize()
            }
            if row.phase == .need, let a = row.action {
                JobButton(row: row, action: a, palette: palette, copy: copy)
            }
        }
        .frame(minHeight: dense ? 30 : 36)
    }
}

/// 进度线：照 ui.progress，高 3、角 2。
private struct JobBar: View {
    let fraction: Double
    let tint: Color

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 2).fill(tint.opacity(0.24))
                RoundedRectangle(cornerRadius: 2).fill(tint).frame(width: g.size.width * min(1, max(0, fraction)))
            }
        }
        .frame(height: 3)
        .accessibilityHidden(true)
    }
}

/// 唯一的按钮，只在需处理时出现：能直接重来的写「重试」（唤醒那一项），要进 App 处理的写「去处理」（落到出问题的那一页）。
private struct JobButton: View {
    let row: JobRow
    let action: JobRow.Action
    let palette: JobPalette
    let copy: JobCopy

    var body: some View {
        let label = Text(copy.button(action))
            .font(.system(size: 15, weight: .semibold))
            .lineLimit(1).fixedSize()
            .padding(.horizontal, 16)
            .frame(minWidth: 64, minHeight: 36)
            .foregroundStyle(palette.onButton)
            .background(palette.tint(row), in: Capsule())
        if action == .retry, let id = row.retryId {
            Button(intent: RetryPhotoBackupIntent(id: id)) { label }.buttonStyle(.plain)
        } else {
            Link(destination: JobLink.url(row.route)) { label }
        }
    }
}

@main
struct VideoPublishActivityBundle: WidgetBundle {
    var body: some Widget {
        JobActivityWidget()
    }
}
