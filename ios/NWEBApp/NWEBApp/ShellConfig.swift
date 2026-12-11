import Foundation

/// 通道。每个通道的域名来自品牌配置（brands/<品牌>/brand.xcconfig → Info.plist 的 NWEBHost<通道>），代码里不写任何域名。
/// 域名为空的通道＝这个品牌没有这个通道。外壳只允许主框架导航到本品牌有的通道。
enum Channel: String, CaseIterable {
    case canary, dev, proto, release

    /// 本品牌有的通道（顺序同上）。
    static var available: [Channel] { allCases.filter { $0.host != nil } }

    var isAvailable: Bool { host != nil }

    /// Info.plist `NWEBHostCanary` / `NWEBHostDev` / `NWEBHostProto` / `NWEBHostRelease`（只有域名，不带 https://）。
    var host: String? {
        let key = "NWEBHost" + rawValue.prefix(1).uppercased() + rawValue.dropFirst()
        guard let s = Bundle.main.object(forInfoDictionaryKey: key) as? String, !s.isEmpty, !s.contains("$(") else { return nil }
        return s
    }

    /// 本品牌没有的通道不会被选中（见 ShellConfig.channel）；万一被问到，回落到本品牌的第一个通道。
    var origin: URL {
        if let h = host, let u = URL(string: "https://" + h) { return u }
        if let first = Channel.available.first, first != self { return first.origin }
        return URL(string: "https://invalid.invalid")!
    }

    var title: String {
        switch self {
        case .canary: return "Canary"
        case .dev: return "Dev"
        case .proto: return "Proto"
        case .release: return "Release"
        }
    }
}

/// 配置来源（优先级从高到低）：
/// 1. 启动参数 `-NWEBChannel canary|dev|proto|release`（`xcrun simctl launch <udid> <Bundle ID> -NWEBChannel proto`；本品牌没有的通道忽略）
/// 2. App 内调试菜单保存的选择（UserDefaults `NWEBSavedChannel`）
/// 3. 构建设置 `NWEB_DEFAULT_CHANNEL`（写进 Info.plist 的 `NWEBDefaultChannel`）
enum ShellConfig {
    static let savedChannelKey = "NWEBSavedChannel"

    static var shellVersion: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "0"
        let b = info?["CFBundleVersion"] as? String ?? "0"
        return "\(v) (\(b))"
    }

    static var channel: Channel {
        let d = UserDefaults.standard
        if let s = launchArgument("NWEBChannel"), let c = Channel(rawValue: s), c.isAvailable { return c }
        if let s = d.string(forKey: savedChannelKey), let c = Channel(rawValue: s), c.isAvailable { return c }
        if let s = Bundle.main.infoDictionary?["NWEBDefaultChannel"] as? String, let c = Channel(rawValue: s), c.isAvailable { return c }
        return Channel.available.first ?? .canary
    }

    static func saveChannel(_ c: Channel) {
        UserDefaults.standard.set(c.rawValue, forKey: savedChannelKey)
    }

    /// 启动参数 `-NWEBPath "/?dqdiag=1"`：打开通道下的指定路径（走查、量数据用）。
    static var startURL: URL {
        if let dev = devOrigin {
            let p = launchArgument("NWEBPath") ?? ""
            return URL(string: p, relativeTo: dev)?.absoluteURL ?? dev
        }
        return url(for: channel, path: launchArgument("NWEBPath"))
    }

    /// 只在「模拟器上的 Debug 构建」里有效：`-NWEBDevOrigin http://localhost:9051` 把外壳指到本机的测试后端
    /// （只收 localhost / 127.0.0.1；用来验证套图离线，见 scripts/offline-sim-test.sh）。真机和 Release 构建里恒为 nil。
    static var devOrigin: URL? {
        #if DEBUG && targetEnvironment(simulator)
        guard let s = launchArgument("NWEBDevOrigin"), let u = URL(string: s), u.scheme == "http",
              let h = u.host, h == "localhost" || h == "127.0.0.1", u.port != nil else { return nil }
        return u
        #else
        return nil
        #endif
    }

    /// 当前要连的服务器：本机测试后端（只在模拟器 Debug 构建里可能有）或当前通道。点通知打开的页面只能在它下面（PNA）。
    static var serverOrigin: URL { devOrigin ?? channel.origin }

    /// 这个来源是不是 App 自己的页面（三个通道，或上面的本机测试后端）。桥和离线仓库都按它放行。
    static func isAppOrigin(scheme: String, host: String, port: Int?) -> Bool {
        if scheme == "https", allowedHosts.contains(host), port == nil || port == 443 { return true }
        if let d = devOrigin, scheme == "http", host == d.host, port == d.port { return true }
        return false
    }

    /// `-NWEBOfflineRefresh 1`：启动 6 秒后跑一次「后台刷新」同一段代码（模拟器上系统不会真的派后台任务，用它验证）。
    static var offlineRefreshAtLaunch: Bool { launchArgument("NWEBOfflineRefresh") == "1" }

    static func url(for channel: Channel, path: String?) -> URL {
        guard let path, !path.isEmpty, let u = URL(string: path, relativeTo: channel.origin) else {
            return channel.origin
        }
        return u.absoluteURL
    }

    /// 调试开关：`-NWEBDiag 1` 每 5 秒把量到的数据写到 Documents/nweb-diag.json。
    static var diagEnabled: Bool { launchArgument("NWEBDiag") == "1" }
    /// `-NWEBDebugMenu 1` 启动后直接弹出调试菜单（模拟器里做不了三指长按时用）。
    static var debugMenuAtLaunch: Bool { launchArgument("NWEBDebugMenu") == "1" }
    /// `-NWEBOffline 1` 强制用内置前端启动（验证离线兜底用）。
    static var forceOffline: Bool { launchArgument("NWEBOffline") == "1" }
    /// 视频是否交给原生播放器。nil＝不干预（网页自己的设置为准）。默认值见 BRANDS/STATUS：等 Owner 定。
    static var nativeVideo: Bool? {
        if let s = launchArgument("NWEBNatVideo") { return s == "1" }
        // 默认用系统播放器（切后台自动画中画、锁屏控制、AirPlay）；产品决定 前由本地会话先定，可推翻。
        return (UserDefaults.standard.object(forKey: "NWEBNativeVideo") as? Bool) ?? true
    }
    /// 页面内播放器（T-037 第一步原型，见 Player/InlinePlayer.swift）。`-NWEBInlinePlayer 1|0` 优先，其次调试菜单存的 UserDefaults「NWEBInlinePlayer」。
    /// 默认开（NP1，T-037：Owner 不要强制全屏的系统播放器）。调试菜单里可以关掉，关了视频回到原来的系统全屏播放器。
    static let inlinePlayerKey = "NWEBInlinePlayer"
    static var inlinePlayer: Bool {
        if let s = launchArgument("NWEBInlinePlayer") { return s == "1" }
        return (UserDefaults.standard.object(forKey: inlinePlayerKey) as? Bool) ?? true
    }
    /// 页面内播放器的画面怎么显示：`layer`（默认，AVPlayerLayer）或 `sample`（试验：逐帧送进 AVSampleBufferDisplayLayer，字幕可以画进帧里、
    /// 画中画小窗也能看到）。`-NWEBPlayerRenderer sample|layer` 优先，其次 UserDefaults「NWEBPlayerRenderer」。见 Player/PlayerRenderer.swift。
    static var playerRenderer: String {
        let s = launchArgument("NWEBPlayerRenderer") ?? UserDefaults.standard.string(forKey: "NWEBPlayerRenderer") ?? "layer"
        return s == "sample" ? "sample" : "layer"
    }
    /// T-475 步 5：自带播放器（mpv）怎么出画。`gpu`（T-475 返修1 起不再默认：真机 720p 小片比老路多约 120 MB、后台 6%）= 硬解直出显卡（vo=gpu-next + Metal 层，不拷回内存、不用处理器缩放换格式；
    /// HDR 由显卡端色调映射，不再发灰；代价：这条路没有画中画——画中画要 AVSampleBufferDisplayLayer 的逐帧画面）。
    /// `sw`（现默认）= 老路（软件出画，逐帧进 AVSampleBufferDisplayLayer，有画中画）。`-NWEBMpvVO gpu|sw` 优先，其次 UserDefaults「NWEBMpvVO」。
    /// T-475 返修1：`-NWEBMpvBgSound 1` = 自带播放器进后台（没画中画／外接屏）继续出声（步 1 的 vid=no）；默认 = 照改前，进后台就暂停。
    static var mpvBackgroundSound: Bool { launchArgument("NWEBMpvBgSound") == "1" }
    static var mpvGPU: Bool {
        (launchArgument("NWEBMpvVO") ?? UserDefaults.standard.string(forKey: "NWEBMpvVO") ?? "sw") == "gpu"
    }
    /// 有线外接显示器上全屏出画面（默认开：只在正在播放时占用外接屏，不播时系统照旧镜像；见 Player/ExternalDisplay.swift）。
    /// `-NWEBExternalDisplay 1|0` 优先，其次调试菜单存的 UserDefaults。
    static let externalDisplayKey = "NWEBExternalDisplay"
    static var externalDisplay: Bool {
        if let s = launchArgument("NWEBExternalDisplay") { return s == "1" }
        return (UserDefaults.standard.object(forKey: externalDisplayKey) as? Bool) ?? true
    }
    /// 页面加载完成 4 秒后执行 App 数据容器里 `Documents/nweb-eval.js` 的脚本（自动化验证桥用），读完即删。
    /// 脚本可能含测试登录信息，所以不走启动参数（参数会进进程列表和日志）；由测试脚本以 0600 写进容器。
    static var evalAtLaunch: String? {
        guard let d = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return nil }
        let f = d.appendingPathComponent("nweb-eval.js")
        defer { try? FileManager.default.removeItem(at: f) }
        return try? String(contentsOf: f, encoding: .utf8)
    }

    /// 调试用：`-NWEBRail 0|1` 强制关 / 开前端的竖栏布局（给网址加 `dqrail`）。不传 = 不干预。
    static var forceRail: String? {
        let v = launchArgument("NWEBRail")
        return (v == "0" || v == "1") ? v : nil
    }

    static func adding(query name: String, value: String, to url: URL) -> URL {
        guard var c = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return url }
        var items = (c.queryItems ?? []).filter { $0.name != name }
        items.append(URLQueryItem(name: name, value: value))
        c.queryItems = items
        return c.url ?? url
    }

    /// 调试用：`-NWEBTestMedia <地址>` 页面加载后直接用原生播放器播这个地址（可以是 http://127.0.0.1:端口/…）；
    /// `-NWEBTestCookie "名=值"` 先往 WKWebView 的 Cookie 库里给那个主机放一个测试 Cookie。只用于验证 Cookie 是否随播放请求带上。
    static var testMedia: URL? { launchArgument("NWEBTestMedia").flatMap { URL(string: $0) } }
    static var testCookie: (name: String, value: String)? {
        guard let s = launchArgument("NWEBTestCookie"), let i = s.firstIndex(of: "=") else { return nil }
        return (String(s[..<i]), String(s[s.index(after: i)...]))
    }

    static var allowedHosts: Set<String> {
        Set(Channel.available.compactMap { $0.host })
    }

    static func isAllowed(_ url: URL?) -> Bool {
        guard let url else { return false }
        if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return true }
        if url.scheme == OfflineBundle.scheme { return true }
        guard let scheme = url.scheme, let h = url.host else { return false }
        return isAppOrigin(scheme: scheme, host: h, port: url.port)
    }

    /// 只从进程启动参数读（不经 UserDefaults 的参数域，避免和保存的值混淆）。
    static func launchArgument(_ name: String) -> String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-" + name), i + 1 < args.count else { return nil }
        return args[i + 1]
    }
}

/// 照片相关模块（手机备份、PhoneSync、照片智能、本机照片时间线、相册选择/保存）是否启用。
/// 品牌配置 `NWEB_PHOTO_MODULES = 0`（Info.plist `NWEBPhotoModules`）整体关闭；Debug 构建另可用启动参数
/// `-NWEBDisableBackup YES` 关闭（Release 不认）。关闭时启动不调用这些模块、桥消息回 unsupported、caps 里没有它们，全程不请求照片权限。
enum PhotoModules {
    static let enabled: Bool = {
        if Bundle.main.object(forInfoDictionaryKey: "NWEBPhotoModules") as? String == "0" { return false }
        #if DEBUG
        if ShellConfig.launchArgument("NWEBDisableBackup") == "YES" { return false }
        #endif
        return true
    }()

    /// 这些桥消息属于照片模块。
    static func owns(_ type: String) -> Bool {
        ["backup.", "photoai.", "phoneSync.", "localPhotos.", "moment.media", "photos."].contains { type.hasPrefix($0) }
    }
}
