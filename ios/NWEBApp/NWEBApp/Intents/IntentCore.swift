import AppIntents
import Foundation
import UIKit
import UniformTypeIdentifiers
import WebKit

/// 快捷指令（App Intents）的公共部分：错误、登录态、直接调后端的小客户端、找到承载网页的控制器。
///
/// 约定：
/// - 通道 = App 当前通道（`ShellConfig.channel`）。Proto 是演示通道、没有真后端：凡是「直接发出」的动作一律报 `demoChannel`。
/// - 登录态：和 `NativePlayer` 一样，从 WKWebView 的 Cookie 库里取「域名与通道匹配」的 Cookie 带在请求上。
///   Cookie 的值不进日志、不进错误信息、不进返回值。
/// - 没登录（库里没有会话 Cookie，或后端回 401）：报 `notSignedIn`，文案让用户打开 NWEB 登录。

enum NWEBIntentError: Error, CustomLocalizedStringResourceConvertible {
    case notSignedIn
    case demoChannel
    case network
    case nothingToSend
    case noConversation
    case noVideo
    case tooLarge
    case needsNewerServer
    case server(String)

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .notSignedIn: return "You're not signed in. Open NWEB and sign in first."
        case .demoChannel: return "This copy of NWEB is on the demo channel, which has no real server. Switch to Canary or Dev to send directly."
        case .network: return "Couldn't reach the NWEB server. Check the network and try again."
        case .nothingToSend: return "There's nothing to send. Add text or a photo."
        case .noConversation: return "Choose a conversation first."
        case .noVideo: return "No matching video was found."
        case .tooLarge: return "These files are too large to send directly. Use “Open the composer” instead."
        case .needsNewerServer: return "The server doesn't support this yet. It needs a newer NWEB server version."
        case .server(let message): return "The server refused: \(message)"
        }
    }
}

/// 承载网页的控制器（SwiftUI 把它包在一个 hosting controller 里，这里顺着控制器树找）。
@MainActor
enum NWEBHost {
    static func controller() -> WebViewController? {
        for scene in UIApplication.shared.connectedScenes {
            guard let ws = scene as? UIWindowScene else { continue }
            for window in ws.windows {
                if let found = find(in: window.rootViewController) { return found }
            }
        }
        return nil
    }

    private static func find(in vc: UIViewController?) -> WebViewController? {
        guard let vc else { return nil }
        if let w = vc as? WebViewController { return w }
        for child in vc.children { if let w = find(in: child) { return w } }
        return nil
    }

    /// 设备是否处于解锁后的状态（锁屏时受保护的数据读不到）。
    static var unlocked: Bool { UIApplication.shared.isProtectedDataAvailable }
}

/// 直接调 NWEB 后端的小客户端（只给快捷指令用）。
struct NWEBAPI {
    static let sessionCookieName = "nweb_sid"

    let origin: URL
    private let cookieHeader: String

    /// 调试 / 单元验证用的替身：设了就不走真网络（见 IntentDebug）。
    static var transportOverride: ((URLRequest, URL?) async throws -> (Data, Int))?
    static var cookiesOverride: [HTTPCookie]?
    static var channelOverride: Channel?

    static func current() async throws -> NWEBAPI {
        let channel = channelOverride ?? ShellConfig.channel
        if channel == .proto { throw NWEBIntentError.demoChannel }
        let origin = channel.origin
        let all = await allCookies()
        let picked = NativePlayer.cookies(all, matching: origin.appendingPathComponent("api"))
        guard picked.contains(where: { $0.name == sessionCookieName }) else { throw NWEBIntentError.notSignedIn }
        let header = picked.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
        NSLog("[NWEB intents] api ready: channel=%@ cookies=%ld", channel.rawValue, picked.count)   // 只记个数
        return NWEBAPI(origin: origin, cookieHeader: header)
    }

    @MainActor
    private static func allCookies() async -> [HTTPCookie] {
        if let c = cookiesOverride { return c }
        return await withCheckedContinuation { cont in
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cont.resume(returning: $0) }
        }
    }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.timeoutIntervalForRequest = 25              // 后台动作总共只有约 30 秒
        c.timeoutIntervalForResource = 28
        return URLSession(configuration: c)
    }()

    private func request(_ method: String, _ path: String, query: [String: String] = [:]) -> URLRequest {
        var comps = URLComponents(url: origin.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { comps.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var r = URLRequest(url: comps.url!)
        r.httpMethod = method
        r.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
        return r
    }

    private static let routeQueue = DispatchQueue(label: "NWEBAPI.uploadRoute")

    private func run(_ r: URLRequest, bodyFile: URL? = nil) async throws -> [String: Any] {
        let data: Data, status: Int
        do {
            if let t = Self.transportOverride {
                (data, status) = try await t(r, bodyFile)
            } else if let bodyFile {
                let origin = self.origin
                let base: URL = await withCheckedContinuation { continuation in
                    Self.routeQueue.async { continuation.resume(returning: UploadRoute.shared.base(for: origin)) }
                }
                let routed = UploadRoute.rehost(r, base: base)
                do {
                    let (d, resp) = try await Self.session.upload(for: routed, fromFile: bodyFile)
                    (data, status) = (d, (resp as? HTTPURLResponse)?.statusCode ?? 0)
                } catch {
                    guard base != origin else { throw error }
                    if UploadRoute.canFallback(error) || UploadRoute.isTimeout(error) {
                        UploadRoute.shared.failed(direct: base, origin: origin)
                    }
                    guard UploadRoute.canFallback(error) else { throw error }
                    let (d, resp) = try await Self.session.upload(for: r, fromFile: bodyFile)
                    (data, status) = (d, (resp as? HTTPURLResponse)?.statusCode ?? 0)
                }
            } else {
                let (d, resp) = try await Self.session.data(for: r)
                (data, status) = (d, (resp as? HTTPURLResponse)?.statusCode ?? 0)
            }
        } catch let e as NWEBIntentError {
            throw e
        } catch {
            throw NWEBIntentError.network
        }
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if status == 401 { throw NWEBIntentError.notSignedIn }
        guard (200..<300).contains(status) else {
            let err = obj["error"] as? [String: Any]
            let code = err?["code"] as? String ?? ""
            if status == 404, code.isEmpty || code == "not_found", r.url?.path.hasPrefix("/api/embed/") == true { throw NWEBIntentError.needsNewerServer }
            if status == 413 { throw NWEBIntentError.tooLarge }
            throw NWEBIntentError.server(err?["message"] as? String ?? "HTTP \(status)")
        }
        return obj
    }

    func get(_ path: String, query: [String: String] = [:]) async throws -> [String: Any] {
        try await run(request("GET", path, query: query))
    }

    func postJSON(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        var r = request("POST", path)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await run(r)
    }

    /// multipart/form-data：正文先写成临时文件再上传（大文件不进内存；后台会话也只认「从文件上传」）。
    func postMultipart(_ path: String, fields: [(String, String)], files: [(field: String, file: StagedMedia)]) async throws -> [String: Any] {
        let form = try MultipartFile(fields: fields, files: files)
        defer { form.remove() }
        var r = request("POST", path)
        r.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
        return try await run(r, bodyFile: form.url)
    }
}

/// 写到磁盘上的 multipart 正文。
struct MultipartFile {
    let url: URL
    let contentType: String

    init(fields: [(String, String)], files: [(field: String, file: StagedMedia)]) throws {
        let boundary = "nweb-" + UUID().uuidString
        contentType = "multipart/form-data; boundary=\(boundary)"
        url = FileManager.default.temporaryDirectory.appendingPathComponent("nweb-form-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let out = try FileHandle(forWritingTo: url)
        defer { try? out.close() }
        func w(_ s: String) throws { try out.write(contentsOf: Data(s.utf8)) }
        for (name, value) in fields {
            try w("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n")
        }
        for (field, file) in files {
            let safe = file.name.replacingOccurrences(of: "\"", with: "_").replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
            try w("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(field)\"; filename=\"\(safe)\"\r\nContent-Type: \(file.mime)\r\n\r\n")
            let input = try FileHandle(forReadingFrom: file.url)
            defer { try? input.close() }
            while let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty { try out.write(contentsOf: chunk) }
            try w("\r\n")
        }
        try w("--\(boundary)--\r\n")
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

// MARK: - 交给后台上传引擎的接口（由 I1 那条线的引擎实现；这里只定义我需要的形状，不做第二个引擎）

/// 一件要在后台传完的事：一个已经写好正文文件的 HTTP 请求。
/// 引擎要做的：用它自己的后台 URLSession 从 `bodyFile` 上传；发送前自己从 Cookie 库补上登录 Cookie（请求里不带）；
/// 传完（成功或失败）删掉 `bodyFile`，并用 `kind` + `tag` 通知（`nwebnative` 事件 `upload.done`，载荷 {kind, tag, ok, status}）。
struct BackgroundUploadJob {
    var kind: String            // "post" | "chat.file" | "backup"
    var tag: String             // 调用方自己的标识（例如 clientId）
    var request: URLRequest     // 方法、地址、Content-Type；不含 Cookie
    var bodyFile: URL
    var expectedBytes: Int64
}

protocol BackgroundUploadEngine {
    func enqueue(_ job: BackgroundUploadJob) throws
}

enum BackgroundUploads {
    /// 现在是空的：I1 的引擎合并进来后，在启动时把它的实现放到这里。
    static var engine: BackgroundUploadEngine?
    /// 动作自己（约 30 秒内）能直接传完的大小上限；超过就交给引擎，没有引擎就报「太大」。
    static let inProcessLimit: Int64 = 25 * 1024 * 1024
}
