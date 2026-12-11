import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// NWEB 动态列表（T-432，结构树 F1–F2.1，卡 t_798e55d8）。
// F1 NavigationStack（页面框）；F1.1 ScrollView + 下拉刷新（.refreshable）+ 近底接着取；
// F2 多列 LazyVStack（列数＝可用宽 ÷ 最小列宽 300、列距 14、最多 4 列，与网页 Grid[data-flow=masonry] 同一规则）；
// F2.1 卡＝动态卡面（作者、时间、正文、图／视频缩略、点赞＝收藏、回应、评论入口）。
// 本卡不含：动态搜索、筛选面板、标签、统计、通知收件箱（F3–F6，后续卡）；点评论入口回网页打开该条动态（详情页另有页卡）。
// 用词、主题色从实例设置读（PageBrand）；本页的说明文字按用户语言取，与网页字典同一份文案。
private enum FeedText {
    static func t(_ key: String, _ lang: String) -> String {
        let zh = lang == "zh", ja = lang == "ja"
        switch key {
        case "latest": return zh ? "最新" : ja ? "新着" : "Latest"
        case "fav": return zh ? "收藏" : ja ? "お気に入り" : "Favorites"
        case "archived": return zh ? "归档" : ja ? "アーカイブ" : "Archived"
        case "empty.latest": return zh ? "还没有动态" : ja ? "まだ投稿はありません" : "No Posts Yet"
        case "empty.fav": return zh ? "还没有收藏" : ja ? "お気に入りはまだありません" : "No Favorites Yet"
        case "empty.archived": return zh ? "没有归档的动态" : ja ? "アーカイブはありません" : "Nothing Archived"
        case "emptySub.fav": return zh ? "收藏的动态会出现在这里。" : ja ? "お気に入りにした投稿がここに表示されます。" : "Posts you save will appear here."
        case "fail": return zh ? "没能加载" : ja ? "読み込めませんでした" : "Couldn't Load"
        case "retry": return zh ? "重试" : ja ? "再試行" : "Retry"
        case "loading": return zh ? "正在加载…" : ja ? "読み込み中…" : "Loading…"
        case "comments": return zh ? "评论" : ja ? "コメント" : "Comments"
        case "pinned": return zh ? "置顶" : ja ? "ピン留め" : "Pinned"
        case "edited": return zh ? "已编辑" : ja ? "編集済み" : "Edited"
        case "favorite": return zh ? "收藏" : ja ? "お気に入り" : "Favorite"
        case "signin": return zh ? "请先登录" : ja ? "ログインしてください" : "Sign in first"
        case "web": return zh ? "去网页" : ja ? "ウェブで開く" : "Open on the web"
        default: return key
        }
    }
}

struct FeedListView: View {
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var store = FeedListStore()

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private func t(_ k: String) -> String { FeedText.t(k, lang) }
    private let margin = KitChrome.margin

    var body: some View {
        NativePageFrame(brand.serviceName(.posts, lang: lang)) {
            Group {
                switch session.state {
                case .signedOut: notSignedIn
                default: scroll
                }
            }
            .task(id: session.user?.id) { if session.user != nil { await store.reload(keepItems: false) } }
        }
    }

    // F1.1 ScrollView
    private var scroll: some View {
        ScrollView {
            LazyVStack(spacing: 0, pinnedViews: []) {
                tabs.padding(.horizontal, margin).padding(.bottom, KitChrome.gapBetweenGroups)
                content
            }
            .padding(.bottom, margin)
        }
        .refreshable { await store.reload() }
    }

    private var tabs: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: KitChrome.gapInGroup) {
                ForEach(FeedListStore.Tab.allCases) { tb in
                    KitCapsule(t(tb.rawValue), icon: tb.icon, tint: store.tab == tb ? brand.themeColor : nil) {
                        Task { await store.select(tb) }
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    @ViewBuilder private var content: some View {
        if store.items.isEmpty {
            switch store.load {
            case .failed(let e): failBox(e)
            case .loaded: emptyBox
            default: ProgressView(t("loading")).padding(.top, 60)
            }
        } else {
            columns
            switch store.moreLoad {
            case .loading: ProgressView().padding(.vertical, 20)
            case .failed: KitCapsule(t("retry"), icon: "arrow.clockwise") { Task { await store.loadMore() } }.padding(.vertical, 16)
            default: EmptyView()
            }
        }
    }

    // F2 多列
    private var columns: some View {
        let gap: CGFloat = 14
        let width = max(0, tier.size.width - margin * 2)
        let n = FeedColumns.count(width: width, gap: gap)
        let cols = FeedColumns.split(store.items, columns: n)
        let lastIds = Set(store.items.suffix(3).map(\.id))
        return HStack(alignment: .top, spacing: gap) {
            ForEach(cols.indices, id: \.self) { i in
                LazyVStack(spacing: gap) {
                    ForEach(cols[i]) { p in
                        FeedCard(post: p, lang: lang,
                                 onFav: { Task { await store.toggleFav(p) } },
                                 onReact: { ty in Task { await store.toggleReaction(p, type: ty) } },
                                 onComments: { openWeb(p) })
                            .onAppear { if lastIds.contains(p.id) { Task { await store.loadMore() } } }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .top)
            }
        }
        .padding(.horizontal, margin)
    }

    private var emptyBox: some View {
        ContentUnavailableView {
            Label(t("empty." + store.tab.rawValue), systemImage: store.tab.icon)
        } description: {
            if store.tab == .fav { Text(t("emptySub.fav")) }
        }
        .padding(.top, 40)
    }

    private func failBox(_ e: PageAPIError) -> some View {
        ContentUnavailableView {
            Label(t("fail"), systemImage: "icloud.slash")
        } actions: {
            KitCapsule(t("retry"), icon: "arrow.clockwise") { Task { await store.reload(keepItems: false) } }
        }
        .padding(.top, 40)
    }

    private var notSignedIn: some View {
        ContentUnavailableView {
            Label(t("signin"), systemImage: "person.crop.circle")
        } actions: {
            KitCapsule(t("web"), icon: "globe", tint: brand.themeColor) { shell.close() }
        }
    }

    /// 评论入口：回网页打开这一条（详情页由「动态详情与发动态」页卡接原生）。
    private func openWeb(_ p: FeedPost) {
        let slug = brand.slugs["posts"] ?? "posts"
        shell.openWeb("/\(slug)/\(store.tab.webSegment)/~p/\(p.id)")
    }
}

/// F2.1 动态卡。玻璃面板（容器圆角 card 档）；元素各自独立、彼此留缝；高频动作＝圆形图标按钮。
struct FeedCard: View {
    let post: FeedPost
    let lang: String
    let onFav: () -> Void
    let onReact: (String) -> Void
    let onComments: () -> Void
    @Environment(PageBrand.self) private var brand

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if !post.content.isEmpty { text }
            if !post.media.isEmpty { FeedMedia(items: post.media) }
            if !post.reactions.isEmpty { reactions }
            footer
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitPanel()
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(spacing: 10) {
            FeedAvatar(author: post.author)
            VStack(alignment: .leading, spacing: 2) {
                Text(post.author.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                HStack(spacing: 6) {
                    if let d = post.date { Text(d, format: .relative(presentation: .named)) }
                    if post.edited { Text("· " + FeedText.t("edited", lang)) }
                    if post.pinned == true { Label(FeedText.t("pinned", lang), systemImage: "pin.fill").labelStyle(.titleAndIcon) }
                    if post.archived == true { Label(FeedText.t("archived", lang), systemImage: "archivebox").labelStyle(.titleAndIcon) }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }

    private var text: some View {
        let md = (try? AttributedString(markdown: post.content, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(post.content)
        return Text(md).font(.body).lineLimit(12).frame(maxWidth: .infinity, alignment: .leading)
    }

    private var reactions: some View {
        FlowLayout(spacing: KitChrome.gapInGroup) {
            ForEach(post.reactions, id: \.type) { r in
                Button { onReact(r.type) } label: {
                    HStack(spacing: 4) { Text(r.type); Text(r.count > 99 ? "99+" : "\(r.count)").font(.caption.monospacedDigit()) }
                        .padding(.horizontal, 10).frame(minHeight: 30)
                }
                .buttonStyle(.glass).buttonBorderShape(.capsule)
                .tint(r.mine == true ? brand.themeColor : nil)
                .disabled(post.can?.react != true)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: KitChrome.gapBetweenGroups) {
            KitRoundButton(post.fav ? "heart.fill" : "heart", label: FeedText.t("favorite", lang), tint: post.fav ? brand.themeColor : nil, action: onFav)
            Button(action: onComments) {
                HStack(spacing: 6) {
                    Image(systemName: "bubble.left")
                    if !(post.comments?.label ?? "").isEmpty { Text(post.comments?.label ?? "").monospacedDigit() }
                }
                .font(.subheadline).padding(.horizontal, KitChrome.capsuleTabPadding).frame(minHeight: KitChrome.capsuleHeight)
            }
            .buttonStyle(.glass).buttonBorderShape(.capsule)
            .accessibilityLabel(FeedText.t("comments", lang))
            Spacer(minLength: 0)
        }
    }
}

/// 作者头像：有图用图，没有用名字首字＋底座头像渐变色。
struct FeedAvatar: View {
    let author: FeedAuthor
    var size: CGFloat = 38

    var body: some View {
        let path = (author.avatarUrl ?? "").hasPrefix("/api/") ? author.avatarUrl : nil
        PageRemoteImage(api: NWEBNative.api, path: path, width: size) { initial }
            .frame(width: size, height: size)
            .clipShape(Circle())
    }

    private var initial: some View {
        let h = abs(author.name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFFFF })
        let pairs: [(UIColor, UIColor)] = [(KitColor.av1a, KitColor.av1b), (KitColor.av2a, KitColor.av2b), (KitColor.av3a, KitColor.av3b), (KitColor.av4a, KitColor.av4b), (KitColor.av5a, KitColor.av5b)]
        let c = pairs[h % pairs.count]
        return ZStack {
            LinearGradient(colors: [Color(uiColor: c.0), Color(uiColor: c.1)], startPoint: .top, endPoint: .bottom)
            Text(String(author.name.first ?? "?")).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(.white)
        }
    }
}

/// 卡里的图／视频缩略：1 张＝按原比例（0.6–2.2），2–4 张两列，更多三列；最多显示 9 张，多出的在最后一格写 +N。
struct FeedMedia: View {
    let items: [FeedAttachment]
    private let gap: CGFloat = 4

    var body: some View {
        let n = items.count
        let shown = Array(items.prefix(9))
        let more = n > 9 ? n - 8 : 0
        if n == 1, let a = items.first {
            cell(a, more: 0).aspectRatio(max(0.6, min(2.2, a.aspect ?? 1)), contentMode: .fit)
        } else {
            let cols = n <= 4 ? 2 : 3
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: gap), count: cols), spacing: gap) {
                ForEach(Array(shown.enumerated()), id: \.element.id) { i, a in
                    Color.clear.aspectRatio(1, contentMode: .fit)
                        .overlay { cell(a, more: more > 0 && i == shown.count - 1 ? more : 0) }
                        .clipped()
                }
            }
        }
    }

    private func cell(_ a: FeedAttachment, more: Int) -> some View {
        ZStack {
            PageRemoteImage(api: NWEBNative.api, path: a.thumbnailUrl ?? a.url, width: 360) { Rectangle().fill(.quaternary) }
            if a.isVideo { Image(systemName: "play.fill").font(.title2).foregroundStyle(.white).padding(12).background(.black.opacity(0.35), in: Circle()) }
            if more > 0 { Rectangle().fill(.black.opacity(0.45)); Text("+\(more)").font(.title2.weight(.semibold)).foregroundStyle(.white) }
        }
        .clipShape(RoundedRectangle(cornerRadius: KitShape.card - 14 + 6, style: .continuous))
    }
}

/// 自动换行的横排（回应胶囊用；SwiftUI 的 Layout，不量窗口）。
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(proposal.width ?? .infinity, subviews).size
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let r = arrange(bounds.width, subviews)
        for (i, f) in r.frames.enumerated() { subviews[i].place(at: CGPoint(x: bounds.minX + f.minX, y: bounds.minY + f.minY), proposal: ProposedViewSize(f.size)) }
    }
    private func arrange(_ width: CGFloat, _ subs: Subviews) -> (size: CGSize, frames: [CGRect]) {
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, maxX: CGFloat = 0
        var frames: [CGRect] = []
        for s in subs {
            let sz = s.sizeThatFits(.unspecified)
            if x > 0, x + sz.width > width { x = 0; y += rowH + spacing; rowH = 0 }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: sz))
            x += sz.width + spacing; rowH = max(rowH, sz.height); maxX = max(maxX, x - spacing)
        }
        return (CGSize(width: maxX, height: y + rowH), frames)
    }
}
