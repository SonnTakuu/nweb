import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// NWEB 照片网格（T-432）。节点编号同 handover/sdk-round-1206/NWEB-照片网格组/结构树.md：
// P1 NavigationStack（NativePageFrame）｜P2 ScrollView｜P3 LazyVStack(pinnedViews) + Section + LazyVGrid（按天分段、日头吸顶）
// P3.1 格＋角标＋选中圈｜P3.2 快速滚动条（每月一格、权重＝张数、每年首月写年份）｜P6 .safeAreaInset(.bottom) 多选条
// 用词（页名、全部／照片／视频）取实例设置（PageBrand.serviceName），主题色取 PageBrand.themeColor。
struct PhotoGridView: View {
    @State private var store = PhotoGridStore()
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var confirmTrash = false
    @State private var scrubLabel: String?

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: PGText { PGText(lang: lang) }
    private var minCell: CGFloat { (tier.width != .narrow) ? 120 : 88 }          // 结构树 P3：--dq-lg-min 窄档 88／中宽档 120

    var body: some View {
        NativePageFrame(brand.serviceName(.photos, lang: lang)) {
            content
                .toolbar { toolbar }
                .safeAreaInset(edge: .bottom) { if store.selecting { selectBar } }       // P6
        }
        .task { await store.reload() }
        .onChange(of: store.kind) { Task { await store.reload() } }
        .alert(s.failed, isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
            Button("OK", role: .cancel) {}
        }
        .confirmationDialog(s.deleteAsk(store.selection.count), isPresented: $confirmTrash, titleVisibility: .visible) {
            Button(s.delete, role: .destructive) { Task { await store.trash() } }
        }
    }

    @ViewBuilder private var content: some View {
        switch store.phase {
        case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .notSignedIn:
            VStack(spacing: 12) {
                Text(s.signIn).foregroundStyle(.secondary)
                KitCapsule(s.openWeb, icon: "globe", tint: brand.themeColor) { shell.openWeb("/") }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed:
            VStack(spacing: 12) {
                Text(s.failed).foregroundStyle(.secondary)
                KitCapsule(s.retry, icon: "arrow.clockwise") { Task { await store.reload() } }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        case .ready:
            if store.buckets.isEmpty {
                Text(s.empty).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else { grid }
        }
    }

    // P2/P3
    private var grid: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                    ForEach(store.buckets) { b in month(b) }
                }
                .padding(.trailing, 40)                                                // 给快速滚动条让位
            }
            .overlay(alignment: .trailing) {
                PGScrubBar(buckets: store.buckets, lang: lang, label: $scrubLabel) { key in
                    Task {
                        await store.loadBucket(key)
                        proxy.scrollTo("m-" + key, anchor: .top)
                    }
                    proxy.scrollTo("m-" + key, anchor: .top)
                }
                .padding(.vertical, 8).padding(.trailing, 4)
            }
        }
    }

    @ViewBuilder private func month(_ b: PGBucket) -> some View {
        Color.clear.frame(height: 0).id("m-" + b.key)
        if let days = store.days[b.key] {
            ForEach(days) { d in
                Section {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: minCell), spacing: 2)], spacing: 2) {
                        ForEach(d.items) { cell($0) }
                    }
                } header: { dayHeader(d) }
            }
        } else {
            Section {
                // 没载入的月：一整段占位（按张数估高），进入视野才取
                Color.clear.frame(height: max(120, CGFloat((b.count + 2) / 3) * minCell * 0.9))
                    .overlay { ProgressView() }
                    .task { await store.loadBucket(b.key) }
            } header: { header(PGText.month(b.key, lang: lang), day: nil) }
        }
    }

    private func dayHeader(_ d: PGDay) -> some View { header(d.id == "nodate" ? s.noDate : PGText.day(d.id, lang: lang), day: d) }

    private func header(_ title: String, day: PGDay?) -> some View {
        HStack {
            Text(title).font(.subheadline.weight(.semibold))
            Spacer()
            if store.selecting, let day {
                let all = store.allIDs(in: day).isSubset(of: store.selection)
                Button { store.toggleDay(day) } label: {
                    Image(systemName: all ? "checkmark.circle.fill" : "circle").font(.title3)
                }.accessibilityLabel(Text(s.selectAll))
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
    }

    // P3.1
    private func cell(_ it: PGItem) -> some View {
        let on = store.selection.contains(it.id)
        return Color.clear.aspectRatio(1, contentMode: .fit)
            .overlay { PageImage(api: NWEBNative.api, path: it.thumb) }
            .clipped()
            .overlay(alignment: .bottomTrailing) {
                if it.isVideo { badge(icon: "play.fill", text: it.duration.map(PGText.duration)) }
            }
            .overlay(alignment: .bottomLeading) {
                if it.fav == true { Image(systemName: "heart.fill").font(.caption).foregroundStyle(.white).shadow(radius: 2).padding(6) }
            }
            .overlay(alignment: .topLeading) {
                if store.selecting {
                    Image(systemName: on ? "checkmark.circle.fill" : "circle")
                        .font(.title3).foregroundStyle(on ? Color.white : Color.white.opacity(0.9), on ? brand.themeColor : Color.clear)
                        .shadow(radius: 2).padding(6)
                }
            }
            .overlay { if on { Rectangle().strokeBorder(brand.themeColor, lineWidth: 3) } }
            .contentShape(Rectangle())
            .onTapGesture { if store.selecting { store.toggle(it.id) } }
            .onLongPressGesture(minimumDuration: 0.35) {
                if !store.selecting { store.setSelecting(true) }
                store.selection.insert(it.id)
            }
            .accessibilityLabel(Text(it.isVideo ? brand.serviceName(.videos, lang: lang) : brand.serviceName(.photos, lang: lang)))
    }

    private func badge(icon: String, text: String?) -> some View {
        HStack(spacing: 3) {
            Image(systemName: icon).font(.system(size: 9))
            if let text { Text(text).font(.caption2.monospacedDigit()) }
        }
        .foregroundStyle(.white).padding(.horizontal, 7).padding(.vertical, 3)
        .background(Capsule().fill(.black.opacity(0.55))).padding(6)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Menu {
                Picker(s.filter, selection: $store.kind) {
                    Text(s.all).tag(PGKind.all)
                    Text(brand.serviceName(.photos, lang: lang)).tag(PGKind.photo)
                    Text(brand.serviceName(.videos, lang: lang)).tag(PGKind.video)
                }
            } label: { Image(systemName: "line.3.horizontal.decrease") }
                .accessibilityLabel(Text(s.filter))
        }
        ToolbarItem(placement: .primaryAction) {
            Button(store.selecting ? s.cancel : s.select) { store.setSelecting(!store.selecting) }
        }
    }

    // P6 多选条：数量（胶囊）＋圆形图标按钮（高频动作）
    private var selectBar: some View {
        HStack(spacing: 12) {
            Text(s.selected(store.selection.count))
                .font(.subheadline.weight(.medium)).padding(.horizontal, 16)
                .frame(minHeight: KitChrome.capsuleHeight).glassEffect(.regular, in: Capsule())
            Spacer(minLength: 0)
            let none = store.selection.isEmpty
            KitRoundButton("heart", label: s.favorite) { Task { await store.setFav(true) } }.disabled(none)
            KitRoundButton("heart.slash", label: s.unfavorite) { Task { await store.setFav(false) } }.disabled(none)
            KitRoundButton("archivebox", label: s.archive) { Task { await store.archive() } }.disabled(none)
            KitRoundButton("trash", label: s.delete) { confirmTrash = true }.disabled(none)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }
}

/// 快速滚动条（P3.2）：每月一格、权重＝张数、每年首月写年份小字；拖动或点按轨道跳到那个月。
struct PGScrubBar: View {
    let buckets: [PGBucket]
    let lang: String
    @Binding var label: String?
    let go: (String) -> Void
    @Environment(PageBrand.self) private var brand
    @State private var dragging = false

    var body: some View {
        GeometryReader { g in
            let total = max(1, buckets.reduce(0) { $0 + max($1.count, 1) })
            let h = g.size.height
            ZStack(alignment: .topTrailing) {
                Capsule().fill(.ultraThinMaterial).frame(width: 28)
                    .overlay { Capsule().strokeBorder(.quaternary) }
                ForEach(marks(total: total, height: h), id: \.y) { m in
                    Text(m.text).font(.system(size: 9, weight: .semibold).monospacedDigit()).foregroundStyle(.secondary)
                        .frame(width: 28).offset(y: m.y)
                }
                if dragging, let label {
                    Text(label).font(.subheadline.weight(.semibold)).padding(.horizontal, 14)
                        .frame(minHeight: KitChrome.capsuleHeight).glassEffect(.regular, in: Capsule())
                        .offset(x: -40, y: 0).fixedSize()
                }
            }
            .frame(width: 28, height: h).frame(maxWidth: .infinity, alignment: .trailing)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { v in
                dragging = true
                let y = min(max(v.location.y, 0), h)
                var acc = 0; let target = y / h * CGFloat(total)
                var pick = buckets.last
                for b in buckets { acc += max(b.count, 1); if CGFloat(acc) >= target { pick = b; break } }
                if let pick, label != PGText.month(pick.key, lang: lang) { label = PGText.month(pick.key, lang: lang); go(pick.key) }
            }.onEnded { _ in dragging = false; label = nil })
            .accessibilityElement().accessibilityLabel(Text("Scrub")).accessibilityAdjustableAction { _ in }
        }
        .frame(width: 36)
    }

    private struct Mark { let y: CGFloat; let text: String }
    private func marks(total: Int, height: CGFloat) -> [Mark] {
        var out: [Mark] = []; var acc = 0; var year = ""; var last: CGFloat = -100
        for b in buckets {
            let y = String(b.key.prefix(4))
            let pos = CGFloat(acc) / CGFloat(total) * height
            if y != year, pos - last >= 14 { out.append(Mark(y: pos, text: String(y.suffix(2)))); last = pos }
            year = y; acc += max(b.count, 1)
        }
        return out
    }
}

/// 页面用词（照片页自己的几个词；页名与「视频／照片」取实例设置，不在这里）。
struct PGText {
    let lang: String
    private func t(_ en: String, _ zh: String, _ ja: String) -> String { lang == "zh" ? zh : (lang == "ja" ? ja : en) }
    var all: String { t("All", "全部", "すべて") }
    var filter: String { t("Filter", "筛选", "絞り込み") }
    var select: String { t("Select", "选择", "選択") }
    var cancel: String { t("Cancel", "取消", "キャンセル") }
    var selectAll: String { t("Select day", "选择这一天", "この日を選択") }
    func selected(_ n: Int) -> String { t("\(n) selected", "已选 \(n) 项", "\(n) 件を選択") }
    var favorite: String { t("Favorite", "收藏", "お気に入り") }
    var unfavorite: String { t("Remove favorite", "取消收藏", "お気に入り解除") }
    var archive: String { t("Archive", "归档", "アーカイブ") }
    var delete: String { t("Delete", "删除", "削除") }
    func deleteAsk(_ n: Int) -> String { t("Delete \(n) items?", "删除 \(n) 项？", "\(n) 件を削除しますか？") }
    var noDate: String { t("No date", "无日期", "日付なし") }
    var empty: String { t("Nothing here yet", "这里还没有内容", "まだ何もありません") }
    var failed: String { t("Couldn’t load", "没能加载", "読み込めませんでした") }
    var retry: String { t("Retry", "重试", "再試行") }
    var signIn: String { t("Sign in on the web first", "请先在网页里登录", "先にウェブでログインしてください") }
    var openWeb: String { t("Open web version", "打开网页版", "ウェブ版を開く") }

    static func month(_ key: String, lang: String) -> String { fmt(key, lang: lang, year: true, day: false) }
    static func day(_ key: String, lang: String) -> String { fmt(key, lang: lang, year: true, day: true) }
    private static func fmt(_ key: String, lang: String, year: Bool, day: Bool) -> String {
        let p = key.split(separator: "-").compactMap { Int($0) }
        guard p.count >= 2 else { return key }
        var cal = Calendar(identifier: .gregorian); cal.timeZone = TimeZone(identifier: "UTC")!
        guard let d = cal.date(from: DateComponents(year: p[0], month: p[1], day: day && p.count > 2 ? p[2] : 1)) else { return key }
        var st: Date.FormatStyle = Date.FormatStyle(timeZone: TimeZone(identifier: "UTC")!).locale(Locale(identifier: lang))
        st = day ? st.year().month(.abbreviated).day().weekday(.abbreviated) : st.year().month(.wide)
        return d.formatted(st)
    }
    static func duration(_ s: Double) -> String {
        let n = Int(s.rounded()); return n >= 3600 ? String(format: "%d:%02d:%02d", n / 3600, n % 3600 / 60, n % 60) : String(format: "%d:%02d", n / 60, n % 60)
    }
}
