import Foundation

@main struct DirectUploadTest {
    static func main() throws {
        func check(_ value: Bool) { precondition(value) }
        let proxy = URL(string: CommandLine.arguments[1])!
        let direct = URL(string: CommandLine.arguments[2])!
        let route = UploadRoute(monitorNetwork: false, directDomain: "example.test")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let original = dir.appendingPathComponent("original")
        let chunk = dir.appendingPathComponent("chunk")
        let bytes = Data((0..<200000).map { UInt8($0 % 251) })
        try bytes.write(to: original)
        func mode(_ m: String) throws {
            var r = URLRequest(url: proxy.appendingPathComponent("mode/" + m))
            r.httpMethod = "GET"
            _ = try BackupUpload.exchange(r)
            route.networkChanged(supportsIPv6: true)
        }
        func selected() -> URL {
            let sem = DispatchSemaphore(value: 0)
            var value = proxy
            DispatchQueue.global().async { value = route.base(for: proxy); sem.signal() }
            sem.wait()
            return value
        }
        func request(_ base: URL) -> URLRequest {
            var r = URLRequest(url: base.appendingPathComponent("api/photos/backup/assets"))
            r.httpMethod = "POST"
            r.setValue("fake=test-only", forHTTPHeaderField: "Cookie")
            return r
        }
        func prepare(_ base: URL, _ location: inout String?) throws -> BackupUpload.Prepared {
            var persisted: String?
            let p = try BackupUpload.prepare(request(base), file: original, size: Int64(bytes.count),
                location: location, chunk: chunk, persist: { persisted = $0 })
            location = persisted ?? location
            return p
        }
        func send(_ p: BackupUpload.Prepared) throws -> HTTPURLResponse {
            var r = p.request
            r.httpBody = try Data(contentsOf: p.file!)
            return try BackupUpload.exchange(r)
        }
        try mode("down")
        precondition(selected() == proxy)
        var a: String?
        try check(send(prepare(proxy, &a)).statusCode == 201)
        try mode("up")
        precondition(selected() == direct)
        var b: String?
        let p = try prepare(direct, &b)
        precondition(p.request.url?.port == direct.port) // Location's proxy host was not followed.
        try check(send(p).statusCode == 201)
        try mode("cut")
        precondition(selected() == direct)
        var c: String?
        let first = try prepare(direct, &c)
        do { _ = try send(first); fatalError("expected connection loss") } catch {}
        route.failed(direct: direct, origin: proxy)
        precondition(selected() == proxy)
        let resumed = try prepare(proxy, &c)
        precondition(resumed.request.value(forHTTPHeaderField: "Upload-Offset") == "8192")
        try check(Data(contentsOf: resumed.file!) == bytes.dropFirst(8192))
        try check(send(resumed).statusCode == 201)
        precondition(BackupUpload.locationPath("https://bad.test/api/photos/backup/uploads/abcdefghijklmnop?x=1") == nil)
        precondition(BackupUpload.locationPath("/api/photos/backup/uploads/../../secrets") == nil)
        precondition(!UploadRoute.canFallback(URLError(.networkConnectionLost)))
        precondition(UploadRoute.canFallback(URLError(.cannotConnectToHost)))
        print("PASS production UploadRoute + BackupUpload over real local HTTP; safe Location and non-replay checks")
    }
}
