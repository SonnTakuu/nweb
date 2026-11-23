import Foundation

@main
struct IBackupSettingsTest {
    static func main() throws {
        func check(_ condition: @autoclosure () -> Bool, _ message: String) {
            precondition(condition(), message)
        }

        let root = FileManager.default.temporaryDirectory.appendingPathComponent("i-backup-settings-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let ledger = BackupLedger(directory: root)
        let old = BackupLedger.Item(localId: "old", resource: "photo", kind: "image", name: "old.jpg",
                                    created: 1_000, modified: 1_000, size: 1, sha1: nil, state: "new",
                                    assetId: nil, live: nil, driver: nil, attempts: 0, lastError: nil,
                                    taskId: nil, tempPath: nil, cellular: false)
        let recent = BackupLedger.Item(localId: "recent", resource: "photo", kind: "image", name: "recent.jpg",
                                       created: 2_000, modified: 2_000, size: 1, sha1: nil, state: "new",
                                       assetId: nil, live: nil, driver: nil, attempts: 0, lastError: nil,
                                       taskId: nil, tempPath: nil, cellular: false)
        ledger.upsertDiscovered(old)
        ledger.upsertDiscovered(recent)
        let ready = ledger.itemsReady(before: 1_500, where: "state='new'")
        check(ready.map(\.localId) == ["old"], "SQL delay filter must exclude a recent row")

        let valid = BackupAlbumSync.addResult([
            "added": ["asset-1"],
            "skipped": [["id": "asset-2", "reason": "duplicate"]]
        ], requested: 2)
        check(valid.valid && valid.added == 1 && valid.skipped == 1, "album response should count added and duplicate rows")
        let malformed = BackupAlbumSync.addResult(["added": ["asset-1"]], requested: 1)
        check(!malformed.valid, "missing skipped result must not be treated as success")

        print("PASS production SQL delay filter + album result validation")
    }
}
