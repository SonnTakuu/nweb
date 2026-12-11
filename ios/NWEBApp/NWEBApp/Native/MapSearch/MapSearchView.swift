import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// NWEB 地图与搜索（T-432）。节点编号同 handover/sdk-round-1206/NWEB-地图与搜索/结构树.md：
// S1 NavigationStack{ .toolbar{ 返回（页面框关闭键）、搜索框 principal、地图、选择、筛选 } }｜S2 ScrollView{ 模式分段、说明、已选条件、快捷筛选、最近搜索 }
// S3 LazyVGrid＋近底续载｜S4 .safeAreaInset(.bottom){ 多选条 }｜S5 .sheet{ Form 筛选 }｜M1 地图页由 S1 推入（PhotoMapView）。
// 用词（照片／视频）取实例设置，主题色取 PageBrand.themeColor；点结果交网页看图（看图原生版接上后按地址自动换）。
struct MapSearchView: View {
    @State private var store = MapSearchStore()
    @State private var showFilters = false
    @State private var showMap = false
    @State private var scrubbed = false
    @FocusState private var focused: Bool
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: MSText { MSText(lang: lang) }
    private var uid: Int? { session.user?.id }
    private var minCell: CGFloat { (tier.width != .narrow) ? 120 : 88 }

    var body: some View {
        NativePageFrame(s.search) {
            content
                .toolbar { toolbar }
                .safeAreaInset(edge: .bottom) { if store.selecting { selectBar } }                        // S4
                .navigationDestination(isPresented: $showMap) { PhotoMapView(features: store.features) } // M1
        }
        .task {
            await store.loadFeatures()
            #if DEBUG
            if ShellConfig.launchArgument("NWEBNativeMap") != nil { showMap = true }                       // 验图用：直接进地图
            if let q = ShellConfig.launchArgument("NWEBNativeQuery") { store.q = q; store.schedule(now: true) }
            #endif
        }
        .onChange(of: store.q) { store.schedule() }
        .onChange(of: store.mode) { if store.hasQuery { store.schedule(now: true) } }
        .onChange(of: store.filters) { store.schedule(now: true) }
        .sheet(isPresented: $showFilters) { MSFilterSheet(store: store, s: s) .presentationDetents([.medium, .large]) }   // S5
        .alert(store.message == "mine" ? s.onlyMine : s.failed, isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }

    // MARK: 工具栏
    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) { searchField }
        if store.features.map == true {
            ToolbarItem(placement: .primaryAction) {
                Button { showMap = true } label: { Image(systemName: "map") }.accessibilityLabel(Text(s.map))
            }
        }
        if store.phase == .ok {
            ToolbarItem(placement: .primaryAction) {
                Button { store.setSelecting(!store.selecting) } label: { Image(systemName: store.selecting ? "checkmark.circle.fill" : "checkmark.circle") }
                    .accessibilityLabel(Text(s.select))
            }
        }
        if store.anyFilter {
            ToolbarItem(placement: .primaryAction) {
                Button { showFilters = true } label: { Image(systemName: "slider.horizontal.3") }
                    .overlay(alignment: .topTrailing) { if store.filters.groups > 0 { KitCountBadge(store.filters.groups, tint: brand.themeColor).offset(x: 6, y: -6) } }
                    .accessibilityLabel(Text(s.filters + (store.filters.groups > 0 ? " (\(store.filters.groups))" : "")))
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(s.placeholder, text: $store.q)
                .focused($focused).submitLabel(.search)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .onSubmit { store.saveRecent(uid: uid); store.schedule(now: true) }
            if !store.q.isEmpty {
                Button { store.q = ""; focused = true } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                    .accessibilityLabel(Text(s.clear))
            }
        }
        .padding(.horizontal, 14).frame(minWidth: 180, minHeight: KitChrome.capsuleHeight)
        .glassEffect(.regular, in: Capsule())
    }

    // MARK: 主体
    @ViewBuilder private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                meta                                                                                      // S2
                switch store.phase {
                case .idle: idle
                case .loading: ProgressView().frame(maxWidth: .infinity, minHeight: 240)
                case .failed: message(s.failed, icon: "icloud.slash") { KitCapsule(s.retry, icon: "arrow.clockwise") { store.schedule(now: true) } }
                case .notSignedIn: message(s.signIn, icon: "lock") { KitCapsule(s.openWeb, icon: "globe", tint: brand.themeColor) { shell.openWeb("/") } }
                case .empty:
                    message(s.noResults, icon: "magnifyingglass", sub: s.noResultsSub) {
                        if store.filters.groups > 0 { KitCapsule(s.clearFilters) { store.filters = MSFilters() } }
                    }
                case .ok: results
                }
            }
            .padding(.top, 8)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private var meta: some View {
        if store.modes.count > 1 {
            Picker(s.mode, selection: Binding(get: { store.activeMode ?? .filename }, set: { store.mode = $0 })) {
                ForEach(store.modes) { Text(s.modeName($0)).tag($0) }
            }
            .pickerStyle(.segmented).padding(.horizontal, 16)
        }
        if store.smartOff || store.features.search?.smart != true {
            Text(s.smartOff).font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 16)
        }
        chips
    }

    /// 已选条件（可点掉）：横向 ScrollView。
    @ViewBuilder private var chips: some View {
        let f = store.filters
        let list: [(String, () -> Void)] = [
            f.kind.map { k in (k == "video" ? brand.serviceName(.videos, lang: lang) : brand.serviceName(.photos, lang: lang), { store.filters.kind = nil }) },
            f.fav ? (s.favOnly, { store.filters.fav = false }) : nil,
            (f.from != nil || f.to != nil) ? (dateText(f), { store.filters.from = nil; store.filters.to = nil }) : nil,
            (f.country != nil || f.city != nil) ? ([f.city, f.country].compactMap { $0 }.joined(separator: ", "), { store.filters.country = nil; store.filters.city = nil }) : nil,
            f.make.map { ($0, { store.filters.make = nil }) },
        ].compactMap { $0 }
        if !list.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(list.enumerated()), id: \.offset) { _, c in
                        Button(action: c.1) {
                            HStack(spacing: 6) { Text(c.0); Image(systemName: "xmark").font(.caption2.weight(.bold)) }
                                .font(.subheadline).padding(.horizontal, 14).frame(minHeight: 36)
                                .glassEffect(.regular.tint(brand.themeColor.opacity(0.35)), in: Capsule())
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal, 16)
            }
        }
    }

    private func dateText(_ f: MSFilters) -> String {
        let st = Date.FormatStyle(date: .abbreviated, time: .omitted).locale(Locale(identifier: lang))
        switch (f.from, f.to) {
        case let (a?, b?): return a.formatted(st) + " – " + b.formatted(st)
        case let (a?, nil): return a.formatted(st) + " →"
        case let (nil, b?): return "← " + b.formatted(st)
        default: return ""
        }
    }

    /// 没搜之前：快捷筛选、最近搜索、说明。
    @ViewBuilder private var idle: some View {
        quick
        let recent = store.recent(uid: uid)
        if recent.isEmpty {
            message(s.hintTitle, icon: "magnifyingglass", sub: s.hint(smart: store.features.search?.smart == true && !store.smartOff)) { EmptyView() }
        } else {
            HStack {
                Text(s.recent).font(.headline)
                Spacer()
                Button(s.clear) { store.store([], uid: uid); store.schedule(now: true) }.font(.subheadline)
            }.padding(.horizontal, 16)
            VStack(spacing: 0) {
                ForEach(recent, id: \.self) { r in
                    Button {
                        store.q = r.q; if let m = MSMode(rawValue: r.m) { store.mode = m }; store.schedule(now: true)
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "clock").foregroundStyle(.secondary)
                            Text(r.q).foregroundStyle(.primary)
                            Spacer()
                        }.padding(.horizontal, 16).frame(minHeight: 48).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
            .kitPanel().padding(.horizontal, 16)
        }
    }

    /// 快捷筛选：横向 ScrollView，点一下加／去一个条件。
    @ViewBuilder private var quick: some View {
        var items: [(String, Bool, () -> Void)] = []
        let _ = {
            if store.hasFilter("kind") {
                items.append((brand.serviceName(.photos, lang: lang), store.filters.kind == "photo", { store.filters.kind = store.filters.kind == "photo" ? nil : "photo" }))
                items.append((brand.serviceName(.videos, lang: lang), store.filters.kind == "video", { store.filters.kind = store.filters.kind == "video" ? nil : "video" }))
            }
            if store.hasFilter("fav") { items.append((s.favOnly, store.filters.fav, { store.filters.fav.toggle() })) }
            if store.hasFilter("date") {
                items.append((s.last30, false, { store.filters.from = Calendar.current.date(byAdding: .day, value: -30, to: Date()); store.filters.to = nil }))
                items.append((s.thisYear, false, { store.filters.from = Calendar.current.date(from: DateComponents(year: Calendar.current.component(.year, from: Date()))); store.filters.to = nil }))
            }
        }()
        if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, c in
                        Button(action: c.2) {
                            Text(c.0).font(.subheadline).padding(.horizontal, 16).frame(minHeight: 44)
                                .glassEffect(c.1 ? .regular.tint(brand.themeColor.opacity(0.5)) : .regular, in: Capsule())
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal, 16)
            }
        }
    }

    private func message<A: View>(_ title: String, icon: String, sub: String? = nil, @ViewBuilder action: () -> A) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.largeTitle).foregroundStyle(.secondary)
            Text(title).font(.headline)
            if let sub { Text(sub).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center) }
            action()
        }
        .padding(24).frame(maxWidth: .infinity, minHeight: 240)
    }

    // MARK: S3 结果格（铺到两边、间距 2，近底续载）
    private var results: some View {
        VStack(spacing: 0) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: minCell), spacing: 2)], spacing: 2) {
                ForEach(store.items) { it in
                    MSCell(item: it, selecting: store.selecting, on: store.selection.contains(it.id), tint: brand.themeColor,
                           label: it.isVideo ? brand.serviceName(.videos, lang: lang) : brand.serviceName(.photos, lang: lang))
                        .onTapGesture {
                            if store.selecting { store.toggle(it.id) }
                            else { store.saveRecent(uid: uid); shell.openWeb("/" + (brand.slugs["photos"] ?? "photos") + "/~p/" + it.id) }
                        }
                        .onLongPressGesture(minimumDuration: 0.43) {
                            if !store.selecting { store.setSelecting(true) }
                            store.selection.insert(it.id)
                        }
                        .onAppear { if it.id == store.items.suffix(12).first?.id { Task { await store.more() } } }
                }
            }
            if store.loadingMore { ProgressView().padding(16) }
        }
    }

    // MARK: S4 多选条
    private var selectBar: some View {
        HStack(spacing: 12) {
            Text(s.selected(store.selection.count))
                .font(.subheadline.weight(.medium)).padding(.horizontal, 16)
                .frame(minHeight: KitChrome.capsuleHeight).glassEffect(.regular, in: Capsule())
            Spacer(minLength: 0)
            let none = store.selection.isEmpty
            KitRoundButton("heart", label: s.favorite) { Task { await store.setFav(true) } }.disabled(none)
            KitRoundButton("heart.slash", label: s.unfavorite) { Task { await store.setFav(false) } }.disabled(none)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }
}

/// 结果格（与照片网格同一外观：缩略图、视频角标、收藏心、选中圈）。
struct MSCell: View {
    let item: PGItem
    let selecting: Bool
    let on: Bool
    let tint: Color
    let label: String

    var body: some View {
        Color.clear.aspectRatio(1, contentMode: .fit)
            .overlay { PageImage(api: NWEBNative.api, path: item.thumb) }
            .clipped()
            .overlay(alignment: .bottomTrailing) {
                if item.isVideo {
                    HStack(spacing: 3) {
                        Image(systemName: "play.fill").font(.system(size: 9))
                        if let d = item.duration { Text(PGText.duration(d)).font(.caption2.monospacedDigit()) }
                    }
                    .foregroundStyle(.white).padding(.horizontal, 7).padding(.vertical, 3)
                    .background(Capsule().fill(.black.opacity(0.55))).padding(6)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if item.fav == true { Image(systemName: "heart.fill").font(.caption).foregroundStyle(.white).shadow(radius: 2).padding(6) }
            }
            .overlay(alignment: .topLeading) {
                if selecting {
                    Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title3)
                        .foregroundStyle(on ? Color.white : Color.white.opacity(0.9), on ? tint : Color.clear).shadow(radius: 2).padding(6)
                }
            }
            .overlay { if on { Rectangle().strokeBorder(tint, lineWidth: 3) } }
            .contentShape(Rectangle())
            .accessibilityLabel(Text(label))
    }
}

/// S5 搜索筛选面板：类型、只看收藏、日期、地点（国家／城市）、相机厂商；改一项即时生效。
struct MSFilterSheet: View {
    let store: MapSearchStore
    let s: MSText
    @Environment(\.dismiss) private var dismiss
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var countries: [String] = []
    @State private var cities: [String] = []
    @State private var makes: [String] = []

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private func bind<T>(_ kp: WritableKeyPath<MSFilters, T>) -> Binding<T> {
        Binding(get: { store.filters[keyPath: kp] }, set: { store.filters[keyPath: kp] = $0 })
    }

    var body: some View {
        @Bindable var st = store
        NavigationStack {
            Form {
                if store.hasFilter("kind") {
                    Picker(s.type, selection: bind(\.kind)) {
                        Text(s.any).tag(String?.none)
                        Text(brand.serviceName(.photos, lang: lang)).tag(String?.some("photo"))
                        Text(brand.serviceName(.videos, lang: lang)).tag(String?.some("video"))
                    }
                }
                if store.hasFilter("fav") { Toggle(s.favOnly, isOn: bind(\.fav)) }
                if store.hasFilter("date") {
                    Section(s.date) {
                        optionalDate(s.useFrom, s.from, bind(\.from))
                        optionalDate(s.useTo, s.to, bind(\.to))
                    }
                }
                if store.hasFilter("place") {
                    Section(s.place) {
                        picker(s.country, bind(\.country), countries)
                        picker(s.city, bind(\.city), cities)
                    }
                }
                if store.hasFilter("camera") { Section(s.camera) { picker(s.camera, bind(\.make), makes) } }
                if store.filters.groups > 0 { Button(s.clearFilters, role: .destructive) { store.filters = MSFilters() } }
            }
            .navigationTitle(s.filters).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(s.done) { dismiss() } } }
        }
        .task {
            if store.hasFilter("place") { countries = await store.suggest("country"); cities = await store.suggest("city") }
            if store.hasFilter("camera") { makes = await store.suggest("make") }
        }
        .onChange(of: store.filters.country) { Task { cities = await store.suggest("city") } }
    }

    private func picker(_ title: String, _ sel: Binding<String?>, _ options: [String]) -> some View {
        Picker(title, selection: sel) {
            Text(s.any).tag(String?.none)
            ForEach(options, id: \.self) { Text($0).tag(String?.some($0)) }
        }
    }

    private func optionalDate(_ toggle: String, _ title: String, _ b: Binding<Date?>) -> some View {
        Group {
            Toggle(toggle, isOn: Binding(get: { b.wrappedValue != nil }, set: { b.wrappedValue = $0 ? Date() : nil }))
            if let d = b.wrappedValue {
                DatePicker(title, selection: Binding(get: { d }, set: { b.wrappedValue = $0 }), displayedComponents: .date)
            }
        }
    }
}
