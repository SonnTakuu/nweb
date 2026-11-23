import UIKit

/// `video.offline.*` 桥消息（VIDEO-OFFLINE.md §3）。NativeBridge 的 `default:` 分支先问这里，不认识的才往下走。
/// origin = 消息真实来源的通道地址（不信 payload）；内置离线前端（nweb-offline://app/）发来的为 nil——
/// 那时只能看、播、删，不能新加缓存（没有登录态）。
enum VideoOfflineBridge {
    static func handle(type: String, payload: [String: Any], origin: URL?, host: WebViewController?, player: NativePlayer?,
                       reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("video.offline.") else { return false }
        let s = VideoStore.shared
        let r: ([String: Any]) -> Void = { d in
            if let e = d["error"] as? String { fail(e) } else { reply(d) }
        }
        func ids(_ k: String) -> [String] { (payload[k] as? [Any] ?? []).compactMap { VideoStore.str($0) }.filter(VideoStore.safeID) }
        // 任务 id 是「item:<id>」「season:<剧>:<季>」「series:<剧>」
        func jobIds() -> [String] { (payload["jobs"] as? [Any] ?? []).compactMap { VideoStore.str($0) }.filter { $0.count <= 200 && $0.split(separator: ":").allSatisfy { VideoStore.safeID(String($0)) || $0.hasPrefix("#") } } }
        switch type {
        case "video.offline.status":
            s.status(completion: r)
        case "video.offline.list":
            s.list(completion: r)
        case "video.offline.lookup":
            s.lookup(ids: ids("ids"), completion: r)
        case "video.offline.enqueue":
            guard origin != nil else { fail("no_origin"); return true }
            s.enqueue(origin: origin, payload: payload, completion: r)
        case "video.offline.pause", "video.offline.resume":
            let jobs = payload["all"] as? Bool == true ? nil : jobIds()
            s.pause(jobs: jobs, paused: type.hasSuffix("pause"), completion: r)
        case "video.offline.cancel":
            s.cancel(jobs: jobIds(), completion: r)
        case "video.offline.delete":
            s.delete(items: ids("ids"), completion: r)
        case "video.offline.settings":
            s.settings(payload, completion: r)
        case "video.offline.refresh":
            // 下载页的「下拉刷新」/ 调试：跑一次后台刷新那段（补新集、按需取智能片单、补报进度、排下载）
            s.backgroundRun(kind: "manual", wait: false) { _ in s.status(completion: r) }
        case "video.offline.smart.refresh":
            s.smartRefreshNow { res in s.status { st in var d = st; d["result"] = res; reply(d) } }
        case "video.offline.clear":
            guard payload["confirm"] as? Bool == true else { fail("confirm_required"); return true }
            s.clear(scope: payload["scope"] as? String == "all" ? "all" : "smart", completion: r)
        case "video.offline.read":
            guard let id = VideoStore.str(payload["id"]), VideoStore.safeID(id) else { fail("bad_request"); return true }
            s.read(id: id, part: payload["part"] as? String ?? "thumb") { data, mime in
                if let data { reply(["b64": data.base64EncodedString(), "type": mime, "size": data.count]) } else { reply(["missing": true]) }
            }
        case "video.offline.play":
            guard let id = VideoStore.str(payload["id"]), VideoStore.safeID(id), let host, let player else { fail("bad_request"); return true }
            s.localFile(id) { file, it in
                guard let file, let it else { return reply(["missing": true, "state": it?.state ?? "none"]) }
                var p: [String: Any] = ["id": id, "title": payload["title"] as? String ?? it.title]
                // 从哪里开始：网页给的为准；没给就接着本机记的位置（看完了的从头）
                if let t = (payload["startAt"] as? NSNumber)?.doubleValue { p["startAt"] = t }
                else if !it.watched, let pos = it.positionSec, pos > 5 { p["startAt"] = pos }
                let info = player.playLocal(file: file, payload: p, from: host)
                reply(info)
            }
        #if DEBUG
        case "video.offline.debug.intent":
            // 只在 Debug 构建：直接跑动作用的钩子（加一个视频 → 等下载，回报进度），模拟器上验证 VideoDownloads 那段
            Task {
                var ticks: [[Int]] = []
                var err: String?
                if let id = VideoStore.str(payload["id"]) { err = await VideoDownloads.enqueue(itemId: id, scope: .item) }
                let o = await VideoDownloads.run(budget: (payload["budget"] as? NSNumber)?.doubleValue ?? 25, refreshSmart: true) { d, n in
                    DispatchQueue.main.async { ticks.append([d, n]) }
                }
                await MainActor.run { reply(["enqueueError": err ?? NSNull(), "code": o.code, "doneMB": o.doneMB, "totalMB": o.totalMB, "ticks": Array(ticks.suffix(8))]) }
            }
        #endif
        default:
            fail("unknown_type")
        }
        return true
    }

    /// 写进 `NWEB_NATIVE.caps.videoOffline`。
    static var capability: [String: Any] {
        var longRunning = false
        if #available(iOS 27.0, *) { longRunning = true }
        return [
            "version": 1,
            "scopes": ["item", "season", "series"],
            "qualities": ["orig"],
            "smart": ["minMB": VideoStore.smartMinMB, "maxMB": VideoStore.smartMaxMB, "defaultMB": 2048],
            "manual": ["minMB": VideoStore.manualMinMB, "maxMB": VideoStore.manualMaxMBLimit, "defaultMB": 16384],
            "longRunningIntent": longRunning,
            "thumbScheme": "nweb-offline://videos/<id>/thumb",
        ]
    }
}
