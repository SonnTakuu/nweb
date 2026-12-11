import DigitaqChatKit
import DigitaqNativeKit
import MapKit
import SwiftUI

// NWEB 照片地图（T-432，结构树 M1–M3.1）。M1 NavigationStack 的一页（搜索页推入）｜M2 HStack{筛选钮; 张数}｜
// M3 ZStack{ Map; 图例 tl; 缩放钮 tr; 状态 c }｜M3.1 「走过的地方」圆片层（MapCircle，一个账号一色，我＝实例主题色）。
// 底图用 MapKit。尺寸、缩放按钮、筛选面板都是系统容器与共用组件；用词取实例设置与 MSText。
struct PhotoMapView: View {
    let features: MSFeatures
    @State private var store = PhotoMapStore()
    @State private var position: MapCameraPosition = .automatic
    @State private var region = MKCoordinateRegion(center: .init(latitude: 35.68, longitude: 139.76), span: .init(latitudeDelta: 40, longitudeDelta: 40))
    @State private var size: CGSize = .zero
    @State private var showFilters = false
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: MSText { MSText(lang: lang) }
    private static let partnerPalette: [Color] = [
        Color(red: 30/255, green: 110/255, blue: 245/255), Color(red: 16/255, green: 160/255, blue: 90/255),
        Color(red: 130/255, green: 70/255, blue: 225/255), Color(red: 0, green: 150/255, blue: 170/255), Color(red: 225/255, green: 50/255, blue: 130/255)]

    /// 一个账号一色：我＝实例主题色，伙伴按顺序取固定色盘。
    private func color(_ ownerIdx: Int) -> Color {
        guard let o = store.owners.first(where: { $0.id == ownerIdx }) else { return brand.themeColor }
        if o.mine { return brand.themeColor }
        let k = store.owners.filter { !$0.mine }.firstIndex(where: { $0.id == ownerIdx }) ?? 0
        return Self.partnerPalette[k % Self.partnerPalette.count]
    }
    private func ownerName(_ o: MOwner) -> String {
        if o.mine { return s.me }
        if let n = o.name, !n.isEmpty { return n }
        return s.partner((store.owners.filter { !$0.mine }.firstIndex(where: { $0.id == o.id }) ?? 0) + 1)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {                                                                   // M2
                KitCapsule(s.filters, icon: "slider.horizontal.3", tint: store.query.filtered ? brand.themeColor : nil) { showFilters = true }
                Text(summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
            mapArea                                                                                 // M3
        }
        .navigationTitle(s.map)
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.load(features: features); applyFit() }
        .sheet(isPresented: $showFilters) {
            MapFilterSheet(query: store.query, partners: features.partners == true, s: s) { q in
                store.query = q
                Task { await store.load(features: features); applyFit() }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private var summary: String {
        switch store.phase {
        case .loading: return "…"
        case .ready: return s.mapCount(store.points.count) + (store.truncated ? " · " + s.mapTrunc : "")
        default: return ""
        }
    }

    private func applyFit() { if let r = store.fitRegion { position = .region(r) } }

    private var mapArea: some View {
        GeometryReader { g in
            let built = store.discs(region: region, size: g.size, wide: (tier.width != .narrow))
            MapReader { proxy in
                Map(position: $position) {
                    ForEach(built.discs) { d in
                        MapCircle(center: d.center, radius: built.radius)
                            .foregroundStyle(color(d.owner).opacity(0.7))
                    }
                }
                .mapStyle(.standard)
                .onMapCameraChange(frequency: .onEnd) { ctx in region = ctx.region }
                .gesture(SpatialTapGesture().onEnded { v in
                    guard let c = proxy.convert(v.location, from: .local), store.hit(at: c, region: region, size: g.size) else { return }
                    zoom(to: c, factor: 0.25)                                                       // 点中涂色处：近两级
                })
            }
            .overlay(alignment: .topLeading) { legend }                                             // tl 图例
            .overlay(alignment: .topTrailing) { zoomButtons }                                       // tr 缩放
            .overlay { statusView }                                                                 // c 状态
            .onAppear { size = g.size }
            .onChange(of: g.size) { size = $0 }
        }
    }

    @ViewBuilder private var legend: some View {
        if store.phase == .ready, store.owners.filter({ $0.count > 0 }).count > 1 {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(store.owners.sorted { $0.mine && !$1.mine }) { o in
                    HStack(spacing: 6) {
                        Circle().fill(color(o.id)).frame(width: 10, height: 10)
                        Text(ownerName(o)).font(.caption.weight(.medium))
                    }
                    .padding(.horizontal, 12).frame(minHeight: 28).glassEffect(.regular, in: Capsule())
                }
            }.padding(12)
        }
    }

    private var zoomButtons: some View {
        VStack(spacing: 10) {
            KitRoundButton("plus", label: s.zoomIn) { zoom(to: region.center, factor: 0.5) }
            KitRoundButton("minus", label: s.zoomOut) { zoom(to: region.center, factor: 2) }
        }.padding(12)
    }

    @ViewBuilder private var statusView: some View {
        let msg: (String, Bool)? = {
            switch store.phase {
            case .off: return (s.mapOff, false)
            case .failed: return (s.failed, true)
            case .notSignedIn: return (s.signIn, false)
            case .ready where store.points.isEmpty: return (store.query.filtered ? s.mapNoneF : s.mapNone, false)
            default: return nil
            }
        }()
        if store.phase == .loading { ProgressView().padding(16).glassEffect(.regular, in: Circle()) }
        else if let (m, retry) = msg {
            VStack(spacing: 12) {
                Text(m).multilineTextAlignment(.center).font(.subheadline)
                if retry { KitCapsule(s.retry, icon: "arrow.clockwise") { Task { await store.load(features: features); applyFit() } } }
                if store.phase == .notSignedIn { KitCapsule(s.openWeb, icon: "globe", tint: brand.themeColor) { shell.openWeb("/") } }
            }
            .padding(20).frame(maxWidth: 320).glassEffect(.regular, in: RoundedRectangle(cornerRadius: KitShape.card))
        }
    }

    private func zoom(to c: CLLocationCoordinate2D, factor: Double) {
        let span = MKCoordinateSpan(latitudeDelta: min(170, max(0.002, region.span.latitudeDelta * factor)), longitudeDelta: min(350, max(0.002, region.span.longitudeDelta * factor)))
        withAnimation(.easeInOut(duration: 0.3)) { position = .region(MKCoordinateRegion(center: c, span: span)) }
    }
}

/// 地图筛选面板（M5）：只看收藏、包含伙伴、时间范围（含自选日期）。「应用」才生效。
struct MapFilterSheet: View {
    @State var query: MMapQuery
    let partners: Bool
    let s: MSText
    let apply: (MMapQuery) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Toggle(s.favOnly, isOn: $query.fav)
                if partners { Toggle(s.withPartners, isOn: $query.partners) }
                Section(s.range) {
                    Picker(s.range, selection: $query.range) {
                        ForEach(MMapQuery.Range.allCases) { Text(s.range($0)).tag($0) }
                    }.pickerStyle(.inline).labelsHidden()
                    if query.range == .custom {
                        DatePicker(s.from, selection: $query.from, displayedComponents: .date)
                        DatePicker(s.to, selection: $query.to, in: query.from..., displayedComponents: .date)
                    }
                }
            }
            .navigationTitle(s.filters).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(s.cancel) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(s.apply) { apply(query); dismiss() } }
            }
        }
    }
}
