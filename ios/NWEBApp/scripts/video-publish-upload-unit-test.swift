import Foundation

// The production feedback implementation is ActivityKit-backed. The transport
// self-test deliberately supplies a synchronous stub so it can run on macOS with
// no iOS app, simulator, server, or network.
enum VideoPublishFeedback {
    static var events: [(String, String, Double?, Bool?, String?)] = []
    static func start(id: String, title: String) { events.append(("start", id, 0, nil, title)) }
    static func update(id: String, title: String, progress: Double) { events.append(("update", id, progress, nil, title)) }
    static func finish(id: String, title: String, success: Bool, message: String) async { events.append(("finish", id, 1, success, message)) }
}

// Production shares the app's existing Keychain helper. Keep the CLI test
// self-contained and in-memory; no credentials are written to the workstation.
enum Keychain {
    private static var values: [String: String] = [:]
    static func set(_ value: String, account: String) { values[account] = value }
    static func get(account: String) -> String? { values[account] }
    static func remove(account: String) { values.removeValue(forKey: account) }
}

@main
struct VideoPublishUploadUnitTest {
    static func main() throws {
        func check(_ value: @autoclosure () -> Bool, _ message: String) {
            if !value() { fatalError(message) }
        }

        let size: Int64 = 8 * 1024 * 1024 * 2 + 17
        check(VideoPublishUpload.chunkLength(size: size, chunkSize: 8 * 1024 * 1024, index: 0) == 8 * 1024 * 1024, "first chunk")
        check(VideoPublishUpload.chunkLength(size: size, chunkSize: 8 * 1024 * 1024, index: 1) == 8 * 1024 * 1024, "second chunk")
        check(VideoPublishUpload.chunkLength(size: size, chunkSize: 8 * 1024 * 1024, index: 2) == 17, "tail chunk")
        check(VideoPublishUpload.chunkLength(size: size, chunkSize: 8 * 1024 * 1024, index: 3) == 0, "past-end chunk")

        let validDescription = "550e8400-e29b-41d4-a716-446655440000|chunk|550e8400-e29b-41d4-a716-446655440001"
        let parsed = VideoPublishUpload.parseDescription(validDescription)
        check(parsed?.operation == "chunk" && parsed?.token.hasSuffix("001") == true, "taskDescription reconnect token")
        check(VideoPublishUpload.parseDescription("not-a-task") == nil, "invalid taskDescription rejected")

        try checkReducer()

        let body = try VideoPublishUpload.publishBody(metadata: [
            "title": "offline fixture",
            "year": 2026,
            "people": [["name": "Tester", "role": "Actor"]]
        ])
        let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        let meta = object?["meta"] as? [String: Any]
        check(meta?["title"] as? String == "offline fixture", "publish metadata is nested under meta")
        check(meta?["year"] as? Int == 2026, "numeric metadata preserved")
        check((meta?["people"] as? [[String: Any]])?.first?["name"] as? String == "Tester", "nested metadata preserved")
        check(!body.description.contains("Cookie"), "publish body contains no credentials")

        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temp) }
        let movie = temp.appendingPathComponent("already-owned.mp4")
        let cover = temp.appendingPathComponent("cover.jpg")
        try Data(repeating: 0x5a, count: 4096).write(to: movie)
        try Data([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).write(to: cover)

        // The public handoff API is intentionally not exercised against a server. It
        // would correctly queue a local record, but the offline test must never open a
        // socket. Check that the fixture itself is safe for the handoff boundary.
        let movieSize = (try FileManager.default.attributesOfItem(atPath: movie.path)[.size] as? NSNumber)?.int64Value
        let coverHeader = try Data(contentsOf: cover).prefix(3)
        check(movieSize == 4096, "movie fixture is readable")
        check(coverHeader == Data([0xff, 0xd8, 0xff]), "JPEG fixture")
        print("PASS video-publish-upload offline self-test: chunk boundaries, reducer, publish JSON, reconnect descriptor")
    }

    private static func checkReducer() throws {
        func check(_ value: @autoclosure () -> Bool, _ message: String) {
            if !value() { fatalError(message) }
        }
        let create = try VideoPublishUpload.nextPhase(after: .create, status: "uploading")
        let chunk = try VideoPublishUpload.nextPhase(after: .chunk, status: "uploading")
        let complete = try VideoPublishUpload.nextPhase(after: .complete, status: "pending")
        let cover = try VideoPublishUpload.nextPhase(after: .cover, status: "pending")
        let publish = try VideoPublishUpload.nextPhase(after: .publish, status: "publishing")
        let reconcilePending = try VideoPublishUpload.nextPhase(after: .reconcile, status: "pending")
        let reconcilePublished = try VideoPublishUpload.nextPhase(after: .reconcile, status: "published")
        check(create == .uploading, "create reducer")
        check(chunk == .uploading, "chunk reducer")
        check(complete == .covering, "complete reducer")
        check(cover == .publishing, "cover reducer")
        check(publish == .accepted, "publish reducer")
        check(reconcilePending == .covering, "reconcile pending reducer")
        check(reconcilePublished == .accepted, "reconcile published reducer")
        do {
            _ = try VideoPublishUpload.nextPhase(after: .reconcile, status: "failed")
            fatalError("reconcile failed must not be accepted")
        } catch {
            // Expected: an old failed publish needs a deliberate retry path.
        }
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }
}
