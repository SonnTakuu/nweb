import AVKit
import AVFoundation
import UIKit
import WebKit

/// 原生视频播放器（M2）：AVPlayerViewController 全屏播放，支持画中画、后台继续、AirPlay。
/// 音频会话用 App 启动时设的 `.playback` + `.mixWithOthers`（与其他 app 同时出声）。
///
/// 桥消息 `video.play`，payload：
///   url      必填。https 绝对地址，或相对当前页面的地址。
///   title    可选。显示在系统播放信息里。
///   poster   可选。暂只回传，不显示（M2 后续）。
///   startAt  可选。秒，从这里开始播。
///   headers  可选。{名: 值}，随每个媒体请求带上（鉴权头用；值不落日志）。
/// 登录态：系统播放器的请求不带网页的 Cookie，所以起播前从 WKWebView 的 Cookie 库里取出「域名与媒体地址匹配」的 Cookie，
/// 经 `AVURLAssetHTTPCookiesKey` 交给播放器（mp4 的分段请求、HLS 的播放列表与分片请求都会带上）。只对三个通道域名这样做；
/// Cookie 的值不写日志，日志里只有个数和名字。
///   id       可选。调用方自己的标识，原样带在 `video.state` 里。
/// 事件 `video.state`，payload：{id, url, state, position, duration}
///   state ∈ ready | playing | paused | ended | failed | closed；播放中每 5 秒报一次 playing。
final class NativePlayer: NSObject, AVPlayerViewControllerDelegate {
    enum PlayError: String, Error { case bad_url, not_allowed }

    var onState: (([String: Any]) -> Void)?

    private var player: AVPlayer?
    private var controller: PlayerController?
    private var timeObserver: Any?
    private var observers: [NSKeyValueObservation] = []
    private var endObserver: NSObjectProtocol?
    private var currentID: Any = NSNull()
    private var currentURL = ""
    private var pipActive = false
    private weak var presenter: UIViewController?

    func play(payload: [String: Any], baseURL: URL?, from presenter: UIViewController) throws -> [String: Any] {
        guard let raw = payload["url"] as? String, !raw.isEmpty,
              let url = URL(string: raw, relativeTo: baseURL)?.absoluteURL else { throw PlayError.bad_url }
        guard url.scheme == "https" else { throw PlayError.not_allowed }
        begin(url: url, payload: payload, presenter: presenter, cookieHostAllowed: ShellConfig.allowedHosts.contains(url.host ?? ""))
        return ["id": payload["id"] ?? NSNull(), "url": url.absoluteString]
    }

    /// 视频离线（I5）：播本机已经下好的文件（`VideoStore` 的目录）。不带 Cookie；画中画、AirPlay、锁屏控制和在线播放一样。
    /// `video.state` 的 url 是 file://…，外壳据此认出是离线播放（进度由原生记、联网后补报）。
    func playLocal(file: URL, payload: [String: Any], from presenter: UIViewController) -> [String: Any] {
        start(url: file, payload: payload, presenter: presenter, cookies: [])
        return ["id": payload["id"] ?? NSNull(), "url": file.absoluteString, "local": true]
    }

    /// 调试用（`-NWEBTestMedia <地址>`）：直接播一个测试地址，允许 http 的本机地址，用来抓请求头验证 Cookie 是否带上。
    /// `direct`：不经 Cookie 库、直接交给播放器的 Cookie（WKWebView 的 Cookie 库在 App-Bound Domains 下不收通道以外的域名，
    /// 所以「库 → 选出」和「选出 → 真的发到服务器」要分两步验证）。
    func playTest(url: URL, from presenter: UIViewController, direct: [HTTPCookie] = []) {
        begin(url: url, payload: ["id": "test", "title": "Cookie test"], presenter: presenter, cookieHostAllowed: true, direct: direct)
    }

    /// 域名匹配（同 Cookie 规范）：完全相同，或 Cookie 域是媒体主机的父域；Secure 的只给 https。
    static func cookies(_ all: [HTTPCookie], matching url: URL) -> [HTTPCookie] {
        guard let host = url.host?.lowercased() else { return [] }
        return all.filter { c in
            let d = c.domain.lowercased()
            let bare = d.hasPrefix(".") ? String(d.dropFirst()) : d
            let domainOK = host == bare || (d.hasPrefix(".") && host.hasSuffix("." + bare))
            let secureOK = !c.isSecure || url.scheme == "https"
            let pathOK = url.path.isEmpty ? c.path == "/" : url.path.hasPrefix(c.path)
            return domainOK && secureOK && pathOK
        }
    }

    private func begin(url: URL, payload: [String: Any], presenter: UIViewController, cookieHostAllowed: Bool, direct: [HTTPCookie] = []) {
        guard cookieHostAllowed else { return start(url: url, payload: payload, presenter: presenter, cookies: []) }
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] all in
            let picked = Self.cookies(all, matching: url)
            AudioSessionExperiment.shared.log("native player cookies: \(picked.count) from store for \(url.host ?? "") names=\(picked.map { $0.name }.sorted()); direct=\(direct.count); store total=\(all.count)")
            self?.start(url: url, payload: payload, presenter: presenter, cookies: picked + direct)
        }
    }

    private func start(url: URL, payload: [String: Any], presenter: UIViewController, cookies: [HTTPCookie]) {
        stop(reason: "replaced")
        self.presenter = presenter
        currentID = payload["id"] ?? NSNull()
        currentURL = url.absoluteString

        var options: [String: Any] = [:]
        if let headers = payload["headers"] as? [String: String], !headers.isEmpty {
            options["AVURLAssetHTTPHeaderFieldsKey"] = headers
        }
        if !cookies.isEmpty { options[AVURLAssetHTTPCookiesKey] = cookies }
        let asset = AVURLAsset(url: url, options: options)
        let item = AVPlayerItem(asset: asset)
        if let title = payload["title"] as? String, !title.isEmpty {
            let m = AVMutableMetadataItem()
            m.identifier = .commonIdentifierTitle
            m.value = title as NSString
            m.extendedLanguageTag = "und"
            item.externalMetadata = [m]
        }

        let p = AVPlayer(playerItem: item)
        p.allowsExternalPlayback = true                          // AirPlay
        p.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        player = p

        let c = PlayerController()
        c.player = p
        c.delegate = self
        c.allowsPictureInPicturePlayback = true
        c.canStartPictureInPictureAutomaticallyFromInline = true
        c.updatesNowPlayingInfoCenter = true
        c.modalPresentationStyle = .fullScreen
        c.onDismissed = { [weak self, weak c] in
            // 只处理「当前这一个」播放器被关掉；被新视频替换掉的旧播放器消失时，不能把新播放器也停掉。
            guard let self, let c, c === self.controller, !self.pipActive else { return }
            self.stop(reason: "closed")
        }
        controller = c

        if let start = payload["startAt"] as? Double, start > 0 {
            p.seek(to: CMTime(seconds: start, preferredTimescale: 600))
        }

        observers.append(item.observe(\.status) { [weak self] item, _ in
            DispatchQueue.main.async {
                if item.status == .failed { self?.report("failed", extra: ["error": item.error?.localizedDescription ?? ""]) }
                if item.status == .readyToPlay { self?.report("ready") }
            }
        })
        observers.append(p.observe(\.timeControlStatus) { [weak self] p, _ in
            DispatchQueue.main.async {
                switch p.timeControlStatus {
                case .playing: self?.report("playing")
                case .paused: self?.report("paused")
                default: break
                }
            }
        })
        timeObserver = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 5, preferredTimescale: 1), queue: .main) { [weak self] _ in
            guard let self, self.player?.timeControlStatus == .playing else { return }
            self.report("playing")
        }
        endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            self?.report("ended")
        }

        // 会话在启动时已设好；这里再确认一次是激活的。
        try? AVAudioSession.sharedInstance().setActive(true)
        AudioSessionExperiment.shared.log("native player start \(AudioSessionExperiment.shared.describe())")

        presenter.present(c, animated: true) { p.play() }
    }

    func stop(reason: String) {
        guard player != nil else { return }
        report(reason)
        if let t = timeObserver { player?.removeTimeObserver(t) }
        timeObserver = nil
        observers.forEach { $0.invalidate() }
        observers = []
        if let e = endObserver { NotificationCenter.default.removeObserver(e) }
        endObserver = nil
        player?.pause()
        player = nil
        if let c = controller, c.presentingViewController != nil { c.dismiss(animated: true) }
        controller = nil
        pipActive = false
    }

    private var lastReported = ""

    private func report(_ state: String, extra: [String: Any] = [:]) {
        guard let p = player else { return }
        let pos = p.currentTime().seconds
        // 同一状态、同一秒内不重复报（KVO 在起播时会连着触发几次）。
        let key = "\(state)@\(Int(pos.isFinite ? pos : 0))"
        if key == lastReported { return }
        lastReported = key
        let dur = p.currentItem?.duration.seconds ?? .nan
        var payload: [String: Any] = [
            "id": currentID,
            "url": currentURL,
            "state": state,
            "position": pos.isFinite ? (pos * 10).rounded() / 10 : 0,
            "duration": dur.isFinite ? (dur * 10).rounded() / 10 : NSNull(),
            "pip": pipActive,
        ]
        extra.forEach { payload[$0.key] = $0.value }
        AudioSessionExperiment.shared.log("video.state \(state) pos=\(payload["position"] ?? 0)")
        onState?(payload)
    }

    // MARK: 画中画

    func playerViewControllerWillStartPictureInPicture(_ c: AVPlayerViewController) {
        pipActive = true
        AudioSessionExperiment.shared.log("pip will start")
    }

    func playerViewControllerDidStopPictureInPicture(_ c: AVPlayerViewController) {
        pipActive = false
        AudioSessionExperiment.shared.log("pip did stop; presented=\(c.presentingViewController != nil)")
        if c.presentingViewController == nil { stop(reason: "closed") }
    }

    func playerViewController(_ c: AVPlayerViewController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        let log = AudioSessionExperiment.shared
        guard let presenter else {
            log.log("pip restore: no presenter")
            return completionHandler(false)
        }
        if c.presentingViewController != nil {
            log.log("pip restore: already presented")
            return completionHandler(true)
        }
        // 小窗开始时播放器已被系统收起；这里把它重新全屏放回去，放好后再告诉系统可以收掉小窗。
        // 如果上面还盖着别的弹层（例如调试菜单），先收掉它。
        let show = {
            presenter.present(c, animated: false) {
                log.log("pip restore: presented")
                completionHandler(true)
            }
        }
        if let other = presenter.presentedViewController, other !== c {
            log.log("pip restore: dismissing other presented controller first")
            other.dismiss(animated: false, completion: show)
        } else {
            show()
        }
    }

    func playerViewControllerWillStopPictureInPicture(_ c: AVPlayerViewController) {
        AudioSessionExperiment.shared.log("pip will stop")
    }

    func playerViewController(_ c: AVPlayerViewController, failedToStartPictureInPictureWithError error: Error) {
        AudioSessionExperiment.shared.log("pip failed to start: \(error.localizedDescription)")
    }

    func playerViewControllerShouldAutomaticallyDismissAtPictureInPictureStart(_ c: AVPlayerViewController) -> Bool { true }
}

/// 只为了知道「用户把播放器关掉了」。
final class PlayerController: AVPlayerViewController {
    var onDismissed: (() -> Void)?

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil { onDismissed?() }
    }
}
