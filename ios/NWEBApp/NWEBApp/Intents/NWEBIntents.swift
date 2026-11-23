import AppIntents
import CoreLocation
import Foundation
import UniformTypeIdentifiers

// 快捷指令里的动作（v1）。每个动作的「真正干活」部分放在 *Actions 里的静态函数，
// 这样调试入口（IntentDebug）可以不经过系统直接跑同一段代码。

// MARK: - 1. 新建动态

struct CreatePostIntent: AppIntent {
    static let title: LocalizedStringResource = "Create Post"
    static let description = IntentDescription(
        "Starts a new post in NWEB with text, photos or videos, a location, visibility and tags. It can open the composer with everything filled in, or post right away without opening the app.",
        categoryName: "Posts",
        searchKeywords: ["post", "share", "photo", "moment"])
    /// 先在后台跑；「打开编辑界面」时再请求转到前台。
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]

    @Parameter(title: "Text", description: "The text of the post. Markdown is supported.", inputOptions: String.IntentInputOptions(multiline: true))
    var text: String?

    @Parameter(title: "Photos and Videos", description: "Images or videos to attach, for example the output of Take Photo or Select Photos. Up to 20.", supportedContentTypes: [.image, .movie])
    var media: [IntentFile]?

    @Parameter(title: "Location", description: "A place to attach to the post.")
    var location: CLPlacemark?

    @Parameter(title: "Use Photo Location", description: "When no location is given, use where the first photo was taken.", default: false)
    var usePhotoLocation: Bool

    @Parameter(title: "Visibility", description: "Who can see the post. My Default uses the setting in your account.", default: .accountDefault)
    var visibility: PostVisibilityOption

    @Parameter(title: "Tags", description: "Tags without the # sign.")
    var tags: [String]?

    @Parameter(title: "Mode", description: "Open the composer with everything filled in, or post right away.", default: .openComposer)
    var mode: ComposeMode

    static var parameterSummary: some ParameterSummary {
        Summary("Create post \(\.$text) with \(\.$media)") {
            \.$mode
            \.$location
            \.$usePhotoLocation
            \.$visibility
            \.$tags
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let draft = PostDraft(text: text ?? "", media: try IntentMediaStore.stage(media ?? []), place: location.flatMap(PostPlace.init),
                              usePhotoLocation: usePhotoLocation, visibility: visibility.apiValue, tags: tags ?? [])
        switch mode {
        case .openComposer:
            PostActions.openComposer(draft)
            do {
                try await continueInForeground(nil, alwaysConfirm: false)
                return .result(value: "opened", dialog: "Opened the composer in NWEB.")
            } catch {
                // 系统这次不让转到前台（例如锁屏中的自动化）：草稿留在信箱里，十分钟内打开 NWEB 就会接着弹出。
                return .result(value: "pending", dialog: "Your post is ready. Open NWEB to finish it.")
            }
        case .sendNow:
            let id = try await PostActions.sendNow(draft)
            return .result(value: id, dialog: id == "queued" ? "Uploading in the background. The post appears when the upload finishes." : "Posted.")
        }
    }
}

struct PostPlace {
    var name: String
    var latitude: Double
    var longitude: Double
    var address: String

    init(name: String, latitude: Double, longitude: Double, address: String = "") {
        self.name = name; self.latitude = latitude; self.longitude = longitude; self.address = address
    }

    init?(_ p: CLPlacemark) {
        guard let c = p.location?.coordinate else { return nil }
        let parts = [p.name, p.locality, p.administrativeArea, p.country].compactMap { $0 }.filter { !$0.isEmpty }
        var uniq: [String] = []
        for s in parts where !uniq.contains(s) { uniq.append(s) }
        self.init(name: p.name ?? uniq.first ?? String(format: "%.4f, %.4f", c.latitude, c.longitude),
                  latitude: c.latitude, longitude: c.longitude, address: uniq.dropFirst().joined(separator: ", "))
    }

    /// 后端 `location` 字段的形状（06-定位.md；geo/location.mjs parseLocationInput）。
    func api(source: String) -> [String: Any] {
        var o: [String: Any] = ["placeholder": String(name.prefix(100)), "latitude": latitude, "longitude": longitude, "source": source]
        if !address.isEmpty { o["address"] = address }
        return o
    }
}

struct PostDraft {
    var text: String
    var media: [StagedMedia]
    var place: PostPlace?
    var usePhotoLocation: Bool
    var visibility: String?
    var tags: [String]

    /// 标签并进正文（NWEB 的标签就是正文里的 #词）。已经在正文里的不重复加。
    var content: String {
        var out = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let add = tags.map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "# \n\t")) }.filter { !$0.isEmpty && !out.contains("#" + $0) }
        if !add.isEmpty { out += (out.isEmpty ? "" : "\n") + add.map { "#" + $0 }.joined(separator: " ") }
        return out
    }
}

@MainActor
enum PostActions {
    /// 「打开编辑界面并填好」：放进信箱，由网页打开编辑器并填入。文件通过 `intent.media.read` 分块取。
    static func openComposer(_ d: PostDraft) {
        var payload: [String: Any] = [
            "mode": "open",
            "text": d.text,
            "tags": d.tags,
            "media": d.media.map { $0.ref },
            "usePhotoLocation": d.usePhotoLocation,
            "visibility": d.visibility ?? NSNull(),
            "location": NSNull(),
        ]
        if let p = d.place { payload["location"] = p.api(source: "manual") }
        IntentInbox.shared.post(type: "intent.compose", payload: payload, media: d.media)
    }

    /// 「直接发出」：不经过网页，直接调后端（`POST /api/posts`，multipart）。返回动态的 id；交给后台引擎时返回 "queued"。
    static func sendNow(_ d: PostDraft) async throws -> String {
        defer { IntentMediaStore.remove(d.media.map { $0.id }) }
        let content = d.content
        guard !content.isEmpty || !d.media.isEmpty else { throw NWEBIntentError.nothingToSend }
        guard d.media.count <= 20 else { throw NWEBIntentError.server("at most 20 attachments") }
        let api = try await NWEBAPI.current()
        let total = d.media.reduce(Int64(0)) { $0 + $1.size }
        guard total <= BackgroundUploads.inProcessLimit else {
            // 太大，30 秒里传不完：交给后台上传引擎（I1 合并后才有）；现在没有引擎就明说。
            throw NWEBIntentError.tooLarge
        }

        var fields: [(String, String)] = [("content", content)]
        if let v = d.visibility { fields.append(("visibility", v)) }
        var place = d.place.map { $0.api(source: "manual") }
        var files: [(field: String, file: StagedMedia)] = d.media.map { ("files", $0) }

        if place == nil, d.usePhotoLocation, !d.media.isEmpty {
            // 要用照片的拍摄位置：先逐个传成附件（响应里带 EXIF 的 gps），再用附件 id 发动态。
            var ids: [String] = []
            for m in d.media {
                let res = try await api.postMultipart("api/attachments", fields: [], files: [("file", m)])
                guard let a = res["attachment"] as? [String: Any], let id = a["id"] as? String else { throw NWEBIntentError.server("bad attachment response") }
                ids.append(id)
                if place == nil, let g = a["gps"] as? [String: Any], let lat = (g["lat"] as? NSNumber)?.doubleValue, let lng = (g["lng"] as? NSNumber)?.doubleValue {
                    // 【暂定】地点名先用坐标；要地名得再问一次 /api/geo/reverse，留给下一版。
                    place = PostPlace(name: String(format: "%.4f, %.4f", lat, lng), latitude: lat, longitude: lng).api(source: "photo")
                }
            }
            fields.append(("attachmentIds", ids.joined(separator: ",")))
            files = []
        }
        if let place, let data = try? JSONSerialization.data(withJSONObject: place), let s = String(data: data, encoding: .utf8) {
            fields.append(("location", s))
        }
        let res = try await api.postMultipart("api/posts", fields: fields, files: files)
        let post = res["post"] as? [String: Any]
        return (post?["id"] as? String) ?? (post?["id"] as? NSNumber)?.stringValue ?? "posted"
    }
}

// MARK: - 2. 发消息

struct SendMessageIntent: AppIntent {
    static let title: LocalizedStringResource = "Send Message"
    static let description = IntentDescription(
        "Sends a message in an NWEB conversation — a person, a group, or a chat with the assistant — without opening the app.",
        categoryName: "Chat",
        searchKeywords: ["chat", "message", "Sora"])
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Conversation", description: "The conversation to send to. Search by name.")
    var conversation: ConversationEntity

    @Parameter(title: "Message", description: "The text to send.", inputOptions: String.IntentInputOptions(multiline: true))
    var text: String?

    @Parameter(title: "Photos and Files", description: "Files to send. Each is sent as its own message.", supportedContentTypes: [.image, .movie, .data])
    var media: [IntentFile]?

    static var parameterSummary: some ParameterSummary {
        Summary("Send \(\.$text) to \(\.$conversation)") {
            \.$media
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let sent = try await ChatActions.send(conversationID: conversation.id, text: text ?? "", media: try IntentMediaStore.stage(media ?? []))
        return .result(value: sent, dialog: "Sent to \(conversation.name).")
    }
}

@MainActor
enum ChatActions {
    /// 发文字和文件。文件各自是一条消息（后端规定图片 / 文件消息不带文字）。返回发出的文字。
    static func send(conversationID: String, text: String, media: [StagedMedia]) async throws -> String {
        defer { IntentMediaStore.remove(media.map { $0.id }) }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty || !media.isEmpty else { throw NWEBIntentError.nothingToSend }
        guard conversationID.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil else { throw NWEBIntentError.noConversation }
        let api = try await NWEBAPI.current()
        let base = "api/chat/conversations/\(conversationID)"
        func clientId() -> String { "sc-" + UUID().uuidString.lowercased() }
        for m in media {
            guard m.size <= BackgroundUploads.inProcessLimit else { throw NWEBIntentError.tooLarge }
            let kind = m.mime.hasPrefix("image/") ? "image" : "file"
            let up = try await api.postMultipart("\(base)/files", fields: [("kind", kind)], files: [("file", m)])
            guard let fid = ((up["file"] as? [String: Any])?["id"] as? String) ?? (up["id"] as? String) else { throw NWEBIntentError.server("bad upload response") }
            _ = try await api.postJSON("\(base)/messages", ["clientId": clientId(), "kind": kind, "fileId": fid])
        }
        if !body.isEmpty {
            _ = try await api.postJSON("\(base)/messages", ["clientId": clientId(), "kind": "text", "text": body])
        }
        return body
    }
}

// MARK: - 3. 搜索视频

struct SearchVideosIntent: AppIntent {
    static let title: LocalizedStringResource = "Search Videos"
    static let description = IntentDescription(
        "Searches your NWEB video libraries and returns matching videos for later steps. The search text can include a season and episode (s01e12) and a start time ([12:34]).",
        categoryName: "Videos",
        searchKeywords: ["video", "movie", "episode", "find"])
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Search", description: "What to look for, for example a show name, optionally followed by s01e12 and [12:34].")
    var query: String

    @Parameter(title: "Limit", description: "How many results to return, 1 to 20.", default: 8, inclusiveRange: (1, 20))
    var limit: Int

    static var parameterSummary: some ParameterSummary {
        Summary("Search videos for \(\.$query)") {
            \.$limit
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<[VideoEntity]> {
        .result(value: try await VideoQuery.search(query, limit: limit))
    }
}

// MARK: - 4. 播放视频

struct PlayNWEBVideoIntent: AppIntent {
    static let title: LocalizedStringResource = "Play Video"
    static let description = IntentDescription(
        "Opens NWEB and starts playing a video. Pass a video from Search Videos, or just type what to play.",
        categoryName: "Videos",
        searchKeywords: ["play", "watch", "video", "episode"])
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "Video", description: "A video from Search Videos.")
    var video: VideoEntity?

    @Parameter(title: "Search", description: "Used when no video is given: plays the first match. Can include s01e12 and [12:34].")
    var query: String?

    @Parameter(title: "Start At (Seconds)", description: "Where to start, in seconds from the beginning.", inclusiveRange: (0, 86_400))
    var startAt: Int?

    static var parameterSummary: some ParameterSummary {
        When(\.$video, .hasAnyValue) {
            Summary("Play \(\.$video)") {
                \.$startAt
            }
        } otherwise: {
            Summary("Play \(\.$query)") {
                \.$video
                \.$startAt
            }
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<VideoEntity> & ProvidesDialog {
        var target = video
        if target == nil, let q = query, !q.trimmingCharacters(in: .whitespaces).isEmpty {
            target = try await VideoQuery.search(q, limit: 1).first
        }
        guard let v = target else { throw NWEBIntentError.noVideo }
        VideoActions.play(v, startAt: startAt)
        return .result(value: v, dialog: "Playing \(v.title).")
    }
}

@MainActor
enum VideoActions {
    /// 让网页去播（用不用原生播放器由网页按它现有的开关决定）。网页没接信箱时退到直接打开观看地址。
    static func play(_ v: VideoEntity, startAt: Int?) {
        let start = max(0, startAt ?? v.startSec ?? 0)
        // 观看地址的形状来自 docs/10 第 6 节的 link.url。
        let path = NWEBRoutes.path("videos/~watch/\(v.id)") + (start > 0 ? "?t=\(start)" : "")
        IntentInbox.shared.post(type: "intent.playVideo",
                                payload: ["id": v.id, "title": v.title, "startSec": start, "path": path],
                                fallbackPath: path)
    }
}

// MARK: - 5. 打开某个页面

struct OpenNWEBIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open NWEB Page"
    static let description = IntentDescription(
        "Opens NWEB on a page you choose: Posts, Photos, Videos, Chat, Photo Sets, or a new post.",
        categoryName: "Navigation",
        searchKeywords: ["open", "go to"])

    @Parameter(title: "Page", description: "The page to open.")
    var target: NWEBDestination

    static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$target) in NWEB")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        NavigationActions.open(target)
        return .result()
    }
}

@MainActor
enum NavigationActions {
    static func open(_ d: NWEBDestination) {
        if d == .newPost {
            PostActions.openComposer(PostDraft(text: "", media: [], place: nil, usePhotoLocation: false, visibility: nil, tags: []))
        } else {
            IntentInbox.shared.post(type: "intent.open", payload: ["destination": d.rawValue], fallbackPath: d.fallbackPath)
        }
    }
}

// MARK: - 出现在「快捷指令」App 首页和 Siri 里的那几条

struct NWEBShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: CreatePostIntent(),
                    phrases: ["Create a post in \(.applicationName)", "New \(.applicationName) post"],
                    shortTitle: "Create Post", systemImageName: "square.and.pencil")
        AppShortcut(intent: SendMessageIntent(),
                    phrases: ["Send a message in \(.applicationName)", "Message with \(.applicationName)"],
                    shortTitle: "Send Message", systemImageName: "paperplane")
        AppShortcut(intent: SearchVideosIntent(),
                    phrases: ["Search videos in \(.applicationName)"],
                    shortTitle: "Search Videos", systemImageName: "magnifyingglass")
        AppShortcut(intent: PlayNWEBVideoIntent(),
                    phrases: ["Play a video in \(.applicationName)", "Watch something in \(.applicationName)"],
                    shortTitle: "Play Video", systemImageName: "play.rectangle")
        AppShortcut(intent: OpenNWEBIntent(),
                    phrases: ["Open \(\.$target) in \(.applicationName)"],
                    shortTitle: "Open Page", systemImageName: "arrow.up.forward.app")
        AppShortcut(intent: BackUpPhotosIntent(),
                    phrases: ["Back up photos with \(.applicationName)", "Start \(.applicationName) photo backup"],
                    shortTitle: "Back Up Photos", systemImageName: "arrow.triangle.2.circlepath.icloud")
    }

    static let shortcutTileColor: ShortcutTileColor = .teal
}
