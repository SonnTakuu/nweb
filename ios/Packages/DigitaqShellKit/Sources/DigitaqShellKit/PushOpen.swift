// DigitaqShellKit: shared notification-open routing.
import UIKit
import WebKit

/// 点通知后打开哪一页（WebViewController 调用）。
///
/// 规则：
/// 1. 通知里的 url 是后端给的站内路径（例如 `/chat/list?collab=card&card=C-12&ticket=T-3`）。
/// 2. 拼到 App **当前配置的服务器**（模拟器 Debug 构建里是 `-NWEBDevOrigin` 的本机测试后端）上，
///    拼完协议 / 主机 / 端口必须和它一致，且通过外壳自己的白名单（ShellConfig.isAllowed）——通知不能把人带到外部网址。
/// 3. 当前页面就在这个服务器上、且网页提供了 `window.NWEB_PUSH_ROUTE(path)`（返回值不是 false）→ 交给网页在单页内跳转；
///    否则整页加载这个地址。
/// 4. 冷启动（页面还没开始加载）→ 由 PushCenter 存着，WebViewController 第一次加载时用它代替首页。
public enum PushOpen {
    /// 返回 true＝已处理（包括「地址不合规，丢弃」——不再留着重试）。
    @MainActor
    public static func open(path: String, webView: WKWebView, base: URL, isAllowed: (URL) -> Bool) -> Bool {
        guard let target = PushRules.target(path: path, base: base), isAllowed(target) else {
            NSLog("[NWEB push] refused url %@ (not a path on %@)", path, base.absoluteString)
            return true
        }
        let json = ShellJSON.encode([path])
        let js = "(function(p){if(typeof window.NWEB_PUSH_ROUTE==='function'){try{return window.NWEB_PUSH_ROUTE(p)!==false}catch(e){}}return false})((\(json))[0])"
        let cur = webView.url
        if cur?.scheme == base.scheme, cur?.host == base.host, cur?.port == base.port, !webView.isLoading {
            webView.evaluateJavaScript(js) { r, _ in
                if (r as? Bool) == true {
                    NSLog("[NWEB push] handed to page NWEB_PUSH_ROUTE %@", path)
                } else {
                    NSLog("[NWEB push] page has no NWEB_PUSH_ROUTE; full load %@", target.absoluteString)
                    webView.load(URLRequest(url: target))
                }
            }
        } else {
            NSLog("[NWEB push] full load %@", target.absoluteString)
            webView.load(URLRequest(url: target))
        }
        return true
    }
}
