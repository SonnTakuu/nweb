import UIKit
import WebKit

/// One item's authenticated manifest and frames. Discarding the source also discards its cookie jar.
final class TrickplayPreview {
    private struct Manifest: Decodable {
        let available: Bool
        let count: Int
        let intervalSeconds: Double
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private let session: URLSession
    private let manifestURL: URL
    private let frameBase: URL
    private let frameTemplate: String
    private var manifest: Manifest?
    private var frameTask: Task<Void, Never>?
    private var frameIndex: Int?

    init?(payload: [String: Any], pageURL: URL?, mediaURL: URL) {
        guard let spec = payload["trickplay"] as? [String: Any], spec["available"] as? Bool != false,
              let raw = spec["manifestUrl"] as? String, !raw.isEmpty,
              let template = spec["frameUrl"] as? String, template.contains("{index}") else { return nil }
        let base = pageURL.flatMap { $0.scheme == "https" || $0.scheme == "http" ? $0 : nil } ?? ShellConfig.serverOrigin
        guard let manifest = URL(string: raw, relativeTo: base)?.absoluteURL,
              let frame = URL(string: template.replacingOccurrences(of: "{index}", with: "0"), relativeTo: base)?.absoluteURL,
              let scheme = base.scheme, let host = base.host,
              ShellConfig.isAppOrigin(scheme: scheme, host: host, port: base.port),
              Self.sameOrigin(base, manifest), Self.sameOrigin(base, frame) else { return nil }
        manifestURL = manifest
        // Keep the literal placeholder until the frame index is known.
        frameTemplate = template
        frameBase = base
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        if Self.sameOrigin(base, mediaURL) { config.httpAdditionalHeaders = payload["headers"] as? [String: String] }
        session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    private static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        let port = a.scheme == "https" ? 443 : 80
        return a.scheme == b.scheme && a.host?.lowercased() == b.host?.lowercased() && (a.port ?? port) == (b.port ?? port)
    }

    func prepare(cookies: WKHTTPCookieStore, ready: @escaping () -> Void) {
        Task { @MainActor [weak self, session, manifestURL] in
            let all: [HTTPCookie] = await withCheckedContinuation { continuation in
                cookies.getAllCookies { continuation.resume(returning: $0) }
            }
            guard self != nil else { return }
            for cookie in all { session.configuration.httpCookieStorage?.setCookie(cookie) }
            guard let (data, response) = try? await session.data(from: manifestURL),
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
                  manifest.available, manifest.intervalSeconds > 0, manifest.count > 0, let self else { return }
            self.manifest = manifest
            ready()
        }
    }

    func show(at seconds: Double, display: @escaping (UIImage?) -> Void) {
        guard let manifest, seconds.isFinite, seconds >= 0 else { return }
        let last = manifest.count - 1
        let index = min(last, Int(exactly: floor(seconds / manifest.intervalSeconds)) ?? last)
        guard index != frameIndex else { return }
        cancelFrame()
        frameIndex = index
        display(nil)
        let raw = frameTemplate.replacingOccurrences(of: "{index}", with: String(index))
        guard let url = URL(string: raw, relativeTo: frameBase)?.absoluteURL, Self.sameOrigin(frameBase, url) else { return }
        frameTask = Task { @MainActor [session] in
            guard let (data, response) = try? await session.data(from: url), !Task.isCancelled,
                  (response as? HTTPURLResponse)?.statusCode == 200 else { return }
            display(UIImage(data: data))
        }
    }

    func cancelFrame() {
        frameTask?.cancel()
        frameTask = nil
        frameIndex = nil
    }

    deinit { session.invalidateAndCancel() }
}
