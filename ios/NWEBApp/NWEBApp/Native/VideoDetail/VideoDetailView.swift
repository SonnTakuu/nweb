import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

/// NWEB「视频详情与播放页」原生版（T-432）。结构照 handover/sdk-round-1206/NWEB-视频详情与播放页/结构树.md：
///   W0 全屏层（外壳 NativePageHost 盖上）→ NativePageFrame
///   W1 顶部画面（背景图＋播放键；播放交系统全屏播放器，拖进度、字幕在播放器里）
///   W4 ScrollView：标题行、简介、选集(W5)、章节(W6)、信息表(W7 List 风格)、更多类似
///   W8 宽档（中宽及以上）更多类似放 .inspector 右栏，窄档在滚动区底部
/// 用词、主题色取 PageBrand / PageAccount.lang；不写品牌名。
struct VideoDetailView: View {
    @Environment(\.nativeRoutePath) private var routePath
    @State private var model = VideoDetailModel()
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var showSimilar = true

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private func t(_ k: String) -> String { VideoText.t(k, lang) }

    /// 地址 …/~watch/<id> → 条目编号（网页同一格式）。
    static func itemID(fromPath p: String?) -> String? {
        guard let p, let r = p.range(of: "/~watch/") else { return nil }
        let rest = p[r.upperBound...].split(separator: "/").first.map(String.init)
        return rest.flatMap { $0.isEmpty ? nil : $0.removingPercentEncoding }
    }

    var body: some View {
        NativePageFrame(model.item?.seriesName ?? model.item?.title ?? brand.serviceName(.videos)) {
            Group {
                switch model.phase {
                case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .signedOut: message(t("signin"), icon: "person.crop.circle.badge.exclamationmark") { shell.openWeb("/") }
                case .failed: message(t("loadfail"), icon: "exclamationmark.triangle", retry: true) { }
                case .ready: content
                }
            }
        }
        .task(id: routePath) { await model.open(id: Self.itemID(fromPath: routePath)) }
        .onReceive(NotificationCenter.default.publisher(for: .nwebNativePlayerState)) { n in
            if let st = n.object as? [String: Any] { Task { await model.report(state: st) } }
        }
    }

    // MARK: 内容

    @ViewBuilder private var content: some View {
        let main = ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                hero
                VStack(alignment: .leading, spacing: 24) {
                    titleRow
                    if let o = model.item?.overview, !o.isEmpty { Text(o).font(.body).foregroundStyle(.secondary) }
                    episodes
                    chapters
                    infoTable
                    if !wide { similar }
                }
                .padding(.horizontal, KitChrome.margin)
                .padding(.bottom, 24)
            }
        }
        if wide {
            main.inspector(isPresented: $showSimilar) {
                ScrollView { similar.padding(KitChrome.margin) }
                    .inspectorColumnWidth(min: 260, ideal: 340, max: 460)
            }
        } else { main }
    }

    private var wide: Bool { (tier.width != .narrow) }

    // W1：背景图＋播放键
    private var hero: some View {
        let it = model.item
        let img = it?.backdrops?.first ?? it?.thumb ?? it?.poster
        return ZStack(alignment: .bottomLeading) {
            PageImage(api: NWEBNative.api, path: img)
                .aspectRatio(16 / 9, contentMode: .fit)
                .frame(maxWidth: .infinity)
            LinearGradient(colors: [.clear, .black.opacity(0.45)], startPoint: .center, endPoint: .bottom)
            KitCapsule((it?.positionSec ?? 0) > 5 ? t("resume") : t("play"), icon: "play.fill", tint: brand.themeColor) { play(from: nil) }
                .padding(KitChrome.margin)
        }
        .clipShape(RoundedRectangle(cornerRadius: KitShape.card, style: .continuous))
        .padding(.horizontal, KitChrome.margin)
    }

    private var titleRow: some View {
        let it = model.item
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(it?.title ?? "").font(.title2.bold())
                    Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                KitRoundButton((it?.fav ?? false) ? "heart.fill" : "heart", label: t("fav"), tint: (it?.fav ?? false) ? brand.themeColor : nil) { Task { await model.toggleFav() } }
                KitRoundButton((it?.played ?? false) ? "checkmark.circle.fill" : "checkmark.circle", label: t("played"), tint: (it?.played ?? false) ? brand.themeColor : nil) { Task { await model.togglePlayed() } }
            }
        }
    }

    private var subtitle: String {
        let it = model.item
        var parts: [String] = []
        if let s = it?.season, let e = it?.episode { parts.append("S\(s) · E\(e)") }
        if let y = it?.year { parts.append(String(y)) }
        if let d = VideoText.duration(it?.durationSec) { parts.append(d) }
        if let h = it?.media?.h { parts.append("\(h)p") }
        return parts.joined(separator: " · ")
    }

    // W5：选集（季切换＋横向卡轨道）
    @ViewBuilder private var episodes: some View {
        if !model.seasons.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(t("episodes")).font(.headline)
                    Spacer()
                    if model.seasons.count > 1 {
                        Menu {
                            ForEach(model.seasons, id: \.key) { s in
                                Button(seasonName(s)) { model.seasonKey = s.key }
                            }
                        } label: {
                            Label(seasonName(current), systemImage: "chevron.up.chevron.down").font(.subheadline)
                        }
                        .buttonStyle(.glass).buttonBorderShape(.capsule)
                    }
                }
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 12) {
                            ForEach(current.episodes) { ep in episodeCard(ep).id(ep.id) }
                        }
                        .padding(.horizontal, KitChrome.margin)
                    }
                    .padding(.horizontal, -KitChrome.margin)
                    .onAppear { if let id = model.item?.id { proxy.scrollTo(id, anchor: .center) } }
                    .onChange(of: model.seasonKey) { if let id = model.item?.id, current.episodes.contains(where: { $0.id == id }) { proxy.scrollTo(id, anchor: .center) } }
                }
            }
        }
    }

    private var current: VideoSeries.Season { model.seasons.first { $0.key == model.seasonKey } ?? model.seasons[0] }
    private func seasonName(_ s: VideoSeries.Season) -> String {
        if let n = s.name, !n.isEmpty { return n }
        return t("season").replacingOccurrences(of: "%d", with: String(s.index ?? 0))
    }

    private func episodeCard(_ ep: VideoCard) -> some View {
        let on = ep.id == model.item?.id
        return Button { Task { await model.open(id: ep.id) } } label: {
            VStack(alignment: .leading, spacing: 6) {
                PageImage(api: NWEBNative.api, path: ep.thumb ?? ep.poster)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .frame(width: 180)
                    .overlay(alignment: .bottom) {
                        if let p = ep.progress, p > 0 { ProgressView(value: p).tint(brand.themeColor).padding(6) }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: KitShape.card - 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: KitShape.card - 8, style: .continuous).stroke(on ? brand.themeColor : .clear, lineWidth: 3))
                Text("E\(ep.episode ?? 0) · \(ep.title ?? "")").font(.footnote).lineLimit(1).frame(width: 180, alignment: .leading)
            }
        }
        .buttonStyle(.plain)
    }

    // W6：章节行（点一下从这个时间起播）
    @ViewBuilder private var chapters: some View {
        if let ch = model.item?.chapters, !ch.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text(t("chapters")).font(.headline)
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 12) {
                        ForEach(ch) { c in
                            Button { play(from: c.startSec) } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    PageImage(api: NWEBNative.api, path: c.image).aspectRatio(16 / 9, contentMode: .fit).frame(width: 150)
                                        .clipShape(RoundedRectangle(cornerRadius: KitShape.card - 8, style: .continuous))
                                    Text(VideoText.clock(c.startSec) + (c.name.map { " · " + $0 } ?? "")).font(.caption).lineLimit(1).frame(width: 150, alignment: .leading)
                                }
                            }.buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, KitChrome.margin)
                }
                .padding(.horizontal, -KitChrome.margin)
            }
        }
    }

    // W7：信息表（视频、音轨、字幕）
    @ViewBuilder private var infoTable: some View {
        if let m = model.item?.media {
            VStack(alignment: .leading, spacing: 8) {
                Text(t("info")).font(.headline)
                VStack(alignment: .leading, spacing: 10) {
                    row(t("video"), [m.container, m.videoCodec, m.w.flatMap { w in m.h.map { "\(w)×\($0)" } }, m.videoRange].compactMap { $0 }.joined(separator: " · "))
                    if let a = m.audio, !a.isEmpty { row(t("audio"), a.map { track($0) }.joined(separator: "\n")) }
                    if let s = m.subtitles, !s.isEmpty { row(t("subtitles"), s.map { track($0) }.joined(separator: "\n")) }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .kitPanel()
            }
        }
    }

    private func track(_ x: VideoDetailItem.Track) -> String { [x.name ?? x.title, x.lang, x.codec].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ") }

    private func row(_ k: String, _ v: String) -> some View {
        HStack(alignment: .top) {
            Text(k).foregroundStyle(.secondary).frame(width: 64, alignment: .leading)
            Text(v).frame(maxWidth: .infinity, alignment: .leading)
        }.font(.subheadline)
    }

    // 更多类似（W8 宽档放右栏）
    @ViewBuilder private var similar: some View {
        if !model.similar.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text(t("similar")).font(.headline)
                if wide {
                    LazyVStack(spacing: 12) { ForEach(model.similar) { similarCard($0) } }
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 12) { ForEach(model.similar) { similarCard($0) } }
                            .padding(.horizontal, KitChrome.margin)
                    }
                    .padding(.horizontal, -KitChrome.margin)
                }
            }
        }
    }

    private func similarCard(_ c: VideoCard) -> some View {
        Button { Task { await model.open(id: c.id) } } label: {
            VStack(alignment: .leading, spacing: 6) {
                PageImage(api: NWEBNative.api, path: c.thumb ?? c.poster).aspectRatio(16 / 9, contentMode: .fit)
                    .frame(maxWidth: wide ? .infinity : 180)
                    .clipShape(RoundedRectangle(cornerRadius: KitShape.card - 8, style: .continuous))
                Text(c.title ?? "").font(.footnote).lineLimit(1)
            }
            .frame(width: wide ? nil : 180, alignment: .leading)
        }.buttonStyle(.plain)
    }

    // MARK: 动作

    private func play(from sec: Double?) {
        guard let it = model.item, let url = it.playback?.auto ?? it.playback?.direct else { return }
        var payload: [String: Any] = ["url": url, "title": it.title ?? "", "id": it.id]
        let start = sec ?? ((it.positionSec ?? 0) > 5 ? it.positionSec! : 0)
        if start > 0 { payload["startAt"] = start }
        shell.playVideo(payload)
    }

    private func message(_ text: String, icon: String, retry: Bool = false, action: @escaping () -> Void) -> some View {
        VStack(spacing: 14) {
            Image(systemName: icon).font(.largeTitle).foregroundStyle(.secondary)
            Text(text).font(.headline)
            if retry { KitCapsule(t("retry"), icon: "arrow.clockwise") { Task { await model.open(id: Self.itemID(fromPath: routePath)) } } }
            else { KitCapsule(t("signin"), icon: "globe", tint: brand.themeColor, action: action) }
            KitCapsule(t("web"), icon: "safari", action: shell.close)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension Notification.Name {
    /// 原生播放器的状态（payload 同 video.state）。页面用它回报进度；NativeBridge 转发。
    static let nwebNativePlayerState = Notification.Name("NWEBNativePlayerState")
}
