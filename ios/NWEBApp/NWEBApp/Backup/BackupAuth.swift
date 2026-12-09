import Foundation
import UIKit
import WebKit

/// 备份引擎用的登录态与服务器地址（驱动 A：手机 → NWEB 后端，带网页的会话 Cookie）。
///
/// 做法与 OfflineStore 的 `withCookie` 一样（13 §5.5 第 5 条建议以后把两边合成一个 `ShellAuth`）：
/// 先从 WKWebView 的 Cookie 库取这个通道的 Cookie；后台唤起时库里偶尔读不到，就用钥匙串里存的那份。
/// 钥匙串条目与 OfflineStore 共用（同一个 service / account），所以两边谁先取到都能给对方用。Cookie 的值不写日志。
enum BackupAuth {
    /// 这次备份要连的通道地址：网页 `backup.configure` 时记下的来源优先；否则按外壳当前通道（或模拟器的本机测试后端）。
    static func origin(saved: String?) -> URL? {
        if let s = saved, let u = URL(string: s), ShellConfig.isAppOrigin(scheme: u.scheme ?? "", host: u.host ?? "", port: u.port) { return u }
        if let d = ShellConfig.devOrigin { return d }
        let u = ShellConfig.url(for: ShellConfig.channel, path: nil)
        return URL(string: OfflineStore.originString(u))
    }

    /// 回调在任意线程。nil = 没登录（或者取不到）。
    static func cookieHeader(for origin: URL, liveOnly: Bool = false, _ done: @escaping (String?) -> Void) {
        let account = OfflineStore.originString(origin)
        #if DEBUG && targetEnvironment(simulator)
        // 只在模拟器的 Debug 构建、并且连的是本机测试后端时：本机地址不在 App-Bound 域名单里，WebKit 不让原生读它的 Cookie，
        // 测试脚本用 `-NWEBBackupTestCookie name=value` 直接给（见 scripts/backup-sim-test.sh）。真机与 Release 构建里没有这段。
        if !liveOnly, let d = ShellConfig.devOrigin, OfflineStore.originString(d) == account, let c = ShellConfig.launchArgument("NWEBBackupTestCookie") {
            return done(c)
        }
        #endif
        DispatchQueue.main.async {
            if liveOnly && UIApplication.shared.applicationState != .active { return done(nil) }
            var finished = false
            let finish: (String?) -> Void = { h in
                guard !finished else { return }
                finished = true
                done(h)
            }
            let inBackground = UIApplication.shared.applicationState == .background
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in
                let probe = origin.appendingPathComponent("api/photos/backup/config")
                let picked = NativePlayer.cookies(all, matching: probe)
                if !picked.isEmpty {
                    let h = picked.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
                    if !liveOnly { Keychain.set(h, account: account) }
                    finish(h)
                } else if inBackground && !liveOnly {
                    finish(Keychain.get(account: account))
                } else {
                    finish(nil)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { finish(liveOnly ? nil : Keychain.get(account: account)) }
        }
    }

    /// 同步发一个小请求（只在引擎的串行队列里用，不在主线程）。
    static func request(_ method: String, _ origin: URL, _ path: String, cookie: String, json: Any? = nil, timeout: TimeInterval = 20, protocol2: Bool = false) -> (Int, Any?, [AnyHashable: Any]) {
        guard let url = URL(string: path, relativeTo: origin)?.absoluteURL else { return (0, nil, [:]) }
        var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        r.httpMethod = method
        if protocol2 { r.setValue("2", forHTTPHeaderField: PSCore.protocolHeader) }
        r.httpShouldHandleCookies = false
        r.setValue(cookie, forHTTPHeaderField: "Cookie")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let json, JSONSerialization.isValidJSONObject(json) {
            r.httpBody = try? JSONSerialization.data(withJSONObject: json)
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let sem = DispatchSemaphore(value: 0)
        var out: (Int, Any?, [AnyHashable: Any]) = (0, nil, [:])
        session.dataTask(with: r) { data, resp, _ in
            let h = resp as? HTTPURLResponse
            out = (h?.statusCode ?? 0, data.flatMap { try? JSONSerialization.jsonObject(with: $0) }, h?.allHeaderFields ?? [:])
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + timeout + 5)
        return out
    }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        return URLSession(configuration: c)
    }()
}
