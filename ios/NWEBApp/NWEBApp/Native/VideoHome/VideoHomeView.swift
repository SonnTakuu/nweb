import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// NWEB「视频首页与片库」原生版（T-432）。编号照 handover/sdk-round-1206/NWEB-视频首页与片库/结构树.md：
// H0 NavigationStack（标题、选项条）＝ NativePageFrame ＋ KitScopeChips；H1 ScrollView；H2 横向 ScrollView 行；
// H3 卡 ＝ KitMediaCard；H4 LazyVGrid；H5 条数｜排序胶囊；H6 视频筛选（库选项条 ＋ 已看/未看）。
// 用词：标题用实例的视频服务名（PageBrand.serviceName）；其余少数固定词按用户语言，缺的回英文。主题色取实例设置（environment tint）。

private struct VText {
    let lang: String
    func callAsFunction(_ k: String) -> String { Self.dict[k]?[lang] ?? Self.dict[k]?["en"] ?? k }
    static let dict: [String: [String: String]] = [
        "home": ["en": "Home", "zh": "首页", "ja": "ホーム"],
        "resume": ["en": "Continue Watching", "zh": "继续观看", "ja": "続きを見る"],
        "sora": ["en": "Picked for you", "zh": "助手为你挑的", "ja": "おすすめ"],
        "forYou": ["en": "Recommended", "zh": "为你推荐", "ja": "あなたへのおすすめ"],
        "latest": ["en": "Latest", "zh": "最新", "ja": "最新"],
        "all": ["en": "All", "zh": "全部", "ja": "すべて"],
        "unplayed": ["en": "Unwatched", "zh": "未看", "ja": "未視聴"],
        "played": ["en": "Watched", "zh": "已看", "ja": "視聴済み"],
        "count": ["en": "%d items", "zh": "%d 项", "ja": "%d 件"],
        "left": ["en": "%d left", "zh": "还剩 %d 集", "ja": "残り %d 話"],
        "done": ["en": "Done", "zh": "已看完", "ja": "視聴済み"],
        "empty": ["en": "Nothing here yet", "zh": "这里还没有内容", "ja": "まだありません"],
        "noResults": ["en": "No results", "zh": "没有符合的内容", "ja": "該当なし"],
        "retry": ["en": "Retry", "zh": "重试", "ja": "再試行"],
        "failed": ["en": "Couldn't load", "zh": "暂时取不到", "ja": "読み込めません"],
        "signin": ["en": "Sign in on the web", "zh": "去网页登录", "ja": "Web でログイン"],
        "notInterested": ["en": "Not interested", "zh": "不感兴趣", "ja": "興味なし"],
        "sort": ["en": "Sort", "zh": "排序", "ja": "並べ替え"],
        "newest": ["en": "Newest", "zh": "最新在前", "ja": "新しい順"],
        "oldest": ["en": "Oldest", "zh": "最早在前", "ja": "古い順"],
        "added": ["en": "Recently added", "zh": "最近添加", "ja": "追加日"],
        "name": ["en": "Name", "zh": "名称", "ja": "名前"],
        "premiere": ["en": "Release date", "zh": "上映日期", "ja": "公開日"],
        "rating": ["en": "Rating", "zh": "评分", "ja": "評価"],
        "seasonEp": ["en": "S%d E%d", "zh": "第 %d 季 第 %d 集", "ja": "シーズン%d 第%d話"],
    ]
}

struct VideoHomeView: View {
    @State private var store = VideoHomeStore()
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var t: VText { VText(lang: lang) }
    private var margin: CGFloat { KitChrome.margin }

    var body: some View {
        NativePageFrame(brand.serviceName(.videos, lang: lang)) {
            VStack(spacing: 0) {
                if !store.libraries.isEmpty { chips.padding(.vertical, 8) }
                content
            }
        }
        .task { await store.loadHome() }
    }

    // MARK: H0/H6 选项条与已看/未看
    private var chips: some View {
        VStack(spacing: 8) {
            KitScopeChips(
                [(id: "home", title: t("home"))] + store.libraries.map { (id: $0.id, title: $0.name) },
                selection: Binding(get: { store.selected }, set: { (id: String) in Task { @MainActor in await store.select(id) } }),
                tint: brand.themeColor, inset: margin)
            if store.selected != "home", session.user != nil {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: KitChrome.gapInGroup) {
                        ForEach(VideoHomeStore.Played.allCases, id: \.self) { p in
                            KitCapsule(t(p.rawValue), tint: store.played == p ? brand.themeColor : nil) { Task { await store.setPlayed(p) } }
                        }
                    }.padding(.horizontal, margin)
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch store.load {
        case .idle, .loading where store.home == nil:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let e) where store.home == nil:
            failure(e)
        default:
            if store.selected == "home" { homePage } else { libraryPage }
        }
    }

    private func failure(_ e: PageAPIError) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "film").font(.largeTitle).foregroundStyle(.secondary)
            Text(e.isNotSignedIn ? t("signin") : t("failed")).foregroundStyle(.secondary)
            if e.isNotSignedIn { KitCapsule(t("signin"), icon: "globe") { shell.openWeb("/") } }
            else { KitCapsule(t("retry"), icon: "arrow.clockwise") { Task { await store.loadHome() } } }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: 首页（H1/H2/H3）
    private var homePage: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                if !(store.home?.resume.isEmpty ?? true) {
                    row(t("resume"), id: "resume", items: store.home?.resume ?? [], landscape: true)
                }
                let sora = store.soraItems.filter { !store.hidden.contains($0.id) }
                if !sora.isEmpty { row(t("sora"), id: "sora", items: sora, landscape: sora.contains { $0.poster == nil }, menu: true) }
                let seen = Set(sora.map(\.id))
                ForEach(store.recoRows) { r in
                    if let its = store.visible(r, excluding: seen) {
                        row(r.title.flatMap { $0.isEmpty ? nil : $0 } ?? t("forYou"), id: r.key, items: its,
                            landscape: !its.allSatisfy { ($0.kind == "movie" || $0.kind == "series") && $0.poster != nil }, menu: true)
                    }
                }
                if store.home?.layout == "single" { singleHome }
                ForEach(store.home?.latest ?? []) { l in
                    if !l.items.isEmpty {
                        row("\(t("latest")) · \(l.libraryName)", id: "latest-" + l.libraryId, items: l.items,
                            landscape: l.items.contains { $0.poster == nil })
                    }
                }
                if isEmptyHome { emptyBox(t("empty")) }
            }
            .padding(.vertical, 8)
        }
        .refreshable { await store.loadHome() }
    }

    private var isEmptyHome: Bool {
        (store.home?.resume.isEmpty ?? true) && store.recoRows.isEmpty && store.soraItems.isEmpty
            && (store.home?.latest ?? []).allSatisfy { $0.items.isEmpty } && store.home?.layout != "single"
    }

    /// 只有一个库时首页直接是这个库（后端 layout=single）：切到库页。
    private var singleHome: some View {
        Color.clear.frame(height: 0).task { if let l = store.libraries.first { await store.select(l.id) } }
    }

    private func row(_ title: String, id: String, items: [VideoItem], landscape: Bool, menu: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.title3.weight(.semibold)).padding(.horizontal, margin)
                .accessibilityAddTraits(.isHeader)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 12) {
                    ForEach(items) { it in
                        card(it, width: landscape ? 240 : 120, landscape: landscape)
                            .contextMenu { if menu { Button(t("notInterested"), systemImage: "hand.thumbsdown") { Task { await store.notInterested(it) } } } }
                    }
                }
                .padding(.horizontal, margin)
            }
        }
    }

    // MARK: 库页（H4/H5）
    private var libraryPage: some View {
        let lib = store.library
        let sq = lib?.isHomeVideos == true
        let cols = (tier.width != .narrow) ? 150.0 : 104.0
        return ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(store.total.map { String(format: t("count"), $0) } ?? "").font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    sortMenu(lib)
                }.padding(.horizontal, margin)
                if store.items.isEmpty {
                    switch store.libLoad {
                    case .failed(let e): failure(e).frame(height: 240)
                    case .loaded: emptyBox(store.played == .all ? t("empty") : t("noResults"))
                    default: ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
                    }
                } else {
                    grid(width: tier.size.width, minCell: cols, square: sq)
                }
            }
            .padding(.vertical, 8)
        }
        .refreshable { await store.loadLibrary(reset: true) }
    }

    private func layout(width: CGFloat, minCell: CGFloat) -> (cell: CGFloat, count: Int) {
        let avail = max(0, width - margin * 2), gap: CGFloat = 12
        let n = max(2, Int((avail + gap) / (minCell + gap)))
        return ((avail - gap * CGFloat(n - 1)) / CGFloat(n), n)
    }

    private func grid(width: CGFloat, minCell: CGFloat, square: Bool) -> some View {
        let (cell, n) = layout(width: width, minCell: minCell)
        return LazyVGrid(columns: Array(repeating: GridItem(.fixed(cell), spacing: 12, alignment: .top), count: n), alignment: .leading, spacing: 12) {
            ForEach(store.items) { it in
                card(it, width: cell, landscape: false, square: square)
                    .onAppear { if it.id == store.items.last?.id { Task { await store.loadLibrary(reset: false) } } }
            }
        }
        .padding(.horizontal, margin)
    }

    private func sortMenu(_ lib: VideoLibrary?) -> some View {
        let cur = store.sort(for: lib)
        return Menu {
            ForEach(store.sorts(for: lib), id: \.self) { s in
                Button { store.setSort(s) } label: {
                    if s == cur { Label(t(s.label), systemImage: "checkmark") } else { Label(t(s.label), systemImage: s.icon) }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.up.arrow.down")
                Text(t(cur.label)).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption)
            }
            .font(.subheadline).padding(.horizontal, KitChrome.capsuleTabPadding).frame(minHeight: KitChrome.capsuleHeight)
            .glassEffect(.regular, in: Capsule())
        }
        .accessibilityLabel("\(t("sort")): \(t(cur.label))")
    }

    // MARK: H3 卡
    @ViewBuilder
    private func card(_ it: VideoItem, width: CGFloat, landscape: Bool, square: Bool = false) -> some View {
        let signedIn = session.user != nil
        let isSeries = it.kind == "series"
        let land = it.isLandscape
        let url = land || landscape ? (it.thumb ?? it.poster) : (it.poster ?? it.thumb)
        let aspect: CGFloat = square ? 1 : (landscape ? 16.0 / 9 : 2.0 / 3)
        let sub = subtitle(it, signedIn: signedIn)
        Button { open(it) } label: {
            KitMediaCard(
                width: width, aspect: aspect, title: square ? nil : it.displayTitle, subtitle: square ? nil : sub,
                duration: (land || square) ? duration(it.durationSec) : nil,
                remaining: signedIn && isSeries && it.played != true ? it.unplayedCount : nil,
                done: signedIn && it.played == true,
                progress: signedIn && it.played != true ? it.progress : nil
            ) {
                PageRemoteImage(api: NWEBNative.api, path: url, width: width, mode: .fill) { placeholder(it) }
                    .background(blurFill(url, width: width, show: land && !landscape && !square))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel([it.displayTitle, sub].compactMap { $0 }.joined(separator: ", "))
    }

    /// 横图放进竖版格：同一张图放大模糊铺底、前景居中不裁（同网页 vb4ls）。
    @ViewBuilder private func blurFill(_ url: String?, width: CGFloat, show: Bool) -> some View {
        if show, let url {
            PageRemoteImage(api: NWEBNative.api, path: url, width: 60, mode: .fill) { Color.clear }.blur(radius: 12).scaleEffect(1.32)
        }
    }

    private func placeholder(_ it: VideoItem) -> some View {
        ZStack {
            Rectangle().fill(.quaternary)
            VStack(spacing: 6) {
                Image(systemName: it.kind == "series" ? "tv" : it.kind == "movie" ? "film" : "video").font(.title2)
                Text(it.displayTitle).font(.caption).lineLimit(2).multilineTextAlignment(.center).padding(.horizontal, 8)
            }.foregroundStyle(.secondary)
        }
    }

    private func subtitle(_ it: VideoItem, signedIn: Bool) -> String? {
        switch it.kind {
        case "series":
            if signedIn, it.played == true { return t("done") }
            if signedIn, let n = it.unplayedCount, n > 0 { return String(format: t("left"), n) }
            return it.year.map(String.init)
        case "episode":
            if let s = it.season, let e = it.episode { return String(format: t("seasonEp"), s, e) }
            return nil
        case "movie": return it.year.map(String.init)
        default:
            if let d = it.takenAt.flatMap(Self.date) { return d }
            return it.year.map(String.init)
        }
    }

    private static func date(_ s: String) -> String? {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = f.date(from: s) ?? ISO8601DateFormatter().date(from: s) else { return nil }
        return d.formatted(date: .abbreviated, time: .omitted)
    }

    private func duration(_ sec: Double?) -> String? {
        guard let sec, sec > 0 else { return nil }
        let s = Int(sec), h = s / 3600, m = s % 3600 / 60, r = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, r) : String(format: "%d:%02d", m, r)
    }

    private func emptyBox(_ text: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "film").font(.largeTitle)
            Text(text)
        }.foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 60)
    }

    /// 点卡片：详情与播放页属另一页卡（videoDetail），还没原生，交回网页打开（同一部片）。
    private func open(_ it: VideoItem) {
        guard let slug = brand.slugs["videos"] else { return shell.openWeb("/") }
        let seg = it.kind == "series" ? "~series" : "~watch"
        shell.openWeb("/#/\(slug)/\(seg)/\(it.id)")
    }
}
