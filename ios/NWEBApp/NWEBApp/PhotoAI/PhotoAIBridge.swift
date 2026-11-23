import Foundation

/// `photoai.*` 桥消息（PHOTO-AI.md §3）。NativeBridge 的 `default:` 分支先问这里，不认识的才往下走。
/// origin = 消息真实来源的通道地址（不信 payload）；内置离线前端发来的为 nil——那时不能传小图（没有登录态），其余都能用。
enum PhotoAIBridge {
    static func handle(type: String, payload p: [String: Any], origin: URL?, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("photoai.") else { return false }
        let e = PhotoAIEngine.shared
        let r: ([String: Any]) -> Void = { d in DispatchQueue.main.async { if let err = d["error"] as? String { fail(err) } else { reply(d) } } }
        func ids(_ k: String) -> [String] { (p[k] as? [Any] ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty && $0.count < 200 } }
        func time(_ k: String) -> Double? {
            if let n = (p[k] as? NSNumber)?.doubleValue { return n > 1e11 ? n / 1000 : n }        // 毫秒或秒都收
            if let s = p[k] as? String { return ISO8601DateFormatter().date(from: s)?.timeIntervalSince1970 }
            return nil
        }
        switch type {
        case "photoai.status":
            e.status(r)
        case "photoai.permission.request":
            e.requestPermission(r)
        case "photoai.settings":
            e.configure(p, done: r)
        case "photoai.run":
            // {continued:true}：iOS 26 的持续处理任务（必须是用户在前台点按钮触发）；否则就在前台跑一轮
            if p["continued"] as? Bool == true { e.startContinued(r) }
            else { e.kick(reason: "bridge", maxPhotos: (p["max"] as? NSNumber)?.intValue) { d in e.status { s in r(s.merging(d) { _, b in b }) } } }
        case "photoai.pause":
            e.cancelRun(reason: "bridge"); e.status(r)
        case "photoai.rules":
            r(["rules": e.rulesJSON(), "defaults": (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(PhotoAIRules.defaults))) ?? [:]])
        case "photoai.rules.set":
            e.setRules(p["rules"] as? [String: Any], reset: p["reset"] as? Bool == true, done: r)
        case "photoai.cards":
            e.cards(r)
        case "photoai.card.open":
            guard let id = p["id"] as? String else { fail("bad_request"); return true }
            e.openCard(id) { c in r(c ?? ["error": "not_found"]) }
        case "photoai.card.snooze", "photoai.card.dismiss", "photoai.card.done":
            guard let id = p["id"] as? String else { fail("bad_request"); return true }
            let st = type.hasSuffix("snooze") ? "snoozed" : (type.hasSuffix("dismiss") ? "dismissed" : "done")
            e.setCardStatus(id, status: st, hours: (p["hours"] as? NSNumber)?.doubleValue, r)
        case "photoai.groups":
            e.groups(from: time("from"), to: time("to"), status: p["status"] as? String ?? "open",
                     limit: (p["limit"] as? NSNumber)?.intValue ?? 50, offset: (p["offset"] as? NSNumber)?.intValue ?? 0, r)
        case "photoai.moments":
            let to = time("to") ?? Date().timeIntervalSince1970 + 60
            let from = time("from") ?? to - 7 * 86400
            e.moments(from: from, to: to, by: (p["by"] as? String).flatMap { ["segment", "day", "range"].contains($0) ? $0 : nil } ?? "segment", r)
        case "photoai.thumb", "photoai.thumbs":
            let list = type == "photoai.thumb" ? [p["localId"] as? String ?? ""].filter { !$0.isEmpty } : ids("localIds")
            guard !list.isEmpty else { fail("bad_request"); return true }
            e.thumbs(list, size: (p["size"] as? NSNumber)?.intValue ?? 512) { d in
                if type == "photoai.thumb", let one = (d["thumbs"] as? [String: Any])?[list[0]] as? [String: Any] { r(one) } else { r(d) }
            }
        case "photoai.cull":
            guard p["confirm"] as? Bool != false else { fail("confirm_required"); return true }
            e.cull(keep: ids("keep"), drop: ids("drop"), allowFavorites: p["allowFavorites"] as? Bool == true, cardId: p["cardId"] as? String, r)
        case "photoai.publishPrep":
            e.publishPrep(ids("localIds"), r)
        case "photoai.publish":
            let list = ids("localIds")
            guard !list.isEmpty else { fail("bad_request"); return true }
            let mode = p["mode"] as? String == "original" ? "original" : "preview"
            if mode == "preview" && origin == nil { fail("no_origin"); return true }
            e.publish(list, mode: mode, allowCellular: p["allowCellular"] as? Bool == true, origin: origin, r)
        case "photoai.post.status":
            r(BackupEngine.shared.postStatus(localIds: ids("localIds")))
        case "photoai.exam":
            guard let id = p["localId"] as? String, let x = e.exam(id) else { fail("not_found"); return true }
            r(x)
        case "photoai.intel.upload":
            DispatchQueue.global(qos: .utility).async { e.uploadIntel(force: true) { r($0) } }
        case "photoai.reset":
            guard p["confirm"] as? Bool == true else { fail("confirm_required"); return true }
            e.reset(r)
        default:
            fail("unknown_type")
        }
        return true
    }

    /// 写进 `NWEB_NATIVE.caps.photoAI`
    static var capability: [String: Any] {
        var continued = false
        if #available(iOS 26.0, *) { continued = BackgroundSync.identifiers().contains { $0.hasSuffix(PhotoAIEngine.continuedSuffix) } }
        return [
            "version": 1,
            "deviceId": PhotoAIEngine.shared.installId,
            "cull": true,                 // photoai.cull：删本机（系统确认）＋撤备份队列
            "publish": true,              // photoai.publishPrep / publish：流量确认、小图、优先上传
            "thumbs": true,               // photoai.thumb(s)：data: 缩略图
            "continued": continued,       // photoai.run {continued:true}
            "examPx": PhotoExaminer.examLongEdge,
            "rev": PhotoExaminer.pinnedRevisions,
        ]
    }
}
