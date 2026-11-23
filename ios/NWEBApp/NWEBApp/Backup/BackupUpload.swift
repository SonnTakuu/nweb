import Foundation

/// 驱动 A 显式续传：先建空会话，后台会话只传有上限的 PATCH。
/// Location 只取受限路径；绝不跟着服务器返回的主机发送 Cookie。
enum BackupUpload {
    static let chunkSize: Int64 = 32 * 1024 * 1024
    struct Failure: Error {
        let status: Int
        /// The server uses this for resumable-upload conflicts (for example
        /// `offset_mismatch`).  Keep it with the status so the engine does not
        /// mistake a resume conflict for an account/auth failure.
        let xError: String?

        init(status: Int, xError: String? = nil) {
            self.status = status
            self.xError = xError
        }
    }
    struct Prepared {
        let request: URLRequest
        let file: URL?
        let location: String
        let assetId: String?
    }
    typealias Exchange = (URLRequest) throws -> HTTPURLResponse

    private static func isComplete(_ response: HTTPURLResponse) -> Bool {
        // The original Apple draft called this Upload-Incomplete.  The newer
        // draft renamed it Upload-Complete; accepting both keeps the client
        // compatible with either backend/proxy implementation.
        response.value(forHTTPHeaderField: "Upload-Complete") == "?1"
            || response.value(forHTTPHeaderField: "Upload-Incomplete") == "?0"
    }

    static func locationPath(_ value: String) -> String? {
        guard let c = URLComponents(string: value), c.query == nil, c.fragment == nil,
              c.user == nil, c.password == nil else { return nil }
        let prefix = "/api/photos/backup/uploads/"
        guard c.path.hasPrefix(prefix) else { return nil }
        let id = String(c.path.dropFirst(prefix.count))
        guard (16...64).contains(id.count), id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { return nil }
        return c.path
    }

    /// 调用方串行队列上执行。persist 在上传正文之前落盘，重启仍能 HEAD 同一会话。
    static func prepare(_ original: URLRequest, file: URL, size: Int64, location: String?,
                        chunk: URL, persist: (String) -> Void,
                        exchange: Exchange = exchange) throws -> Prepared {
        guard let base = original.url, size > 0 else { throw Failure(status: 400) }
        var path = location.flatMap(locationPath)
        if path == nil {
            var create = original
            create.setValue("0", forHTTPHeaderField: "Content-Length")
            create.setValue(String(size), forHTTPHeaderField: "Upload-Length")
            create.setValue("?0", forHTTPHeaderField: "Upload-Complete")
            create.setValue("?1", forHTTPHeaderField: "Upload-Incomplete")
            create.httpBody = Data()
            let response = try exchange(create)
            guard response.statusCode == 201,
                  let value = response.value(forHTTPHeaderField: "Location"), let p = locationPath(value) else {
                throw Failure(status: response.statusCode, xError: response.value(forHTTPHeaderField: "x-nweb-error"))
            }
            path = p
            persist(p)
        }
        guard let path, var c = URLComponents(url: base, resolvingAgainstBaseURL: false) else { throw Failure(status: 400) }
        c.path = path; c.query = nil; c.fragment = nil
        guard let url = c.url else { throw Failure(status: 400) }
        var head = original
        head.url = url; head.httpMethod = "HEAD"; head.httpBody = nil
        head.setValue(nil, forHTTPHeaderField: "Content-Length")
        let response = try exchange(head)
        guard response.statusCode == 204,
              let offsetValue = response.value(forHTTPHeaderField: "Upload-Offset"),
              let offset = Int64(offsetValue), offset >= 0, offset <= size else {
            throw Failure(status: response.statusCode, xError: response.value(forHTTPHeaderField: "x-nweb-error"))
        }
        if isComplete(response) {
            return Prepared(request: head, file: nil, location: path, assetId: response.value(forHTTPHeaderField: "x-nweb-asset-id"))
        }
        let length = min(chunkSize, size - offset)
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        try input.seek(toOffset: UInt64(offset))
        FileManager.default.createFile(atPath: chunk.path, contents: nil)
        let output = try FileHandle(forWritingTo: chunk)
        defer { try? output.close() }
        try output.truncate(atOffset: 0)
        var left = length
        while left > 0 {
            guard let data = try input.read(upToCount: Int(min(left, 1024 * 1024))), !data.isEmpty else { throw Failure(status: 400) }
            try output.write(contentsOf: data)
            left -= Int64(data.count)
        }
        var patch = original
        patch.url = url; patch.httpMethod = "PATCH"; patch.httpBody = nil
        patch.setValue(String(length), forHTTPHeaderField: "Content-Length")
        patch.setValue(String(size), forHTTPHeaderField: "Upload-Length")
        patch.setValue(String(offset), forHTTPHeaderField: "Upload-Offset")
        patch.setValue(offset + length == size ? "?1" : "?0", forHTTPHeaderField: "Upload-Complete")
        patch.setValue(offset + length == size ? "?0" : "?1", forHTTPHeaderField: "Upload-Incomplete")
        return Prepared(request: patch, file: chunk, location: path, assetId: nil)
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    }
    static func exchange(_ request: URLRequest) throws -> HTTPURLResponse {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false; c.httpCookieStorage = nil; c.urlCredentialStorage = nil
        c.timeoutIntervalForRequest = 15; c.timeoutIntervalForResource = 15
        let session = URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let sem = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var result: Result<HTTPURLResponse, Error> = .failure(Failure(status: 0))
        let task = session.dataTask(with: request) { _, response, error in
            lock.lock()
            if let error { result = .failure(error) }
            else if let response = response as? HTTPURLResponse { result = .success(response) }
            lock.unlock(); sem.signal()
        }
        task.resume()
        guard sem.wait(timeout: .now() + 16) == .success else { task.cancel(); throw Failure(status: 0) }
        lock.lock(); defer { lock.unlock() }
        return try result.get()
    }
}
