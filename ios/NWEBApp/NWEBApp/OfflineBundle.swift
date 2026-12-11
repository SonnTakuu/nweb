import Foundation
import WebKit
import DigitaqNativeKit

/// 离线兜底（M3-1）：通用的 `web/` 静态资源服务在 DigitaqNativeKit.BundledWebHandler；
/// 这里只保留 NWEB 额外的 scheme 路由（套图 / 视频封面 / 相册多选文件 / 原生控件调试页）。
/// 没有网络时用 `nweb-offline://app/` 打开前端；`/api/*` 一律回 503 `{"error":"offline"}`。
final class OfflineBundle: BundledWebHandler {
    static let shared = OfflineBundle()
    static let scheme = "nweb-offline"

    private init() { super.init(scheme: Self.scheme) }

    override func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return fail(task) }
        // nweb-offline://sets/<用户>/<套 id>/<part>：原生离线仓库里的套图文件（OfflineStore）
        if url.host == "sets" { return serveSet(task, url: url) }
        // nweb-offline://videos/<条目 id>/thumb：视频离线仓库里的封面（VideoStore，I5）
        if url.host == "videos" { return serveVideo(task, url: url) }
        // nweb-offline://picked/<id>/file|thumb：原生相册多选交给网页的文件（PhotoPicker，I6）
        if url.host == PhotoPicker.schemeHost { return PhotoPicker.shared.serve(task, url: url) }
        // nweb-offline://chrome-demo/：原生控件桥的调试声明页（约定 31）
        if url.host == NativeChromeDemo.host { return respond(task, url: url, status: 200, mime: "text/html", data: Data(NativeChromeDemo.html.utf8)) }
        super.webView(webView, start: task)
    }

    override func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
        if task.request.url?.host == PhotoPicker.schemeHost { PhotoPicker.shared.stop(task) }
        super.webView(webView, stop: task)
    }

    /// 已经被网页取消的请求（再回数据会抛异常）。只在主线程读写。
    private var stopped = Set<ObjectIdentifier>()

    private func serveSet(_ task: WKURLSchemeTask, url: URL) {
        let seg = url.path.split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }
        guard seg.count >= 3, let sid = Int(seg[1]) else {
            return respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8))
        }
        let part = seg[2...].joined(separator: "/")
        // 只有 App 自己的页面能跨源读（fetch 要这个头；<img> 不需要）
        var cors: [String: String] = [:]
        if let o = task.request.value(forHTTPHeaderField: "Origin"), let ou = URL(string: o), let h = ou.host,
           ou.scheme == Self.scheme || ShellConfig.isAppOrigin(scheme: ou.scheme ?? "", host: h, port: ou.port) {
            cors = ["Access-Control-Allow-Origin": o, "Vary": "Origin"]
        }
        let key = ObjectIdentifier(task)
        OfflineStore.shared.read(uid: seg[0], set: sid, part: part) { [weak self] data, mime in
            guard let self else { return }
            if self.stopped.remove(key) != nil { return }
            if let data {
                self.respond(task, url: url, status: 200, mime: mime, data: data, extra: cors)
            } else {
                self.respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8), extra: cors)
            }
        }
    }

    private func serveVideo(_ task: WKURLSchemeTask, url: URL) {
        let seg = url.path.split(separator: "/").map(String.init)
        guard seg.count == 2, VideoStore.safeID(seg[0]), seg[1] == "thumb" else {
            return respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8))
        }
        let key = ObjectIdentifier(task)
        VideoStore.shared.read(id: seg[0], part: seg[1]) { [weak self] data, mime in
            guard let self else { return }
            if self.stopped.remove(key) != nil { return }
            if let data { self.respond(task, url: url, status: 200, mime: mime, data: data) }
            else { self.respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8)) }
        }
    }
}
