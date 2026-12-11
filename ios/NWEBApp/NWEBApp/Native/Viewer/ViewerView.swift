import DigitaqNativeKit
import SwiftUI

// NWEB 看图与照片编辑（T-432）· 看图。节点编号与结构树一致：
//   V0 fullScreenCover（原生页本身全屏盖在网页上，背景黑、铺满）  V1 横向分页（TabView .page）＋ 缩放（ZoomImageView）
//   V2 toolbar 顶行（关闭 leading｜时间胶囊 principal｜计数 trailing）  V2′ 底部操作条（分享、收藏、信息、编辑）
//   V3 safeAreaInset 缩略条、视频播放键  V4 inspector 信息面板（宽档在尾侧、窄档系统自动变底部面板）  V5 menu（无，同网页「演示里没有」）
// 页面不量窗口、不写品牌名；用词按用户语言，服务名取品牌设置。

/// 看图页用到的少量字（en／zh／ja）；跟用户语言走，没登录时跟实例默认语言。
enum ViewerText {
    static func t(_ key: String, lang: String) -> String {
        let table: [String: [String: String]] = [
            "close": ["en": "Close", "zh": "关闭", "ja": "閉じる"],
            "info": ["en": "Info", "zh": "信息", "ja": "情報"],
            "share": ["en": "Share", "zh": "分享", "ja": "共有"],
            "fav": ["en": "Favorite", "zh": "收藏", "ja": "お気に入り"],
            "unfav": ["en": "Remove favorite", "zh": "取消收藏", "ja": "お気に入り解除"],
            "edit": ["en": "Edit", "zh": "编辑", "ja": "編集"],
            "play": ["en": "Play", "zh": "播放", "ja": "再生"],
            "name": ["en": "Name", "zh": "名称", "ja": "名前"],
            "size": ["en": "Size", "zh": "尺寸", "ja": "サイズ"],
            "taken": ["en": "Taken", "zh": "拍摄时间", "ja": "撮影日時"],
            "camera": ["en": "Camera", "zh": "相机", "ja": "カメラ"],
            "lens": ["en": "Lens", "zh": "镜头", "ja": "レンズ"],
            "exposure": ["en": "Exposure", "zh": "曝光", "ja": "露出"],
            "path": ["en": "Location", "zh": "位置", "ja": "場所"],
            "duration": ["en": "Duration", "zh": "时长", "ja": "長さ"],
            "codec": ["en": "Codec", "zh": "编码", "ja": "コーデック"],
            "container": ["en": "Container", "zh": "封装", "ja": "コンテナ"],
            "bitrate": ["en": "Bitrate", "zh": "码率", "ja": "ビットレート"],
            "signin": ["en": "Sign in on the web", "zh": "去网页登录", "ja": "ウェブでログイン"],
            "needSignin": ["en": "Not signed in", "zh": "还没登录", "ja": "ログインしていません"],
            "empty": ["en": "Nothing to show yet", "zh": "还没有内容", "ja": "表示するものがありません"],
            "failed": ["en": "Couldn't load", "zh": "加载失败", "ja": "読み込めませんでした"],
            "retry": ["en": "Retry", "zh": "重试", "ja": "再試行"],
        ]
        return table[key]?[lang] ?? table[key]?["en"] ?? key
    }
}

struct ViewerRootView: View {
    @Environment(\.nativeRoute) private var route
    @State private var store = ViewerStore()

    var body: some View {
        NativePageFrame("") {
            ViewerContent(store: store, openID: route.flatMap { NativeRoute.overlayID("~p", in: $0) })
        }
    }
}

struct ViewerContent: View {
    @Bindable var store: ViewerStore
    let openID: String?
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var chrome = true
    @State private var zoom: CGFloat = 1
    @State private var showInfo = false
    @State private var editing: PhotoItem?

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private func tr(_ k: String) -> String { ViewerText.t(k, lang: lang) }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()                                   // V0 全屏黑底
            switch store.phase {
            case .loading: ProgressView().tint(.white)
            case .ready: pager
            case .empty: message(tr("empty"), action: nil)
            case .signedOut: message(tr("needSignin"), action: (tr("signin"), { shell.close() }))
            case .failed: message(tr("failed"), action: (tr("retry"), { Task { await store.start(openID: openID) } }))
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(chrome ? .visible : .hidden, for: .navigationBar, .bottomBar)
        .toolbarBackground(.hidden, for: .navigationBar)
        .toolbarColorScheme(.dark, for: .navigationBar, .bottomBar)
        .toolbar { topBar; bottomBar }
        .safeAreaInset(edge: .bottom, spacing: 0) { if chrome, store.phase == .ready, store.items.count > 1 { strip } }
        .inspector(isPresented: $showInfo) { infoPanel.inspectorColumnWidth(min: 300, ideal: 340, max: 420) }
        .fullScreenCover(item: $editing) { it in
            PhotoEditorView(item: it) { revision in
                store.refreshAfterEdit(it.id, revision: revision)
            }
        }
        .task { await store.start(openID: openID) }
        .task(id: store.index) {
            zoom = 1
            if let id = store.current?.id { await store.loadDetail(id) }
            await store.loadMoreIfNeeded()
        }
        .preferredColorScheme(.dark)
    }

    // MARK: V1 横向分页 + 缩放

    private var pager: some View {
        TabView(selection: $store.index) {
            ForEach(Array(store.items.enumerated()), id: \.element.id) { i, it in
                ViewerPage(item: it, isCurrent: i == store.index,
                           onTap: { withAnimation(.easeInOut(duration: 0.2)) { chrome.toggle() } },
                           onZoom: { zoom = $0 })
                    .overlay { if it.isVideo, i == store.index { playButton(it) } }
                    .tag(i)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .ignoresSafeArea()
        .simultaneousGesture(DragGesture(minimumDistance: 40).onEnded { g in      // 下滑关闭（放大时不响应）
            if zoom <= 1.01, g.translation.height > 120, abs(g.translation.width) < g.translation.height * 0.6 { shell.close() }
        })
    }

    private func playButton(_ it: PhotoItem) -> some View {
        KitRoundButton("play.fill", label: tr("play"), tint: brand.themeColor) { play(it) }
    }

    private func play(_ it: PhotoItem) {
        Task {
            await store.loadDetail(it.id)
            guard let d = store.details[it.id], let url = d.video?.playback?.auto ?? d.video?.playback?.direct else { return }
            shell.playVideo(["id": it.id, "url": url, "title": d.fileName ?? d.name ?? ""])
        }
    }

    // MARK: V2 顶行 / V2′ 底部操作条

    @ToolbarContentBuilder private var topBar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            if let it = store.current, let t = PhotoTime.text(it.takenAt) {
                Text(t).font(.footnote.weight(.medium)).monospacedDigit().foregroundStyle(.white).kitCapsuleLabel()
            }
        }
        ToolbarItem(placement: .primaryAction) {
            if store.items.count > 0 {
                Text("\(store.index + 1) / \(store.items.count)").font(.footnote.weight(.medium)).monospacedDigit().foregroundStyle(.white)
            }
        }
    }

    @ToolbarContentBuilder private var bottomBar: some ToolbarContent {
        ToolbarItemGroup(placement: .bottomBar) {
            if let it = store.current {
                SharePhotoButton(item: it, label: tr("share"))
                Spacer()
                Button { Task { await store.toggleFav(it.id) } } label: {
                    Image(systemName: it.fav == true ? "heart.fill" : "heart")
                }
                .tint(it.fav == true ? .red : nil)
                .accessibilityLabel(it.fav == true ? tr("unfav") : tr("fav"))
                Spacer()
                Button { withAnimation { showInfo.toggle() } } label: { Image(systemName: "info.circle") }
                    .accessibilityLabel(tr("info"))
                if brand.feature("photoEdit") == true, !it.isVideo {
                    Spacer()
                    Button { editing = it } label: { Image(systemName: "slider.horizontal.3") }
                        .accessibilityLabel(tr("edit"))
                }
            }
        }
    }

    // MARK: V3 缩略条

    private var strip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 6) {
                    ForEach(Array(store.items.enumerated()), id: \.element.id) { i, it in
                        Button { withAnimation(.easeInOut(duration: 0.2)) { store.index = i } } label: {
                            StripThumb(item: it, selected: i == store.index, tint: brand.themeColor)
                        }
                        .buttonStyle(.plain)
                        .id(it.id)
                        .accessibilityLabel(Text("\(i + 1)"))
                    }
                }
                .padding(.horizontal, 16)
                .frame(height: 60)
            }
            .scrollIndicators(.hidden)
            .onChange(of: store.index) { _, _ in
                if let id = store.current?.id { withAnimation(.easeInOut(duration: 0.25)) { proxy.scrollTo(id, anchor: .center) } }
            }
            .onAppear { if let id = store.current?.id { proxy.scrollTo(id, anchor: .center) } }
        }
        .frame(height: 60)
        .padding(.bottom, 4)
    }

    // MARK: V4 信息面板

    private var infoPanel: some View {
        NavigationStack {
            List {
                if let it = store.current, let d = store.details[it.id] {
                    Section {
                        row("name", d.fileName ?? d.name)
                        if let w = d.w, let h = d.h { row("size", "\(Int(w)) × \(Int(h))") }
                        row("taken", PhotoTime.text(d.takenAt, style: .dateTime.year().month().day().hour().minute().second()))
                        row("path", d.path)
                    }
                    if let v = d.video {
                        Section {
                            if let s = v.durationSec { row("duration", Self.clock(s)) }
                            if let w = v.w, let h = v.h { row("size", "\(Int(w)) × \(Int(h))") }
                            let codecs = [v.videoCodec, v.audioCodec].compactMap { $0?.uppercased() }.joined(separator: " · ")
                            row("codec", codecs.isEmpty ? nil : codecs)
                            row("container", v.container?.uppercased())
                            if let b = v.bitrate { row("bitrate", String(format: "%.1f Mbps", b / 1e6)) }
                        }
                    }
                    if let c = d.camera {
                        Section {
                            row("camera", [c.make, c.model].compactMap { $0 }.joined(separator: " "))
                            row("lens", c.lens)
                            row("exposure", exposure(c))
                        }
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
            .navigationTitle(tr("info"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button { showInfo = false } label: { Image(systemName: "xmark") }.accessibilityLabel(tr("close")) } }
        }
        .presentationDetents([.medium, .large])
        .presentationBackgroundInteraction(.enabled(upThrough: .medium))
    }

    @ViewBuilder private func row(_ key: String, _ value: String?) -> some View {
        if let value, !value.isEmpty { LabeledContent(tr(key), value: value) }
    }

    private func exposure(_ c: PhotoDetail.Camera) -> String? {
        var p: [String] = []
        if let f = c.focalLength { p.append("\(Int(f.rounded())) mm") }
        if let a = c.aperture { p.append("ƒ/\(String(format: "%g", a))") }
        if let e = c.exposure, !e.isEmpty { p.append(e) }
        if let i = c.iso { p.append("ISO \(Int(i))") }
        return p.isEmpty ? nil : p.joined(separator: " · ")
    }

    static func clock(_ s: Double) -> String {
        let t = Int(s.rounded()); return t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60) : String(format: "%d:%02d", t / 60, t % 60)
    }

    private func message(_ text: String, action: (String, () -> Void)?) -> some View {
        VStack(spacing: 16) {
            Text(text).foregroundStyle(.white.opacity(0.8))
            if let action { KitCapsule(action.0, tint: brand.themeColor, action: action.1) }
        }
    }
}

private struct StripThumb: View {
    let item: PhotoItem
    let selected: Bool
    let tint: Color
    @State private var img: UIImage?

    var body: some View {
        ZStack {
            Color.white.opacity(0.08)
            if let img { Image(uiImage: img).resizable().scaledToFill() }
            if item.isVideo { Image(systemName: "play.fill").font(.caption2).foregroundStyle(.white).shadow(radius: 2) }
        }
        .frame(width: selected ? 52 : 40, height: 52)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay { if selected { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(tint, lineWidth: 2) } }
        .animation(.easeInOut(duration: 0.2), value: selected)
        .task(id: item.thumb) { img = await ViewerImageCache.shared.image(item.thumb, maxPixel: 200) }
    }
}

/// 分享当前这一张（预览图）。图还没取到时按钮不可点。
private struct SharePhotoButton: View {
    let item: PhotoItem
    let label: String
    @State private var img: UIImage?

    var body: some View {
        Group {
            if let img {
                ShareLink(item: Image(uiImage: img), preview: SharePreview(label, image: Image(uiImage: img))) { Image(systemName: "square.and.arrow.up") }
            } else {
                Button {} label: { Image(systemName: "square.and.arrow.up") }.disabled(true)
            }
        }
        .accessibilityLabel(label)
        .task(id: item.id) { img = await ViewerImageCache.shared.image(item.preview, maxPixel: 2200) }
    }
}
