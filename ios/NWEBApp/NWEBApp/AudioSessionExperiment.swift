import AVFoundation
import Foundation

/// 声音模式（T-332，决定记录 DigitaqAgent/decisions/nweb/D-0700.md）：
/// - mix「同时播放」（默认，原来的行为）：`.playback` + `.mixWithOthers`，和音乐等别的 App 一起响，互不打断；系统不显示锁屏控件。
/// - exclusive「独占」：`.playback` 不带混音，我们一播别的 App 就停；锁屏／控制中心显示我们的播放控件（NowPlaying.swift），耳机线控归我们。
/// 值只存一处（UserDefaults `nweb.audio.mode`）：播放器「更多」菜单和网页设置「视频 › 声音」（桥 audio.mode.get / audio.mode.set）读写的都是它。
enum AudioMode: String {
    case mix, exclusive
    var options: AVAudioSession.CategoryOptions { self == .mix ? [.mixWithOthers] : [] }
    var label: String { self == .mix ? "同时播放" : "独占" }
}

extension Notification.Name {
    /// 声音模式变了（object = AudioMode）。页面内播放器据此更新锁屏信息和「更多」菜单，网页据此刷新设置。
    static let nwebAudioModeChanged = Notification.Name("nweb.audio.mode.changed")
}

/// 音频会话。M0 的实验：网页（WKWebView）里的视频是否受 App 自己的音频会话影响。
/// 原生播放器（M2）用同一个会话。事件写到 Documents/nweb-audio.log 供走查读取。
final class AudioSessionExperiment {
    static let shared = AudioSessionExperiment()
    static let modeKey = "nweb.audio.mode"
    private var observers: [NSObjectProtocol] = []

    /// 当前声音模式。对照实验的启动参数 `-NWEBMix 0` 仍可强制独占（只影响这一次启动，不写入设置）。
    var mode: AudioMode {
        if ShellConfig.launchArgument("NWEBMix") == "0" { return .exclusive }
        return UserDefaults.standard.string(forKey: Self.modeKey).flatMap(AudioMode.init(rawValue:)) ?? .mix
    }

    /// 切换声音模式：存起来并立刻重设会话。`playing` = 此刻有我们的声音在放；独占时这一次激活会让别的 App 停下。
    /// 先放掉再以新选项激活（和 claim 一样）；正在放的播放器可能短暂停顿，由调用方接着放。
    func setMode(_ m: AudioMode, playing: Bool) {
        UserDefaults.standard.set(m.rawValue, forKey: Self.modeKey)
        let s = AVAudioSession.sharedInstance()
        do {
            try? s.setActive(false, options: m == .mix ? .notifyOthersOnDeactivation : [])
            try s.setCategory(.playback, mode: .moviePlayback, options: m.options)
            if m == .mix || playing { try s.setActive(true) }
            log("mode=\(m.rawValue) playing=\(playing) \(describe())")
        } catch {
            log("mode=\(m.rawValue) failed: \(error.localizedDescription)")
        }
        NotificationCenter.default.post(name: .nwebAudioModeChanged, object: m)
    }

    func start() {
        let s = AVAudioSession.sharedInstance()
        do {
            let m = mode
            try s.setCategory(.playback, mode: .moviePlayback, options: m.options)
            // 独占时启动不激活：否则一打开 App 就把他正在听的音乐停掉；开播时（InlinePlayer.start）才激活
            if m == .mix { try s.setActive(true) }
            log("configured mode=\(m.rawValue) \(describe())")
        } catch {
            log("configure failed: \(error.localizedDescription)")
        }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ?? 99
            self?.log("interruption type=\(raw) \(self?.describe() ?? "")")
        })
        observers.append(nc.addObserver(forName: AVAudioSession.silenceSecondaryAudioHintNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionSilenceSecondaryAudioHintTypeKey] as? UInt ?? 99
            self?.log("silenceSecondaryAudioHint type=\(raw)")
        })
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 99
            self?.log("routeChange reason=\(raw) \(self?.describe() ?? "")")
        })
    }

    /// 动态里的视频带声音播放时：去掉 mixWithOthers 重新激活，别的 App 的声音按系统规则暂停或压低；
    /// 静音／暂停后放回 .mixWithOthers 并通知别的 App 可以恢复。放回时按当前声音模式（同时播放＝混音；独占＝保持不混音）。
    /// Apple：https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/mixwithothers（“Clearing this option and then activating your session interrupts other audio sessions”）
    ///       https://developer.apple.com/documentation/avfaudio/avaudiosession/setactive(_:options:)
    func claim(_ on: Bool) {
        let s = AVAudioSession.sharedInstance()
        do {
            if on {
                try? s.setActive(false)     // 先放掉再以「不可混音」重新激活：这一次激活才会让别的 App 暂停
                try s.setCategory(.playback, mode: .moviePlayback, options: [])
                try s.setActive(true)
            } else if mode == .mix {
                try s.setActive(false, options: .notifyOthersOnDeactivation)
                try s.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
                try s.setActive(true)
            } else {
                // 独占模式：本来就不混音，放回时保持独占的选项（不改回混音）
                try s.setCategory(.playback, mode: .moviePlayback, options: [])
            }
            log("claim on=\(on) \(describe())")
        } catch {
            log("claim failed on=\(on): \(error.localizedDescription)")
        }
    }

    func snapshot() -> [String: Any] {
        let s = AVAudioSession.sharedInstance()
        return [
            "audioMode": mode.rawValue,
            "category": s.category.rawValue,
            "mode": s.mode.rawValue,
            "options": s.categoryOptions.rawValue,
            "mixWithOthers": s.categoryOptions.contains(.mixWithOthers),
            "isOtherAudioPlaying": s.isOtherAudioPlaying,
            "secondaryAudioShouldBeSilencedHint": s.secondaryAudioShouldBeSilencedHint,
        ]
    }

    func describe() -> String {
        let s = snapshot()
        return "category=\(s["category"] ?? "") options=\(s["options"] ?? "") mix=\(s["mixWithOthers"] ?? "") otherPlaying=\(s["isOtherAudioPlaying"] ?? "")"
    }

    func log(_ line: String) {
        let stamp = ISO8601DateFormatter().string(from: Date())
        let text = "\(stamp) \(line)\n"
        NSLog("[NWEB audio] %@", line)
        guard let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let file = dir.appendingPathComponent("nweb-audio.log")
        if let h = try? FileHandle(forWritingTo: file) {
            h.seekToEndOfFile()
            h.write(Data(text.utf8))
            try? h.close()
        } else {
            try? Data(text.utf8).write(to: file)
        }
    }
}
