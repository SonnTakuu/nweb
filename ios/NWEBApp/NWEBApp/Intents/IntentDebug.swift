#if DEBUG
import AppIntents
import Foundation
import Photos
import UIKit
import UniformTypeIdentifiers

/// 调试入口（只在 Debug 构建里有）：不经过「快捷指令」App，直接跑各个动作的 `perform()`，后端用替身。
///
/// 用法（模拟器）：把 `NWEB_NATIVE_CALL('intent.debug',{run:'all'})` 写进 App 容器的 Documents/nweb-eval.js 再启动，
/// 结果写到 App 的 Documents/nweb-intent-test.json。替身后端只在这次调用期间生效，不碰真账号、不发真请求。
@MainActor
enum IntentDebug {
    final class Recorder {
        var calls: [[String: Any]] = []
    }

    static func run(_ payload: [String: Any]) async -> [String: Any] {
        let which = payload["run"] as? String ?? "all"
        var out: [String: Any] = ["run": which, "time": ISO8601DateFormatter().string(from: Date())]
        let all = which == "all"
        if all || which == "errors" { out["errors"] = await errors() }
        if all || which == "post" { out["post"] = await withFakeServer { try await post() } }
        if all || which == "message" { out["message"] = await withFakeServer { try await message() } }
        if all || which == "videos" { out["videos"] = await withFakeServer { try await videos() } }
        if all || which == "backup" { out["backup"] = await backup() }
        if all || which == "inbox" { out["inbox"] = await inbox() }
        if which == "open" { NavigationActions.open(NWEBDestination(rawValue: payload["target"] as? String ?? "chat") ?? .chat); out["open"] = "posted" }
        if let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
           let d = try? JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys]) {
            try? d.write(to: dir.appendingPathComponent("nweb-intent-test.json"))
        }
        return out
    }

    // MARK: 替身

    static func fakeCookie() -> HTTPCookie {
        HTTPCookie(properties: [.name: NWEBAPI.sessionCookieName, .value: "debug-not-a-real-session", .domain: Channel.canary.origin.host!, .path: "/", .secure: "TRUE"])!
    }

    /// 装上替身后端跑一段，跑完卸掉。返回 {ok, result | error, calls:[{method, path, query, type, bytes, cookie}]}。
    static func withFakeServer(_ body: () async throws -> Any) async -> [String: Any] {
        let rec = Recorder()
        NWEBAPI.channelOverride = .canary
        NWEBAPI.cookiesOverride = [fakeCookie()]
        NWEBAPI.transportOverride = { req, bodyFile in
            let path = req.url?.path ?? ""
            var size = req.httpBody?.count ?? 0
            if let bodyFile { size = ((try? FileManager.default.attributesOfItem(atPath: bodyFile.path)[.size]) as? NSNumber)?.intValue ?? -1 }
            let call: [String: Any] = [
                "method": req.httpMethod ?? "", "path": path, "query": req.url?.query ?? "",
                "type": String((req.value(forHTTPHeaderField: "Content-Type") ?? "").prefix(19)), "bytes": size,
                "cookie": req.value(forHTTPHeaderField: "Cookie")?.hasPrefix(NWEBAPI.sessionCookieName + "=") == true,     // 只记有没有带，不记值
                "json": (req.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]).map { o in o.filter { $0.key != "clientId" } } ?? NSNull(),
            ]
            await MainActor.run { rec.calls.append(call) }
            let json: [String: Any]
            switch (req.httpMethod ?? "", path) {
            case ("POST", "/api/posts"): json = ["post": ["id": "p_debug_1"]]
            case ("POST", "/api/attachments"): json = ["attachment": ["id": "att_debug_\(size)", "gps": ["lat": 35.6812, "lng": 139.7671]]]
            case ("GET", "/api/chat/conversations"):
                json = req.url?.query?.contains("section=agents") == true
                    ? ["items": [["id": "c_notify", "type": "notify"], ["id": "c_sora", "type": "assistant", "title": "Sora · 旅行计划", "can": ["send": true]]]]
                    : ["items": [["id": "c_dm", "type": "dm", "peer": ["displayName": "示例联系人"], "can": ["send": true]], ["id": "c_grp", "type": "group", "title": "示例群", "can": ["send": true]]]]
            case ("GET", "/api/embed/search"):
                json = ["items": [["id": "4711", "kind": "episode", "title": "红楼梦 S01E12", "subtitle": "第十二集", "seriesName": "红楼梦", "season": 1, "episode": 12, "durationSec": 2700, "startSec": 754]]]
            case ("GET", "/api/videos/item/4711"): json = ["id": "4711", "title": "红楼梦 S01E12", "seriesName": "红楼梦", "season": 1, "episode": 12, "durationSec": 2700]
            default:
                if path.hasSuffix("/files") { json = ["file": ["id": "f_debug_1", "kind": "image"]] }
                else if path.hasSuffix("/messages") { json = ["message": ["id": "m_debug_1"]] }
                else { return (Data("{\"error\":{\"code\":\"not_found\",\"message\":\"no such route in fake\"}}".utf8), 404) }
            }
            return (try JSONSerialization.data(withJSONObject: json), 200)
        }
        defer { NWEBAPI.transportOverride = nil; NWEBAPI.cookiesOverride = nil; NWEBAPI.channelOverride = nil }
        do {
            let r = try await body()
            return ["ok": true, "result": r, "calls": rec.calls]
        } catch {
            return ["ok": false, "error": describe(error), "calls": rec.calls]
        }
    }

    static func describe(_ error: Error) -> String {
        if let e = error as? NWEBIntentError { return "\(e) — " + String(localized: e.localizedStringResource) }
        return String(describing: error)
    }

    /// 一张 8×8 的小图，当作「刚拍的照片」。
    static func samplePhoto(_ name: String = "IMG_0001.png") -> IntentFile {
        let img = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { ctx in
            UIColor.systemTeal.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        return IntentFile(data: img.pngData() ?? Data(), filename: name, type: .png)
    }

    // MARK: 各动作

    /// 没登录 / 演示通道 / 没内容 时的报错。
    static func errors() async -> [String: Any] {
        var out: [String: Any] = [:]
        func attempt(_ f: () async throws -> Void) async -> String {
            do { try await f(); return "no error" } catch { return describe(error) }
        }
        NWEBAPI.channelOverride = .canary; NWEBAPI.cookiesOverride = []
        let i = CreatePostIntent(); i.text = "hello"; i.mode = .sendNow
        let signedOut = i
        out["post.notSignedIn"] = await attempt { _ = try await signedOut.perform() }
        let s = SearchVideosIntent(); s.query = "x"; s.limit = 3
        let search = s
        out["search.notSignedIn"] = await attempt { _ = try await search.perform() }
        NWEBAPI.channelOverride = .proto
        out["post.demoChannel"] = await attempt { _ = try await signedOut.perform() }
        let m = SendMessageIntent(); m.conversation = ConversationEntity(id: "c_dm", name: "示例联系人", kind: "dm"); m.text = "hi"
        let msg = m
        out["message.demoChannel"] = await attempt { _ = try await msg.perform() }
        NWEBAPI.channelOverride = .canary; NWEBAPI.cookiesOverride = [fakeCookie()]
        let e = CreatePostIntent(); e.mode = .sendNow
        let empty = e
        out["post.empty"] = await attempt { _ = try await empty.perform() }
        NWEBAPI.channelOverride = nil; NWEBAPI.cookiesOverride = nil
        return out
    }

    static func post() async throws -> Any {
        let a = CreatePostIntent()
        a.text = "从快捷指令发的"; a.media = [samplePhoto()]; a.tags = ["散步", "#东京"]; a.visibility = .onlyMe; a.mode = .sendNow; a.usePhotoLocation = false
        let r1 = try await a.perform()
        let b = CreatePostIntent()
        b.text = "带拍摄位置"; b.media = [samplePhoto("a.png"), samplePhoto("b.png")]; b.mode = .sendNow; b.usePhotoLocation = true; b.visibility = .accountDefault
        let r2 = try await b.perform()
        return ["direct": r1.value ?? "", "withPhotoLocation": r2.value ?? ""]
    }

    static func message() async throws -> Any {
        let found = try await ConversationQuery().entities(matching: "sora")
        let all = try await ConversationQuery().suggestedEntities()
        let m = SendMessageIntent()
        m.conversation = found.first ?? ConversationEntity(id: "c_sora", name: "?", kind: "assistant")
        m.text = "明天几点出发？"; m.media = [samplePhoto()]
        let r = try await m.perform()
        return ["suggested": all.map { "\($0.id):\($0.name):\($0.kind)" }, "matchedSora": found.map { $0.id }, "sent": r.value ?? ""]
    }

    static func videos() async throws -> Any {
        let s = SearchVideosIntent(); s.query = "红楼梦 s01e12 [12:34]"; s.limit = 5
        let found = try await s.perform().value ?? []
        let byId = try await VideoQuery().entities(for: ["4711"])
        let before = IntentInbox.shared.items.count
        let p = PlayNWEBVideoIntent(); p.query = "红楼梦 第12集"
        let played = try await p.perform().value
        let item = IntentInbox.shared.items.last
        return ["found": found.map { "\($0.id):\($0.title):start=\($0.startSec ?? 0)" }, "byId": byId.map { $0.title },
                "played": played?.id ?? "", "inboxAdded": IntentInbox.shared.items.count - before,
                "playItem": ["type": item?.type ?? "", "payload": item?.payload ?? [:], "fallbackPath": item?.fallbackPath ?? ""]]
    }

    /// 备份动作在各种前提下返回什么（权限、锁屏、通道、登录用替身拨）。
    static func backup() async -> [String: Any] {
        var out: [String: Any] = [:]
        out["enginePermission"] = await PhotoBackup.engine.status().permission
        func go() async -> String {
            // 直接跑动作的主体（不经系统的「延长」包装：那一层只有系统发起的运行才有意义）。
            (await BackUpPhotosIntent().run(budget: 5)).code
        }
        NWEBAPI.channelOverride = .proto
        out["demo"] = await go()
        NWEBAPI.channelOverride = .canary
        PhotoBackup.unlockedOverride = false
        out["locked"] = await go()
        PhotoBackup.unlockedOverride = true
        NWEBAPI.cookiesOverride = []
        out["signedOut"] = await go()
        NWEBAPI.cookiesOverride = [fakeCookie()]
        PhotoBackup.permissionOverride = "undetermined"
        out["noPermission"] = await go()
        PhotoBackup.permissionOverride = nil
        out["asIs"] = await go()                 // 真实权限状态下的结果
        PhotoBackup.unlockedOverride = nil; NWEBAPI.cookiesOverride = nil; NWEBAPI.channelOverride = nil
        out["catchUp"] = PhotoBackupScheduler.lastSubmit
        out["bgIdentifier"] = PhotoBackupScheduler.identifier ?? NSNull()
        return out
    }

    /// 信箱与文件分块读取：放一条带图片的草稿进去，再像网页那样取出来、把文件读回来比对。
    static func inbox() async -> [String: Any] {
        _ = IntentInbox.shared.take()
        let photo = samplePhoto()
        let original = photo.data
        guard let staged = try? IntentMediaStore.stage([photo]) else { return ["ok": false, "error": "stage failed"] }
        PostActions.openComposer(PostDraft(text: "草稿", media: staged, place: PostPlace(name: "东京站", latitude: 35.6812, longitude: 139.7671, address: "东京都"),
                                           usePhotoLocation: false, visibility: "workspace", tags: ["a"]))
        let taken = IntentInbox.shared.take()
        var read = Data()
        var offset = 0
        var eof = false
        while !eof && offset < 1 << 20 {
            let chunk: [String: Any] = await withCheckedContinuation { cont in
                _ = IntentInbox.shared.handleBridge(type: "intent.media.read", payload: ["id": staged[0].id, "offset": offset, "length": 50],
                                                    reply: { cont.resume(returning: $0 as? [String: Any] ?? [:]) }, fail: { cont.resume(returning: ["error": $0]) })
            }
            guard let b64 = chunk["base64"] as? String, let d = Data(base64Encoded: b64) else { break }
            read.append(d); offset += d.count; eof = chunk["eof"] as? Bool ?? true
        }
        _ = IntentInbox.shared.handleBridge(type: "intent.media.release", payload: ["ids": [staged[0].id]], reply: { _ in }, fail: { _ in })
        return ["taken": taken, "mediaBytes": original.count, "readBack": read.count, "identical": read == original,
                "releasedFromDisk": !FileManager.default.fileExists(atPath: staged[0].url.path), "pendingAfterTake": IntentInbox.shared.items.count]
    }
}
#endif
