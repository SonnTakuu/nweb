import Foundation

@main
struct ShareInOfflineTest {
    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("nweb-share-in-test-" + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let source = root.appendingPathComponent("source.bin")
        let expected = Data("offline share payload".utf8)
        try expected.write(to: source, options: .atomic)

        let container = root.appendingPathComponent("group", isDirectory: true)
        let payload: [String: Any] = ["mode": "open", "text": "from share", "visibility": NSNull()]
        let input = IntentInboxDiskFile(id: "m-test", name: "source.bin", mime: "application/octet-stream", kind: "file", sourceURL: source)
        let second = IntentInboxDiskFile(id: "m-second", name: "source.bin", mime: input.mime, kind: input.kind, sourceURL: source)
        let id = try IntentInboxDisk.stage(in: container, type: "intent.compose", payload: payload, files: [input, second], createdAt: Date(timeIntervalSinceNow: -172800))

        let pending = IntentInboxDisk.pending(in: container)
        precondition(pending.count == 1 && pending[0].id == id, "metadata was not discovered")
        precondition(pending[0].type == "intent.compose", "wrong intent type")
        precondition(pending[0].payload["text"] as? String == "from share", "payload was not preserved")
        precondition(pending[0].media.count == 2 && pending[0].media[0].size == Int64(expected.count), "media metadata was not preserved")
        let copied = try Data(contentsOf: pending[0].fileURL(for: pending[0].media[0]))
        precondition(copied == expected, "media bytes changed")

        let invalidReceipts: [[String]?] = [nil, [], [input.id], [input.id, input.id], [input.id, "from-another-share"]]
        for invalid in invalidReceipts {
            do {
                try pending[0].acknowledge(receivedMediaIDs: invalid)
                preconditionFailure("incomplete or mismatched receipt consumed a share")
            } catch IntentInboxDisk.StoreError.invalidReceipt {}
        }
        let retry = IntentInboxDisk.pending(in: container)
        precondition(retry.map(\.id) == [id], "retry must return the same durable share once")
        for part in retry[0].media {
            let bytes = try Data(contentsOf: retry[0].fileURL(for: part))
            precondition(bytes == expected, "failed receipt changed the original bytes")
        }
        try retry[0].acknowledge(receivedMediaIDs: [second.id, input.id])
        precondition(IntentInboxDisk.pending(in: container).isEmpty, "consumed item was not removed")
        print("share-in disk: passed staging, age retention, rejected receipts, repeat take and acknowledged deletion")
    }
}
