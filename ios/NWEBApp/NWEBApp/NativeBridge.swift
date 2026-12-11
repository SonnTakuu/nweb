import DigitaqNativeKit
import UIKit
import WebKit

/// JS 桥的统一入口。
///
/// 网页 → 原生：`window.webkit.messageHandlers.nweb.postMessage({type, id, payload})`（对象或 JSON 字符串都收）
/// 原生 → 网页：`window.__nwebNativeReply(id, result)`，result = `{ok:true, data}` 或 `{ok:false, error}`
/// 原生事件：  `window.dispatchEvent(new CustomEvent('nwebnative', {detail:{type, payload}}))`
///
/// 外壳在文档开始时注入一个便捷函数（前端可以不用，自己实现 `__nwebNativeReply` 也行）：
/// `window.NWEB_NATIVE_CALL(type, payload) -> Promise`
final class NativeBridge: NSObject, WKScriptMessageHandler {
    static let handlerName = "nweb"

    /// 只在页面还没有自己的 `__nwebNativeReply` 时才装默认实现。
    static let helperScript = ScriptMessage.helperScript

    private weak var host: WebViewController?
    let player = NativePlayer()
    /// 页面内播放器（T-037 第一步原型）；`ShellConfig.inlinePlayer` 关着时不起作用
    let inline = InlinePlayer()

    init(host: WebViewController) {
        self.host = host
        super.init()
        player.onState = { [weak host] payload in
            // 视频离线（I5）：本机文件的播放由原生记进度、联网后补报；带 local:true 告诉网页别再重复上报
            var p = payload
            if VideoStore.shared.observePlayer(payload) { p["local"] = true }
            host?.emit("video.state", p)
            NotificationCenter.default.post(name: .nwebNativePlayerState, object: p)   // 原生页（T-432）回报进度用
        }
        inline.onState = player.onState
        inline.onEvent = { [weak host] type, payload in host?.emit(type, payload) }
        // T-332：任一处切了声音模式，告诉网页（设置页开着就跟着变）
        modeObserver = NotificationCenter.default.addObserver(forName: .nwebAudioModeChanged, object: nil, queue: .main) { [weak host] n in
            guard let m = n.object as? AudioMode else { return }
            host?.emit("audio.mode", ["mode": m.rawValue])
        }
    }
    private var modeObserver: NSObjectProtocol?

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let host, let message = ScriptMessage(message, isAppOrigin: { ShellConfig.isAppOrigin(scheme: $0, host: $1, port: $2) }) else { return }
        let origin = message.origin, port = message.port
        let type = message.type, id = message.id, payload = message.payload

        func reply(_ data: Any) { send(id, ["ok": true, "data": data]) }
        func fail(_ error: String) { send(id, ["ok": false, "error": error]) }

        switch type {
        case "ping":
            reply(["pong": true, "shell": ShellConfig.shellVersion])
        case "audio.claim":
            // T-089：动态里的视频带声音播放时占用声音（别的 App 暂停/压低）；静音或停了就放回混音
            AudioSessionExperiment.shared.claim(payload["on"] as? Bool ?? false)
            reply(["claimed": payload["on"] as? Bool ?? false])
        case "audio.mode.get":
            // T-332：声音模式（同时播放 mix／独占 exclusive），网页设置「视频 › 声音」读
            reply(["mode": AudioSessionExperiment.shared.mode.rawValue, "audio": AudioSessionExperiment.shared.snapshot()])
        case "audio.mode.set":
            guard let raw = payload["mode"] as? String, let m = AudioMode(rawValue: raw) else { return fail("bad_mode") }
            inline.applyAudioMode(m)
            reply(["mode": AudioSessionExperiment.shared.mode.rawValue, "audio": AudioSessionExperiment.shared.snapshot()])
        case "native.info":
            reply(host.nativeInfo())
        case "channel.get":
            reply(["channel": ShellConfig.channel.rawValue, "channels": Channel.available.map { $0.rawValue }])
        case "channel.set":
            guard let s = payload["channel"] as? String, let c = Channel(rawValue: s), c.isAvailable else { return fail("bad_channel") }
            ShellConfig.saveChannel(c)
            reply(["channel": c.rawValue])
            host.loadServer(channel: c)
        case "debug.menu":
            reply([:] as [String: Any])
            host.showDebugMenu()
        // 原生系统控件（约定 31）：网页声明返回／关闭键、圆钮、标签栏，外壳画；`-NWEBNativeChrome 0` 时当作没有这个能力
        case "chrome.set":
            guard NativeChrome.enabled else { return fail("unknown_type") }
            reply(host.chrome.set(payload))
        case "chrome.clear":
            guard NativeChrome.enabled else { return fail("unknown_type") }
            reply(host.chrome.clear())
        case "native.route" where NativePages.shared.anyOn:
            // 原生页面（T-432）：只在有页开着时认（那时外壳才注入地址监听）；全关时这条消息照旧回 unknown_type
            reply([:] as [String: Any])
            if let path = payload["path"] as? String { host.nativeRouteChanged(path: path) }
        case "diag.dump":
            host.dumpDiag(reason: "bridge") { reply($0) }
        case "video.publish.open":
            guard origin.protocol == "https",
                  let server = URL(string: "https://" + origin.host + (port.map { ":\($0)" } ?? "")) else {
                return fail("请在已登录的视频页打开。")
            }
            Task { @MainActor in
                do {
                    try await VideoPublishBridge.open(from: host, origin: server, payload: payload)
                    reply(["opened": true])
                } catch { fail(error.localizedDescription) }
            }
        case "video.play":
            if ShellConfig.inlinePlayer {
                // 网页还不知道有页面内播放器（没给矩形）：用我们自己的播放器的全屏形态，不再弹系统全屏播放器
                player.stop(reason: "replaced")
                do { reply(try inline.open(payload: payload, baseURL: host.webView.url, host: host, legacy: true)) }
                catch let e as InlinePlayer.OpenError { fail(e.rawValue) } catch { fail("play_failed") }
                return
            }
            do {
                let info = try player.play(payload: payload, baseURL: host.webView.url, from: host)
                reply(info)
            } catch let e as NativePlayer.PlayError {
                fail(e.rawValue)
            } catch {
                fail("play_failed")
            }
        case "video.subtitle":
            // 网页换了字幕（b111）。页面内播放器在放 → 交给它；系统全屏播放器那条路没有这个能力
            inline.setWebSubtitle(payload) { ok in reply(["applied": ok]) }
        case "video.stop":
            player.stop(reason: "stopped")
            inline.stop(reason: "stopped")
            reply([:] as [String: Any])
        // ---- 套图离线（OfflineStore；网页侧是 b48）----
        case "offline.plan":
            // 通道地址取消息的真实来源，不信 payload；内置前端（nweb-offline:）没有登录态，不收计划
            guard origin.protocol != OfflineBundle.scheme, let o = URL(string: origin.protocol + "://" + origin.host + (port.map { ":\($0)" } ?? "")) else { return fail("no_origin") }
            OfflineStore.shared.setPlan(origin: o, payload: payload) { reply($0) }
        case "offline.status":
            OfflineStore.shared.status(uid: payload["uid"] as? String) { reply($0) }
        case "offline.drop":
            guard let sid = (payload["set"] as? NSNumber)?.intValue else { return fail("bad_set") }
            OfflineStore.shared.drop(set: sid) { reply($0) }
        case "offline.clear":
            OfflineStore.shared.clear { reply($0) }
        case "offline.read":
            guard let sid = (payload["set"] as? NSNumber)?.intValue, let part = payload["part"] as? String else { return fail("bad_part") }
            OfflineStore.shared.read(uid: OfflineStore.string(payload["uid"]), set: sid, part: part) { data, mime in
                if let data { reply(["b64": data.base64EncodedString(), "type": mime, "size": data.count]) } else { reply(["missing": true]) }
            }
        case "offline.refresh":
            // 手动跑一次「后台刷新」同一段代码（调试菜单也有）
            OfflineStore.shared.refresh(kind: "manual", wait: false) { reply(["ok": $0]) }
        default:
            if !PhotoModules.enabled && PhotoModules.owns(type) { return fail("unsupported") }
            // 照片备份（N1，13 §5.8）：通道地址取消息的真实来源；内置离线前端没有登录态
            let backupOrigin = origin.protocol == OfflineBundle.scheme ? nil : origin.protocol + "://" + origin.host + (port.map { ":\($0)" } ?? "")
            if type == "moment.mediaList" || type == "moment.mediaReady" {
                guard let server = backupOrigin.flatMap(URL.init(string:)) else { return fail("not_logged_in") }
                let revision = host.healthPageRevision
                BackupEngine.shared.momentMedia(type, payload, origin: server, confirm: { scope, answer in
                    DispatchQueue.main.async {
                        guard host.healthPageRevision == revision, host.viewIfLoaded?.window != nil,
                              UIApplication.shared.applicationState == .active, host.presentedViewController == nil else { return answer(false) }
                        let text: (String, String, String, String)
                        switch scope.lang {
                        case "zh": text = ("使用本机照片？", "允许此账号在发动态时选择本机照片和视频：", "取消", "允许")
                        case "ja": text = ("この端末の写真を使いますか？", "投稿時にこの端末の写真と動画を選べるアカウント：", "キャンセル", "許可")
                        default: text = ("Use photos on this device?", "Allow this account to choose device photos and videos for posts:", "Cancel", "Allow")
                        }
                        let alert = UIAlertController(title: text.0, message: text.1 + "\n" + scope.member, preferredStyle: .alert)
                        alert.addAction(UIAlertAction(title: text.2, style: .cancel) { _ in answer(false) })
                        alert.addAction(UIAlertAction(title: text.3, style: .default) { _ in answer(host.healthPageRevision == revision) })
                        host.present(alert, animated: true)
                    }
                }) { result in
                    DispatchQueue.main.async {
                        guard host.healthPageRevision == revision else { return }
                        if let error = result["error"] as? String { fail(error) } else { reply(result) }
                    }
                }
                return
            }
            // 本地媒体也使用离线协议；只有内置网页自身能读候选或改通知偏好。
            if origin.protocol == OfflineBundle.scheme, origin.host != "app",
               type.hasPrefix("candidates.") || type.hasPrefix("health.") || type.hasPrefix("notifications.") || type.hasPrefix("intent.") {
                return fail("untrusted_page")
            }
            if type.hasPrefix("localPhotos.") || type.hasPrefix("places.") || type == "photos.save" || type == "photos.share" || type == "photos.localMatch" || type == "photos.deleteLocal" {
                guard origin.protocol != OfflineBundle.scheme || origin.host == "app" else { return fail("untrusted_page") }
                // A search or Photos request can outlive the page that started it.
                let revision = host.healthPageRevision
                let respond: (Any) -> Void = { if host.healthPageRevision == revision { reply($0) } }
                let reject: (String) -> Void = { if host.healthPageRevision == revision { fail($0) } }
                if type.hasPrefix("localPhotos.") {
                    LocalPhotoTimeline.handle(type: type, payload: payload, reply: respond, fail: reject)
                } else if type.hasPrefix("places.") {
                    if !ApplePlaceSearch.shared.handleBridge(type: type, payload: payload, reply: respond, fail: reject) { fail("unknown_type") }
                } else {
                    _ = PhotoViewerActions.shared.handleBridge(type: type, payload: payload, host: host, reply: respond, fail: reject)
                }
                return
            }
            if HealthBridge.handle(type: type, payload: payload, host: host, reply: { reply($0) }, fail: { fail($0) }) { return }
            // 页面内播放器（T-037）：player.*
            if type.hasPrefix("player.") {
                if type == "player.open" { player.stop(reason: "replaced") }
                if inline.handleBridge(type: type, payload: payload, host: host, reply: { reply($0) }, fail: { fail($0) }) { return }
            }
            // 原生推送（PNA）：push.*
            if CandidateNotifications.handle(type: type, payload: payload, reply: { reply($0) }, fail: { fail($0) }) { return }
            if type == "push.status" { host.syncUploadReminderSettings() }
            if NWEBPushBridge.handle(type: type, payload: payload, reply: { reply($0) }, fail: { fail($0) }) { return }
            // 原生相册多选（I6）：photos.pick / read / release / list
            if PhotoPicker.shared.handleBridge(type: type, payload: payload, host: host, reply: { reply($0) }, fail: { fail($0) }) { return }
            // 视频离线（I5）：video.offline.*
            if VideoOfflineBridge.handle(type: type, payload: payload, origin: backupOrigin.flatMap(URL.init(string:)), host: host, player: player,
                                         reply: { reply($0) }, fail: { fail($0) }) { return }
            // 照片智能（I7）：photoai.*
            if PhotoAIBridge.handle(type: type, payload: payload, origin: backupOrigin.flatMap(URL.init(string:)), reply: { reply($0) }, fail: { fail($0) }) { return }
            if BackupBridge.handle(type: type, payload: payload, origin: backupOrigin, reply: { reply($0) }, fail: { fail($0) }) { return }
            if PhoneSyncBridge.handle(type: type, payload: payload, origin: backupOrigin.flatMap(URL.init(string:)), reply: { reply($0) }, fail: { fail($0) }) { return }
            if !IntentInbox.shared.handleBridge(type: type, payload: payload, host: host, reply: reply, fail: fail) { fail("unknown_type") }
        }
    }

    private func send(_ id: Any?, _ result: [String: Any]) {
        guard let id, let host else { return }
        host.webView.evaluateJavaScript(ScriptMessage.replyScript(id: id, result: result), completionHandler: nil)
    }
}
