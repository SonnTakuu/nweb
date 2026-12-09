import MediaPlayer
import UIKit
import WebKit

/// 锁屏／控制中心的「正在播放」和远程控制（T-332）。只在声音模式＝独占时登记；同时播放（混音）时系统本来就不显示，这里清空。
/// 依据：https://developer.apple.com/documentation/mediaplayer/mpnowplayinginfocenter
///       https://developer.apple.com/documentation/mediaplayer/mpremotecommandcenter
///       （混音会话不会成为「正在播放」的 App：https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/mixwithothers）
final class NowPlaying {
    struct Handlers {
        var play: () -> Void
        var pause: () -> Void
        var toggle: () -> Void
        var skip: (Double) -> Void
        var seek: (Double) -> Void
    }

    static let shared = NowPlaying()
    private var targets: [(MPRemoteCommand, Any)] = []
    private var artworkURL = ""
    private var artwork: MPMediaItemArtwork?
    private(set) var active = false

    /// 独占时每次状态变化调用一次（播放、暂停、拖动、换集）。
    func update(title: String, poster: String, position: Double, duration: Double, rate: Double, handlers: Handlers) {
        if !active { register(handlers) }
        active = true
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position.isFinite ? max(0, position) : 0,
            MPNowPlayingInfoPropertyPlaybackRate: rate,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
        ]
        if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
        if let artwork, poster == artworkURL { info[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = rate > 0 ? .playing : .paused
        if poster != artworkURL { loadArtwork(poster) }
    }

    /// 关播放器、或切到同时播放时：清掉锁屏信息并退还远程控制。
    func clear() {
        guard active || MPNowPlayingInfoCenter.default().nowPlayingInfo != nil else { return }
        active = false
        let c = MPRemoteCommandCenter.shared()
        for (cmd, t) in targets { cmd.removeTarget(t) }
        targets = []
        for cmd in [c.playCommand, c.pauseCommand, c.togglePlayPauseCommand, c.skipForwardCommand, c.skipBackwardCommand, c.changePlaybackPositionCommand] {
            cmd.isEnabled = false
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    private func register(_ h: Handlers) {
        let c = MPRemoteCommandCenter.shared()
        func add(_ cmd: MPRemoteCommand, _ f: @escaping (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus) {
            cmd.isEnabled = true
            targets.append((cmd, cmd.addTarget(handler: f)))
        }
        add(c.playCommand) { _ in h.play(); return .success }
        add(c.pauseCommand) { _ in h.pause(); return .success }
        add(c.togglePlayPauseCommand) { _ in h.toggle(); return .success }
        // 和画面上的按钮一致：后退 10 秒、前进 15 秒
        c.skipBackwardCommand.preferredIntervals = [10]
        c.skipForwardCommand.preferredIntervals = [15]
        add(c.skipBackwardCommand) { e in h.skip(-((e as? MPSkipIntervalCommandEvent)?.interval ?? 10)); return .success }
        add(c.skipForwardCommand) { e in h.skip((e as? MPSkipIntervalCommandEvent)?.interval ?? 15); return .success }
        add(c.changePlaybackPositionCommand) { e in
            guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            h.seek(e.positionTime)
            return .success
        }
    }

    /// 海报：带上 WKWebView 里这个域名的登录 Cookie 取图（和播放器取片子同一套挑选），值不写日志。
    private func loadArtwork(_ poster: String) {
        artworkURL = poster
        artwork = nil
        guard let url = URL(string: poster), url.scheme?.hasPrefix("http") == true else { return }
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] all in
            var req = URLRequest(url: url, timeoutInterval: 15)
            let picked = ShellConfig.allowedHosts.contains(url.host ?? "") ? NativePlayer.cookies(all, matching: url) : []
            HTTPCookie.requestHeaderFields(with: picked).forEach { req.setValue($0.value, forHTTPHeaderField: $0.key) }
            URLSession.shared.dataTask(with: req) { data, _, _ in
                guard let data, let img = UIImage(data: data) else { return }
                DispatchQueue.main.async {
                    guard let self, self.artworkURL == poster, self.active else { return }
                    let art = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
                    self.artwork = art
                    var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                    info[MPMediaItemPropertyArtwork] = art
                    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
                }
            }.resume()
        }
    }
}
