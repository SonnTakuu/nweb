import Foundation

@main struct BackupUploadUnitTest {
    static func main() throws {
        func check(_ value: Bool) { precondition(value) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("source")
        let chunk = dir.appendingPathComponent("chunk")
        FileManager.default.createFile(atPath: file.path, contents: Data())
        let handle = try FileHandle(forWritingTo: file)
        let size = BackupUpload.chunkSize + 17
        try handle.truncate(atOffset: UInt64(size)); try handle.close()
        var r = URLRequest(url: URL(string: "https://nweb6.example.test/api/photos/backup/assets")!)
        r.httpMethod = "POST"
        r.setValue("fake=unit", forHTTPHeaderField: "Cookie")
        let path = "/api/photos/backup/uploads/abcdefghijklmnop"
        var offset: Int64 = 0
        var complete = false
        var calls = 0
        let exchange: BackupUpload.Exchange = { request in
            calls += 1
            precondition(request.value(forHTTPHeaderField: "Cookie") == "fake=unit")
            if request.httpMethod == "POST" {
                precondition(request.httpBody == Data())
                precondition(request.value(forHTTPHeaderField: "Upload-Length") == String(size))
                precondition(request.value(forHTTPHeaderField: "Upload-Incomplete") == "?1")
                return HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: nil,
                    headerFields: ["Location": "https://canonical.example.test" + path])!
            }
            precondition(request.url?.host == "nweb6.example.test")
            return HTTPURLResponse(url: request.url!, statusCode: 204, httpVersion: nil,
                headerFields: ["Upload-Offset": String(offset), "Upload-Complete": complete ? "?1" : "?0", "x-nweb-asset-id": "unit"])!
        }
        var saved: String?
        let first = try BackupUpload.prepare(r, file: file, size: size, location: nil, chunk: chunk,
            persist: { saved = $0 }, exchange: exchange)
        precondition(saved == path && calls == 2)
        precondition(first.request.value(forHTTPHeaderField: "Upload-Complete") == "?0")
        precondition(first.request.value(forHTTPHeaderField: "Upload-Incomplete") == "?1")
        try check(Data(contentsOf: first.file!).count == Int(BackupUpload.chunkSize))
        offset = BackupUpload.chunkSize
        let tail = try BackupUpload.prepare(r, file: file, size: size, location: saved, chunk: chunk,
            persist: { _ in fatalError("must not create a new session") }, exchange: exchange)
        precondition(tail.request.value(forHTTPHeaderField: "Upload-Complete") == "?1")
        try check(Data(contentsOf: tail.file!).count == 17)
        complete = true; offset = size
        let done = try BackupUpload.prepare(r, file: file, size: size, location: saved, chunk: chunk,
            persist: { _ in }, exchange: exchange)
        precondition(done.file == nil && done.assetId == "unit")
        offset = size + 1
        do { _ = try BackupUpload.prepare(r, file: file, size: size, location: saved, chunk: chunk, persist: { _ in }, exchange: exchange); fatalError("invalid offset accepted") }
        catch is BackupUpload.Failure {}

        // Older servers/proxies may expose the pre-rename header only.
        complete = false; offset = 0
        let legacy = try BackupUpload.prepare(r, file: file, size: size, location: saved, chunk: chunk,
            persist: { _ in }, exchange: { request in
                HTTPURLResponse(url: request.url!, statusCode: 204, httpVersion: nil,
                    headerFields: ["Upload-Offset": "0", "Upload-Incomplete": "?1"])!
            })
        precondition(legacy.request.value(forHTTPHeaderField: "Upload-Incomplete") == "?1")

        // A failed preflight must not mutate the source file or pretend that a
        // server-side session exists.
        do {
            _ = try BackupUpload.prepare(r, file: file, size: size, location: nil, chunk: chunk,
                persist: { _ in fatalError("offline preflight persisted a location") }, exchange: { _ in
                    throw URLError(.notConnectedToInternet)
                })
            fatalError("offline preflight unexpectedly succeeded")
        } catch let e as BackupUpload.Failure {
            precondition(e.status == 0)
        } catch {
            // URLSession errors are allowed to pass through; the engine maps
            // them to a transient retry path.
        }
        print("PASS BackupUpload unit: creation, canonical Location, bounded chunks, legacy headers, completed HEAD, invalid offset, offline preflight")
    }
}
