import Foundation

/// `phoneSync.*` 桥消息（docs/34 §9.2；完整协议见 ios-wt/phonesync/PHONESYNC-NATIVE.md「桥协议」）。
/// 服务器开关关着（backup/config 没有 phoneSync）时不认任何 phoneSync.*，按原来的 unknown_type 回；caps 里也没有 phoneSync。
/// 来源校验沿用 NativeBridge：只收主框架、通道域名的消息；内置离线前端（没有登录态）发来的一律 not_logged_in。
enum PhoneSyncBridge {
    static func handle(type: String, payload p: [String: Any], origin: URL?, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("phoneSync."), PhoneSyncEngine.shared.serverOn else { return false }
        let e = PhoneSyncEngine.shared
        let r: ([String: Any]) -> Void = { d in DispatchQueue.main.async { if let err = d["error"] as? String { fail(err) } else { reply(d) } } }
        guard let origin, let configured = BackupAuth.origin(saved: BackupEngine.shared.ledger.get("origin")),
              OfflineStore.originString(origin) == OfflineStore.originString(configured)
        else { fail("not_logged_in"); return true }
        switch type {
        case "phoneSync.status":
            r(e.status())
        case "phoneSync.sync":
            e.sync(reason: "bridge") { res in r(e.status().merging(["round": res]) { a, _ in a }) }
        case "phoneSync.release.stats":
            e.releaseStats(r)
        case "phoneSync.release.preview":
            e.releasePreview(p, r)
        case "phoneSync.release.execute":
            e.releaseExecute(p, r)
        case "phoneSync.release.status":
            guard let id = p["actionId"] as? String else { fail("bad_request"); return true }
            e.releaseStatus(id, r)
        case "phoneSync.notice.ack":
            e.ackNotice(); r(["noticeAcknowledged": true])
        default:
            DispatchQueue.main.async { fail("unknown_type") }
        }
        return true
    }
}
