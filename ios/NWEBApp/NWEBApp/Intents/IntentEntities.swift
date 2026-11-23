import AppIntents
import Foundation

// MARK: - 枚举

/// 动态的可见范围。`accountDefault` = 不指定，用账号设置里的默认值。
enum PostVisibilityOption: String, AppEnum {
    case accountDefault, onlyMe, workspace, everyone

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Post Visibility"
    static let caseDisplayRepresentations: [PostVisibilityOption: DisplayRepresentation] = [
        .accountDefault: "My Default",
        .onlyMe: "Only Me",
        .workspace: "Members",
        .everyone: "Public",
    ]

    /// 后端的取值；nil = 不传（用默认）。
    var apiValue: String? {
        switch self {
        case .accountDefault: return nil
        case .onlyMe: return "private"
        case .workspace: return "workspace"
        case .everyone: return "public"
        }
    }
}

enum ComposeMode: String, AppEnum {
    case openComposer, sendNow

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Post Mode"
    static let caseDisplayRepresentations: [ComposeMode: DisplayRepresentation] = [
        .openComposer: "Open the Composer, Filled In",
        .sendNow: "Post Right Away",
    ]
}

/// 「打开 NWEB 的某个页面」的目的地。
enum NWEBDestination: String, AppEnum {
    case posts, photos, videos, chat, photoSets, newPost

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "NWEB Page"
    static let caseDisplayRepresentations: [NWEBDestination: DisplayRepresentation] = [
        .posts: "Posts",
        .photos: "Photos",
        .videos: "Videos",
        .chat: "Chat",
        .photoSets: "Photo Sets",
        .newPost: "New Post",
    ]

    /// 网页还没接信箱时的退路：外壳自己导航到这个地址。
    /// - Proto（演示）用井号地址：模拟器实测 `/#/chat`→聊天、`/#/videos`→视频首页、`/#/photos`、`/#/posts` 都能到。
    /// - Canary / Dev 用路径地址（`/chat` 等）。【待前端确认：没登录过真通道，未实测；服务的地址前缀在实例设置里可改，这里用默认值】
    var fallbackPath: String? {
        switch self {
        case .chat: return NWEBRoutes.path(NWEBRoutes.isDemo ? "chat/list" : "chat")
        case .posts, .photos, .videos: return NWEBRoutes.path(rawValue)
        case .photoSets, .newPost: return nil
        }
    }
}

enum NWEBRoutes {
    static var isDemo: Bool { (NWEBAPI.channelOverride ?? ShellConfig.channel) == .proto }
    static func path(_ route: String) -> String { isDemo ? "/#/" + route : "/" + route }
}

// MARK: - 会话

struct ConversationEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Conversation"
    static let defaultQuery = ConversationQuery()

    let id: String
    @Property(title: "Name") var name: String
    /// dm | group | assistant
    @Property(title: "Kind") var kind: String

    init(id: String, name: String, kind: String) {
        self.id = id
        self.name = name
        self.kind = kind
    }

    var displayRepresentation: DisplayRepresentation {
        let sub: LocalizedStringResource = kind == "assistant" ? "Assistant" : (kind == "group" ? "Group" : "Direct Message")
        return DisplayRepresentation(title: "\(name)", subtitle: sub)
    }

    /// 从 `/api/chat/conversations` 的一项里读。通知会话不能发消息，跳过。
    static func from(_ o: [String: Any]) -> ConversationEntity? {
        guard let id = o["id"] as? String, let type = o["type"] as? String, type != "notify" else { return nil }
        if let can = o["can"] as? [String: Any], let send = can["send"] as? Bool, !send { return nil }
        var name = (o["title"] as? String) ?? ""
        if name.isEmpty, let peer = o["peer"] as? [String: Any] { name = (peer["displayName"] as? String) ?? (peer["username"] as? String) ?? "" }
        if name.isEmpty, let members = o["members"] as? [[String: Any]] {
            name = members.compactMap { $0["displayName"] as? String }.prefix(4).joined(separator: ", ")
        }
        if name.isEmpty { name = type == "assistant" ? "Sora" : id }
        return ConversationEntity(id: id, name: name, kind: type)
    }
}

struct ConversationQuery: EntityStringQuery {
    /// 最近的会话：人和群一页、助手（Sora）的会话一页，合在一起。
    static func load() async throws -> [ConversationEntity] {
        let api = try await NWEBAPI.current()
        var seen = Set<String>(), out: [ConversationEntity] = []
        for section in ["people", "agents"] {
            let res = try await api.get("api/chat/conversations", query: ["section": section, "limit": "50"])
            for o in res["items"] as? [[String: Any]] ?? [] {
                if let e = ConversationEntity.from(o), seen.insert(e.id).inserted { out.append(e) }
            }
        }
        return out
    }

    func entities(for identifiers: [String]) async throws -> [ConversationEntity] {
        let all = try await Self.load()
        return identifiers.compactMap { id in all.first { $0.id == id } }
    }

    func entities(matching string: String) async throws -> [ConversationEntity] {
        let q = string.trimmingCharacters(in: .whitespacesAndNewlines)
        let all = try await Self.load()
        return q.isEmpty ? all : all.filter { $0.name.localizedCaseInsensitiveContains(q) }
    }

    func suggestedEntities() async throws -> [ConversationEntity] {
        try await Self.load()
    }
}

// MARK: - 视频

struct VideoEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Video"
    static let defaultQuery = VideoQuery()

    let id: String
    @Property(title: "Title") var title: String
    @Property(title: "Series") var seriesName: String?
    @Property(title: "Season") var season: Int?
    @Property(title: "Episode") var episode: Int?
    @Property(title: "Duration (Seconds)") var durationSec: Int?
    /// 搜索词里带了时间点（例如 [12:34]）时，从这里开始播。
    @Property(title: "Start (Seconds)") var startSec: Int?
    var subtitle: String

    init(id: String, title: String, subtitle: String = "", seriesName: String? = nil, season: Int? = nil, episode: Int? = nil, durationSec: Int? = nil, startSec: Int? = nil) {
        self.id = id
        self.subtitle = subtitle
        self.title = title
        self.seriesName = seriesName
        self.season = season
        self.episode = episode
        self.durationSec = durationSec
        self.startSec = startSec
    }

    var displayRepresentation: DisplayRepresentation {
        subtitle.isEmpty ? DisplayRepresentation(title: "\(title)") : DisplayRepresentation(title: "\(title)", subtitle: "\(subtitle)")
    }

    /// `/api/embed/search` 的一项，或 `/api/videos/item/:id` 的响应，字段名相同。
    static func from(_ o: [String: Any]) -> VideoEntity? {
        guard let id = (o["id"] as? String) ?? (o["id"] as? NSNumber)?.stringValue, let title = o["title"] as? String else { return nil }
        func int(_ k: String) -> Int? { (o[k] as? NSNumber)?.intValue }
        let start = int("startSec") ?? 0
        return VideoEntity(id: id, title: title, subtitle: o["subtitle"] as? String ?? "", seriesName: o["seriesName"] as? String,
                           season: int("season"), episode: int("episode"), durationSec: int("durationSec"), startSec: start > 0 ? start : nil)
    }
}

struct VideoQuery: EntityStringQuery {
    /// 搜索：后端 0.6.11 的 `GET /api/embed/search?service=videos&q=`（docs/10 第 6 节）。
    /// 搜索词可以带季集（s01e12）和时间点（[12:34]），由后端拆。
    static func search(_ text: String, limit: Int = 8) async throws -> [VideoEntity] {
        let q = normalize(text)
        guard !q.isEmpty else { return [] }
        let api = try await NWEBAPI.current()
        let res = try await api.get("api/embed/search", query: ["service": "videos", "q": String(q.prefix(200)), "limit": String(min(max(limit, 1), 20))])
        return (res["items"] as? [[String: Any]] ?? []).compactMap(VideoEntity.from)
    }

    /// 后端只认 s01e12 / 1x12 这种写法；人说的「第12集」「第2季第3集」「第12話」在这里换成它认识的样子。
    /// 【暂定】只说了第几集、没说第几季时按第 1 季。
    static func normalize(_ text: String) -> String {
        var q = text.trimmingCharacters(in: .whitespacesAndNewlines)
        func first(_ pattern: String) -> (Range<String.Index>, Int)? {
            guard let re = try? NSRegularExpression(pattern: pattern), let m = re.firstMatch(in: q, range: NSRange(q.startIndex..., in: q)),
                  let whole = Range(m.range, in: q), let num = Range(m.range(at: 1), in: q), let n = Int(q[num]) else { return nil }
            return (whole, n)
        }
        var season: Int?
        if let (r, n) = first("第\\s*(\\d{1,3})\\s*季") { season = n; q.replaceSubrange(r, with: " ") }
        if let (r, n) = first("第\\s*(\\d{1,4})\\s*[集话話回]") {
            q.replaceSubrange(r, with: String(format: " s%02de%02d ", season ?? 1, n))
        }
        return q.split(whereSeparator: { $0 == " " }).joined(separator: " ")
    }

    func entities(for identifiers: [String]) async throws -> [VideoEntity] {
        let api = try await NWEBAPI.current()
        var out: [VideoEntity] = []
        for id in identifiers where id.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil {
            if let o = try? await api.get("api/videos/item/\(id)"), let e = VideoEntity.from(o) { out.append(e) }
        }
        return out
    }

    func entities(matching string: String) async throws -> [VideoEntity] {
        try await Self.search(string)
    }

    /// 不给默认建议（没有「最近的视频」这种便宜的接口可用，也不想每次打开快捷指令编辑器都去问 Emby）。
    func suggestedEntities() async throws -> [VideoEntity] { [] }
}
