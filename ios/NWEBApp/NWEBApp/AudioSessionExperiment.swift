import AVFoundation
import Foundation

/// 音频会话：`.playback` + `.mixWithOthers`。
/// M0 的实验：网页（WKWebView）里的视频是否受 App 自己的音频会话影响。
/// 原生播放器（M2）用同一个会话。事件写到 Documents/nweb-audio.log 供走查读取。
final class AudioSessionExperiment {
    static let shared = AudioSessionExperiment()
    private var observers: [NSObjectProtocol] = []

    func start() {
        let s = AVAudioSession.sharedInstance()
        do {
            // 对照实验：`-NWEBMix 0` 关掉混音（默认开）。
            let mix = ShellConfig.launchArgument("NWEBMix") != "0"
            try s.setCategory(.playback, mode: .moviePlayback, options: mix ? [.mixWithOthers] : [])
            try s.setActive(true)
            log("configured \(describe())")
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
    /// 静音／暂停后放回 .mixWithOthers 并通知别的 App 可以恢复。App 启动时仍是混音（视频库播放器的行为不变）。
    /// Apple：https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/mixwithothers（“Clearing this option and then activating your session interrupts other audio sessions”）
    ///       https://developer.apple.com/documentation/avfaudio/avaudiosession/setactive(_:options:)
    func claim(_ on: Bool) {
        let s = AVAudioSession.sharedInstance()
        do {
            if on {
                try? s.setActive(false)     // 先放掉再以「不可混音」重新激活：这一次激活才会让别的 App 暂停
                try s.setCategory(.playback, mode: .moviePlayback, options: [])
                try s.setActive(true)
            } else {
                try s.setActive(false, options: .notifyOthersOnDeactivation)
                try s.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
                try s.setActive(true)
            }
            log("claim on=\(on) \(describe())")
        } catch {
            log("claim failed on=\(on): \(error.localizedDescription)")
        }
    }

    func snapshot() -> [String: Any] {
        let s = AVAudioSession.sharedInstance()
        return [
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
