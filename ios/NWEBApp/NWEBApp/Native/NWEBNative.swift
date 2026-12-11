import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI
import WebKit

/// NWEB 接共用原生包（素材库 DigitaqNativeKit）的产品侧胶水：只放 NWEB 自己的东西——服务器来源、取会话的办法、
/// 页清单与地址。接口层 PageAPI、登录态 PageAccount／PageAuth、品牌设置 PageBrand、页面开关 NativePages、页面框与档位都在共用包里。
enum NWEBNative {
    /// 原生页调后端：和网页同一份接口、同一个登录（Cookie 只取自网页视图的 Cookie 库，不另存）。
    static let api = PageAPI(base: ShellConfig.serverOrigin, cookie: { await sessionID() }, cookieHeader: { await cookieHeader() })
    @MainActor static let account = PageAccount(api: api)
    @MainActor static let brand = PageBrand(api: api)
    @MainActor static let auth = PageAuth(api: api, sessionCookieName: NWEBAPI.sessionCookieName)
    @MainActor static let session = PageSession(base: ShellConfig.serverOrigin)

    static func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw PageAPIError.decode }
    }

    /// 会话 id（nweb_sid 的值）：给自带请求层的共用包（DigitaqChatKit 的 ChatAPI）用，取法与 api 的请求一致。
    @MainActor
    static func sessionID() async -> String? {
        guard let h = await cookieHeader() else { return nil }
        let key = NWEBAPI.sessionCookieName + "="
        return h.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }.first { $0.hasPrefix(key) }.map { String($0.dropFirst(key.count)) }
    }

    /// 整条 Cookie 头：模拟器 Debug 连本机回环后端时 Cookie 库不列回环地址，认 `-NWEBWebCookie 名=值`（外壳已有的同一个参数）或登录时留在内存的那份。
    @MainActor
    static func cookieHeader() async -> String? {
        let url = ShellConfig.serverOrigin
        #if DEBUG && targetEnvironment(simulator)
        if ShellConfig.devOrigin != nil, let s = ShellConfig.launchArgument("NWEBWebCookie"), s.contains("=") { return s }
        #endif
        let all = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        let picked = NativePlayer.cookies(all, matching: url)
        guard picked.contains(where: { $0.name == NWEBAPI.sessionCookieName && !$0.value.isEmpty }) else { return PageAuth.memoryCookie }
        return picked.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }
}

extension PageAPI {
    /// 查询串用字典的原始请求（产品里沿用的写法）；落到共用包的 data。
    func data(_ method: String, _ path: String, query: [String: String], body: Data? = nil, contentType: String? = nil) async throws -> Data {
        try await data(method, path, query: query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }, body: body, contentType: contentType ?? (body == nil ? nil : "application/json"))
    }
}

extension PageAPIError {
    /// 后端 error 字段（没有错误体时为 nil）。
    var apiCode: String? { code.hasPrefix("http_") || code == "network" || code == "decode" ? nil : code }
}

// MARK: 页清单（NWEB 的 11 页；用词、地址写法与共用包的 NativePages 登记表对接）

extension NativePageID {
    static let feedList = NativePageID("feedList", title: "动态列表组")
    static let postDetail = NativePageID("postDetail", title: "动态详情与发动态")
    static let photoGrid = NativePageID("photoGrid", title: "照片网格组")
    static let viewer = NativePageID("viewer", title: "看图与照片编辑")
    static let mapSearch = NativePageID("mapSearch", title: "地图与搜索")
    static let library = NativePageID("library", title: "资料库与相册同步")
    static let videoHome = NativePageID("videoHome", title: "视频首页与片库")
    static let videoDetail = NativePageID("videoDetail", title: "视频详情与播放页")
    static let chat = NativePageID("chat", title: "聊天")
    static let settings = NativePageID("settings", title: "登录、设置与通知抽屉")
    static let family = NativePageID("family", title: "家人页")
}

/// 每页一个开关：UserDefaults `nweb.native.<页>`，缺省关（网页版）。Debug 另认启动参数 `-NWEBNative photoGrid,chat`（或 all）、
/// `-NWEBNativeOpen photoGrid`。不要把缺省改成「原生」——要等 PM 看过并排图再开。
@MainActor
enum NWEBNativePages {
    private static var done = false

    static func configure() {
        guard !done else { return }
        done = true
        NativePages.configure(ids: [.feedList, .postDetail, .photoGrid, .viewer, .mapSearch, .library, .videoHome, .videoDetail, .chat, .settings, .family],
                              keyPrefix: "nweb.native.", launchArgument: "NWEBNative", openArgument: "NWEBNativeOpen")
        #if DEBUG
        NativePages.shared.applyLaunchOverride()
        #endif
        // 网页地址 → 原生页：路径段，{photos} {videos} {posts} {chat} 换成实例的服务路径名（/api/config services.<id>.slug），* 一段任意值，结尾 ** 其余所有段。
        reg(.settings, ["settings", "settings/**"]) { SettingsView() }                    // 登录页是网页里的浮层，没有自己的地址
        reg(.photoGrid, ["{photos}"]) { PhotoGridView() }
        reg(.viewer, ["{photos}/**/~p/*"]) { ViewerRootView() }                            // 动态的 ~p 是动态 id，在 {posts} 下，不在这里
        reg(.videoHome, ["{videos}", "{videos}/lib/*"]) { VideoHomeView() }
        reg(.videoDetail, ["{videos}/~watch/*", "{videos}/*/~watch/*", "{videos}/*/*/~watch/*"]) { VideoDetailView() }
        reg(.postDetail, ["{posts}/*/~p/*"]) { PostDetailView() }
        reg(.feedList, ["{posts}", "{posts}/clock", "{posts}/heart", "{posts}/archive"]) { FeedListView() }
        reg(.chat, ["{chat}/**"]) { NativeChatView() }
        reg(.mapSearch, []) { MapSearchView() }
        reg(.library, []) { LibraryView() }
        reg(.family, []) { FamilyView() }
    }

    private static func reg<V: View>(_ id: NativePageID, _ patterns: [String], @ViewBuilder _ view: @escaping () -> V) {
        NativePageRegistry.register(id, patterns: patterns) { ctx in NWEBPageRoot(ctx: ctx) { view() } }
    }
}

// MARK: 页面里读的环境（页面代码沿用：外壳动作、网页地址路径）

/// 页面要外壳做的事：关掉原生页回网页、在网页里打开某个地址、交给现有原生播放器播。取自共用包的 NativePageContext。
struct NativeShellActions {
    var close: () -> Void = {}
    var openWeb: (_ path: String) -> Void = { _ in }
    var playVideo: (_ payload: [String: Any]) -> Void = { _ in }
}

private struct NativeShellKey: EnvironmentKey { static let defaultValue = NativeShellActions() }
private struct NativePathKey: EnvironmentKey { static let defaultValue: String? = nil }
extension EnvironmentValues {
    var nativeShell: NativeShellActions { get { self[NativeShellKey.self] } set { self[NativeShellKey.self] = newValue } }
    /// 网页打开这页时的地址路径（调试菜单直接打开时为 nil）；页面从里面取条目编号之类。
    var nativeRoutePath: String? { get { self[NativePathKey.self] } set { self[NativePathKey.self] = newValue } }
    var nativeRoute: String? { get { self[NativePathKey.self] } set { self[NativePathKey.self] = newValue } }
    var nativePath: String? { get { self[NativePathKey.self] } set { self[NativePathKey.self] = newValue } }
}

/// 页面根：量档位（共用包 readsPageTier）、主题色取实例设置、进来时刷新品牌设置与登录态，并把外壳动作交给页面。
struct NWEBPageRoot<Content: View>: View {
    let ctx: NativePageContext
    @ViewBuilder var content: () -> Content
    @State private var brand = NWEBNative.brand
    @State private var account = NWEBNative.account

    var body: some View {
        content()
            .environment(\.nativeShell, NativeShellActions(close: ctx.close, openWeb: ctx.openWeb, playVideo: ctx.playVideo))
            .environment(\.nativeRoute, ctx.routePath)
            .environment(brand)
            .environment(account)
            .tint(brand.themeColor)
            .readsPageTier()
            .task {
                await brand.refresh()
                await account.refresh()
                brand.lang = account.user?.lang
            }
    }
}

/// 一页的页面框：窄档 ＝ 共用包 PageStack；中宽档以上且给了侧栏 ＝ NavigationSplitView（侧栏＋详情，PageSplit 要页面自己持有选中项，这三页还没改）。
struct NativePageFrame<Sidebar: View, Content: View>: View {
    let title: String
    let sidebar: Sidebar?
    @ViewBuilder var content: () -> Content
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell

    init(_ title: String, @ViewBuilder content: @escaping () -> Content) where Sidebar == EmptyView {
        self.title = title; self.sidebar = nil; self.content = content
    }
    init(_ title: String, @ViewBuilder sidebar: () -> Sidebar, @ViewBuilder content: @escaping () -> Content) {
        self.title = title; self.sidebar = sidebar(); self.content = content
    }

    var body: some View {
        if let sidebar, tier.width != .narrow {
            NavigationSplitView {
                sidebar.navigationTitle(title).toolbar { closeItem }
            } detail: {
                NavigationStack { content() }
            }
        } else {
            PageStack(title: title) { content() }
        }
    }

    @ToolbarContentBuilder private var closeItem: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button { shell.close() } label: { Image(systemName: "xmark") }
                .accessibilityLabel(Text("Close"))
        }
    }
}
