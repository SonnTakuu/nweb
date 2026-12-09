import UIKit

/// 原生系统控件（接口约定 31 v1，`src/nweb-backend/docs/31-iOS原生控件桥-接口约定.md`）。
///
/// 网页用 `chrome.set` 把返回／关闭键、页面级圆钮、标签栏交给外壳；外壳用液态玻璃按钮盖在 WKWebView 上画，
/// 点了发 `chrome.tap`，位置变了发 `chrome.layout`。不在这里做任何业务动作。
/// 三种摆法：verticalBar（`traitCollection.verticalBarEdge` 不是 unspecified，Duo 外屏、分屏窗口）、
/// bars（普通 iPhone 与 Duo 内屏竖屏：nav 左上、items 右上、tabs 底部）、topCapsule（宽 >644 且不是手机竖屏：tabs 顶部居中胶囊）。
/// 数值按 rules/设计规范.md §8 的 Duo 实测：圆钮 50、同组间距 6、组间 10、竖排标签每格 44、下缘离底部安全区 12。
/// 标签栏：横排两种（底部、顶部胶囊）用系统 `UITabBar`，按住选中块拖动的液态玻璃镜片是系统自带的；
/// 竖排没有系统控件，`TabStrip` 用公开的 `UIGlassEffect` 自己做同样的镜片。
/// `-NWEBNativeChrome 0`：不报 caps.chrome、不画（与旧外壳一致）。
@MainActor
public final class NativeChrome: NSObject, UITabBarDelegate {
    public static var enabled: Bool { ShellArguments.value("NWEBNativeChrome") != "0" }
    /// v1.1（约定 §8）：`minor`＝1，`placement`／`edge` 与回执同义，加载即有、随 NWEB_NATIVE 刷新。
    public func capability() -> [String: Any] {
        let (placement, edge) = placementNow()
        // tabsAlign：本外壳认声明里的 tabsAlign:"leading"（顶部胶囊靠左），并在回执／chrome.layout 里报 tabFrame:{x,y,w,h}；旧外壳没有这两个字段。
        return ["version": 1, "minor": 1, "placement": placement, "edge": edge ?? NSNull(), "tabsAlign": ["center", "leading"]]
    }

    struct MenuRow { let id, label: String; let icon, subtitle: String?; let destructive, checked: Bool }
    struct Item {
        let id, icon, label: String
        let group: Int, priority: Double, prominent, selected, disabled: Bool
        let badge: String?, menu: [MenuRow]?
    }
    struct Tab { let id, icon, label: String; let badge: String? }
    struct Decl {
        var page = "", navID: String?, navRole = "back", navLabel = ""
        var items: [Item] = [], tabs: [Tab]?, selectedTab: String?, hidden = false, tabsLeading = false
    }

    private weak var host: UIViewController?
    private let onEvent: (String, [String: Any]) -> Void
    private let onLayoutChange: () -> Void
    /// 竖排控件在左缘时的列宽（分屏左窗）；没有为 nil。
    public private(set) var leftColumn: CGFloat?
    public let overlay: UIVisualEffectView = Overlay(effect: UIGlassContainerEffect())
    private var decl: Decl?
    private var buttons: [String: UIButton] = [:]       // nav 与 items，按 id 复用（按下动画不被重设打断）
    private let more = UIButton(type: .system)
    private let tabStrip = TabStrip()           // 竖排
    private let tabBar = UITabBar()             // 横排：底部（图标＋文字）、顶部胶囊（只有文字）
    private var tabBarKey = ""                  // 当前 items 对应的 id／图标／文字／摆法，变了才换 items
    private var barGuides: [UIRectEdge.RawValue: UILayoutGuide] = [:]
    private var lastLayoutJSON = ""
    private(set) var current: [String: Any] = ["rendered": [String]()]   // 最近一次的回执（不含 insets）
    private(set) var missingIcons: [String] = []

    static let size = KitChrome.buttonSize, inGroup = KitChrome.gapInGroup, betweenGroups = KitChrome.gapBetweenGroups, margin = KitChrome.margin
    static let barHeight = KitChrome.tabBarHeight, capsuleHeight = KitChrome.capsuleHeight   // 底部标签栏、顶部胶囊的玻璃底板高（数值取自素材库 KitTokens）

    /// 顶部胶囊的宽度：每个标签按文字宽度，左右各留 14，两端各 3。
    static func capsuleWidth(_ tabs: [Tab]) -> CGFloat {
        tabs.reduce(KitChrome.capsuleEndPadding * 2) { $0 + ceil(($1.label as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: KitChrome.tabLabelFontSize, weight: .semibold)]).width) + KitChrome.capsuleTabPadding * 2 }
    }

    public init(host: UIViewController, onEvent: @escaping (String, [String: Any]) -> Void, onLayoutChange: @escaping () -> Void) {
        self.host = host
        self.onEvent = onEvent
        self.onLayoutChange = onLayoutChange
        overlay.isHidden = true
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        more.accessibilityLabel = "更多"
        overlay.contentView.addSubview(more)
        overlay.contentView.addSubview(tabStrip)
        overlay.contentView.insertSubview(tabBar, at: 0)   // 垫在圆钮下面：两侧留白不挡按钮
        tabBar.isHidden = true
        super.init()
        tabBar.delegate = self
        tabStrip.onTap = { [weak self] id in self?.tap(["id": "tab", "tab": id]) }
    }

    public func tabBar(_ bar: UITabBar, didSelect item: UITabBarItem) {
        guard let i = bar.items?.firstIndex(of: item), let tabs = decl?.tabs, i < tabs.count else { return }
        tap(["id": "tab", "tab": tabs[i].id])
    }

    // MARK: 桥

    public func set(_ p: [String: Any]) -> [String: Any] {
        var d = Decl()
        d.page = p["page"] as? String ?? ""
        if let n = p["nav"] as? [String: Any], let id = n["id"] as? String {
            d.navID = id; d.navRole = n["role"] as? String ?? "back"; d.navLabel = n["label"] as? String ?? ""
        }
        d.items = (p["items"] as? [[String: Any]] ?? []).compactMap { o in
            guard let id = o["id"] as? String, id != d.navID else { return nil }
            let rows = (o["menu"] as? [[String: Any]])?.compactMap { r -> MenuRow? in
                guard let rid = r["id"] as? String else { return nil }
                return MenuRow(id: rid, label: r["label"] as? String ?? rid, icon: r["icon"] as? String, subtitle: r["subtitle"] as? String, destructive: r["destructive"] as? Bool ?? false, checked: r["checked"] as? Bool ?? false)
            }
            return Item(id: id, icon: o["icon"] as? String ?? "circle", label: o["label"] as? String ?? "",
                        group: (o["group"] as? NSNumber)?.intValue ?? 0, priority: (o["priority"] as? NSNumber)?.doubleValue ?? 50,
                        prominent: o["style"] as? String == "prominent", selected: o["selected"] as? Bool ?? false,
                        disabled: o["disabled"] as? Bool ?? false, badge: Self.badge(o["badge"]), menu: rows?.isEmpty == false ? rows : nil)
        }
        if let t = p["tabs"] as? [String: Any] {
            d.tabs = (t["items"] as? [[String: Any]] ?? []).compactMap { o in
                guard let id = o["id"] as? String else { return nil }
                return Tab(id: id, icon: o["icon"] as? String ?? "circle", label: o["label"] as? String ?? "", badge: Self.badge(o["badge"]))
            }
            d.selectedTab = t["selected"] as? String
        }
        d.tabsLeading = p["tabsAlign"] as? String == "leading"
        d.hidden = p["hidden"] as? Bool ?? false
        // v1.1 §8.6：tint＝#RRGGBB，设在整层的 tintColor 上（prominent 按钮底、选中按钮与选中标签跟它）；没带或格式不对＝系统默认
        overlay.tintColor = (p["tint"] as? String).flatMap(Self.hexColor)
        decl = d
        rebuild()
        host?.view.setNeedsLayout()
        host?.view.layoutIfNeeded()
        layout()
        return current
    }

    public func clear() -> [String: Any] {
        decl = nil
        overlay.tintColor = nil
        rebuild()
        layout()
        return ["rendered": [String]()]
    }

    /// 整页跳转：新页面还没声明，旧控件不留。
    public func pageWillNavigate() { if decl != nil { _ = clear() } }

    private func tap(_ payload: [String: Any]) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        onEvent("chrome.tap", payload)
    }

    private static func hexColor(_ s: String) -> UIColor? {
        guard s.count == 7, s.hasPrefix("#"), let v = UInt32(s.dropFirst(), radix: 16) else { return nil }
        return UIColor(red: CGFloat(v >> 16 & 0xFF) / 255, green: CGFloat(v >> 8 & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }

    /// 角标：数字、≤3 字的短字符串；`true` 或「•」＝点状角标（v1.1），内部记作「•」。
    private static func badge(_ v: Any?) -> String? {
        if let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? Badge.dot : nil }
        if let n = v as? NSNumber { return n.intValue > 99 ? "99+" : n.stringValue }
        if let s = v as? String, !s.isEmpty { return String(s.prefix(3)) }
        return nil
    }

    private func symbol(_ name: String) -> UIImage? {
        if let i = UIImage(systemName: name) { return i }
        if !missingIcons.contains(name) { missingIcons.append(name); NSLog("[NWEB chrome] no SF Symbol %@, using circle", name) }
        return UIImage(systemName: "circle")
    }

    // MARK: 视图

    private func rebuild() {
        guard let d = decl else {
            buttons.values.forEach { $0.removeFromSuperview() }
            buttons = [:]
            return
        }
        var keep: [String: UIButton] = [:]
        if let id = d.navID {
            let b = buttons[id] ?? UIButton(type: .system)
            configure(b, icon: d.navRole == "close" ? "xmark" : "chevron.backward", label: d.navLabel, prominent: false,
                      selected: false, disabled: false, badge: nil)
            b.menu = nil
            b.addAction(UIAction(identifier: .init("tap")) { [weak self] _ in self?.tap(["id": id]) }, for: .primaryActionTriggered)
            keep[id] = b
        }
        for it in d.items {
            let b = keep[it.id] ?? buttons[it.id] ?? UIButton(type: .system)
            configure(b, icon: it.icon, label: it.label, prominent: it.prominent, selected: it.selected, disabled: it.disabled, badge: it.badge)
            if let rows = it.menu {
                b.removeAction(identifiedBy: .init("tap"), for: .primaryActionTriggered)
                b.menu = menu(it.id, rows)
                b.showsMenuAsPrimaryAction = true
                b.preferredMenuElementOrder = .fixed
            } else {
                b.menu = nil
                b.showsMenuAsPrimaryAction = false
                b.addAction(UIAction(identifier: .init("tap")) { [weak self] _ in self?.tap(["id": it.id]) }, for: .primaryActionTriggered)
            }
            keep[it.id] = b
        }
        for (id, b) in buttons where keep[id] == nil { b.removeFromSuperview() }
        for b in keep.values where b.superview == nil { overlay.contentView.insertSubview(b, belowSubview: more) }
        buttons = keep
        configure(more, icon: "ellipsis", label: "更多", prominent: false, selected: false, disabled: false, badge: nil)
        more.showsMenuAsPrimaryAction = true
        more.preferredMenuElementOrder = .fixed
        tabStrip.set(tabs: d.tabs ?? [], selected: d.selectedTab, symbol: symbol)
    }

    /// 系统标签栏的 items：id／图标／文字／摆法不变就原地改角标与选中，不打断按下和切换动画。
    private func setTabBar(_ tabs: [Tab], selected: String?, textOnly: Bool) {
        let key = tabs.map { "\($0.id)|\($0.icon)|\($0.label)" }.joined(separator: "\n") + (textOnly ? "|t" : "|i")
        if key != tabBarKey {
            tabBarKey = key
            tabBar.items = tabs.map { UITabBarItem(title: $0.label, image: textOnly ? nil : symbol($0.icon), selectedImage: nil) }
            let a = UITabBarAppearance()
            if textOnly {   // 顶部胶囊：15 号半粗文字（与原胶囊一致），按宽屏的横排样式排，文字居中
                for l in [a.stackedLayoutAppearance, a.inlineLayoutAppearance, a.compactInlineLayoutAppearance] {
                    l.normal.titleTextAttributes = [.font: UIFont.systemFont(ofSize: KitChrome.tabLabelFontSize, weight: .semibold)]
                    l.selected.titleTextAttributes = [.font: UIFont.systemFont(ofSize: KitChrome.tabLabelFontSize, weight: .semibold)]
                }
                tabBar.traitOverrides.horizontalSizeClass = .regular
            } else if tabBar.traitOverrides.contains(UITraitHorizontalSizeClass.self) {
                tabBar.traitOverrides.remove(UITraitHorizontalSizeClass.self)
            }
            tabBar.standardAppearance = a
        }
        for (item, t) in zip(tabBar.items ?? [], tabs) { item.badgeValue = t.badge == Badge.dot ? "" : t.badge }   // 空字符串＝系统的红点角标
        let sel = tabs.firstIndex { $0.id == selected }.flatMap { tabBar.items?[$0] }
        if tabBar.selectedItem !== sel { tabBar.selectedItem = sel }
    }

    private func configure(_ b: UIButton, icon: String, label: String, prominent: Bool, selected: Bool, disabled: Bool, badge: String?) {
        var c: UIButton.Configuration = prominent ? .prominentGlass() : .glass()
        c.image = symbol(icon)
        c.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: KitChrome.buttonSymbolSize, weight: .medium)
        c.cornerStyle = .capsule
        c.contentInsets = .zero
        if selected, !prominent { c.baseForegroundColor = overlay.tintColor }
        b.configuration = c
        b.isSelected = selected
        b.isEnabled = !disabled
        b.accessibilityLabel = label
        b.toolTip = label.isEmpty ? nil : label
        b.bounds.size = CGSize(width: Self.size, height: Self.size)
        Badge.set(badge, on: b)
    }

    private func menu(_ id: String, _ rows: [MenuRow], title: String = "", image: UIImage? = nil) -> UIMenu {
        UIMenu(title: title, image: image, children: rows.map { r in
            let a = UIAction(title: r.label, image: r.icon.flatMap(symbol), attributes: r.destructive ? .destructive : [], state: r.checked ? .on : .off) { [weak self] _ in
                self?.tap(["id": id, "menu": r.id])
            }
            a.subtitle = r.subtitle   // §8.7：行下的小字说明（UIMenuElement.subtitle，iOS 15+）
            return a
        })
    }

    // MARK: 摆放

    /// 现在的摆法与竖轴侧：有竖轴（verticalBarEdge 不是 unspecified）→ verticalBar；否则宽 >644 → topCapsule，其余 bars。
    public func placementNow() -> (String, String?) {
        guard let host, host.isViewLoaded else { return ("bars", nil) }
        var edge: String?
        if #available(iOS 27.1, *) {
            let rtl = host.view.effectiveUserInterfaceLayoutDirection == .rightToLeft
            switch host.traitCollection.verticalBarEdge {
            case .leading: edge = rtl ? "right" : "left"
            case .trailing: edge = rtl ? "left" : "right"
            default: edge = nil
            }
        }
        // 宽 >644 → 顶部胶囊；但手机形态（Duo 内屏）竖屏照 iPhone 的做法标签栏在底（规范 8.2 第 2 条、产品决定 选 a）：
        // idiom 是 phone 且高 > 宽 → bars。iPad、内屏横屏仍是 topCapsule。
        let b = host.view.bounds
        let phonePortrait = host.traitCollection.userInterfaceIdiom == .phone && b.height > b.width
        return (edge != nil ? "verticalBar" : (b.width > KitChrome.wideThreshold && !phonePortrait ? "topCapsule" : "bars"), edge)
    }

    /// 每次宿主布局（旋转、分屏、内外屏切换、窗口改大小）和竖轴特征变化时调用。
    public func layout() {
        guard let host else { return }
        let view = host.view!
        overlay.frame = view.bounds
        let W = view.bounds.width, H = view.bounds.height, safe = view.safeAreaInsets
        let (placement, edge) = placementNow()
        var insets = UIEdgeInsets.zero
        var reportedCapsule: CGRect?, capsuleLeading = false, reportedItemsX: CGFloat?
        var rendered: [String] = [], overflow: [String] = []
        var verticalBackRect: CGRect?

        if let d = decl {
            rendered = (d.navID.map { [$0] } ?? []) + d.items.map(\.id) + (d.tabs != nil ? ["tabs"] : [])
            let nav = d.navID.flatMap { buttons[$0] }
            let hasTabs = !(d.tabs ?? []).isEmpty
            var shown = d.items
            func drop() {   // 收一个进「更多」：优先级最低的；同级时后声明的先收
                guard let i = shown.indices.min(by: { shown[$0].priority < shown[$1].priority || (shown[$0].priority == shown[$1].priority && $0 > $1) }) else { return }
                overflow.append(shown.remove(at: i).id)
            }
            var frames: [String: CGRect] = [:], moreFrame: CGRect?, tabFrame: CGRect?
            let s = Self.size

            if let edge {
                let col = columnRect(view: view, edge: edge, safe: safe)
                let cx = col.midX
                let top = topOfColumn(view: view, col: col)
                var bottom = col.maxY - KitChrome.stripBottomGap
                if hasTabs {
                    let th = TabStrip.cell * CGFloat(d.tabs!.count) + TabStrip.pad * 2
                    tabFrame = CGRect(x: cx - s / 2, y: bottom - th, width: s, height: th)
                    bottom = tabFrame!.minY - Self.betweenGroups
                }
                func column(_ items: [Item], withMore: Bool) -> CGFloat {
                    var y = top
                    if nav != nil { y += s + Self.betweenGroups }
                    var prev: Int?
                    for it in items { if let p = prev { y += p == it.group ? Self.inGroup : Self.betweenGroups }; y += s; prev = it.group }
                    if withMore { y += (prev == nil ? 0 : Self.inGroup) + s }   // 「更多」并进最后一组（v1.1 §8.5）
                    return y
                }
                while !shown.isEmpty, column(shown, withMore: !overflow.isEmpty) > bottom { drop() }
                var y = top
                if let id = d.navID { frames[id] = CGRect(x: cx - s / 2, y: y, width: s, height: s); y += s + Self.betweenGroups }
                var prev: Int?
                for it in shown {
                    if let p = prev { y += p == it.group ? Self.inGroup : Self.betweenGroups }
                    frames[it.id] = CGRect(x: cx - s / 2, y: y, width: s, height: s); y += s; prev = it.group
                }
                if !overflow.isEmpty { moreFrame = CGRect(x: cx - s / 2, y: y + (prev == nil ? 0 : Self.inGroup), width: s, height: s) }
                if edge == "left" { insets.left = max(col.maxX, safe.left) } else { insets.right = max(W - col.minX, safe.right) }
            } else {
                let rowY = safe.top + 2
                let left = max(safe.left, host.traitCollection.userInterfaceIdiom == .pad ? WebGeometry.windowControls(in: host.view).w : 0) + Self.margin, right = W - safe.right - Self.margin
                var capsule: CGRect?
                if hasTabs, placement == "topCapsule" {
                    let w = Self.capsuleWidth(d.tabs!)
                    // tabsAlign:"leading"：胶囊靠左（让开窗口控制钮与返回钮），否则居中；放不下（靠左后右边装不下）时仍居中。
                    let lead = left + (nav != nil ? s + Self.betweenGroups : 0)
                    let leads = d.tabsLeading && lead + w <= right
                    let x = leads ? lead : (W - w) / 2
                    capsuleLeading = leads
                    capsule = CGRect(x: x, y: rowY + (s - Self.capsuleHeight) / 2, width: w, height: Self.capsuleHeight)
                    tabFrame = capsule
                    reportedCapsule = capsule
                }
                // 手机竖屏的宽内屏（Duo 内屏竖屏，bars 摆法且宽 >644）：网页把边栏钮留在左上、页头标题紧跟在它右边（原生接管后只是隐藏、位置照留），
                // 其余圆钮靠右；边栏钮跟着靠右就会压住网页自己画的圆钮（T-327 右上重叠）。没有返回／关闭键时，边栏钮放在左上原位。
                var sideLeft: Item?
                if placement == "bars", W > KitChrome.wideThreshold, nav == nil, let i = shown.firstIndex(where: { $0.id == "sidebar" }) { sideLeft = shown.remove(at: i) }
                let maxX = right, minX = capsule.map { $0.maxX + Self.betweenGroups } ?? (left + (nav != nil ? s + Self.betweenGroups : 0))
                func row(_ items: [Item], withMore: Bool) -> CGFloat {
                    var w: CGFloat = 0; var prev: Int?
                    for it in items { if let p = prev { w += p == it.group ? Self.inGroup : Self.betweenGroups }; w += s; prev = it.group }
                    if withMore { w += (prev == nil ? 0 : Self.inGroup) + s }
                    return w
                }
                while !shown.isEmpty, row(shown, withMore: !overflow.isEmpty) > maxX - minX { drop() }
                if let id = d.navID { frames[id] = CGRect(x: left, y: rowY, width: s, height: s) }
                if let it = sideLeft { frames[it.id] = CGRect(x: left, y: rowY, width: s, height: s) }
                var x = maxX
                if !overflow.isEmpty { moreFrame = CGRect(x: x - s, y: rowY, width: s, height: s); x -= s }
                var next: Int? = overflow.isEmpty ? nil : shown.last?.group   // 「更多」与最后一颗同组间距
                for it in shown.reversed() {
                    if let n = next { x -= n == it.group ? Self.inGroup : Self.betweenGroups }
                    frames[it.id] = CGRect(x: x - s, y: rowY, width: s, height: s); x -= s; next = it.group
                }
                if capsule != nil { reportedItemsX = (shown.compactMap { frames[$0.id]?.minX } + [moreFrame?.minX].compactMap { $0 }).min() }   // 右侧圆钮组的左缘，网页据此让开
                if !frames.isEmpty || moreFrame != nil || capsule != nil { insets.top = rowY + s + KitChrome.insetBelowButtons }
                if hasTabs, placement == "bars" {
                    let h = Self.barHeight, bottom = H - max(safe.bottom - KitChrome.tabBarBottomLift, KitChrome.tabBarBottomMin)
                    tabFrame = CGRect(x: safe.left + KitChrome.systemTabBarGlassInset, y: bottom - h, width: W - safe.left - safe.right - KitChrome.systemTabBarGlassInset * 2, height: h)
                    insets.bottom = H - tabFrame!.minY
                }
            }

            for (id, b) in buttons { if let f = frames[id] { b.frame = f; b.isHidden = false } else { b.isHidden = true } }
            if let f = moreFrame {
                more.frame = f; more.isHidden = false
                more.menu = UIMenu(children: d.items.filter { overflow.contains($0.id) }.map { it in
                    if let rows = it.menu { return menu(it.id, rows, title: it.label, image: symbol(it.icon)) }
                    return UIAction(title: it.label, image: symbol(it.icon), attributes: it.disabled ? .disabled : []) { [weak self] _ in self?.tap(["id": it.id]) }
                })
            } else { more.isHidden = true }
            // 竖排画在 TabStrip；横排交给系统 UITabBar。系统把玻璃底板画在 bar 里左右各缩 21、底部留 21 处，
            // 所以 bar 的框＝底板框左右各放 21、往下放 21（iOS 27.2 模拟器实测：底部 bar 宽 402 高 83 → 底板 x 21、宽 360、高 62）。
            tabStrip.isHidden = !(tabFrame != nil && edge != nil)
            tabBar.isHidden = !(tabFrame != nil && edge == nil)
            if let f = tabFrame {
                if edge != nil { tabStrip.frame = f }
                else {
                    setTabBar(d.tabs!, selected: d.selectedTab, textOnly: placement == "topCapsule")
                    tabBar.frame = CGRect(x: f.minX - KitChrome.systemTabBarGlassInset, y: f.minY, width: f.width + KitChrome.systemTabBarGlassInset * 2, height: f.height + KitChrome.systemTabBarGlassInset)
                }
            }
            overlay.isHidden = d.hidden
            if d.hidden { insets = .zero }
            // The overlay and the full-screen WKWebView share the host's bounds.
            if edge != nil, d.navRole == "back", !d.hidden, let nav, !nav.isHidden {
                let visible = nav.frame.intersection(overlay.bounds)
                if !visible.isEmpty { verticalBackRect = visible }
            }
        } else {
            overlay.isHidden = true
        }

        let leftBefore = leftColumn
        leftColumn = edge == "left" && insets.left > 0 ? insets.left : nil   // 分屏左窗：窗口安全区左边是 0，列宽只有原生控件知道
        if leftColumn != leftBefore { onLayoutChange() }                  // 网页的 NWEB_NATIVE.column 随之更新

        current = ["rendered": rendered, "placement": placement, "edge": edge ?? NSNull(), "overflow": overflow]
        if let f = reportedCapsule { current["tabFrame"] = ["x": f.minX, "y": f.minY, "w": f.width, "h": f.height]; if capsuleLeading { current["tabsAlign"] = "leading" }; if let x = reportedItemsX { current["itemsX"] = x } }   // 只在顶部胶囊时报（回执与 chrome.layout 同义）
        var lay = current
        lay.removeValue(forKey: "overflow")
        lay["insets"] = ["top": insets.top, "right": insets.right, "bottom": insets.bottom, "left": insets.left]
        if let rect = verticalBackRect {
            lay["verticalBackRect"] = ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
        }
        let json = ShellJSON.encode(lay)
        if json != lastLayoutJSON, decl != nil || !lastLayoutJSON.isEmpty {
            lastLayoutJSON = json
            onEvent("chrome.layout", lay)
        }
    }

    /// 竖轴放按钮的系统区域：iOS 27.2 的 `layoutRegionForBarOnEdge:`（系统默认宽度；模拟器实测外屏 x 394–442、y 174–644，
    /// 上缘已让开竖排状态栏与摄像头，下缘是底部安全区）。27.1 没有默认宽度时用该侧安全区整列。
    private func columnRect(view: UIView, edge: String, safe: UIEdgeInsets) -> CGRect {
        let e: UIRectEdge = edge == "left" ? .left : .right
        if #available(iOS 27.2, *) {
            let g = barGuides[e.rawValue] ?? view.layoutGuide(for: .bar(onEdge: e))
            barGuides[e.rawValue] = g
            let f = g.layoutFrame
            if f.width > 0 { return f }
        }
        let w = edge == "left" ? safe.left : safe.right
        return CGRect(x: edge == "left" ? 0 : view.bounds.width - w, y: safe.top, width: w, height: view.bounds.height - safe.top - safe.bottom)
    }

    /// 竖轴第一颗按钮的上缘：系统区域的上缘，再让开落在这一列里的遮挡（竖排状态栏、摄像头，`reservedRegions(.occlusion)`）。
    private func topOfColumn(view: UIView, col: CGRect) -> CGFloat {
        var y = col.minY
        if #available(iOS 27.1, *) {
            for r in view.reservedRegions(kind: .occlusion) where r.frame.minX < col.maxX && r.frame.maxX > col.minX && r.frame.minY < col.midY {
                y = max(y, r.frame.maxY)
            }
        }
        return y
    }

    public func diag() -> [String: Any] {
        var o = current
        o["page"] = decl?.page ?? NSNull()
        o["missingIcons"] = missingIcons
        o["layout"] = lastLayoutJSON
        return o
    }
}

// MARK: - 盖在网页上的一层：只有按钮接触点，其余穿透给网页

final class Overlay: UIVisualEffectView {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let v = super.hitTest(point, with: event)
        return v === self || v === contentView || v is UITabBar ? nil : v   // 系统标签栏底板外的留白也穿透
    }
}

// MARK: - 角标

enum Badge {
    static let dot = "•"
    /// `corner`：角标中心；默认在视图右上角（圆钮）。标签格传图标的右上角。
    static func set(_ text: String?, on v: UIView, corner: CGPoint? = nil) {
        let tag = 0x0BAD
        let l = v.viewWithTag(tag) as? UILabel ?? {
            let l = UILabel(); l.tag = tag
            l.font = .systemFont(ofSize: KitBadge.fontSize, weight: .bold); l.textColor = .white; l.textAlignment = .center
            l.backgroundColor = .systemRed; l.layer.cornerRadius = KitBadge.height / 2; l.layer.masksToBounds = true
            l.isUserInteractionEnabled = false
            v.addSubview(l); return l
        }()
        l.isHidden = text == nil
        let isDot = text == dot                       // 点状角标：只画底色不放内容
        l.text = isDot ? nil : text
        let h: CGFloat = isDot ? KitBadge.dotSize : KitBadge.height
        let w = isDot ? h : max(KitBadge.minWidth, l.intrinsicContentSize.width + KitBadge.horizontalPadding)
        l.layer.cornerRadius = h / 2
        let c = corner ?? CGPoint(x: v.bounds.width - w / 2 + (isDot ? 0 : KitBadge.cornerOffsetX), y: isDot ? KitBadge.dotOffsetY : KitBadge.cornerOffsetY)
        l.frame = CGRect(x: c.x - w / 2, y: c.y - h / 2, width: w, height: h)
    }
}

// MARK: - 竖排标签栏（竖轴，只有图标）：一块液态玻璃底板＋可拖动的玻璃镜片
//
// 系统没有竖排的 UITabBar，这里用公开接口照系统横排标签栏的做法：平时选中项垫一块浅灰底；手指一按下，
// 选中块变成一块放大的透明液态玻璃（UIGlassEffect .clear），跟着手指沿标签上下走，松手弹簧吸附到最近的标签、
// 缩回浅灰底，并发 chrome.tap。轻点也是按下＋松手，结果照旧。镜片里是一份染成选中色的图标（连角标），
// 随镜片放大，底板上被镜片盖住的那块图标挖掉——系统横排标签栏的镜片也是这样画的（镜片内一份选中色内容、底下挖空）。
// 读屏（VoiceOver）不走手势，激活的是各格按钮本身。

final class TabStrip: UIView {
    static let cell = KitChrome.stripCell, pad = KitChrome.stripPad
    static let lensScale = KitChrome.stripLensScale          // 按住时镜片放大、凸出底板（系统横排标签栏实测约 1.25–1.35 倍）

    var onTap: ((String) -> Void)?
    private let glass: UIVisualEffectView = {
        let e = UIGlassEffect(style: .regular); e.isInteractive = true
        return UIVisualEffectView(effect: e)
    }()
    private let pill = UIView()
    private let icons = UIView()                 // 底板上的各格按钮
    private let hole = CAShapeLayer()            // 按住时把镜片下的底板图标挖掉
    private let lens = UIVisualEffectView(effect: nil)
    private let lensIcons = UIView()             // 镜片里的选中色图标
    private var cells: [UIButton] = []
    private var tabs: [NativeChrome.Tab] = []
    private var selected: String?
    private var pressing: Int?                   // 按住时镜片下最近的标签
    private var symbol: (String) -> UIImage? = { _ in nil }

    override init(frame: CGRect) {
        super.init(frame: frame)
        addSubview(glass)
        glass.contentView.addSubview(pill)
        glass.contentView.addSubview(icons)
        pill.backgroundColor = UIColor.label.withAlphaComponent(KitChrome.stripPillAlpha)
        pill.isUserInteractionEnabled = false
        hole.fillRule = .evenOdd
        addSubview(lens)
        lens.isUserInteractionEnabled = false
        lens.cornerConfiguration = .capsule()
        lens.contentView.clipsToBounds = true
        lens.contentView.addSubview(lensIcons)
        lensIcons.alpha = 0
        lensIcons.accessibilityElementsHidden = true   // 镜片里的是底板图标的副本，读屏只读底板按钮
        let press = UILongPressGestureRecognizer(target: self, action: #selector(press(_:)))
        press.minimumPressDuration = 0
        press.allowableMovement = .greatestFiniteMagnitude
        addGestureRecognizer(press)
        isHidden = true
    }
    required init?(coder: NSCoder) { fatalError() }

    public func set(tabs: [NativeChrome.Tab], selected: String?, symbol: @escaping (String) -> UIImage?) {
        self.tabs = tabs; self.selected = selected; self.symbol = symbol
        while cells.count < tabs.count {
            let b = UIButton(type: .system); icons.addSubview(b); cells.append(b)
            lensIcons.addSubview(UIImageView())
        }
        while cells.count > tabs.count { cells.removeLast().removeFromSuperview(); lensIcons.subviews.last?.removeFromSuperview() }
        if let p = pressing, p >= tabs.count { pressing = nil }
        for (b, t) in zip(cells, tabs) {
            let id = t.id
            b.addAction(UIAction(identifier: .init("tap")) { [weak self] _ in self?.onTap?(id) }, for: .primaryActionTriggered)
            b.accessibilityLabel = t.label
            b.accessibilityTraits = t.id == selected ? [.button, .selected] : .button
        }
        restyle()
    }

    private func restyle() {
        let on = tabs.firstIndex { $0.id == selected }
        let cfg = UIImage.SymbolConfiguration(pointSize: KitChrome.stripSymbolSize, weight: .medium)
        for (i, (b, t)) in zip(cells, tabs).enumerated() {
            var c = UIButton.Configuration.plain()
            c.baseForegroundColor = i == on && pressing == nil ? tintColor : .label   // 按住时选中色只在镜片里
            c.contentInsets = .zero
            c.image = symbol(t.icon)
            c.preferredSymbolConfigurationForImage = cfg
            b.configuration = c
            let iv = lensIcons.subviews[i] as! UIImageView
            iv.image = symbol(t.icon)?.applyingSymbolConfiguration(cfg)
            iv.tintColor = tintColor
            iv.contentMode = .center
        }
        setNeedsLayout()
    }

    override func tintColorDidChange() { super.tintColorDidChange(); restyle() }

    private func frame(at i: Int) -> CGRect {
        CGRect(x: TabStrip.pad, y: TabStrip.pad + CGFloat(i) * TabStrip.cell, width: bounds.width - TabStrip.pad * 2, height: TabStrip.cell)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        glass.frame = bounds
        glass.cornerConfiguration = .capsule()
        icons.frame = bounds
        lensIcons.bounds.size = bounds.size
        for (i, b) in cells.enumerated() {
            let f = frame(at: i), corner = CGPoint(x: f.width / 2 + KitBadge.stripCornerX, y: KitBadge.stripCornerY)   // 角标贴在图标右上角
            b.frame = f
            Badge.set(tabs[i].badge, on: b, corner: corner)
            let iv = lensIcons.subviews[i]
            iv.frame = f
            Badge.set(tabs[i].badge, on: iv, corner: corner)
        }
        if pressing == nil { placePill() } else { followLens() }
    }

    private func placePill() {
        if let i = tabs.firstIndex(where: { $0.id == selected }), i < cells.count {
            pill.isHidden = false
            pill.frame = frame(at: i)
            pill.layer.cornerRadius = min(pill.frame.width, pill.frame.height) / 2
        } else { pill.isHidden = true }
    }

    // MARK: 镜片

    /// 镜片里那份图标对齐底板（随镜片的放大一起放大），底板图标在镜片处挖空。
    private func followLens() {
        let b = lens.bounds
        lensIcons.center = CGPoint(x: b.midX + bounds.midX - lens.center.x, y: b.midY + bounds.midY - lens.center.y)
        lens.contentView.layer.cornerRadius = min(b.width, b.height) / 2
        let path = UIBezierPath(rect: bounds)
        path.append(UIBezierPath(roundedRect: lens.frame, cornerRadius: min(lens.frame.width, lens.frame.height) / 2))
        hole.path = path.cgPath
    }

    @objc private func press(_ g: UILongPressGestureRecognizer) {
        guard !cells.isEmpty else { return }
        let first = frame(at: 0).midY, last = frame(at: cells.count - 1).midY
        let y = min(max(g.location(in: self).y, first), last)
        let nearest = Int(((y - first) / TabStrip.cell).rounded())
        switch g.state {
        case .began:
            pressing = nearest
            restyle()
            lens.bounds.size = frame(at: 0).size
            lens.center = CGPoint(x: bounds.midX, y: y)
            lens.transform = CGAffineTransform(scaleX: TabStrip.lensScale, y: TabStrip.lensScale)
            followLens()
            icons.layer.mask = hole
            UIView.animate(springDuration: KitMotion.lensSpringDuration, bounce: KitMotion.lensSpringBounce) {
                let e = UIGlassEffect(style: .clear); e.isInteractive = true
                lens.effect = e
                lensIcons.alpha = 1
                pill.alpha = 0
            }
        case .changed:
            lens.center.y = y
            followLens()
            if nearest != pressing { pressing = nearest; UISelectionFeedbackGenerator().selectionChanged() }
        case .ended, .cancelled, .failed:
            let commit = g.state == .ended
            let target = commit ? nearest : (tabs.firstIndex { $0.id == selected } ?? nearest)
            pressing = nil
            icons.layer.mask = nil
            if commit { selected = tabs[target].id }   // 先在本地选中，网页随后 chrome.set 同一个；网页不切时会改回
            restyle()
            placePill()
            UIView.animate(springDuration: KitMotion.pillSpringDuration, bounce: KitMotion.pillSpringBounce) {
                lens.center = CGPoint(x: bounds.midX, y: frame(at: target).midY)
                lens.transform = .identity
                lens.effect = nil
                lensIcons.alpha = 0
                lensIcons.center.y = lens.bounds.midY + bounds.midY - lens.center.y
                pill.alpha = 1
            }
            if commit { onTap?(tabs[target].id) }
        default: break
        }
    }
}
