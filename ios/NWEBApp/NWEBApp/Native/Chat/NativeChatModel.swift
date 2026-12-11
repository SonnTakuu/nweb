import DigitaqChatKit
import Foundation
import Observation

// NWEB 聊天原生版的数据层（T-432）。会话列表走 NativeAPI（和网页同一个 /api/chat/conversations，两块：agents＝通知＋助手、people＝单聊＋群聊）；
// 线程（消息、输入条、附件、实时事件）全部用 DigitaqChatKit（ChatAPI／ChatEvents／ThreadModel），不另写。

/// 列表里的一行（GET /api/chat/conversations 的会话视图里列表用得到的几项）。
struct NativeChatConv: Decodable, Identifiable, Equatable {
    struct Peer: Decodable, Equatable { let id: Int?; let displayName: String?; let username: String?; let avatarUrl: String? }
    struct Last: Decodable, Equatable {
        let snippet: String?; let kind: String?; let recalled: Bool?; let senderName: String?; let createdAt: String?
        let preview: Preview?
        struct Preview: Decodable, Equatable { let kind: String?; let name: String? }
    }
    struct Icon: Decodable, Equatable { let name: String? }
    struct Can: Decodable, Equatable { let send: Bool? }
    let convID: String?              // 虚拟单聊行（还没有会话记录）为 null，用 peerUserId 引用
    let type: String                 // dm / group / assistant / notify
    let title: String?
    let icon: Icon?
    let peer: Peer?
    let peerUserId: Int?
    let virtual: Bool?
    let memberCount: Int?
    let lastMessage: Last?
    let unread: Bool?
    let unreadCount: Int?
    let more: Bool?
    let muted: Bool?
    let activityAt: String?
    let lastSeq: Int?
    let can: Can?

    enum CodingKeys: String, CodingKey {
        case convID = "id", type, title, icon, peer, peerUserId, virtual, memberCount, lastMessage, unread, unreadCount, more, muted, activityAt, lastSeq, can
    }

    var id: String { convID ?? "u\(peerUserId ?? 0)" }
    var isVirtual: Bool { convID == nil }
    var unreadN: Int { unreadCount ?? 0 }
}

@MainActor @Observable
final class NativeChatListModel {
    enum Phase: Equatable { case loading, ready, failed }
    private(set) var agents: [NativeChatConv] = []
    private(set) var people: [NativeChatConv] = []
    private(set) var phase: Phase = .loading
    private var cursor: [String: String] = [:]
    private var loadingMore: Set<String> = []
    private struct Page: Decodable { let items: [NativeChatConv]; let nextCursor: String? }

    func refresh() async {
        do {
            async let a: Page = NWEBNative.api.get("/api/chat/conversations", query: ["section": "agents", "limit": "30"])
            async let p: Page = NWEBNative.api.get("/api/chat/conversations", query: ["section": "people", "limit": "30"])
            let (pa, pp) = try await (a, p)
            agents = pa.items; people = pp.items
            cursor["agents"] = pa.nextCursor; cursor["people"] = pp.nextCursor
            phase = .ready
        } catch {
            if phase != .ready { phase = .failed }
        }
    }

    /// 翻页：列表末行出现时调（Sentinel 的原生写法：行 onAppear）。
    func more(_ section: String) async {
        guard let c = cursor[section], !loadingMore.contains(section) else { return }
        loadingMore.insert(section); defer { loadingMore.remove(section) }
        guard let page: Page = try? await NWEBNative.api.get("/api/chat/conversations", query: ["section": section, "limit": "30", "cursor": c]) else { return }
        let known = Set((section == "agents" ? agents : people).map(\.id))
        let fresh = page.items.filter { !known.contains($0.id) }
        if section == "agents" { agents += fresh } else { people += fresh }
        cursor[section] = page.nextCursor
    }

    func hasMore(_ section: String) -> Bool { cursor[section] != nil }

    /// 还没有会话记录的单聊：开一条（POST /api/chat/conversations {type:dm,userId}），返回会话 id。
    func open(_ row: NativeChatConv) async -> String? {
        if let id = row.convID { return id }
        guard let uid = row.peerUserId else { return nil }
        struct Body: Encodable { let type = "dm"; let userId: Int }
        struct Resp: Decodable { struct C: Decodable { let id: String }; let conversation: C }
        guard let r: Resp = try? await NWEBNative.api.send("POST", "/api/chat/conversations", body: Body(userId: uid)) else { return nil }
        await refresh()
        return r.conversation.id
    }
}

/// 线程这一侧共用的一份：ChatAPI／ChatEvents／每个会话一个 ThreadModel（草稿跟着走，窄档列表↔线程切换、宽档换会话都不丢）。
@MainActor
final class NativeChatThreads {
    let api: ChatAPI
    let events: ChatEvents
    let effects = ChatEffectCenter()
    private var models: [String: ThreadModel] = [:]

    init() {
        let a = ChatAPI(base: ShellConfig.serverOrigin, cookie: { await NWEBNative.sessionID() })
        api = a
        events = ChatEvents(api: a)
    }

    func model(for conv: String) -> ThreadModel {
        if let m = models[conv] { return m }
        let m = ThreadModel(conv: conv, api: api, events: events)
        models[conv] = m
        return m
    }

    /// 聊天附件、头像等要登录的图片字节（ChatKit 的 chatAssetLoader 用）。
    var assetLoader: @Sendable (String) async -> Data? {
        { path in try? await NWEBNative.api.data("GET", path, body: nil) }
    }

    /// 这个实例能用的附加能力：后端没有 /voice、/view、/video-uploads、按会话搜索，所以不开语音、视频分块、对话内搜索。
    static let capabilities: ChatCapability = [.attach, .quote, .effects, .longEditor]
}
