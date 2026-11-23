import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fputs("FAIL: \(message)\n", stderr); exit(1) }
}
func url(_ s: String) -> URL { URL(string: s)! }
func offMain<T>(_ body: @escaping () -> T) -> T {
    let semaphore = DispatchSemaphore(value: 0)
    var result: T!
    DispatchQueue.global().async { result = body(); semaphore.signal() }
    semaphore.wait()
    return result
}

@main struct Tests {
    static func main() {
        let dom = "example.test"
        let a = url("https://foo.example.test"), b = url("https://bar.example.test")
        let da = url("https://foo6.example.test"), db = url("https://bar6.example.test")
        expect(UploadRoute.candidate(origin: a, explicit: nil, directDomain: dom) == da, "single label")
        expect(UploadRoute.candidate(origin: a, explicit: nil, directDomain: nil) == nil, "no configured domain: nothing derived")
        expect(UploadRoute.candidate(origin: a, explicit: nil, directDomain: "") == nil, "empty domain: nothing derived")
        expect(UploadRoute.candidate(origin: url("https://foo.eu.example.test"), explicit: nil, directDomain: "eu.example.test") == url("https://foo6.eu.example.test"), "multi-label domain")
        expect(UploadRoute.candidate(origin: a, explicit: nil, directDomain: "eu.example.test") == nil, "other domain not derived")
        for name in ["https://a.b.example.test", "https://example.test", "https://foo.example", "http://foo.example.test"] {
            expect(UploadRoute.candidate(origin: url(name), explicit: nil, directDomain: dom) == nil, "reject derived \(name)")
        }
        for value in ["https://host/path", "https://user:pass@host", "https://host?q=x", "https://host/#x", "http://host", "", "https://"] {
            expect(UploadRoute.candidate(origin: a, explicit: value, directDomain: dom) == da, "ignore invalid explicit and derive \(value)")
        }
        for value in ["https://other.example:8443/", "https://bar6.example.test", "https://foo6.example.test.evil.test", "https://foo66.example.test", "https://foo.example.test"] {
            expect(UploadRoute.candidate(origin: a, explicit: value, directDomain: dom) == da, "reject unrelated host and derive")
        }
        expect(UploadRoute.candidate(origin: a, explicit: "https://foo6.example.test/", directDomain: dom) == da, "same-service explicit normalized")
        expect(UploadRoute.candidate(origin: url("https://app.example.test"), explicit: "https://app6.example.test", directDomain: dom) == url("https://app6.example.test"), "canary directBase accepted")
        expect(UploadRoute.candidate(origin: url("https://photos.example.org"), explicit: "https://photos6.example.org", directDomain: dom) == url("https://photos6.example.org"), "custom domain explicit same service")
        expect(UploadRoute.candidate(origin: url("https://photos.example.org"), explicit: "https://other.example.org", directDomain: dom) == nil, "custom domain unrelated rejected")
        expect(UploadRoute.isTimeout(URLError(.timedOut)) && !UploadRoute.canFallback(URLError(.timedOut)), "timeout suppresses but never replays")
        expect(!UploadRoute.isTimeout(NSError(domain: "other", code: NSURLErrorTimedOut)), "timeout domain")
        #if UPLOAD_ROUTE_TESTING
        expect(UploadRoute.candidate(origin: a, explicit: "http://localhost:1234", directDomain: dom) != nil, "test localhost")
        #else
        expect(UploadRoute.candidate(origin: a, explicit: "http://localhost:1234", directDomain: dom) == da, "production forbids localhost HTTP")
        #endif
        // Brand without a configured domain: nothing is derived, explicit directBase still works.
        expect(UploadRoute.candidate(origin: a, explicit: "https://foo6.example.test", directDomain: nil) == da, "no rule: explicit still accepted")
        expect(UploadRoute.candidate(origin: a, explicit: "https://bad.example", directDomain: nil) == nil, "no rule: bad explicit gives nil")
        expect(UploadRoute.candidate(origin: url("https://app.other.test"), explicit: nil, directDomain: dom) == nil, "rule ignores other domains")
        var now = Date(timeIntervalSince1970: 1000)
        var count: [String: Int] = [:]
        var healthy = true
        let route = UploadRoute(clock: { now }, request: { u, method in
            let key = "\(method) \(u.host!)"
            count[key, default: 0] += 1
            if method == "GET" { expect(u.path == "/api/config", "config path"); return (Data("{}".utf8), 200) }
            expect(method == "HEAD" && u.path == "/api/health", "HEAD health path")
            return (Data(), healthy ? 200 : 503)
        }, monitorNetwork: false, directDomain: dom)
        expect(offMain { route.base(for: a) } == a && count.isEmpty, "IPv4 avoids requests")
        route.networkChanged(supportsIPv6: true)
        expect(offMain { route.base(for: a) } == da, "healthy direct")
        expect(offMain { route.base(for: a) } == da && count["HEAD foo6.example.test"] == 1 && count["GET foo.example.test"] == 1, "cache hit")
        expect(offMain { route.base(for: b) } == db, "second origin")
        route.failed(direct: da, origin: b)
        expect(offMain { route.base(for: a) } == da, "unrelated failure ignored")
        route.failed(direct: da, origin: a)
        expect(offMain { route.base(for: a) } == a, "failure fallback")
        expect(offMain { route.base(for: b) } == db, "failure isolated")
        now.addTimeInterval(181)
        healthy = false
        expect(offMain { route.base(for: a) } == a && count["HEAD foo6.example.test"] == 2 && count["GET foo.example.test"] == 2, "expiry and unhealthy")
        healthy = true
        expect(offMain { route.base(for: a) } == a && count["HEAD foo6.example.test"] == 2, "negative cache")
        route.networkChanged(supportsIPv6: true)
        expect(offMain { route.base(for: a) } == da && count["HEAD foo6.example.test"] == 3, "network change invalidates")
        route.networkChanged(supportsIPv6: false)
        expect(offMain { route.base(for: a) } == a, "IPv6 loss")
        let invalid = UploadRoute(request: { _, method in
            method == "GET" ? (Data("{\"directBase\":\"http://bad\"}".utf8), 200) : (Data(), 200)
        }, monitorNetwork: false, directDomain: dom)
        invalid.networkChanged(supportsIPv6: true)
        expect(offMain { invalid.base(for: a) } == da, "invalid field ignored; use derived host")
        let explicit = UploadRoute(request: { _, method in
            method == "GET" ? (Data("{\"directBase\":\"https://foo6.example.test/\"}".utf8), 200) : (Data(), 200)
        }, monitorNetwork: false, directDomain: dom)
        explicit.networkChanged(supportsIPv6: true)
        expect(offMain { explicit.base(for: a) } == da, "config explicit route")
        expect(offMain { explicit.base(for: b) } == db, "other service cannot use explicit host")
        explicit.failed(direct: da, origin: a)
        expect(offMain { explicit.base(for: a) } == a, "normalized explicit failure cached")
        expect(offMain { explicit.base(for: b) } == db, "failure does not affect other origin")
        let started = DispatchSemaphore(value: 0), proceed = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
        let racing = UploadRoute(request: { _, method in
            if method == "HEAD" { started.signal(); proceed.wait() }
            return (method == "GET" ? Data("{}".utf8) : Data(), 200)
        }, monitorNetwork: false, directDomain: dom)
        racing.networkChanged(supportsIPv6: true)
        var raceResult: URL?
        DispatchQueue.global().async { raceResult = racing.base(for: a); finished.signal() }
        started.wait(); racing.networkChanged(supportsIPv6: false); proceed.signal(); finished.wait()
        expect(raceResult == a, "old probe cannot survive network change")
        print("direct-route tests passed")
    }
}
