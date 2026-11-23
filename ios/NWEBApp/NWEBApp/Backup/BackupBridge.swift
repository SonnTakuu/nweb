import Foundation

/// `backup.*` 桥消息（13 §5.8）。NativeBridge 的 `default:` 分支先问这里，不认识的才回 unknown_type。
/// origin = 消息真实来源的通道地址（不信 payload）；内置离线前端发来的为 nil。
enum BackupBridge {
    static func handle(type: String, payload: [String: Any], origin: String?, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("backup.") else { return false }
        let e = BackupEngine.shared
        let r: ([String: Any]) -> Void = { d in DispatchQueue.main.async { reply(d) } }
        switch type {
        case "backup.status":
            e.status(r)
        case "backup.permission.request":
            e.requestPermission(r)
        case "backup.albums":
            e.albums(r)
        case "backup.albums.reorganize":
            e.reorganizeAlbums(r)
        case "backup.configure":
            guard let origin else { DispatchQueue.main.async { fail("no_origin") }; return true }
            e.configure(payload, origin: origin, done: r)
        case "backup.start":
            e.start(ids: payload["ids"] as? [String], r)
        case "backup.pause":
            e.setPaused(true, done: r)
        case "backup.resume":
            e.setPaused(false, done: r)
        case "backup.items":
            e.items(state: payload["state"] as? String, offset: (payload["offset"] as? NSNumber)?.intValue ?? 0,
                    limit: (payload["limit"] as? NSNumber)?.intValue ?? 50, r)
        case "backup.retry":
            e.retry(ids: payload["ids"] as? [String], r)
        case "backup.reset":
            guard (payload["confirm"] as? Bool) == true else { DispatchQueue.main.async { fail("confirm_required") }; return true }
            e.reset(r)
        case "backup.lookup":
            e.lookup(assetIds: payload["assetIds"] as? [String] ?? [], r)
        case "backup.extension.enable":
            guard let origin else { DispatchQueue.main.async { fail("no_origin") }; return true }
            BackupExtensionControl.enable(origin: origin) { res in r(res) }
        case "backup.extension.disable":
            BackupExtensionControl.disable { res in r(res) }
        default:
            DispatchQueue.main.async { fail("unknown_type") }
        }
        return true
    }

    /// 写进 `NWEB_NATIVE.caps` 的能力说明（13 §5.8）。
    static var capability: [String: Any] {
        ["version": 1, "driver": ["foreground", "bgtask"], "extension": BackupExtensionControl.available]
    }
}
