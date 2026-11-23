// DigitaqShellKit: generic offline frontend served from `<app bundle>/web/` through a custom URL scheme.
// Apps subclass it to add extra hosts (override `webView(_:start:)`, fall back to `super`).
import Foundation
import WebKit
import UniformTypeIdentifiers

/// `web/` in the app bundle is the frontend build copied in at build time. `/api/*` always answers 503 `{"error":"offline"}`.
open class BundledWebHandler: NSObject, WKURLSchemeHandler {
    public let scheme: String
    public let root: URL?
    public var indexURL: URL { URL(string: "\(scheme)://app/")! }

    public init(scheme: String, directory: String = "web") {
        self.scheme = scheme
        self.root = Bundle.main.resourceURL?.appendingPathComponent(directory, isDirectory: true)
        super.init()
    }

    public var isAvailable: Bool {
        guard let root else { return false }
        return FileManager.default.fileExists(atPath: root.appendingPathComponent("index.html").path)
    }

    open func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return fail(task) }
        guard let root else { return fail(task) }
        let path = url.path

        if path.hasPrefix("/api/") || path == "/api" {
            return respond(task, url: url, status: 503, mime: "application/json", data: Data(#"{"error":"offline","message":"offline"}"#.utf8))
        }

        // Static files; a missing path that does not look like an asset falls back to index.html (single-page app).
        var file = root.appendingPathComponent(path.isEmpty || path == "/" ? "index.html" : String(path.dropFirst()))
        var isDir: ObjCBool = false
        let fm = FileManager.default
        if fm.fileExists(atPath: file.path, isDirectory: &isDir), isDir.boolValue {
            file = file.appendingPathComponent("index.html")
        }
        guard file.standardizedFileURL.path.hasPrefix(root.standardizedFileURL.path) else { return fail(task) }
        if !fm.fileExists(atPath: file.path) {
            if (path as NSString).pathExtension.isEmpty {
                file = root.appendingPathComponent("index.html")
            } else {
                return respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8))
            }
        }
        guard let data = try? Data(contentsOf: file) else { return fail(task) }
        let mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        respond(task, url: url, status: 200, mime: mime, data: data)
    }

    open func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        // Every response is answered synchronously in start(), so there is nothing to cancel.
    }

    public func respond(_ task: WKURLSchemeTask, url: URL, status: Int, mime: String, data: Data, extra: [String: String] = [:]) {
        let type = mime.hasPrefix("text/") || mime == "application/json" || mime.hasSuffix("javascript") ? "\(mime); charset=utf-8" : mime
        var headers = ["Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-store"]
        extra.forEach { headers[$0.key] = $0.value }
        guard let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return fail(task) }
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
    }

    public func fail(_ task: WKURLSchemeTask) {
        task.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist))
    }
}
