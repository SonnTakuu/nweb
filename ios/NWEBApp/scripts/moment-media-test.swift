import Foundation

@main struct MomentMediaTest {
    static func main() {
        let R = MomentMediaRules.self
        let names = ["live-photo", "live-photo~cur", "live-video", "live-video~cur"]
        precondition(R.resource(video: false, live: true, edited: true, names: names, protocol2: true) == "live-photo~cur")
        precondition(R.resource(video: false, live: true, edited: true, names: ["live-video~cur", "live-photo"], protocol2: true) == nil)
        precondition(R.resource(video: true, live: false, edited: true, names: ["video", "video~cur"], protocol2: false) == "video")
        precondition(R.resource(video: true, live: false, edited: true, names: ["video", "video~cur"], protocol2: true) == "video~cur")
        for (enabled, paused, account, scope, allowed) in [(true,false,"a","me",true),(false,false,"a","me",false),(true,true,"a","me",false),(true,false,"b","me",false),(true,false,"a","other",false)] {
            precondition(R.automatic(enabled: enabled, paused: paused, account: account, activeAccount: "a", recordedScope: scope, activeScope: "me") == allowed)
        }
        // A device-global switch alone is never member consent. Only an unbound,
        // enabled matching destination may offer the one-time native confirmation.
        precondition(R.needsConfirmation(enabled: true, paused: false, account: "a", activeAccount: "a", recordedScope: nil))
        for (enabled, paused, account, recorded): (Bool,Bool,String,String?) in [(false,false,"a",nil),(true,true,"a",nil),(true,false,"b",nil),(true,false,"a","other")] {
            precondition(!R.needsConfirmation(enabled: enabled, paused: paused, account: account, activeAccount: "a", recordedScope: recorded))
        }
        let device: [String:Any] = ["id":"registration", "accountId":"account", "purpose":"photo-background-upload", "status":"ok"]
        precondition(R.legacyRegistration([device], id:"registration", account:"account"))
        for bad in [[device,device], [], [device.merging(["status":"invalid"]) { _,b in b }], [device.merging(["id":"other"]) { _,b in b }], [device.merging(["accountId":"other"]) { _,b in b }]] {
            precondition(!R.legacyRegistration(bad,id:"registration",account:"account"))
        }
        var item = BackupLedger.Item(localId: "device-local",resource: "photo",kind: "image",name: "same.jpg",created: 1,modified: 1,size: 42,sha1: String(repeating: "a", count: 40),state: "done",assetId: UUID().uuidString,live: nil,driver: nil,attempts: 0,lastError: nil,taskId: nil,tempPath: nil,cellular: false)
        let row: [String: Any] = ["id": item.key, "assetId": item.assetId!, "trashed": false, "action": "skip"]
        precondition(R.receipts([item], [row])[item.localId] == item.assetId)
        for update: [String: Any] in [["trashed": true],["assetId": "foreign"],["action": "upload"],["id": "same.jpg"]] {
            precondition(R.receipts([item], [row.merging(update) { _, b in b }]).isEmpty)
        }
        precondition(R.receipts([item], [row, row]).isEmpty)
        let p2 = row.merging(["verified": true, "receiptId": UUID().uuidString]) { _,b in b }
        precondition(R.receipts([item],[p2], requirePhoneReceipt: true)[item.localId] == item.assetId)
        for bad in [row, p2.merging(["verified":false]) { _,b in b }, p2.merging(["receiptId":"bad"]) { _,b in b }] {
            precondition(R.receipts([item],[bad], requirePhoneReceipt: true).isEmpty)
        }
        let detail: [String:Any] = ["id":item.assetId!, "kind":"video", "owner":NSNull(), "trashed":false]
        precondition(R.visible(detail, id:item.assetId!, video:true))
        for bad in [detail.filter { $0.key != "owner" }, detail.filter { $0.key != "trashed" }, detail.merging(["trashed":true]) { _,b in b }, detail.merging(["owner":["id":"other"]]) { _,b in b }, detail.merging(["kind":"photo"]) { _,b in b }] {
            precondition(!R.visible(bad,id:item.assetId!,video:true))
        }
        let dir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let ledger = BackupLedger(directory: dir)
        for (id, role) in [("local'photo","photo"),("local-video","video"),("unrelated","photo")] {
            item.localId = id; item.resource = role; ledger.upsertDiscovered(item)
            ledger.exec("UPDATE items SET prio=2 WHERE local_id=?", [id])
            if id != "unrelated" { ledger.set("momentQueue:" + id,"member-a") }
        }
        func eligible(_ scope: String?, _ selected: String?) -> Set<String> {
            let filter = R.queueFilter(scope: scope, selected: selected)
            return Set(ledger.itemsReady(before: nil, where: "state='new'" + filter.sql, filter.args).map(\.localId))
        }
        precondition(eligible("member-a", "local'photo") == ["local'photo"])
        precondition(eligible("member-a", "local-video") == ["local-video"])
        precondition(eligible("member-b", nil) == ["unrelated"] && eligible(nil,nil) == ["unrelated"])
        precondition(eligible("member-a", nil) == ["local'photo","local-video","unrelated"])
        item.assetId = nil
        precondition(R.receipts([item], [row]).isEmpty)
        print("Moment media: eligibility, legacy registration, display roles, P1/P2 receipts, visibility and member-scoped photo/video queue passed")
    }
}
