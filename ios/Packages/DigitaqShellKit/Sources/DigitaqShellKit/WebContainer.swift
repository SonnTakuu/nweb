import UIKit
import WebKit

/// Full-screen persistent web container. App navigation policy and media host allowlist stay with the product.
@MainActor
public final class WebContainer: NSObject, WKUIDelegate {
    public private(set) var webView: WKWebView!
    private weak var host: UIViewController?
    private let isAllowed: (URL?) -> Bool
    private let mediaHosts: () -> Set<String>

    public init(host: UIViewController, configuration: WKWebViewConfiguration, navigationDelegate: WKNavigationDelegate,
                isAllowed: @escaping (URL?) -> Bool, mediaHosts: @escaping () -> Set<String>) {
        self.host = host
        self.isAllowed = isAllowed
        self.mediaHosts = mediaHosts
        super.init()
        webView = WKWebView(frame: host.view.bounds, configuration: configuration)
        webView.navigationDelegate = navigationDelegate
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false                       // 长按链接 / 图片不出系统的预览和菜单（网页自己处理长按）
        webView.isInspectable = true
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false                      // 下拉不回弹出白边
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        // 底部不加渐隐／模糊／遮罩（产品决定）：关掉 iOS 26 的底部滚动边缘效果，内容直接从底部玻璃下面穿过；顶部保持系统默认。
        if #available(iOS 26.0, *) { webView.scrollView.bottomEdgeEffect.isHidden = true }
        webView.translatesAutoresizingMaskIntoConstraints = false
        host.view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: host.view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: host.view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: host.view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: host.view.trailingAnchor),
        ])
    }

    public func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // target=_blank：服务器内的在当前页打开，其余交给系统浏览器。
        if let u = action.request.url {
            if isAllowed(u) { webView.load(action.request) } else { UIApplication.shared.open(u) }
        }
        return nil
    }

    public func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        presentOrFallback(a) { completionHandler() }
    }

    public func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presentOrFallback(a) { completionHandler(false) }
    }

    public func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        a.addTextField { $0.text = defaultText }
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(a.textFields?.first?.text) })
        presentOrFallback(a) { completionHandler(nil) }
    }

    public func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        // 系统级的麦克风 / 相机授权仍会各问一次；这里只是不再对服务器域名重复问网页级的那一次。
        decisionHandler(mediaHosts().contains(origin.host) ? .grant : .deny)
    }

    private func presentOrFallback(_ alert: UIAlertController, fallback: () -> Void) {
        if let host, host.presentedViewController == nil { host.present(alert, animated: true) } else { fallback() }
    }
}
