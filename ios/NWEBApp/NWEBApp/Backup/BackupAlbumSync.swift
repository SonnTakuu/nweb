import Foundation

/// Validation for the existing `/api/photos/albums/:id/items` response.
/// The caller must not treat a 200 with an unrecognised body as success.
enum BackupAlbumSync {
    static func addResult(_ body: Any?, requested: Int) -> (added: Int, skipped: Int, failed: Int, valid: Bool) {
        guard requested >= 0, let object = body as? [String: Any],
              let added = object["added"] as? [Any],
              let skipped = object["skipped"] as? [Any],
              added.allSatisfy({ $0 is String }),
              skipped.allSatisfy({
                  guard let item = $0 as? [String: Any], item["id"] is String else { return false }
                  return item["reason"] is String
              }),
              added.count + skipped.count == requested else {
            return (0, 0, requested, false)
        }
        let failures = skipped.filter { ($0 as? [String: Any])?["reason"] as? String != "duplicate" }.count
        return (added.count, skipped.count, failures, true)
    }
}
