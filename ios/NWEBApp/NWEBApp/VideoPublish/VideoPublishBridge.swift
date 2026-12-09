import WebKit

@MainActor
enum VideoPublishBridge {
    static let script: String = {
        let url = Bundle.main.url(forResource: "video-publish", withExtension: "js", subdirectory: "VideoPublish")
            ?? Bundle.main.url(forResource: "video-publish", withExtension: "js")
        guard let url else { return "" }
        return (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    }()

    /// Pin the upload to the page and login that opened the editor. An upload never
    /// takes its server address or credentials from JavaScript.
    static func open(from host: WebViewController, origin: URL, payload: [String: Any]) async throws {
        guard let rows = payload["libraries"] as? [[String: Any]] else { throw Issue.noLibrary }
        let libraries = rows.compactMap { row -> VideoPublishLibrary? in
            guard let id = row["id"] as? String, !id.isEmpty else { return nil }
            return VideoPublishLibrary(id: id, name: row["name"] as? String ?? id, type: row["type"] as? String)
        }
        guard !libraries.isEmpty else { throw Issue.noLibrary }
        let initialCookie = try await sessionCookie(in: host, origin: origin)
        guard host.presentedViewController == nil else { throw Issue.busy }
        VideoPublishEditor.present(from: host, libraries: libraries) { [weak host] movie, name, jpeg, library, meta in
            guard let host else { throw Issue.sessionChanged }
            await VideoPublishFeedback.requestNotificationPermission()
            let cookie = try await sessionCookie(in: host, origin: origin)
            guard cookie == initialCookie else { throw Issue.sessionChanged }
            try await VideoPublishUpload.shared.enqueue(origin: origin, cookie: cookie, movie: movie,
                                                        fileName: name, coverJPEG: jpeg, libraryID: library,
                                                        metadata: meta)
        }
    }

    private static func sessionCookie(in host: WebViewController, origin: URL) async throws -> String {
        let all = await host.webView.configuration.websiteDataStore.httpCookieStore.allCookies()
        guard let page = host.webView.url, page.scheme == origin.scheme,
              page.host == origin.host, (page.port ?? 443) == (origin.port ?? 443) else {
            throw Issue.sessionChanged
        }
        let endpoint = origin.appendingPathComponent("api/videos/uploads")
        let matches = NativePlayer.cookies(all, matching: endpoint).filter {
            $0.name == "nweb_sid" && !$0.value.isEmpty && ($0.expiresDate ?? .distantFuture) > Date()
        }
        guard matches.count == 1, let session = matches.first else { throw Issue.sessionChanged }
        return "\(session.name)=\(session.value)"
    }

    private enum Issue: LocalizedError {
        case noLibrary, busy, sessionChanged

        var errorDescription: String? {
            switch self {
            case .noLibrary: return "当前没有可上传的视频库。"
            case .busy: return "请先关闭当前窗口，再选择视频。"
            case .sessionChanged: return "登录状态已变化，请回到视频页重新发起上传。"
            }
        }
    }
}
