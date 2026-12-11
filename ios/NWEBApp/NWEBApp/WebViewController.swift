import DigitaqNativeKit
import SwiftUI
import UIKit
import WebKit
import Network

/// 承载网页前端的控制器：WKWebView 铺满全屏、忽略安全区；
/// 把原生量到的屏幕 / 安全区放进 `window.NWEB_NATIVE`；提供 JS 桥、调试菜单、离线兜底。
final class WebViewController: UIViewController {
    private(set) var webView: WKWebView!
    private var bridge: NativeBridge!
    private var container: WebContainer!
    private(set) lazy var chrome = NativeChrome(host: self, onEvent: { [weak self] in self?.emit($0, $1) }, onLayoutChange: { [weak self] in self?.pushNativeInfo() })   // 原生系统控件（约定 31）
    private var lastNativeJSON = ""
    private var lastWindowControls = WindowControls()
    private var started = false
    private var showingOffline = false
    private var testMediaDone = false
    private(set) var healthPageRevision = 0
    private var diagTimer: Timer?
    private let pathMonitor = NWPathMonitor()
    private var networkOK = true
    private let offlineBanner = UIButton(type: .system)

    // MARK: 生命周期

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()                       // 持久化：登录态、IndexedDB、Service Worker
        cfg.allowsInlineMediaPlayback = true
        cfg.allowsPictureInPictureMediaPlayback = true
        cfg.allowsAirPlayForMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []       // 无需手势自动播放
        cfg.preferences.isElementFullscreenEnabled = true
        // App-Bound Domains：默认开（Info.plist 的 WKAppBoundDomains 是三个通道域名）；`-NWEBAppBound 0` 关掉做对比。
        cfg.limitsNavigationsToAppBoundDomains = ShellConfig.launchArgument("NWEBAppBound") != "0"
        cfg.setURLSchemeHandler(OfflineBundle.shared, forURLScheme: OfflineBundle.scheme)

        bridge = NativeBridge(host: self)
        BackupEngine.shared.onEvent = { [weak self] t, p in self?.emit(t, p) }   // 照片备份事件 → 网页（N1）
        PhotoAIEngine.shared.onEvent = { [weak self] t, p in self?.emit(t, p) }  // 照片智能事件 → 网页（I7）
        PhoneSyncEngine.shared.onEvent = { [weak self] t, p in self?.emit(t, p) }
        NotificationCenter.default.addObserver(forName: PhoneSyncEngine.capsChanged, object: nil, queue: .main) { [weak self] _ in self?.pushNativeInfo() }
        // 原生推送（PNA）：事件 → 网页；点通知 → 打开那一页（页面还没开始加载、或正显示内置离线界面时返回 false，先存着）
        HealthStore.shared.onCandidatesChanged = { [weak self] in self?.emit("candidates.changed", [:]) }
        NWEBPushCenter.shared.onEvent = { [weak self] t, p in
            self?.emit(t, p)
            if t == "push.token" { self?.syncUploadReminderSettings() }
        }
        for name in [Notification.Name("NWEBCandidateNotificationSettingsChanged"),
                     UIApplication.didBecomeActiveNotification, UIApplication.significantTimeChangeNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.syncUploadReminderSettings()
            }
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, self.webView != nil else { return }
            IntentInbox.shared.installWebConsumer(on: self)
        }
        NWEBPushCenter.shared.onOpen = { [weak self] path, id in
            guard let self, self.started, !self.showingOffline, self.webView != nil else { return false }
            let core = NWEBPushCenter.shared.core
            return PushOpen.open(path: path, webView: self.webView, base: ShellConfig.serverOrigin, isAllowed: { ShellConfig.isAllowed($0) },
                                 isCurrent: { core.isCurrentOpen(id) }) { result in
                guard core.isCurrentOpen(id) else { return }
                core.finishOpen(id, accepted: result == .accepted)
                if result == .waiting {   // 还在加载或登录：不算被拒，1 秒后再交一次
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { if core.isCurrentOpen(id) { core.deliverPendingOpen() } }
                }
            }
        }
        cfg.userContentController.add(bridge, name: NativeBridge.handlerName)

        container = WebContainer(host: self, configuration: cfg, navigationDelegate: self,
                                 isAllowed: { ShellConfig.isAllowed($0) }, mediaHosts: { ShellConfig.allowedHosts })
        webView = container.webView
        if NativeChrome.enabled {
            view.addSubview(chrome.overlay)
            if #available(iOS 27.1, *) {
                registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (vc: WebViewController, _) in vc.view.setNeedsLayout() }
            }
        }

        setupOfflineBanner()
        // WN1：一个看不见的 1×1 探针挂在两条带 corner adaptation 的参考线上。窗口控制按钮出现 / 消失 / 窗口改大小时
        // 参考线移动 → 探针被重新布局 → viewDidLayoutSubviews → pushNativeInfo() 把新的 winctl 交给网页。
        let probe = UIView()
        probe.isUserInteractionEnabled = false
        probe.isHidden = true
        probe.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(probe)
        NSLayoutConstraint.activate([
            probe.leadingAnchor.constraint(equalTo: view.layoutGuide(for: .safeArea(cornerAdaptation: .horizontal)).leadingAnchor),
            probe.topAnchor.constraint(equalTo: view.layoutGuide(for: .safeArea(cornerAdaptation: .vertical)).topAnchor),
            probe.widthAnchor.constraint(equalToConstant: 1),
            probe.heightAnchor.constraint(equalToConstant: 1),
        ])
        // 画中画试验（I4）：App 将要离开前台时，若网页里有正在内嵌播放的视频，请网页进入系统画中画。
        // `-NWEBBgPip 1` 打开；用来实测 WebKit 在没有用户手势时是否接受。
        if ShellConfig.launchArgument("NWEBBgPip") == "1" {
            NotificationCenter.default.addObserver(forName: UIScene.willDeactivateNotification, object: nil, queue: .main) { [weak self] _ in
                self?.webView.evaluateJavaScript(Self.bgPipJS, completionHandler: nil)
            }
        }

        // 隐藏的调试菜单：三指长按。
        let press = UILongPressGestureRecognizer(target: self, action: #selector(debugPress(_:)))
        press.numberOfTouchesRequired = 3
        press.minimumPressDuration = 0.8
        press.delegate = self
        view.addGestureRecognizer(press)

        pathMonitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async { self?.networkChanged(path.status == .satisfied) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "nweb.path"))

        // 套图离线：仓库的状态变化转给网页（offline.progress）；回到前台时让仓库接着排（失败的重试、网络规则变了）
        OfflineStore.shared.onChange = { [weak self] status in self?.emit("offline.progress", status) }
        VideoStore.shared.onChange = { [weak self] status in self?.emit("video.offline.progress", status) }   // 视频离线（I5）
        if ShellConfig.offlineRefreshAtLaunch {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                OfflineStore.shared.refresh(kind: "manual", wait: false) { NSLog("[NWEB offline] refresh at launch → %@", $0 ? "ok" : "failed") }
            }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        bridge?.inline.hostLayoutChanged()                       // 页面内播放器：旋转 / 折叠后按新窗口重排
        pushNativeInfo()
        if NativeChrome.enabled { chrome.layout() }
        startIfNeeded()
    }

    /// 约定 31：让系统按竖轴排版（默认值就是 automatic，这里写明外壳的选择）。
    @available(iOS 27.1, *)
    override var preferredVerticalBarBehavior: UIVerticalBarBehavior { .automatic }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushNativeInfo()
    }

    override var prefersHomeIndicatorAutoHidden: Bool { false }

    // MARK: Duo 系统列

    /// 手机上左 / 右安全区 ≥ 40 的那一侧就是 Duo 的系统列（App 内实测：外屏竖向右 84、展开态右 84）。
    /// 外壳不改写安全区：`env(safe-area-inset-right)` 保持真实值，前端按 `NWEB_NATIVE.column` 自己布局
    /// （这一列可画也可点，模拟器实测见 handover/OUTBOX.md #002-a、#004）。
    var systemColumn: (side: String, width: CGFloat)? {
        guard UIDevice.current.userInterfaceIdiom == .phone, let safe = view.window?.safeAreaInsets else { return nil }
        if safe.right >= 40 { return ("right", safe.right) }
        if safe.left >= 40 { return ("left", safe.left) }
        if NativeChrome.enabled, let c = chrome.leftColumn { return ("left", c) }   // 分屏左窗：安全区没有列宽，按原生控件列
        return nil
    }

    private func startIfNeeded() {
        guard !started, view.window != nil else { return }
        started = true
        if let preset = ShellConfig.launchArgument("NWEBChromeDemo") {
            loadChromeDemo(preset: preset)
        } else if ShellConfig.forceOffline {
            loadOffline(reason: "forced")
        } else {
            loadServer()
        }
        if ShellConfig.diagEnabled {
            diagTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.dumpDiag(reason: "timer") }
        }
        if ShellConfig.debugMenuAtLaunch {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.showDebugMenu() }
        }
        // 原生页面（T-432）：Debug `-NWEBNativeOpen <页>` 启动后直接盖上那一页（PM 验图、截图用）。不传＝什么都不做。
        if let page = NativePages.shared.openAtLaunch() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.presentNative(page, route: ShellConfig.launchArgument("NWEBNativePath")) }
        }
    }

    // MARK: 加载

    func loadServer(channel: Channel? = nil, path: String? = nil) {
        showingOffline = false
        offlineBanner.isHidden = true
        var url = channel.map { ShellConfig.url(for: $0, path: path) } ?? ShellConfig.startURL
        // 原生推送（PNA）：点通知把 App 冷启动、或页面没准备好时点的通知 → 这次加载直接去那一页（只认当前服务器下的站内路径）
        if channel == nil, path == nil, let p = NWEBPushCenter.shared.takePendingOpen() {
            NWEBPushCenter.shared.core.finishOpen(NWEBPushCenter.shared.core.openID, accepted: true)   // 冷启动直接去那一页：和以前一样取走就算交付
            if let t = PushRules.target(path: p, base: ShellConfig.serverOrigin), ShellConfig.isAllowed(t) { url = t }
            else { NSLog("[NWEB push] refused pending url %@", p) }
        }
        // 调试用：`-NWEBRail 0|1` 给网址加前端的 `dqrail`，强制关 / 开竖栏布局。默认不加，由前端自己判断。
        if let r = ShellConfig.forceRail { url = ShellConfig.adding(query: "dqrail", value: r, to: url) }
        refreshUserScript()
        let request = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 20)
        #if DEBUG && targetEnvironment(simulator)
        // 只在模拟器 Debug：`-NWEBWebCookie 名=值` 先把会话 Cookie 放进网页的 Cookie 库再加载（连本机测试后端用，免得在模拟器里手输密码）。
        if let s = ShellConfig.launchArgument("NWEBWebCookie"), let i = s.firstIndex(of: "="),
           let c = HTTPCookie(properties: [.name: String(s[..<i]), .value: String(s[s.index(after: i)...]), .originURL: url, .path: "/"]) {
            NSLog("[b7] setting web cookie %@ for %@", c.name, url.absoluteString)
            WKWebsiteDataStore.default().httpCookieStore.setCookie(c) { [weak self] in WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in NSLog("[b7] cookies now: %@", all.map { "\($0.name)@\($0.domain)\($0.path) secure=\($0.isSecure) http=\($0.isHTTPOnly) exp=\(String(describing: $0.expiresDate))" }.joined(separator: ", ")); self?.webView.load(request) } }
            return
        }
        #endif
        webView.load(request)
    }

    func loadOffline(reason: String) {
        guard OfflineBundle.shared.isAvailable else {
            NSLog("[NWEB] offline bundle missing; reason=%@", reason)
            return
        }
        showingOffline = true
        offlineBanner.isHidden = false
        refreshUserScript()
        webView.load(URLRequest(url: OfflineBundle.shared.indexURL))
        NSLog("[NWEB] loaded bundled frontend; reason=%@", reason)
    }

    /// 原生控件桥的调试声明页（不依赖网页）。
    func loadChromeDemo(preset: String = "full") {
        showingOffline = false
        offlineBanner.isHidden = true
        refreshUserScript()
        webView.load(URLRequest(url: NativeChromeDemo.url(preset: preset)))
    }

    private func networkChanged(_ ok: Bool) {
        let was = networkOK
        networkOK = ok
        if ok, !was, showingOffline, !ShellConfig.forceOffline {
            loadServer()                                         // 网络回来：仍以服务器版本为准
        }
        pushNativeInfo()
    }

    private func setupOfflineBanner() {
        var c = UIButton.Configuration.filled()
        c.title = "离线 · 正在使用内置界面　点此重试"
        c.baseBackgroundColor = .systemOrange
        c.baseForegroundColor = .white
        c.cornerStyle = .capsule
        c.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14)
        c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a
            a.font = .systemFont(ofSize: 13, weight: .semibold)
            return a
        }
        offlineBanner.configuration = c
        offlineBanner.isHidden = true
        offlineBanner.translatesAutoresizingMaskIntoConstraints = false
        offlineBanner.addAction(UIAction { [weak self] _ in self?.loadServer() }, for: .touchUpInside)
        view.addSubview(offlineBanner)
        NSLayoutConstraint.activate([
            offlineBanner.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
            // 放在底部标签栏上方：顶部是页头按钮，放那里会盖住它们。
            offlineBanner.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -84),
        ])
    }

    // MARK: window.NWEB_NATIVE

    /// 原生量到的值（单位：点 = CSS px）。safe 取窗口的安全区（WKWebView 铺满整个窗口）。
    func nativeInfo() -> [String: Any] {
        let win = view.window
        let screen = win?.windowScene?.screen.bounds ?? view.bounds
        let safe = win?.safeAreaInsets ?? view.safeAreaInsets
        var caps: [String: Any] = ["offline": true, "videoOffline": VideoOfflineBridge.capability, "health": HealthBridge.capability, "push": NWEBPushBridge.capability, "player": InlinePlayer.capability]
        caps["places"] = ApplePlaceSearch.capability
        if PhotoModules.enabled {     // 照片模块关闭的品牌 / Debug 参数：caps 里没有，网页看不到入口
            caps["backup"] = BackupBridge.capability
            caps["photos"] = PhotoPicker.capability
            caps["photoAI"] = PhotoAIBridge.capability
            caps["photoActions"] = PhotoViewerActions.capability
            caps["momentMedia"] = ["version": 1]
            caps["localPhotos"] = ["version": 1]
            caps["phoneSync"] = PhoneSyncEngine.capability
        }
        if NativeChrome.enabled { caps["chrome"] = chrome.capability() }
        return [
            "platform": "ios",
            "shell": ShellConfig.shellVersion,
            "channel": ShellConfig.channel.rawValue,
            "offline": showingOffline,
            "online": networkOK,
            // 外壳提供的能力：offline = 套图由原生下载和保存（网页 b48 据此把计划交过来，不再自己存）
            // photos = 原生相册多选（I6）：网页的「从照片与视频里选」改调 photos.pick
            "caps": caps,
            "idiom": UIDevice.current.userInterfaceIdiom == .pad ? "pad" : (UIDevice.current.userInterfaceIdiom == .phone ? "phone" : "other"),
            "screen": ["w": screen.width, "h": screen.height],
            "window": ["w": win?.bounds.width ?? 0, "h": win?.bounds.height ?? 0],
            "view": ["w": webView.bounds.width, "h": webView.bounds.height],
            "safe": ["top": safe.top, "right": safe.right, "bottom": safe.bottom, "left": safe.left],
            "scale": win?.windowScene?.screen.scale ?? 0,
            // Duo 的系统列：哪一侧、多宽；没有就是 null。
            "column": systemColumn.map { ["side": $0.side, "width": $0.width] as [String: Any] } ?? NSNull(),
            // iPadOS 26 窗口模式左上角的窗口控制按钮（WN1）：页头左侧要让开的区域；全屏 / iPhone 上 w = h = 0。
            "winctl": windowControls.dict,
        ]
    }

    // MARK: iPadOS 26 窗口控制按钮（WN1）

    /// 按官方做法（WWDC25「Make your UIKit app more flexible」、UIView.LayoutRegion）量左上角窗口控制按钮占的地方：
    /// 带 corner adaptation 的安全区比普通安全区多出来的那一截就是控制按钮——
    /// `.horizontal`：左缘被推到按钮右侧（页头这类顶部横条用这个，w = 内容可以开始的 x）；
    /// `.vertical`：上缘被推到按钮下方（h = 按钮下缘的 y）。
    /// 窗口里没有控制按钮（全屏、iPhone、外接屏）时两者与普通安全区相同，得 0。
    /// 同时在窗口和本视图上量、取大的：网页铺满本视图，本视图又铺满窗口，两者坐标一致；
    /// 外层 SwiftUI 用了 ignoresSafeArea，以防哪一层的安全区被吃掉。
    typealias WindowControls = WebGeometry.WindowControls
    var windowControls: WindowControls { WebGeometry.windowControls(in: view) }

    private func nativeScript(_ json: String) -> String {
        """
        (function(){var v=\(json);var first=!window.NWEB_NATIVE;window.NWEB_NATIVE=v;\
        if(!first){try{window.dispatchEvent(new CustomEvent('nwebnativechange',{detail:v}))}catch(e){}}})();
        """
    }

    private func refreshUserScript() {
        let json = Self.json(nativeInfo())
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        var src = nativeScript(json) + NativeBridge.helperScript + "\n;"
        if ShellConfig.diagEnabled {
            // 走查用：记下每次触点落在哪、落到了什么元素上（验证系统列能不能点）。
            src += "window.__nwebTaps=window.__nwebTaps||[];addEventListener('pointerdown',function(e){var t=e.target;window.__nwebTaps.push({x:Math.round(e.clientX),y:Math.round(e.clientY),el:(t.tagName||'')+(t.id?'#'+t.id:'')+(t.className&&t.className.baseVal===undefined?'.'+String(t.className).split(' ').join('.'):'')})},true);"
        }
        // 画中画诊断：记下网页每次向系统要画中画的调用和结果（只记类型和错误名，最多 20 条），供「写出诊断数据」读取。
        src += Self.pipRecorderJS
        // 视频交给原生播放器（AVPlayerViewController：系统画中画、回主屏幕自动小窗、锁屏控制）。
        // 网页侧开关是 localStorage「nweb-natvideo」；这里按外壳设置写入。`-NWEBNatVideo 1|0` 优先，其次 UserDefaults「NWEBNativeVideo」。
        if let on = ShellConfig.nativeVideo {
            src += "try{localStorage.setItem('nweb-natvideo','\(on ? "1" : "0")')}catch(e){};"
        }
        ucc.addUserScript(WKUserScript(source: src, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: PhotoNativeWebScript.source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: BackupSettingsPage.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: BackupSettingsPage.failureScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: BackupSettingsPage.freeUpScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: UploadReminderSettingsPage.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: VideoPublishBridge.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        // 原生页面（T-432）：有页开着才注入地址监听（只报告路径，不改网页行为）；全关时不注入，网页与以前完全一样。
        if NativePages.shared.anyOn {
            ucc.addUserScript(WKUserScript(source: NativeRoute.watchScript(), injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
    }

    // MARK: 原生页面（T-432）

    /// 网页报来的路径（native.route）：开着的页认领了这个地址 → 盖上原生页。
    func nativeRouteChanged(path: String) {
        guard NativePages.shared.anyOn else { return }
        Task { @MainActor [weak self] in
            if NWEBNative.brand.config == nil { await NWEBNative.brand.refresh() }   // 服务路径名来自实例设置
            guard let (page, _) = NativePageRegistry.match(path: path, slugs: NWEBNative.brand.slugs) else { return }
            self?.presentNative(page, route: path)
        }
    }

    /// 全屏盖上一页原生页；关掉露出原来的网页。已有别的弹出层（调试菜单、系统播放器等）时不盖。
    func presentNative(_ page: NativePageID, route: String? = nil) {
        if let host = presentedViewController as? NativePageHostController<NativePageScreen>, host.pageID == page { return }
        guard presentedViewController == nil else { return }
        var actions = NativeShellActions()
        // 由网页叠层地址（…/~p/<id>）认领来的页：网页那边的叠层还开着，关原生页时网页也退回一步，露出的是叠层下面那一页
        let overlay = route?.contains("/~") == true
        actions.close = { [weak self] in
            self?.dismiss(animated: true) { if overlay { self?.webView.evaluateJavaScript("history.back()", completionHandler: nil) } }
        }
        actions.openWeb = { [weak self] path in
            self?.dismiss(animated: true) {
                guard let self, let u = URL(string: path, relativeTo: ShellConfig.serverOrigin)?.absoluteURL, ShellConfig.isAllowed(u) else { return }
                self.webView.load(URLRequest(url: u))
            }
        }
        actions.playVideo = { [weak self] payload in
            // 交给现有的系统全屏播放器（NativePlayer），从原生页上弹出；Cookie、离线文件、进度上报与网页 video.play 同一条路
            guard let self, let top = self.presentedViewController else { return }
            _ = try? self.bridge.player.play(payload: payload, baseURL: self.webView.url ?? ShellConfig.serverOrigin, from: top)
        }
        if page.rawValue == "videoDetail" {
            // 网页自己的播放页这时已经在底下起播了：先停掉，免得两边同时出声（关掉原生页后网页停在暂停的播放页）
            bridge.player.stop(reason: "replaced")
            webView.evaluateJavaScript("document.querySelectorAll('video').forEach(function(v){try{v.pause()}catch(e){}})", completionHandler: nil)
        }
        let screen = NativePageScreen(initial: page) { [weak self] id, params in
            NativePageContext(id: id, params: params, api: NWEBNative.api, session: NWEBNative.session,
                              close: actions.close, openWeb: actions.openWeb,
                              openPage: { [weak self] next, _, fallback in
                                  self?.dismiss(animated: true) {
                                      if NativePages.shared.isOn(next) { self?.presentNative(next) } else if let fallback { actions.openWeb(fallback) }
                                  }
                              },
                              routePath: route, playVideo: actions.playVideo)
        }
        present(NativePageHostController(page: page, rootView: screen, routePath: route), animated: true)
    }

    /// 调试菜单 ›「原生页面」：逐页开关＋立即打开。
    func showNativePageSettings() {
        guard presentedViewController == nil else { return }
        let vc = UIHostingController(rootView: NativePageSettingsView(
            open: { [weak self] page in self?.dismiss(animated: true) { self?.presentNative(page) } },
            done: { [weak self] in
                self?.refreshUserScript()                      // 开关变了：下次加载按新开关注入／不注入地址监听
                self?.dismiss(animated: true)
            }))
        present(vc, animated: true)
    }

    /// 旋转 / 折叠 / 安全区 / 网络变化时：更新下次加载用的注入脚本，并通知当前页面。
    func pushNativeInfo() {
        guard isViewLoaded, webView != nil, view.window != nil else { return }
        let json = Self.json(nativeInfo())
        guard json != lastNativeJSON else { return }
        lastNativeJSON = json
        refreshUserScript()
        webView.evaluateJavaScript(nativeScript(json), completionHandler: nil)
        // WN1：窗口控制按钮的区域变了（进出窗口模式、改窗口大小）→ 另发一条 nwebnative 事件（NWEB_NATIVE.winctl 已同步更新）
        let wc = windowControls
        if wc != lastWindowControls {
            lastWindowControls = wc
            emit("window.controls", wc.dict)
        }
    }

    static func json(_ object: Any) -> String { ShellJSON.encode(object) }

    /// 给页面发事件：`window.addEventListener('nwebnative', e => e.detail.type / e.detail.payload)`
    // Use the current page's signed-in session, like cfPushReg. Never use a cached login cookie here.
    func syncUploadReminderSettings() {
        guard let webView, let url = webView.url, let token = NWEBPushCenter.shared.tokenHex,
              ShellConfig.isAppOrigin(scheme: url.scheme ?? "", host: url.host ?? "", port: url.port) else { return }
        let settings = UploadReminderRules.settings(.standard)
        var body = NWEBPushCenter.shared.tokenPayload(token)
        body["uploadReminder"] = ["enabled": settings.upload, "startMinute": settings.startMinute,
                                  "endMinute": settings.endMinute, "timeZone": TimeZone.current.identifier] as [String: Any]
        body["soraEnabled"] = settings.sora
        let script = """
        if (location.origin !== origin || !window.API?.live || typeof meU !== 'function' || !meU()) return;
        const uid = meU().id, key = JSON.stringify([uid, body]);
        const send = async () => {
            if (!meU() || meU().id !== uid || window.__nwebReminderSaved === key) return;
            const res = await fetch('/api/push/apns/subscribe', {method:'POST', credentials:'same-origin',
                redirect:'error', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
            if (res.ok) window.__nwebReminderSaved = key;
        };
        window.__nwebReminderSync = (window.__nwebReminderSync || Promise.resolve()).catch(() => {}).then(send);
        return await window.__nwebReminderSync;
        """
        webView.callAsyncJavaScript(script, arguments: ["body": body, "origin": OfflineStore.originString(url)],
                                    in: nil, in: .page, completionHandler: nil)
    }

    func emit(_ type: String, _ payload: [String: Any]) {
        let json = Self.json(["type": type, "payload": payload])
        webView.evaluateJavaScript("try{window.dispatchEvent(new CustomEvent('nwebnative',{detail:\(json)}))}catch(e){}", completionHandler: nil)
    }

    // MARK: 调试菜单

    @objc private func debugPress(_ g: UILongPressGestureRecognizer) {
        if g.state == .began { showDebugMenu() }
    }

    func showDebugMenu() {
        guard presentedViewController == nil else { return }
        let cur = ShellConfig.channel
        let info = nativeInfo()
        let msg = "外壳 \(ShellConfig.shellVersion) · 当前通道 \(cur.title)\(showingOffline ? "（离线）" : "")\nscreen \(Self.json(info["screen"] ?? [:]))\nsafe \(Self.json(info["safe"] ?? [:]))"
        let a = UIAlertController(title: "NWEB 调试", message: msg, preferredStyle: .alert)
        for c in Channel.available {
            a.addAction(UIAlertAction(title: (c == cur ? "✓ " : "") + c.title, style: .default) { [weak self] _ in
                ShellConfig.saveChannel(c)
                self?.loadServer(channel: c)
                self?.pushNativeInfo()
            })
        }
        a.addAction(UIAlertAction(title: "重新加载", style: .default) { [weak self] _ in self?.webView.reload() })
        a.addAction(UIAlertAction(title: "用内置界面打开（离线）", style: .default) { [weak self] _ in self?.loadOffline(reason: "menu") })
        if NativeChrome.enabled {
            a.addAction(UIAlertAction(title: "原生控件演示页", style: .default) { [weak self] _ in self?.loadChromeDemo() })
        }
        a.addAction(UIAlertAction(title: "原生页面（逐页开关）：" + (NativePages.shared.anyOn ? "有页开着" : "全是网页版"), style: .default) { [weak self] _ in
            DispatchQueue.main.async { self?.showNativePageSettings() }
        })
        a.addAction(UIAlertAction(title: "写出诊断数据", style: .default) { [weak self] _ in self?.dumpDiag(reason: "menu") })
        a.addAction(UIAlertAction(title: "套图离线：现在同步一次", style: .default) { [weak self] _ in
            // 和系统后台唤起时跑的是同一段代码（不经过网页，直接问服务器要书架）
            OfflineStore.shared.refresh(kind: "manual", wait: false) { ok in
                self?.dumpDiag(reason: "offline-refresh") { _ in
                    OfflineStore.shared.diag { d in
                        let st = d["st"] as? String ?? "?", n = d["okCount"] as? Int ?? 0, m = d["want"] as? Int ?? 0
                        let res = (d["background"] as? [String: Any])?["lastRefreshResult"] as? String ?? ""
                        let b = UIAlertController(title: ok ? "已同步" : "同步没成功", message: "结果 \(res)\n状态 \(st) · 已存 \(n)/\(m) 套", preferredStyle: .alert)
                        b.addAction(UIAlertAction(title: "好", style: .cancel))
                        self?.present(b, animated: true)
                    }
                }
            }
        })
        a.addAction(UIAlertAction(title: "视频离线：智能缓存取一次片单", style: .default) { [weak self] _ in
            VideoStore.shared.smartRefreshNow { res in
                VideoStore.shared.status { st in
                    let sm = st["smart"] as? [String: Any] ?? [:]
                    let b = UIAlertController(title: "视频离线", message: "结果 \(res)\n状态 \(st["st"] ?? "?") · 智能 \(sm["done"] ?? 0)/\(sm["items"] ?? 0) 个", preferredStyle: .alert)
                    b.addAction(UIAlertAction(title: "好", style: .cancel))
                    self?.present(b, animated: true)
                    self?.dumpDiag(reason: "video-offline")
                }
            }
        })
        a.addAction(UIAlertAction(title: "相册同步：现在跑一轮", style: .default) { [weak self] _ in
            BackupEngine.shared.runOnce(budget: nil, kind: "debug-menu") { r in
                DispatchQueue.main.async { self?.dumpDiag(reason: "backup-run") }
                BackupEngine.shared.log("debug menu run: \(OfflineStore.jsonString(r))")
            }
        })
        a.addAction(UIAlertAction(title: "照片智能：现在分析一轮", style: .default) { [weak self] _ in   // I7：默认不自动分析，真机验证时从这里手动开始
            PhotoAIEngine.shared.requestPermission { _ in
                PhotoAIEngine.shared.kick(reason: "debug-menu") { r in
                    PhotoAIEngine.shared.log("debug menu run: \(OfflineStore.jsonString(r))")
                    DispatchQueue.main.async { self?.dumpDiag(reason: "photoai-run") }
                }
            }
        })
        a.addAction(UIAlertAction(title: "推送：状态", style: .default) { [weak self] _ in   // PNA：权限、令牌（只显示前后 4 位）、环境、最近错误
            Task { @MainActor in
                let d = await NWEBPushCenter.shared.debugInfo()
                let st = d["status"] as? [String: Any] ?? [:]
                let msg = ["权限 \(d["authorization"] ?? "?") · 状态 \(st["state"] ?? "?")",
                           "令牌 \(d["token"] ?? "")",
                           "环境 \(d["env"] ?? "?")",
                           "最近错误 \(d["lastError"] ?? "")",
                           "最近收到 \(d["lastReceived"] ?? "")",
                           "最近点开 \(d["lastOpened"] ?? "")"].joined(separator: "\n")
                NSLog("[NWEB push] debug menu status: %@", msg.replacingOccurrences(of: "\n", with: " | "))
                let b = UIAlertController(title: "推送：状态", message: msg, preferredStyle: .alert)
                b.addAction(UIAlertAction(title: "好", style: .cancel))
                self?.present(b, animated: true)
            }
        })
        // 页面内播放器（T-037 第一步原型）：开 / 关；改完重新加载页面，让网页看到新的能力
        let inlineOn = ShellConfig.inlinePlayer
        a.addAction(UIAlertAction(title: "页面内播放器（试验）：" + (inlineOn ? "现在开着，点此关掉" : "现在关着，点此打开"), style: .default) { [weak self] _ in
            UserDefaults.standard.set(!inlineOn, forKey: ShellConfig.inlinePlayerKey)
            self?.bridge.inline.stop(reason: "closed")
            self?.pushNativeInfo()
            self?.webView.reload()
        })
        // 试验开关：外接显示器全屏出画面；画面逐帧渲染（字幕可画进帧里）。都只影响页面内播放器，下次开播生效
        let extOn = ShellConfig.externalDisplay
        a.addAction(UIAlertAction(title: "外接显示器出画面（试验）：" + (extOn ? "开着，点此关" : "关着，点此开"), style: .default) { _ in
            UserDefaults.standard.set(!extOn, forKey: ShellConfig.externalDisplayKey)
        })
        let sampleOn = ShellConfig.playerRenderer == "sample"
        a.addAction(UIAlertAction(title: "画面逐帧渲染（试验）：" + (sampleOn ? "开着，点此关" : "关着，点此开"), style: .default) { _ in
            UserDefaults.standard.set(sampleOn ? "layer" : "sample", forKey: "NWEBPlayerRenderer")
        })
        a.addAction(UIAlertAction(title: "关闭", style: .cancel))
        present(a, animated: true)
    }

    // MARK: 诊断（量数据用）

    private static let bgPipJS = """
    (function(){var L=window.__nwebPip||(window.__nwebPip=[]);var v=[].filter.call(document.querySelectorAll('video'),function(x){return !x.paused&&!x.ended})[0];
    L.push({bg:true,at:Date.now(),playing:!!v});if(!v||v.webkitPresentationMode==='picture-in-picture')return;
    try{if(v.requestPictureInPicture)v.requestPictureInPicture().catch(function(e){L.push({bg:'request',err:String(e&&e.name)+': '+String(e&&e.message)})})}catch(e){L.push({bg:'request',sync:String(e)})}
    try{v.webkitSetPresentationMode('picture-in-picture');setTimeout(function(){L.push({bg:'webkit',now:v.webkitPresentationMode})},600)}catch(e){L.push({bg:'webkit',sync:String(e)})}})();
    """

    private static let pipRecorderJS = """
    (function(){var L=window.__nwebPip=[];function rec(o){o.at=Date.now();L.push(o);if(L.length>20)L.shift()}
    var P=HTMLVideoElement.prototype,rq=P.requestPictureInPicture,sp=P.webkitSetPresentationMode;
    if(rq)P.requestPictureInPicture=function(){var r;try{r=rq.apply(this,arguments)}catch(e){rec({api:'request',sync:String(e&&e.name)});throw e}
      if(r&&r.then)r.then(function(){rec({api:'request',ok:true})},function(e){rec({api:'request',err:String(e&&e.name)+': '+String(e&&e.message)})});return r};
    if(sp)P.webkitSetPresentationMode=function(m){var v=this;try{sp.apply(v,arguments)}catch(e){rec({api:'webkit',mode:m,sync:String(e&&e.name)});throw e}
      setTimeout(function(){rec({api:'webkit',mode:m,now:v.webkitPresentationMode})},800)};
    document.addEventListener('enterpictureinpicture',function(){rec({ev:'enter'})},true);
    document.addEventListener('leavepictureinpicture',function(){rec({ev:'leave'})},true);
    document.addEventListener('webkitpresentationmodechanged',function(e){rec({ev:'mode',mode:e.target&&e.target.webkitPresentationMode})},true);
    })();
    """

    private static let diagJS = """
    (function(){try{
    var p=document.createElement('div');
    p.style.cssText='position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.documentElement.appendChild(p);var c=getComputedStyle(p);
    var env={top:c.paddingTop,right:c.paddingRight,bottom:c.paddingBottom,left:c.paddingLeft};p.remove();
    var r=getComputedStyle(document.documentElement),se=document.scrollingElement||document.documentElement,vv=window.visualViewport;
    var vids=[].map.call(document.querySelectorAll('video'),function(v){var w=null;try{w=typeof v.webkitSupportsPresentationMode==='function'?v.webkitSupportsPresentationMode('picture-in-picture'):null}catch(e){w='err'}return {paused:v.paused,t:Math.round(v.currentTime*10)/10,muted:v.muted,rs:v.readyState,pipSupported:w,presentationMode:v.webkitPresentationMode||null,disablePiP:!!v.disablePictureInPicture,playsInline:!!v.playsInline,autoPiP:!!v.autoPictureInPicture}});
    return JSON.stringify({href:location.href,title:document.title,inner:{w:innerWidth,h:innerHeight},screen:{w:screen.width,h:screen.height},dpr:devicePixelRatio,
    vv:vv?{w:vv.width,h:vv.height,top:vv.offsetTop}:null,env:env,standalone:!!navigator.standalone,
    displayMode:['standalone','fullscreen','minimal-ui','browser'].filter(function(m){return matchMedia('(display-mode: '+m+')').matches}),
    htmlClass:document.documentElement.className,vars:{use:r.getPropertyValue('--use'),uh:r.getPropertyValue('--uh'),gx:r.getPropertyValue('--gx'),gy:r.getPropertyValue('--gy')},
    scroll:{sw:se.scrollWidth,cw:se.clientWidth,sh:se.scrollHeight,ch:se.clientHeight},
    sw:('serviceWorker' in navigator),swCtl:!!(navigator.serviceWorker&&navigator.serviceWorker.controller),idb:('indexedDB' in window),push:('PushManager' in window),notif:('Notification' in window),
    pip:{enabled:document.pictureInPictureEnabled===true,hasRequest:typeof HTMLVideoElement.prototype.requestPictureInPicture==='function',element:!!document.pictureInPictureElement,log:window.__nwebPip||[]},bridge:!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.nweb),taps:window.__nwebTaps||[],native:window.NWEB_NATIVE||null,videos:vids,ua:navigator.userAgent})
    }catch(e){return JSON.stringify({error:String(e)})}})()
    """

    func dumpDiag(reason: String, completion: (([String: Any]) -> Void)? = nil) {
        OfflineStore.shared.diag { [weak self] offline in
            BackupEngine.shared.diag { backup in                   // 照片备份（N1）：队列、最近几轮、最近的错误
                VideoStore.shared.diag { video in                  // 视频离线（I5）：任务、条目、智能缓存的计划、后台会话
                  PhotoAIEngine.shared.diag { photoAI in           // 照片智能（I7）：进度、耗时、后台任务、最近日志
                    DispatchQueue.main.async {
                      Task { @MainActor in
                        let push = await NWEBPushCenter.shared.debugInfo()   // 原生推送（PNA）：令牌已打码
                        var o = offline; o["_backup"] = backup; o["_video"] = video; o["_photoAI"] = photoAI; o["_push"] = push
                        self?.dumpDiag(reason: reason, offline: o, completion: completion)
                      }
                    }
                  }
                }
            }
        }
    }

    private func dumpDiag(reason: String, offline: [String: Any], completion: (([String: Any]) -> Void)?) {
        webView.evaluateJavaScript(Self.diagJS) { [weak self] result, error in
            guard let self else { return }
            var out: [String: Any] = [
                "offline": offline,
                "reason": reason,
                "time": ISO8601DateFormatter().string(from: Date()),
                "native": self.nativeInfo(),
                "viewSafe": ["top": self.view.safeAreaInsets.top, "right": self.view.safeAreaInsets.right, "bottom": self.view.safeAreaInsets.bottom, "left": self.view.safeAreaInsets.left],
                "audio": AudioSessionExperiment.shared.snapshot(),
                "appBound": self.webView.configuration.limitsNavigationsToAppBoundDomains,
                "device": UIDevice.current.name,
                "player": self.bridge.inline.snapshot(),
                "chrome": self.chrome.diag(),
            ]
            if var o = out["offline"] as? [String: Any], let b = o.removeValue(forKey: "_backup") { out["offline"] = o; out["backup"] = b }
            if var o = out["offline"] as? [String: Any], let v = o.removeValue(forKey: "_video") { out["offline"] = o; out["videoOffline"] = v }
            if var o = out["offline"] as? [String: Any], let v = o.removeValue(forKey: "_photoAI") { out["offline"] = o; out["photoAI"] = v }
            if var o = out["offline"] as? [String: Any], let v = o.removeValue(forKey: "_push") { out["offline"] = o; out["push"] = v }
            if let s = result as? String, let d = s.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) {
                out["page"] = o
            } else if let error {
                out["pageError"] = error.localizedDescription
            }
            if let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
               let d = try? JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys]) {
                try? d.write(to: dir.appendingPathComponent("nweb-diag.json"))
            }
            completion?(out)
        }
    }
}

// MARK: - 导航

extension WebViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let isMain = action.targetFrame?.isMainFrame ?? true
        if isMain, !ShellConfig.isAllowed(action.request.url) {
            // 三个通道以外的地址：交给系统浏览器，不在外壳里打开。
            if let u = action.request.url, u.scheme == "https" || u.scheme == "http" || u.scheme == "mailto" || u.scheme == "tel" {
                UIApplication.shared.open(u)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        healthPageRevision += 1
        chrome.pageWillNavigate()                                // 原生控件：新页面还没声明，旧的收起
        bridge.inline.pageWillNavigate()                         // 页面内播放器：整页跳转后原来的位置作废，缩成迷你窗接着放
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        IntentInbox.shared.sharePageDidNavigate(on: self)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        IntentInbox.shared.installWebConsumer(on: self)
        if let js = ShellConfig.evalAtLaunch {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { webView.evaluateJavaScript(js, completionHandler: nil) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.dumpDiag(reason: "didFinish") }
        runTestMediaIfAsked()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    private func handleLoadFailure(_ error: Error) {
        let e = error as NSError
        NSLog("[NWEB] load failed %@ %ld %@", e.domain, e.code, e.localizedDescription)
        guard e.domain == NSURLErrorDomain, !showingOffline else { return }
        let offlineCodes: Set<Int> = [
            NSURLErrorNotConnectedToInternet, NSURLErrorTimedOut, NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost,
            NSURLErrorNetworkConnectionLost, NSURLErrorDNSLookupFailed, NSURLErrorInternationalRoamingOff, NSURLErrorDataNotAllowed,
            NSURLErrorSecureConnectionFailed,
        ]
        if offlineCodes.contains(e.code) { loadOffline(reason: "error \(e.code)") }
    }

    /// 调试：`-NWEBTestMedia`（见 ShellConfig）。每次启动只跑一次。
    private func runTestMediaIfAsked() {
        guard let media = ShellConfig.testMedia, !testMediaDone, let host = media.host else { return }
        testMediaDone = true
        let cookie = ShellConfig.testCookie.flatMap { HTTPCookie(properties: [.name: $0.name, .value: $0.value, .domain: host, .path: "/"]) }
        // 通道域名：测试 Cookie 放进 WKWebView 的 Cookie 库，让播放器自己从库里选（验证「库 → 选出」）。
        // 其它主机（本机测试服务器）：库不收，直接交给播放器（验证「选出 → 真的随请求发出」）。
        let viaStore = ShellConfig.allowedHosts.contains(host)
        let play = { [weak self] in
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                guard let self else { return }
                self.bridge.player.playTest(url: media, from: self, direct: viaStore ? [] : (cookie.map { [$0] } ?? []))
            }
        }
        if viaStore, let cookie {
            WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie) { play() }
        } else {
            play()
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}

// MARK: - 网页的弹窗、新窗口、媒体权限

extension WebViewController: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
