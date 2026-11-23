import Foundation

@main
struct LocalPhotoTests {
    static func main() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let ledger = BackupLedger(directory: dir)
        func resource(_ id: String, _ resource: String, _ state: String) {
            precondition(ledger.exec("INSERT INTO items(local_id,resource,state) VALUES(?,?,?)", [id, resource, state]))
        }
        resource("single", "photo", "done")
        resource("duplicate", "video", "skipped")
        resource("live", "live-photo", "done")
        resource("live", "live-video", "queued")
        resource("edited", "photo", "done")
        resource("edited", "photo~cur", "failed")
        let reader = BackupLedger(reading: ledger.url)!
        precondition(LocalPhotoMonths.backedUpIDs(in: reader) == ["single", "duplicate"])
        precondition(ledger.exec("UPDATE items SET state='skipped' WHERE local_id=? AND resource=?", ["live", "live-video"]))
        precondition(LocalPhotoMonths.backedUpIDs(in: reader) == ["single", "duplicate", "live"])
        let months = LocalPhotoMonths(timeZone: TimeZone(identifier: "Asia/Tokyo")!)
        let boundary = ISO8601DateFormatter().date(from: "2026-10-31T15:00:00Z")!
        precondition(months.key(for: boundary) == "2026-11-01")
        precondition(months.key(for: boundary.addingTimeInterval(-1)) == "2026-10-01")
        precondition(months.interval(for: "2026-11-01")?.start == boundary)
        for bad in ["", "2026-11", "2026-00-01", "2026-13-01", "2026-2-01", "2026-11-02"] {
            precondition(months.interval(for: bad) == nil)
        }
        precondition(LocalPhotoMonths.page(count: 201, offset: 0, limit: Int.max) == 0..<200)
        precondition(LocalPhotoMonths.page(count: 201, offset: 200, limit: 100) == 200..<201)
        precondition(LocalPhotoMonths.page(count: 0, offset: Int.max, limit: 1) == 0..<0)
        print("PASS localPhotos: mixed receipts, monthly boundaries, invalid keys and paging")
    }
}
