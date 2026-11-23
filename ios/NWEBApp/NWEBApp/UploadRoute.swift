import Foundation
import Network

/// Synchronous selector. Call from a background thread, never the main thread.
final class UploadRoute {
    static let shared = UploadRoute()
    static let usablePathChanged = Notification.Name("NWEBUploadPathAvailable")
    private struct Entry<T> { let value: T; let expires: Date }
    private let lock = NSLock()
    private var configs: [URL: Entry<URL?>] = [:]
    private struct RouteKey: Hashable { let origin: URL; let direct: URL }
    private var probes: [RouteKey: Entry<Bool>] = [:]
    private var generation = 0
    private var failures: [RouteKey: Int] = [:]
    private var ipv6 = false
    private let clock: () -> Date
    private let request: (URL, String) -> (Data, Int)?
    private var monitor: NWPathMonitor?
    private let ttl: TimeInterval = 180
    private let directDomain: String?

    init(clock: @escaping () -> Date = Date.init,
         request: @escaping (URL, String) -> (Data, Int)? = UploadRoute.fetch,
         monitorNetwork: Bool = true,
         directDomain: String? = UploadRoute.configuredDirectDomain) {
        self.directDomain = directDomain
        self.clock = clock
        self.request = request
        if monitorNetwork {
            let monitor = NWPathMonitor()
            self.monitor = monitor
            monitor.pathUpdateHandler = { [weak self] path in
                self?.networkChanged(supportsIPv6: path.status == .satisfied && path.supportsIPv6)
                if path.status == .satisfied {
                    NotificationCenter.default.post(name: Self.usablePathChanged, object: nil)
                }
            }
            monitor.start(queue: DispatchQueue(label: "UploadRoute.path"))
        }
    }
    deinit { monitor?.cancel() }

    /// Non-resumable POSTs may only be replayed when connection establishment failed.
    static func canFallback(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain == NSURLErrorDomain && [NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed,
            NSURLErrorCannotConnectToHost, NSURLErrorNotConnectedToInternet, NSURLErrorSecureConnectionFailed,
            NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate].contains(e.code)
    }

    /// A timeout has an unknown POST result: suppress direct for later uploads, never replay it.
    static func isTimeout(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain == NSURLErrorDomain && e.code == NSURLErrorTimedOut
    }

    static func rehost(_ request: URLRequest, base: URL) -> URLRequest {
        guard let url = request.url, var c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let b = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return request }
        c.scheme = b.scheme; c.host = b.host; c.port = b.port
        var r = request; r.url = c.url
        return r
    }

    func networkChanged(supportsIPv6: Bool) {
        lock.lock(); defer { lock.unlock() }
        ipv6 = supportsIPv6
        generation += 1
        probes.removeAll()
        configs.removeAll()
        failures.removeAll()
    }

    func base(for origin: URL) -> URL {
        precondition(!Thread.isMainThread, "UploadRoute.base must run off the main thread")
        lock.lock()
        guard ipv6 else { lock.unlock(); return origin }
        let epoch = generation
        let config = configs[origin].flatMap { $0.expires > clock() ? $0 : nil }
        lock.unlock()
        let direct: URL?
        if let config = config {
            direct = config.value
        } else {
            let json: [String: Any]
            if let configURL = Self.endpoint(origin, path: "/api/config"),
               let (data, status) = request(configURL, "GET"), (200..<300).contains(status),
               let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] { json = value }
            else { json = [:] }
            direct = Self.candidate(origin: origin, explicit: json["directBase"] as? String, directDomain: directDomain)
            lock.lock()
            guard generation == epoch, ipv6 else { lock.unlock(); return origin }
            if configs[origin] == nil && configs.count >= 16 {
                configs.removeAll(); probes.removeAll(); failures.removeAll()
            }
            configs[origin] = Entry(value: direct, expires: clock().addingTimeInterval(ttl))
            lock.unlock()
        }
        guard let target = direct, let health = Self.endpoint(target, path: "/api/health") else { return origin }
        lock.lock()
        guard generation == epoch, ipv6 else { lock.unlock(); return origin }
        let key = RouteKey(origin: origin, direct: target)
        let revision = failures[key, default: 0]
        if let cached = probes[key], cached.expires > clock() {
            let result = cached.value ? target : origin
            lock.unlock(); return result
        }
        lock.unlock()
        let healthy = request(health, "HEAD").map { (200..<300).contains($0.1) } ?? false
        lock.lock(); defer { lock.unlock() }
        guard generation == epoch, ipv6, failures[key, default: 0] == revision else { return origin }
        probes[key] = Entry(value: healthy, expires: clock().addingTimeInterval(ttl))
        return healthy ? target : origin
    }

    func failed(direct: URL, origin: URL) {
        lock.lock(); defer { lock.unlock() }
        // Ignore failures for routes that do not belong to this origin.
        guard configs[origin]?.value == direct else { return }
        let key = RouteKey(origin: origin, direct: direct)
        failures[key, default: 0] += 1
        probes[key] = Entry(value: false, expires: clock().addingTimeInterval(ttl))
    }

    /// Brand setting (Info.plist `NWEBDirectDomain`, from `NWEB_DIRECT_DOMAIN`): the parent domain whose
    /// single-label hosts get a derived direct host `<label>6.<domain>`. Unset = nothing is derived.
    static var configuredDirectDomain: String? {
        let value = (Bundle.main.object(forInfoDictionaryKey: "NWEBDirectDomain") as? String)?
            .trimmingCharacters(in: .whitespaces).lowercased()
        return value?.isEmpty == false ? value : nil
    }

    static func candidate(origin: URL, explicit: String?, directDomain: String? = UploadRoute.configuredDirectDomain) -> URL? {
        let derived: URL? = {
            guard let domain = directDomain, !domain.isEmpty,
                  let host = origin.host?.lowercased(), origin.scheme?.lowercased() == "https" else { return nil }
            let parts = host.split(separator: ".", omittingEmptySubsequences: false)
            let domainParts = domain.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == domainParts.count + 1, !parts[0].isEmpty, Array(parts.dropFirst()) == domainParts else { return nil }
            return URL(string: "https://\(parts[0])6.\(domain)")
        }()
        if let explicit = explicit {
            guard var components = URLComponents(string: explicit),
                  let scheme = components.scheme?.lowercased(), let host = components.host, !host.isEmpty,
                  components.user == nil, components.password == nil,
                  components.query == nil, components.fragment == nil,
                  components.path.isEmpty || components.path == "/" else { return derived }
            let parts = origin.host?.lowercased().split(separator: ".", omittingEmptySubsequences: false) ?? []
            let expected = parts.count >= 2 && !parts[0].isEmpty
                ? "\(parts[0])6." + parts.dropFirst().joined(separator: ".") : nil
            var allowed = scheme == "https" && origin.scheme?.lowercased() == "https" && host.lowercased() == expected
            #if UPLOAD_ROUTE_TESTING
            allowed = allowed || (scheme == "http" && host.lowercased() == "localhost")
            #endif
            components.path = ""
            guard allowed, let url = components.url else { return derived }
            return url
        }
        return derived
    }

    private static func endpoint(_ base: URL, path: String) -> URL? {
        guard var c = URLComponents(url: base, resolvingAgainstBaseURL: false),
              let scheme = c.scheme?.lowercased(), (scheme == "https" || scheme == "http"),
              c.host != nil, c.user == nil, c.password == nil else { return nil }
        c.path = path; c.query = nil; c.fragment = nil
        return c.url
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
                completionHandler(.performDefaultHandling, nil)
            } else { completionHandler(.cancelAuthenticationChallenge, nil) }
        }
    }
    private static func fetch(_ url: URL, _ method: String) -> (Data, Int)? {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 3
        configuration.timeoutIntervalForResource = 3
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        let semaphore = DispatchSemaphore(value: 0)
        let resultLock = NSLock()
        var result: (Data, Int)?
        let task = session.dataTask(with: req) { data, response, error in
            resultLock.lock()
            if error == nil, let response = response as? HTTPURLResponse {
                result = (data ?? Data(), response.statusCode)
            }
            resultLock.unlock()
            semaphore.signal()
        }
        task.resume()
        if semaphore.wait(timeout: .now() + 3) == .timedOut { task.cancel(); return nil }
        resultLock.lock(); defer { resultLock.unlock() }
        return result
    }
}
