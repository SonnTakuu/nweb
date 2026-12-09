import Foundation

enum MomentMediaRules {
    static func automatic(enabled: Bool, paused: Bool, account: String?, activeAccount: String, recordedScope: String?, activeScope: String) -> Bool {
        enabled && !paused && account == activeAccount && recordedScope == activeScope
    }
    static func needsConfirmation(enabled: Bool, paused: Bool, account: String?, activeAccount: String, recordedScope: String?) -> Bool {
        enabled && !paused && !activeAccount.isEmpty && account == activeAccount && recordedScope == nil
    }
    static func legacyRegistration(_ devices: [[String: Any]], id: String, account: String) -> Bool {
        let found = devices.filter { $0["id"] as? String == id }
        return found.count == 1 && found[0]["accountId"] as? String == account &&
            found[0]["status"] as? String == "ok" && found[0]["purpose"] as? String == "photo-background-upload"
    }
    static func resource(video: Bool, live: Bool, edited: Bool, names: [String], protocol2: Bool) -> String? {
        let base = video ? "video" : live ? "live-photo" : "photo"
        if edited {
            guard names.contains(base + "~cur") else { return nil }
            if !protocol2 && video { return "video" } // V1 stores the current video in this slot.
            if !protocol2 && !video && live && !names.contains("live-video~cur") { return "photo~cur" }
            return base + "~cur"
        }
        return names.contains(base) ? base : nil
    }

    static func queueFilter(scope: String?, selected: String?) -> (sql: String, args: [Any?]) {
        let key = "key=('momentQueue:' || items.local_id)"
        if let selected {
            return (" AND local_id=? AND EXISTS (SELECT 1 FROM kv WHERE \(key) AND value=?)", [selected, scope])
        }
        return (" AND NOT EXISTS (SELECT 1 FROM kv WHERE \(key) AND value IS NOT ?)", [scope])
    }
    static func visible(_ detail: [String: Any], id: String, video: Bool) -> Bool {
        detail["id"] as? String == id && detail["kind"] as? String == (video ? "video" : "photo") &&
            detail["owner"] is NSNull && detail["trashed"] as? Bool == false
    }

    static func receipts(_ items: [BackupLedger.Item], _ rows: [[String: Any]], requirePhoneReceipt: Bool = false) -> [String: String] {
        var result: [String: String] = [:]
        let byKey = Dictionary(grouping: rows) { $0["id"] as? String ?? "" }
        for item in items {
            guard let matches = byKey[item.key], matches.count == 1, let row = matches.first,
                  row["action"] as? String == "skip", row["trashed"] as? Bool == false,
                  let id = item.assetId, row["assetId"] as? String == id else { continue }
            if requirePhoneReceipt {
                guard row["verified"] as? Bool == true, let receipt = row["receiptId"] as? String,
                      UUID(uuidString: receipt) != nil else { continue }
            }
            result[item.localId] = id
        }
        return result
    }
}
