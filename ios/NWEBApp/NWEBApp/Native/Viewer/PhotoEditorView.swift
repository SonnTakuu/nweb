import DigitaqNativeKit
import SwiftUI

// NWEB 看图与照片编辑（T-432）· 照片编辑。节点编号与结构树一致：
//   E0 fullScreenCover＋NavigationStack  E1 顶栏取消／撤销／重做／完成  E2 模式条（胶囊组 KitChipRow）
//   E3 横向 ScrollView＋Slider（调整项、比例、滤镜）  E4 裁剪框 Overlay＋拖动  E5 视频裁段（视频不在这里编辑，同网页「视频只预览」）。

enum EditorText {
    static func t(_ key: String, lang: String) -> String {
        let table: [String: [String: String]] = [
            "cancel": ["en": "Cancel", "zh": "取消", "ja": "キャンセル"],
            "done": ["en": "Done", "zh": "完成", "ja": "完了"],
            "undo": ["en": "Undo", "zh": "撤销", "ja": "取り消す"],
            "redo": ["en": "Redo", "zh": "重做", "ja": "やり直す"],
            "adjust": ["en": "Adjust", "zh": "调整", "ja": "調整"],
            "crop": ["en": "Crop", "zh": "裁剪", "ja": "切り抜き"],
            "filter": ["en": "Filters", "zh": "滤镜", "ja": "フィルタ"],
            "reset": ["en": "Reset", "zh": "归零", "ja": "リセット"],
            "rotate": ["en": "Rotate", "zh": "旋转", "ja": "回転"],
            "flip": ["en": "Flip", "zh": "翻转", "ja": "反転"],
            "straighten": ["en": "Straighten", "zh": "拉直", "ja": "傾き補正"],
            "free": ["en": "Free", "zh": "自由", "ja": "自由"],
            "orig": ["en": "Original", "zh": "原比例", "ja": "元の比率"],
            "exp": ["en": "Exposure", "zh": "曝光", "ja": "露出"],
            "hi": ["en": "Highlights", "zh": "高光", "ja": "ハイライト"],
            "sh": ["en": "Shadows", "zh": "阴影", "ja": "シャドウ"],
            "con": ["en": "Contrast", "zh": "对比度", "ja": "コントラスト"],
            "sat": ["en": "Saturation", "zh": "饱和度", "ja": "彩度"],
            "warm": ["en": "Warmth", "zh": "色温", "ja": "暖かさ"],
            "vibrance": ["en": "Vibrance", "zh": "自然饱和度", "ja": "自然な彩度"],
            "brightness": ["en": "Brightness", "zh": "亮度", "ja": "明るさ"],
            "sharp": ["en": "Sharpness", "zh": "锐化", "ja": "シャープ"],
            "vignette": ["en": "Vignette", "zh": "暗角", "ja": "周辺光量"],
            "none": ["en": "None", "zh": "无", "ja": "なし"],
            "vivid": ["en": "Vivid", "zh": "鲜艳", "ja": "ビビッド"],
            "cool": ["en": "Cool", "zh": "冷色", "ja": "クール"],
            "mono": ["en": "Mono", "zh": "黑白", "ja": "モノ"],
            "silver": ["en": "Silver", "zh": "银调", "ja": "シルバー"],
            "dramatic": ["en": "Dramatic", "zh": "戏剧", "ja": "ドラマ"],
            "fade": ["en": "Fade", "zh": "褪色", "ja": "フェード"],
            "revert": ["en": "Revert to previous", "zh": "还原上一版", "ja": "前の版に戻す"],
            "revertOrig": ["en": "Revert to original", "zh": "还原原图", "ja": "元に戻す"],
            "saving": ["en": "Saving…", "zh": "保存中…", "ja": "保存中…"],
            "saveFailed": ["en": "Couldn't save", "zh": "保存失败", "ja": "保存できませんでした"],
            "cantEdit": ["en": "This photo can't be edited here", "zh": "这张照片不能在这里编辑", "ja": "この写真はここでは編集できません"],
            "loadFailed": ["en": "Couldn't load the photo", "zh": "照片加载失败", "ja": "写真を読み込めませんでした"],
            "ok": ["en": "OK", "zh": "好", "ja": "OK"],
        ]
        return table[key]?[lang] ?? table[key]?["en"] ?? key
    }
}

struct PhotoEditorView: View {
    let item: PhotoItem
    var saved: (Int) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session

    enum Mode: Hashable { case adjust, crop, filter }
    enum Phase: Equatable { case loading, ready, cannot(String), failed }

    @State private var phase: Phase = .loading
    @State private var ctx: PhotoEditContext?
    @State private var full: CIImage?               // 原尺寸基线（保存用）
    @State private var small: CIImage?              // 预览尺寸
    @State private var recipe = EditRecipe()
    @State private var undoStack: [EditRecipe] = []
    @State private var redoStack: [EditRecipe] = []
    @State private var mode: Mode = .adjust
    @State private var sel: EditAdjust = .exp
    @State private var rendered: UIImage?
    @State private var saving = false
    @State private var errorText: String?

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private func tr(_ k: String) -> String { EditorText.t(k, lang: lang) }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                switch phase {
                case .loading: ProgressView().tint(.white)
                case .cannot(let why): note(tr("cantEdit") + (why.isEmpty ? "" : "\n(\(why))"))
                case .failed: note(tr("loadFailed"))
                case .ready: editor
                }
                if saving { Color.black.opacity(0.45).ignoresSafeArea(); ProgressView(tr("saving")).tint(.white).padding().kitCapsuleLabel(height: 44) }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel(tr("cancel")).disabled(saving)
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { undo() } label: { Image(systemName: "arrow.uturn.backward") }.disabled(undoStack.isEmpty || saving).accessibilityLabel(tr("undo"))
                    Button { redo() } label: { Image(systemName: "arrow.uturn.forward") }.disabled(redoStack.isEmpty || saving).accessibilityLabel(tr("redo"))
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { Task { await save() } } label: { Image(systemName: "checkmark") }
                        .buttonStyle(.borderedProminent).tint(brand.themeColor)
                        .disabled(phase != .ready || recipe.isIdentity || saving)
                        .accessibilityLabel(tr("done"))
                }
            }
        }
        .preferredColorScheme(.dark)
        .task { await load() }
        .alert(tr("saveFailed"), isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button(tr("ok"), role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    // MARK: 载入

    private func load() async {
        do {
            let c = try await PhotoEditAPI.context(item.id)
            ctx = c
            guard c.canReplace, c.kind == nil || c.kind == "image" else { phase = .cannot(c.replaceReason ?? c.kind ?? ""); return }
            let data = try await PhotoEditAPI.baseline(item.id, c)
            guard let ci = CIImage(data: data, options: [.applyOrientationProperty: true]) else { phase = .failed; return }
            let origin = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.minX, y: -ci.extent.minY))
            full = origin
            let m = max(origin.extent.width, origin.extent.height)
            small = m > 1600 ? origin.transformed(by: CGAffineTransform(scaleX: 1600 / m, y: 1600 / m)) : origin
            phase = .ready
            rerender()
        } catch let pe as PageAPIError { let code = pe.apiCode;
            phase = .cannot(code ?? "")
        } catch { phase = .failed }
    }

    private func note(_ text: String) -> some View {
        Text(text).multilineTextAlignment(.center).foregroundStyle(.white.opacity(0.8)).padding(24)
    }

    // MARK: 画布 + 控件

    private var editor: some View {
        VStack(spacing: 12) {
            canvas
            controls
        }
        .padding(.bottom, 8)
    }

    private var canvas: some View {
        GeometryReader { g in
            ZStack {
                if let rendered {
                    Image(uiImage: rendered).resizable().scaledToFit().frame(width: g.size.width, height: g.size.height)
                }
                if mode == .crop, let rendered {
                    CropOverlay(crop: Binding(get: { recipe.crop }, set: { recipe.crop = $0 }),
                                imageSize: rendered.size, container: g.size,
                                ratio: lockedRatio(for: rendered.size), onEnd: commitCropEdit)
                }
            }
        }
        .padding(.horizontal, 8)
    }

    private var controls: some View {
        VStack(spacing: 12) {
            switch mode {
            case .adjust: adjustPanel
            case .crop: cropPanel
            case .filter:
                KitChipRow(EditFilter.allCases.map { .init($0.rawValue, title: tr($0.rawValue)) },
                           selection: Binding(get: { recipe.filter }, set: { v in push(); recipe.filter = v; rerender() }),
                           tint: brand.themeColor)
            }
            KitChipRow([.init(Mode.adjust, title: tr("adjust"), icon: "slider.horizontal.3"),
                        .init(Mode.crop, title: tr("crop"), icon: "crop"),
                        .init(Mode.filter, title: tr("filter"), icon: "camera.filters")],
                       selection: Binding(get: { mode }, set: { mode = $0; rerender() }), tint: brand.themeColor)
        }
    }

    private var adjustPanel: some View {
        VStack(spacing: 10) {
            KitChipRow(EditAdjust.allCases.map { .init($0, title: tr($0.rawValue), icon: $0.icon) }, selection: $sel, tint: brand.themeColor)
            let r = sel.range
            HStack(spacing: 12) {
                Slider(value: Binding(get: { recipe.adj[sel.rawValue] ?? 0 }, set: { recipe.adj[sel.rawValue] = $0; rerender() }),
                       in: r, onEditingChanged: { began in if began { push() } })
                    .tint(brand.themeColor)
                Text(String(format: "%+.0f", recipe.adj[sel.rawValue] ?? 0)).monospacedDigit().font(.subheadline).frame(width: 44)
                KitCapsule(tr("reset")) { push(); recipe.adj[sel.rawValue] = 0; rerender() }
            }
            .padding(.horizontal, 16)
        }
    }

    private var cropPanel: some View {
        VStack(spacing: 10) {
            HStack(spacing: 12) {
                KitRoundButton("rotate.left", label: tr("rotate")) { rotate() }
                KitRoundButton("arrow.left.and.right.righttriangle.left.righttriangle.right", label: tr("flip")) { push(); recipe.flip.toggle(); rerender() }
                Slider(value: Binding(get: { recipe.straighten }, set: { recipe.straighten = $0; rerender() }), in: -45...45,
                       onEditingChanged: { began in if began { push() } })
                    .tint(brand.themeColor).accessibilityLabel(tr("straighten"))
                Text(String(format: "%+.0f°", recipe.straighten)).monospacedDigit().font(.subheadline).frame(width: 48)
            }
            .padding(.horizontal, 16)
            KitChipRow(Self.ratios.map { .init($0, title: $0 == "free" ? tr("free") : ($0 == "orig" ? tr("orig") : $0)) },
                       selection: Binding(get: { recipe.ar }, set: { v in push(); recipe.ar = v; applyRatio() }), tint: brand.themeColor)
            if let c = ctx, c.revision > 0 || c.canRevert == true || c.canRevertOriginal == true { revertRow(c) }
        }
    }

    @ViewBuilder private func revertRow(_ c: PhotoEditContext) -> some View {
        HStack(spacing: 8) {
            if c.canRevert == true { KitCapsule(tr("revert"), icon: "arrow.uturn.backward") { Task { await revert(c, original: false) } } }
            if c.canRevertOriginal == true { KitCapsule(tr("revertOrig"), icon: "clock.arrow.circlepath") { Task { await revert(c, original: true) } } }
        }
    }

    static let ratios = ["free", "orig", "1:1", "4:3", "3:2", "16:9"]

    // MARK: 配方变化

    private func push() { undoStack.append(recipe); redoStack.removeAll() }
    private func undo() { guard let p = undoStack.popLast() else { return }; redoStack.append(recipe); recipe = p; rerender() }
    private func redo() { guard let n = redoStack.popLast() else { return }; undoStack.append(recipe); recipe = n; rerender() }
    private func commitCropEdit() {}

    private func rotate() {
        push()
        recipe.rot = (recipe.rot + 1) % 4
        recipe.crop = CGRect(x: 0, y: 0, width: 1, height: 1)
        if recipe.ar != "free" { applyRatio() } else { rerender() }
    }

    /// 比例锁：自由＝不锁；原比例＝按旋转后的原图宽高比；其余按 W:H。
    private func lockedRatio(for shown: CGSize) -> Double? {
        switch recipe.ar {
        case "free": return nil
        case "orig": return Double(shown.width / max(1, shown.height))
        default:
            let p = recipe.ar.split(separator: ":").compactMap { Double($0) }
            guard p.count == 2, p[1] > 0 else { return nil }
            let r = p[0] / p[1]
            return shown.height > shown.width ? 1 / r : r                // 竖图时取竖向
        }
    }

    private func applyRatio() {
        guard let rendered = rendered, let ratio = lockedRatio(for: rendered.size) else { recipe.crop = CGRect(x: 0, y: 0, width: 1, height: 1); rerender(); return }
        let s = rendered.size
        // 在完整（未裁剪）画面里取居中、尽量大的框
        var w = 1.0, h = Double(s.width) / ratio / Double(s.height)
        if h > 1 { h = 1; w = ratio * Double(s.height) / Double(s.width) }
        recipe.crop = CGRect(x: (1 - w) / 2, y: (1 - h) / 2, width: w, height: h)
    }

    /// 重新渲染预览。裁剪模式下画整张（含旋转、翻转、拉直），框叠在上面；其余模式画裁剪后的结果。
    private func rerender() {
        guard let small else { return }
        var r = recipe
        if mode == .crop { r.crop = CGRect(x: 0, y: 0, width: 1, height: 1) }
        if let out = EditRenderer.render(small, r) { rendered = EditRenderer.uiImage(out.image, size: out.size) }
    }

    // MARK: 保存、还原

    private func save() async {
        guard let full, let ctx else { return }
        saving = true
        defer { saving = false }
        do {
            guard let t = EditGeometry.faceTransform(recipe, Double(full.extent.width), Double(full.extent.height)),
                  let out = EditRenderer.render(full, recipe), let jpeg = EditRenderer.jpeg(out.image) else { errorText = "render"; return }
            let name = ((item.id.prefix(8)) + ".jpg")
            let rev = try await PhotoEditAPI.replace(item.id, ctx, t, jpeg: jpeg, name: String(name))
            saved(rev)
            dismiss()
        } catch let pe as PageAPIError { let code = pe.apiCode; errorText = code ?? "" }
        catch { errorText = String(describing: error) }
    }

    private func revert(_ c: PhotoEditContext, original: Bool) async {
        saving = true
        defer { saving = false }
        do { saved(try await PhotoEditAPI.revert(item.id, c, original: original)); dismiss() }
        catch let pe as PageAPIError { let code = pe.apiCode; errorText = code ?? "" }
        catch { errorText = String(describing: error) }
    }
}

/// E4 裁剪框：叠在画面上，框外压暗；拖框内移动，拖四角缩放（比例锁定时保持比例）。坐标是画面内的归一化坐标。
struct CropOverlay: View {
    @Binding var crop: CGRect
    let imageSize: CGSize
    let container: CGSize
    let ratio: Double?
    var onEnd: () -> Void
    @State private var start: CGRect?

    private var fitted: CGRect {
        let s = min(container.width / max(1, imageSize.width), container.height / max(1, imageSize.height))
        let w = imageSize.width * s, h = imageSize.height * s
        return CGRect(x: (container.width - w) / 2, y: (container.height - h) / 2, width: w, height: h)
    }
    private func px(_ c: CGRect) -> CGRect {
        let f = fitted
        return CGRect(x: f.minX + c.minX * f.width, y: f.minY + c.minY * f.height, width: c.width * f.width, height: c.height * f.height)
    }

    var body: some View {
        let f = fitted, r = px(crop)
        ZStack {
            Path { p in p.addRect(f); p.addRect(r) }.fill(Color.black.opacity(0.5), style: FillStyle(eoFill: true))
            Rectangle().strokeBorder(.white, lineWidth: 1.5).frame(width: r.width, height: r.height).position(x: r.midX, y: r.midY)
                .contentShape(Rectangle())
                .gesture(DragGesture().onChanged { g in
                    let s = start ?? crop; start = s
                    var x = s.minX + g.translation.width / f.width, y = s.minY + g.translation.height / f.height
                    x = min(max(0, x), 1 - s.width); y = min(max(0, y), 1 - s.height)
                    crop = CGRect(x: x, y: y, width: s.width, height: s.height)
                }.onEnded { _ in start = nil; onEnd() })
            ForEach(0..<4, id: \.self) { i in
                let cx = (i % 2 == 0) ? r.minX : r.maxX, cy = i < 2 ? r.minY : r.maxY
                Circle().fill(.white).frame(width: 22, height: 22)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
                    .position(x: cx, y: cy)
                    .gesture(DragGesture().onChanged { g in resize(corner: i, translation: g.translation, f: f) }.onEnded { _ in start = nil; onEnd() })
            }
        }
        .frame(width: container.width, height: container.height)
    }

    private func resize(corner i: Int, translation t: CGSize, f: CGRect) {
        let s = start ?? crop; start = s
        let left = i % 2 == 0, top = i < 2
        // 对角固定
        let ax = left ? s.maxX : s.minX, ay = top ? s.maxY : s.minY
        var px = (left ? s.minX : s.maxX) + t.width / f.width
        var py = (top ? s.minY : s.maxY) + t.height / f.height
        px = min(max(0, px), 1); py = min(max(0, py), 1)
        var w = abs(px - ax), h = abs(py - ay)
        let minSide = 0.08
        w = max(w, minSide); h = max(h, minSide)
        if let ratio {                                           // 锁比例：宽为准，高跟着变
            h = w * Double(imageSize.width) / (ratio * Double(imageSize.height))
            if h > 1 { h = 1; w = ratio * Double(imageSize.height) / Double(imageSize.width) }
        }
        var x = px < ax ? ax - w : ax, y = py < ay ? ay - h : ay
        x = min(max(0, x), 1 - w); y = min(max(0, y), 1 - h)
        crop = CGRect(x: x, y: y, width: w, height: h)
    }
}
