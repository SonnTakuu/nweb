import Foundation

/// 视频发布的持久后台传输单元。
///
/// 输入先复制进 Application Support，Cookie 只放钥匙串，状态 JSON 不保存密钥。
/// 所有请求（建草稿、分片、complete、cover、publish、未知 publish 结果核对）都
/// 走同一个系统后台会话。写请求从文件上传，回执核对使用下载任务。App 被系统回收
/// 后，系统仍能传完已经排队的请求；重新启动只按持久状态和 taskDescription 接回。
// Mutable state is confined to queue, also the serial delegate queue for the session.
final class VideoPublishUpload: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate, @unchecked Sendable {
    static let shared = VideoPublishUpload()

    /// AppDelegate 的 `handleEventsForBackgroundURLSession` 应识别这个值。
    static var sessionIdentifier: String {
        (Bundle.main.bundleIdentifier ?? "app") + ".video-publish"
    }

    static func handlesBackgroundSession(_ identifier: String) -> Bool {
        identifier == sessionIdentifier
    }

    private static let serverChunkSize: Int64 = 8 * 1024 * 1024
    private static let maxConcurrentChunks = 1
    private static let maxCoverBytes: Int64 = 20 * 1024 * 1024
    private let queue = DispatchQueue(label: "nweb.video.publish.upload", qos: .utility)
    private let fileManager = FileManager.default
    private let root: URL
    private let filesURL: URL
    private let stateURL: URL

    private var loaded = false
    private var stateUsable = true
    private var records: [String: Record] = [:]
    private var backgroundCompletions: [String: () -> Void] = [:]
    private var feedbackAt: [String: Date] = [:]
    private var responseBodies: [Int: Data] = [:]
    // Feedback and system-session completion are settled by the state reducer after
    // the server acknowledgement, not merely when URLSession reports a transfer end.
    private var pendingFeedback: Set<String> = []
    private var receivedSystemFinish = false

    private lazy var backgroundSession: URLSession = {
        let configuration = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.httpMaximumConnectionsPerHost = Self.maxConcurrentChunks
        configuration.timeoutIntervalForRequest = 120
        configuration.timeoutIntervalForResource = 7 * 24 * 3600
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        delegateQueue.underlyingQueue = queue
        return URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
    }()

    private override init() {
        let base = Self.fileManagerStatic.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        root = base.appendingPathComponent("NWEBVideoPublish", isDirectory: true)
        filesURL = root.appendingPathComponent("files", isDirectory: true)
        stateURL = root.appendingPathComponent("state.json")
        super.init()
    }

    // MARK: AppDelegate lifecycle

    /// `application(_:didFinishLaunchingWithOptions:)` 中调用一次。
    func start() {
        queue.async {
            self.loadLocked()
            _ = self.backgroundSession
            let previousTokens = Set(self.records.values.flatMap { $0.activeTasks.values.map(\.token) })
            self.backgroundSession.getAllTasks { tasks in
                self.queue.async {
                    self.reconcileTasksLocked(tasks, previousTokens: previousTokens)
                    self.resumeLocked()
                }
            }
        }
    }

    /// `application(_:handleEventsForBackgroundURLSession:completionHandler:)` 调用。
    func attachBackgroundEvents(identifier: String, completion: @escaping () -> Void) {
        guard Self.handlesBackgroundSession(identifier) else { return }
        queue.async {
            self.loadLocked()
            self.backgroundCompletions[identifier] = completion
            self.deliverBackgroundCompletionIfReady()
            _ = self.backgroundSession
            let previousTokens = Set(self.records.values.flatMap { $0.activeTasks.values.map(\.token) })
            self.backgroundSession.getAllTasks { tasks in
                self.queue.async {
                    self.reconcileTasksLocked(tasks, previousTokens: previousTokens)
                    self.resumeLocked()
                }
            }
        }
    }

    // MARK: Public enqueue

    /// 返回本地任务 id。返回前视频、封面、状态和 Cookie 已经安全接管；原 URL 可由调用方释放。
    @discardableResult
    func enqueue(origin: URL,
                 cookie: String,
                 movie: URL,
                 fileName: String,
                 coverJPEG: URL,
                 libraryID: String,
                 metadata: [String: Any]) async throws -> String {
        let id = UUID().uuidString.lowercased()
        let title = Self.title(from: metadata, fileName: fileName)
        let originURL = try Self.validatedOrigin(origin)
        let cookieValue = try Self.validatedCookie(cookie)
        let safeName = try Self.validatedFileName(fileName)
        guard !libraryID.isEmpty, libraryID.count <= 200 else { throw InputError.badLibrary }
        let metadataJSON = try Self.publishBody(metadata: metadata)
        var handedOff: Handoff?
        let queueError: String?

        // 这是前台确认时的同步反馈；后续进度在后台回调里更新。
        VideoPublishFeedback.start(id: id, title: title)

        do {
            let handoff = try await Self.copyInputsAsync(id: id, movie: movie, coverJPEG: coverJPEG, filesURL: filesURL)
            handedOff = handoff
            // Do not inherit the source mtime: the same movie with a new cover or
            // metadata must create a separate server draft. Microseconds keep the
            // resumable key unique while remaining a safe JSON integer.
            let lastModified = Int64((Date().timeIntervalSince1970 * 1_000_000).rounded())
            let record = Record(id: id,
                                origin: originURL.absoluteString,
                                fileName: safeName,
                                libraryID: libraryID,
                                title: title,
                                moviePath: handoff.moviePath,
                                coverPath: handoff.coverPath,
                                size: handoff.movieSize,
                                lastModified: lastModified,
                                metadataJSON: metadataJSON,
                                phase: Phase.creating.rawValue,
                                createdAt: Date().timeIntervalSince1970,
                                updatedAt: Date().timeIntervalSince1970)
            try VideoPublishCredentialStore.set(cookieValue, account: Self.cookieAccount(id))
            queueError = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String?, Error>) in
                self.queue.async {
                    do {
                        self.loadLocked()
                        self.records[id] = record
                        try self.saveLocked()
                        self.submitForPhaseLocked(id)
                        continuation.resume(returning: self.records[id]?.errorMessage)
                    } catch {
                        self.records.removeValue(forKey: id)
                        continuation.resume(throwing: error)
                    }
                }
            }

        } catch {
            if let handedOff { Self.removeOwnedFiles(moviePath: handedOff.moviePath, coverPath: handedOff.coverPath) }
            VideoPublishCredentialStore.remove(account: Self.cookieAccount(id))
            await VideoPublishFeedback.finish(id: id, title: title, success: false, message: Self.message(for: error))
            throw error
        }
        if let queueError {
            throw NSError(domain: "VideoPublish", code: 1, userInfo: [NSLocalizedDescriptionKey: queueError])
        }
        return id
    }

    // MARK: State model

    enum Phase: String {
        case creating, uploading, reconciling, completing, covering, publishing, accepted, failed
    }

    enum Operation: String {
        case create, chunk, reconcile, complete, cover, publish
    }

    private struct Transfer: Codable {
        var operation: String
        var token: String
        var index: Int?
        var expectedBytes: Int64
        var bodyPath: String
    }

    private struct Record: Codable {
        var id: String
        var serverUploadID: String?
        var serverItemID: String?
        var origin: String
        var fileName: String
        var libraryID: String
        var title: String
        var moviePath: String
        var coverPath: String
        var size: Int64
        var lastModified: Int64?
        var metadataJSON: Data
        var phase: String
        var chunkSize: Int64 = VideoPublishUpload.serverChunkSize
        var totalChunks: Int = 0
        var received: [Int] = []
        var activeTasks: [String: Transfer] = [:]
        var retryCount: Int = 0
        var retryAt: Double?
        var errorMessage: String?
        var createdAt: Double
        var updatedAt: Double
    }

    private struct State: Codable {
        var version = 1
        var records: [String: Record] = [:]
    }

    private func phase(_ record: Record) -> Phase { Phase(rawValue: record.phase) ?? .failed }

    private func loadLocked() {
        guard !loaded else { return }
        do {
            let data = try Data(contentsOf: stateURL)
            let state = try JSONDecoder().decode(State.self, from: data)
            guard state.version == 1 else { throw CocoaError(.fileReadCorruptFile) }
            records = state.records
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            records = [:]
        } catch {
            // A locked or unreadable ledger must not be replaced by an empty queue.
            stateUsable = false
            return
        }
        stateUsable = true
        loaded = true
    }

    private func saveLocked() throws {
        guard stateUsable else { throw CocoaError(.fileWriteNoPermission) }
        try fileManager.createDirectory(at: filesURL, withIntermediateDirectories: true)
        try JSONEncoder().encode(State(records: records)).write(to: stateURL, options: .atomic)
    }

    private func resumeLocked() {
        loadLocked()
        for id in Array(records.keys) {
            guard let record = records[id] else { continue }
            if phase(record) == .publishing && record.activeTasks.isEmpty {
                updateLocked(id) { $0.phase = Phase.reconciling.rawValue }
            }
            if record.activeTasks.isEmpty { submitForPhaseLocked(id) }
        }
    }

    private func updateLocked(_ id: String, _ change: (inout Record) -> Void) {
        guard var record = records[id] else { return }
        change(&record)
        record.updatedAt = Date().timeIntervalSince1970
        records[id] = record
        try? saveLocked()
    }

    private func cleanupLocked(_ record: Record) {
        Self.removeOwnedFiles(moviePath: record.moviePath, coverPath: record.coverPath)
        VideoPublishCredentialStore.remove(account: Self.cookieAccount(record.id))
    }

    // MARK: State machine / task submission

    private func submitForPhaseLocked(_ id: String) {
        guard let record = records[id], record.activeTasks.isEmpty else { return }
        switch phase(record) {
        case .creating:
            var body: [String: Any] = ["fileName": record.fileName, "size": record.size, "libraryId": record.libraryID]
            if let lastModified = record.lastModified { body["lastModified"] = lastModified }
            submitControlLocked(id: id, operation: .create, method: "POST", path: "/api/videos/uploads", body: try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), contentType: "application/json")
        case .uploading:
            submitNextChunkLocked(id)
        case .reconciling:
            guard let serverID = record.serverUploadID else { updateLocked(id) { $0.phase = Phase.creating.rawValue }; submitForPhaseLocked(id); return }
            submitControlLocked(id: id, operation: .reconcile, method: "GET", path: uploadPath(serverID), body: Data(), contentType: nil)
        case .completing:
            guard let serverID = record.serverUploadID else { failLocked(id, error: TransportError.badResponse); return }
            submitControlLocked(id: id, operation: .complete, method: "POST", path: uploadPath(serverID) + "/complete", body: Data(), contentType: nil)
        case .covering:
            guard let serverID = record.serverUploadID else { failLocked(id, error: TransportError.badResponse); return }
            submitControlLocked(id: id, operation: .cover, method: "PUT", path: uploadPath(serverID) + "/cover", bodyFile: record.coverPath, contentType: "image/jpeg")
        case .publishing:
            // A missing publish callback is unknown, not a permission to replay POST.
            // On a normal transition from cover, the cover handler changes phase to
            // publishing and submits this POST; after restart it first becomes reconcile.
            guard let serverID = record.serverUploadID else { failLocked(id, error: TransportError.badResponse); return }
            submitControlLocked(id: id, operation: .publish, method: "POST", path: uploadPath(serverID) + "/publish",
                                body: record.metadataJSON, contentType: "application/json")
        case .accepted, .failed:
            finishTerminalLocked(id)
        }
    }

    private func submitNextChunkLocked(_ id: String) {
        guard var record = records[id], phase(record) == .uploading,
              record.activeTasks.isEmpty, let serverID = record.serverUploadID else { return }
        let total = max(1, record.totalChunks > 0 ? record.totalChunks : Int((record.size + record.chunkSize - 1) / record.chunkSize))
        record.totalChunks = total
        let received = Set(record.received)
        guard let index = (0..<total).first(where: { !received.contains($0) }) else {
            record.phase = Phase.completing.rawValue
            records[id] = record
            try? saveLocked()
            submitForPhaseLocked(id)
            return
        }
        do {
            let chunkPath = try makeChunkLocked(record: record, index: index)
            submitControlLocked(id: id,
                                operation: .chunk,
                                method: "PUT",
                                path: uploadPath(serverID) + "/chunks/\(index)",
                                bodyFile: chunkPath,
                                contentType: "application/octet-stream",
                                index: index,
                                expectedBytes: Self.chunkLength(size: record.size, chunkSize: record.chunkSize, index: index))
        } catch {
            failLocked(id, error: error)
        }
    }

    private func submitControlLocked(id: String,
                                     operation: Operation,
                                     method: String,
                                     path: String,
                                     body: Data?,
                                     contentType: String?,
                                     index: Int? = nil,
                                     expectedBytes: Int64 = 0) {
        guard let record = records[id] else { return }
        let bodyPath: String
        do {
            bodyPath = try writeRequestBodyLocked(record: record, operation: operation, body: body)
            try submitTaskLocked(id: id, operation: operation, method: method, path: path,
                                 bodyPath: bodyPath, contentType: contentType, index: index, expectedBytes: expectedBytes)
        } catch {
            failLocked(id, error: error)
        }
    }

    private func submitControlLocked(id: String,
                                     operation: Operation,
                                     method: String,
                                     path: String,
                                     bodyFile: String,
                                     contentType: String?,
                                     index: Int? = nil,
                                     expectedBytes: Int64 = 0) {
        do {
            try submitTaskLocked(id: id, operation: operation, method: method, path: path,
                                 bodyPath: bodyFile, contentType: contentType, index: index, expectedBytes: expectedBytes)
        } catch {
            failLocked(id, error: error)
        }
    }

    private func submitTaskLocked(id: String,
                                  operation: Operation,
                                  method: String,
                                  path: String,
                                  bodyPath: String,
                                  contentType: String?,
                                  index: Int?,
                                  expectedBytes: Int64) throws {
        guard var record = records[id],
              let cookie = VideoPublishCredentialStore.get(account: Self.cookieAccount(id)),
              !cookie.isEmpty,
              let url = endpoint(origin: record.origin, path: path) else { throw CredentialError.unavailable }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        let token = UUID().uuidString.lowercased()
        let task: URLSessionTask
        if operation == .reconcile {
            task = backgroundSession.downloadTask(with: request)
        } else {
            task = backgroundSession.uploadTask(with: request, fromFile: URL(fileURLWithPath: bodyPath))
        }
        if let retryAt = record.retryAt { task.earliestBeginDate = Date(timeIntervalSince1970: retryAt) }
        task.taskDescription = [id, operation.rawValue, token].joined(separator: "|")
        record.activeTasks[String(task.taskIdentifier)] = Transfer(operation: operation.rawValue, token: token, index: index, expectedBytes: expectedBytes, bodyPath: bodyPath)
        records[id] = record
        try saveLocked()
        task.resume()
    }

    private func writeRequestBodyLocked(record: Record, operation: Operation, body: Data?) throws -> String {
        let directory = URL(fileURLWithPath: record.moviePath).deletingLastPathComponent().appendingPathComponent("requests", isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        let path = directory.appendingPathComponent("\(operation.rawValue)-\(UUID().uuidString).body")
        try (body ?? Data()).write(to: path, options: .atomic)
        return path.path
    }

    private func makeChunkLocked(record: Record, index: Int) throws -> String {
        let directory = URL(fileURLWithPath: record.moviePath).deletingLastPathComponent().appendingPathComponent("chunks", isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        let destination = directory.appendingPathComponent("\(index).part")
        try? fileManager.removeItem(at: destination)
        fileManager.createFile(atPath: destination.path, contents: nil)
        let input = try FileHandle(forReadingFrom: URL(fileURLWithPath: record.moviePath))
        let output = try FileHandle(forWritingTo: destination)
        defer { try? input.close(); try? output.close() }
        try input.seek(toOffset: UInt64(Int64(index) * record.chunkSize))
        var remaining = Self.chunkLength(size: record.size, chunkSize: record.chunkSize, index: index)
        while remaining > 0 {
            guard let data = try input.read(upToCount: Int(min(remaining, 1024 * 1024))), !data.isEmpty else { throw InputError.movieReadFailed }
            try output.write(contentsOf: data)
            remaining -= Int64(data.count)
        }
        return destination.path
    }

    // MARK: URLSession delegate / reconnect

    static func parseDescription(_ value: String) -> (id: String, operation: String, token: String)? {
        let pieces = value.split(separator: "|", maxSplits: 2).map(String.init)
        guard pieces.count == 3, UUID(uuidString: pieces[0]) != nil, Operation(rawValue: pieces[1]) != nil, UUID(uuidString: pieces[2]) != nil else { return nil }
        return (pieces[0], pieces[1], pieces[2])
    }

    private func reconcileTasksLocked(_ tasks: [URLSessionTask], previousTokens: Set<String>) {
        loadLocked()
        guard stateUsable else { return }
        var seenTokens = Set<String>()
        for task in tasks {
            guard let description = task.taskDescription, let parsed = Self.parseDescription(description), var record = records[parsed.id],
                  let transfer = record.activeTasks.first(where: { $0.value.token == parsed.token })?.value else {
                task.cancel()
                continue
            }
            guard transfer.operation == parsed.operation else { task.cancel(); continue }
            if task.state == .suspended { task.resume() }
            if let oldKey = record.activeTasks.first(where: { $0.value.token == parsed.token })?.key {
                record.activeTasks.removeValue(forKey: oldKey)
            }
            record.activeTasks[String(task.taskIdentifier)] = transfer
            records[parsed.id] = record
            seenTokens.insert("\(parsed.id)|\(parsed.token)")
        }
        for id in Array(records.keys) {
            guard var record = records[id] else { continue }
            let stale = record.activeTasks.filter { previousTokens.contains($0.value.token) && !seenTokens.contains("\(id)|\($0.value.token)") }.map(\.key)
            if !stale.isEmpty {
                for key in stale {
                    if let transfer = record.activeTasks.removeValue(forKey: key), transfer.bodyPath != record.coverPath {
                        try? fileManager.removeItem(atPath: transfer.bodyPath)
                    }
                }
                if record.serverUploadID != nil { record.phase = Phase.reconciling.rawValue }
                records[id] = record
            }
        }
        try? saveLocked()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard let description = task.taskDescription, let parsed = Self.parseDescription(description),
              parsed.operation == Operation.chunk.rawValue, let record = records[parsed.id],
              let transfer = record.activeTasks[String(task.taskIdentifier)] else { return }
        let fraction = Double(min(totalBytesSent, transfer.expectedBytes)) / Double(record.size)
        emitProgressLocked(parsed.id, progress: min(0.95, progress(record) + 0.95 * fraction), force: false)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        responseBodies[dataTask.taskIdentifier, default: Data()].append(data)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        // The system removes this file when the delegate returns.
        responseBodies[downloadTask.taskIdentifier] = try? Data(contentsOf: location)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        // The session's serial delegate queue already runs on queue.
        let body = responseBodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        guard let description = task.taskDescription, let parsed = Self.parseDescription(description),
              var record = records[parsed.id], let transfer = record.activeTasks[String(task.taskIdentifier)],
              transfer.token == parsed.token, let operation = Operation(rawValue: transfer.operation) else { return }
        record.activeTasks.removeValue(forKey: String(task.taskIdentifier))
        if transfer.bodyPath != record.coverPath { try? fileManager.removeItem(atPath: transfer.bodyPath) }
        records[record.id] = record
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        guard error == nil, (200...299).contains(status) else {
            let info = (try? Self.object(body))?["error"] as? [String: Any]
            handleTaskErrorLocked(id: record.id, operation: operation, status: status, code: info?["code"] as? String)
            return
        }
        do {
            if operation == .chunk || operation == .create { record.retryCount = 0 }
            record.retryAt = nil
            try applySuccessLocked(record: &record, operation: operation, index: transfer.index, body: body)
            records[record.id] = record
            try saveLocked()
            submitForPhaseLocked(record.id)
        } catch TransportError.badResponse where operation == .publish || operation == .complete || operation == .chunk {
            handleTaskErrorLocked(id: record.id, operation: operation, status: 0, code: nil)
        } catch {
            failLocked(record.id, error: error)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        receivedSystemFinish = true
        deliverBackgroundCompletionIfReady()
    }

    private func deliverBackgroundCompletionIfReady() {
        guard receivedSystemFinish, pendingFeedback.isEmpty,
              let completion = backgroundCompletions.removeValue(forKey: Self.sessionIdentifier) else { return }
        receivedSystemFinish = false
        DispatchQueue.main.async { completion() }
    }

    static func nextPhase(after operation: Operation, status: String) throws -> Phase {
        switch (operation, status) {
        case (.create, "uploading"), (.chunk, "uploading"),
             (.reconcile, "uploading"): return .uploading
        case (.complete, "pending"), (.reconcile, "pending"): return .covering
        case (.cover, "pending"): return .publishing
        case (.publish, "publishing"), (.publish, "published"),
             (.reconcile, "publishing"), (.reconcile, "published"): return .accepted
        default: throw TransportError.badResponse
        }
    }

    private func applySuccessLocked(record: inout Record, operation: Operation, index: Int?, body: Data) throws {
        if operation == .chunk {
            let receipt = try Self.object(body)
            guard let index, receipt["receivedBytes"] is NSNumber, receipt["totalChunks"] as? Int == record.totalChunks
            else { throw TransportError.badResponse }
            if !record.received.contains(index) { record.received.append(index) }
            record.phase = try Self.nextPhase(after: operation, status: "uploading").rawValue
            emitProgressLocked(record.id, progress: progress(record), force: true)
            return
        }
        let upload = try Self.uploadObject(body)
        guard let status = upload["status"] as? String, let serverID = upload["id"] as? String else {
            throw TransportError.badResponse
        }
        if operation == .create {
            guard !serverID.isEmpty, serverID.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil
            else { throw TransportError.badResponse }
            record.serverUploadID = serverID
        }
        guard serverID == record.serverUploadID else { throw TransportError.badResponse }
        if operation == .create || operation == .reconcile {
            guard let chunkSize = upload["chunkSize"] as? Int64, chunkSize > 0, chunkSize <= Self.serverChunkSize,
                  let total = upload["totalChunks"] as? Int, total == Int((record.size - 1) / chunkSize + 1),
                  let received = upload["received"] as? [Int], received.allSatisfy({ (0..<total).contains($0) })
            else { throw TransportError.badResponse }
            record.chunkSize = chunkSize
            record.totalChunks = total
            record.received = Array(Set(received)).sorted()
        }
        record.phase = try Self.nextPhase(after: operation, status: status).rawValue
        if status == "published" { record.serverItemID = upload["itemId"] as? String }
        if operation == .complete { emitProgressLocked(record.id, progress: 0.96, force: true) }
        if operation == .cover { emitProgressLocked(record.id, progress: 0.98, force: true) }
    }

    private func handleTaskErrorLocked(id: String, operation: Operation, status: Int, code: String?) {
        guard var record = records[id] else { return }
        let error = TransportError.http(status: status, code: code)
        let unknown = status == 0 || status == 408 || status >= 500
        let conflict = code == "upload_closed" || code == "upload_incomplete"
        guard record.retryCount < 3, unknown || conflict || status == 429 else {
            failLocked(id, error: error)
            return
        }
        // A timed-out POST may already have queued the Emby job. Read its upload first.
        if operation != .create && (unknown || conflict) {
            record.phase = Phase.reconciling.rawValue
        }
        record.retryCount += 1
        record.retryAt = Date().addingTimeInterval(Double(record.retryCount * 3)).timeIntervalSince1970
        records[id] = record
        do {
            try saveLocked()
            // earliestBeginDate lets the daemon hold the retry during app suspension.
            submitForPhaseLocked(id)
        } catch { failLocked(id, error: error) }
    }

    private func failLocked(_ id: String, error: Error) {
        guard var record = records[id] else { return }
        record.errorMessage = Self.message(for: error)
        record.phase = Phase.failed.rawValue
        record.activeTasks.removeAll()
        records[id] = record
        try? saveLocked()
        finishTerminalLocked(id)
    }

    private func finishTerminalLocked(_ id: String) {
        guard let record = records[id], pendingFeedback.insert(id).inserted else { return }
        let success = phase(record) == .accepted
        let message: String
        if !success {
            message = record.errorMessage ?? "上传未完成。"
        } else if record.serverItemID != nil {
            message = "服务器已确认发布。"
        } else {
            message = "已上传，服务器正在后台入库；尚未确认发布。"
        }
        Task {
            await VideoPublishFeedback.finish(id: id, title: record.title, success: success, message: message)
            queue.async {
                self.cleanupLocked(record)
                self.records.removeValue(forKey: id)
                self.feedbackAt.removeValue(forKey: id)
                self.pendingFeedback.remove(id)
                try? self.saveLocked()
                self.deliverBackgroundCompletionIfReady()
            }
        }
    }

    // MARK: Network and progress helpers

    private func endpoint(origin: String, path: String) -> URL? {
        guard let base = URL(string: origin), var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        components.path = path
        components.query = nil
        components.fragment = nil
        return components.url
    }

    private func uploadPath(_ id: String) -> String {
        "/api/videos/uploads/\(Self.pathEscape(id))"
    }

    private func progress(_ record: Record) -> Double {
        let bytes = record.received.reduce(Int64(0)) { $0 + Self.chunkLength(size: record.size, chunkSize: record.chunkSize, index: $1) }
        return 0.95 * Double(bytes) / Double(max(1, record.size))
    }

    private func emitProgressLocked(_ id: String, progress: Double, force: Bool) {
        guard let record = records[id] else { return }
        let now = Date()
        guard force || now.timeIntervalSince(feedbackAt[id] ?? .distantPast) >= 0.15 else { return }
        feedbackAt[id] = now
        VideoPublishFeedback.update(id: id, title: record.title, progress: min(max(progress, 0), 1))
    }

    private static func message(for error: Error) -> String {
        if let text = (error as? LocalizedError)?.errorDescription, !text.isEmpty { return text }
        switch error {
        case TransportError.badResponse: return "服务器的上传回执异常，请在视频页查看草稿状态。"
        case CredentialError.unavailable: return "登录状态已失效，请回到视频页重新发起上传。"
        case InputError.movieMissing: return "本地视频文件已经不在了。"
        case InputError.coverMissing, InputError.coverNotJPEG: return "本地封面文件已经不在了。"
        case TransportError.http(0, _): return "连接中断，请在视频页查看草稿状态。"
        case let TransportError.http(status, code):
            let suffix = code.map { ", \($0)" } ?? ""
            return "服务器拒绝了上传（HTTP \(status)\(suffix)）。"
        default: return error.localizedDescription
        }
    }

    // MARK: Input validation / pure helpers

    private enum TransportError: Error { case http(status: Int, code: String?), badResponse }
    private enum CredentialError: Error { case unavailable }
    private enum InputError: Error { case badOrigin, badCookie, badFileName, badLibrary, badMetadata, movieMissing, coverMissing, coverNotJPEG, movieReadFailed, copyFailed }

    private struct Handoff { var moviePath: String; var coverPath: String; var movieSize: Int64 }
    private static let fileManagerStatic = FileManager.default

    private static func copyInputsAsync(id: String, movie: URL, coverJPEG: URL, filesURL: URL) async throws -> Handoff {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                do { continuation.resume(returning: try copyInputs(id: id, movie: movie, coverJPEG: coverJPEG, filesURL: filesURL)) }
                catch { continuation.resume(throwing: error) }
            }
        }
    }

    private static func copyInputs(id: String, movie: URL, coverJPEG: URL, filesURL: URL) throws -> Handoff {
        let movieAccess = movie.startAccessingSecurityScopedResource()
        let coverAccess = coverJPEG.startAccessingSecurityScopedResource()
        defer {
            if movieAccess { movie.stopAccessingSecurityScopedResource() }
            if coverAccess { coverJPEG.stopAccessingSecurityScopedResource() }
        }
        guard let movieAttributes = try? fileAttributes(at: movie), let movieSize = (movieAttributes[.size] as? NSNumber)?.int64Value, movieSize > 0 else { throw InputError.movieMissing }
        guard let coverAttributes = try? fileAttributes(at: coverJPEG), let coverSize = (coverAttributes[.size] as? NSNumber)?.int64Value, coverSize > 0, coverSize <= maxCoverBytes else { throw InputError.coverMissing }
        let jpeg = try Data(contentsOf: coverJPEG, options: [.mappedIfSafe]).prefix(3)
        guard jpeg.count == 3, jpeg[0] == 0xff, jpeg[1] == 0xd8, jpeg[2] == 0xff else { throw InputError.coverNotJPEG }
        let directory = filesURL.appendingPathComponent(id, isDirectory: true)
        try fileManagerStatic.createDirectory(at: directory, withIntermediateDirectories: true)
        let movieDestination = directory.appendingPathComponent("movie")
        let coverDestination = directory.appendingPathComponent("cover.jpg")
        do {
            try fileManagerStatic.copyItem(at: movie, to: movieDestination)
            try fileManagerStatic.copyItem(at: coverJPEG, to: coverDestination)
            var directoryURL = directory
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try directoryURL.setResourceValues(values)
            #if os(iOS)
            for file in [directory, movieDestination, coverDestination] {
                try fileManagerStatic.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                                    ofItemAtPath: file.path)
            }
            #endif
        } catch {
            try? fileManagerStatic.removeItem(at: directory)
            throw InputError.copyFailed
        }
        return Handoff(moviePath: movieDestination.path, coverPath: coverDestination.path, movieSize: movieSize)
    }

    private static func fileAttributes(at url: URL) throws -> [FileAttributeKey: Any] { try fileManagerStatic.attributesOfItem(atPath: url.path) }

    private static func removeOwnedFiles(moviePath: String, coverPath: String) {
        let movieDirectory = URL(fileURLWithPath: moviePath).deletingLastPathComponent()
        let coverDirectory = URL(fileURLWithPath: coverPath).deletingLastPathComponent()
        try? fileManagerStatic.removeItem(at: movieDirectory)
        if movieDirectory.path != coverDirectory.path { try? fileManagerStatic.removeItem(at: coverDirectory) }
    }

    private static func validatedOrigin(_ origin: URL) throws -> URL {
        guard let parts = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host?.isEmpty == false,
              parts.path.isEmpty || parts.path == "/",
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil
        else { throw InputError.badOrigin }
        return origin
    }

    private static func validatedCookie(_ cookie: String) throws -> String {
        guard !cookie.isEmpty, cookie.count <= 8192,
              cookie.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7f })
        else { throw InputError.badCookie }
        return cookie
    }

    private static func validatedFileName(_ fileName: String) throws -> String {
        let extensions = ["mp4", "m4v", "mov", "mkv", "webm", "avi", "ts", "m2ts", "mpg", "mpeg", "wmv", "flv", "3gp"]
        guard !fileName.isEmpty, fileName.utf16.count <= 255,
              !fileName.hasPrefix("."), !fileName.contains("/"), !fileName.contains("\\"),
              !fileName.unicodeScalars.contains(where: { $0.value < 0x20 }),
              extensions.contains((fileName as NSString).pathExtension.lowercased())
        else { throw InputError.badFileName }
        return fileName
    }

    private static func title(from metadata: [String: Any], fileName: String) -> String {
        if let title = metadata["title"] as? String, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return title.trimmingCharacters(in: .whitespacesAndNewlines) }
        let base = (fileName as NSString).deletingPathExtension
        return base.isEmpty ? "视频" : base
    }

    static func chunkLength(size: Int64, chunkSize: Int64, index: Int) -> Int64 {
        guard size > 0, chunkSize > 0, index >= 0 else { return 0 }
        guard Int64(index) <= (size - 1) / chunkSize else { return 0 }
        let start = Int64(index) * chunkSize
        return min(chunkSize, size - start)
    }

    static func publishBody(metadata: [String: Any]) throws -> Data {
        guard JSONSerialization.isValidJSONObject(metadata) else { throw InputError.badMetadata }
        return try JSONSerialization.data(withJSONObject: ["meta": metadata], options: [.sortedKeys])
    }

    private static func object(_ data: Data) throws -> [String: Any] {
        guard let object = try? JSONSerialization.jsonObject(with: data), let value = object as? [String: Any] else { throw TransportError.badResponse }
        return value
    }

    private static func uploadObject(_ data: Data) throws -> [String: Any] {
        let root = try object(data)
        guard let upload = root["upload"] as? [String: Any] else { throw TransportError.badResponse }
        return upload
    }

    private static func pathEscape(_ value: String) -> String { value.addingPercentEncoding(withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))) ?? value }
    private static func cookieAccount(_ id: String) -> String { "video-publish.\(id)" }
}

private enum VideoPublishCredentialStore {
    static func set(_ value: String, account: String) throws {
        Keychain.set(value, account: account)
        guard Keychain.get(account: account) == value else { throw CocoaError(.fileWriteNoPermission) }
    }

    static func get(account: String) -> String? { Keychain.get(account: account) }
    static func remove(account: String) { Keychain.remove(account: account) }
}
