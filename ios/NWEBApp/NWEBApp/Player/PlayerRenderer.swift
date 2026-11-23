import AVFoundation
import AVKit
import CoreMedia
import CoreVideo
import UIKit

/// 画面怎么显示、画中画从哪取画面——做成可以换的一层（产品决定：特效字幕在画中画小窗里也要完整显示）。
/// 播放器对象（InlinePlayer）、桥、网页那一半都不知道现在用的是哪一种；换显示方式不改它们。
///
/// 现在有两种：
///  - `PlayerLayerRenderer`（默认）：AVPlayerLayer 直接显示。HDR / 杜比视界、耗电都是系统最好的那条路；
///    但画中画小窗只显示视频帧，画在上面的字幕层进不去。
///  - `SampleBufferRenderer`（试验，`-NWEBPlayerRenderer sample`）：从 AVPlayer 逐帧取出画面 → （这里可以把字幕画进这一帧）→
///    送进 AVSampleBufferDisplayLayer；画中画用 `AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer:playbackDelegate:)`，
///    小窗里显示的就是画好字幕的帧。声音仍由 AVPlayer 出。
///    苹果文档：画中画支持 AVPlayerLayer 或 AVSampleBufferDisplayLayer 两种来源
///    https://developer.apple.com/documentation/avkit/avpictureinpicturecontroller/contentsource-swift.class
///    （另一条路「视频合成」AVPlayerItem.videoComposition 只支持文件、不支持 HLS，所以不用：
///     https://developer.apple.com/documentation/avfoundation/avplayeritem/videocomposition ）
protocol PlayerRenderer: AnyObject {
    /// 写进诊断数据："playerLayer" / "sampleBuffer"
    var kind: String { get }
    var view: UIView { get }
    /// true = 裁切铺满（迷你窗），false = 等比完整显示
    var fill: Bool { get set }
    /// 画面本身（不含黑边）在 view 里的范围；还没有画面时是 .zero
    var pictureRect: CGRect { get }
    func attach(player: AVPlayer, item: AVPlayerItem)
    /// NP3 `player.replace`: the same AVPlayer now plays another item. The layer (and its picture-in-picture) stays.
    func replaceItem(_ item: AVPlayerItem)
    func detach()
    /// 画中画控制器（设备不支持时是 nil）。调用方负责设 delegate、留住它。
    func makePiP() -> AVPictureInPictureController?
    /// 诊断用的计数
    var stats: [String: Any] { get }
}

// MARK: - AVPlayerLayer

final class PlayerLayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}

final class PlayerLayerRenderer: PlayerRenderer {
    let kind = "playerLayer"
    private let v = PlayerLayerView()
    var view: UIView { v }
    var fill = false { didSet { v.playerLayer.videoGravity = fill ? .resizeAspectFill : .resizeAspect } }
    var pictureRect: CGRect { v.playerLayer.videoRect }
    var stats: [String: Any] { ["readyForDisplay": v.playerLayer.isReadyForDisplay] }

    init() { v.playerLayer.videoGravity = .resizeAspect }

    func attach(player: AVPlayer, item: AVPlayerItem) { v.playerLayer.player = player }
    func replaceItem(_ item: AVPlayerItem) {}              // the layer follows the player's current item
    func detach() { v.playerLayer.player = nil }

    func makePiP() -> AVPictureInPictureController? {
        guard AVPictureInPictureController.isPictureInPictureSupported() else { return nil }
        return AVPictureInPictureController(playerLayer: v.playerLayer)
    }
}

// MARK: - AVSampleBufferDisplayLayer（试验）

final class SampleBufferView: UIView {
    override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
    var displayLayer: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }
}

/// The AV prototype pulls frames on a display link. mpv supplies background-rendered SDR frames.
/// Both sources feed this same layer, including when its view moves to a wired display.
final class SampleBufferRenderer: NSObject, PlayerRenderer, AVPictureInPictureSampleBufferPlaybackDelegate {
    let kind = "sampleBuffer"
    private let v = SampleBufferView()
    var view: UIView { v }
    var fill = false { didSet { v.displayLayer.videoGravity = fill ? .resizeAspectFill : .resizeAspect } }

    /// 把字幕画进这一帧（就地改像素；参数是这一帧和它的媒体时间）。nil = 不合成。libass 的位图以后从这里混进去。
    var compose: ((CVPixelBuffer, CMTime) -> Void)?

    private weak var mpvPlayer: InlinePlayer?
    private var output: AVPlayerItemVideoOutput?
    private weak var player: AVPlayer?
    private weak var item: AVPlayerItem?
    private var link: CADisplayLink?
    private var timebase: CMTimebase?
    private var pictureSize = CGSize.zero
    private var enqueued = 0
    private var composited = 0
    private var dropped = 0
    private var failures = 0
    private var resyncs = 0
    // mpv frames: scheduled at a deadline vs shown at once, and how far ahead the deadline was
    private var mpvScheduled = 0
    private var mpvImmediate = 0
    private var mpvLeadSum = 0.0
    private var mpvLeadMin = Double.infinity
    private var mpvLeadMax = -Double.infinity

    override init() {
        super.init()
        v.displayLayer.videoGravity = .resizeAspect
        v.backgroundColor = .black
    }

    var pictureRect: CGRect {
        guard pictureSize.width > 0, pictureSize.height > 0, v.bounds.width > 0 else { return .zero }
        if fill {
            let k = max(v.bounds.width / pictureSize.width, v.bounds.height / pictureSize.height)
            let s = CGSize(width: pictureSize.width * k, height: pictureSize.height * k)
            return CGRect(x: (v.bounds.width - s.width) / 2, y: (v.bounds.height - s.height) / 2, width: s.width, height: s.height)
        }
        return AVMakeRect(aspectRatio: pictureSize, insideRect: v.bounds)
    }

    var stats: [String: Any] {
        ["framesEnqueued": enqueued, "framesComposited": composited, "backpressureDrops": dropped, "enqueueFailures": failures, "timebaseResyncs": resyncs,
         "pictureSize": ["w": pictureSize.width, "h": pictureSize.height],
         "layerStatus": v.displayLayer.sampleBufferRenderer.status.rawValue,
         "mpvScheduled": mpvScheduled, "mpvImmediate": mpvImmediate,
         "mpvLeadMs": mpvScheduled > 0 ? ["mean": (mpvLeadSum / Double(mpvScheduled) * 10000).rounded() / 10,
                                          "min": (mpvLeadMin * 10000).rounded() / 10, "max": (mpvLeadMax * 10000).rounded() / 10] as [String: Any] : NSNull()]
    }

    func attach(player: AVPlayer, item: AVPlayerItem) {
        self.player = player
        self.item = item
        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
        ]
        let o = AVPlayerItemVideoOutput(pixelBufferAttributes: attrs)
        item.add(o)
        output = o
        installTimebase()
        let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
        l.add(to: .main, forMode: .common)
        link = l
    }

    func replaceItem(_ item: AVPlayerItem) {
        guard let o = output else { return }
        self.item?.remove(o)
        item.add(o)
        self.item = item
    }

    func attach(mpvPlayer: InlinePlayer) {
        self.mpvPlayer = mpvPlayer
        installTimebase()
    }

    private func installTimebase() {
        // 图层自己的时间基准跟着播放器走：画中画小窗的进度、暂停状态按它显示
        var tb: CMTimebase?
        CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault, sourceClock: CMClockGetHostTimeClock(), timebaseOut: &tb)
        timebase = tb
        v.displayLayer.controlTimebase = tb
    }

    func displayMpvFrame(_ buffer: CVPixelBuffer, deadline: Double?, position: Double, rate: Double) {
        guard mpvPlayer != nil else { return }
        pictureSize = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        syncMpvClock(position: position, rate: rate)
        // NP1 second round: a frame whose deadline already passed (slow software scaling on a phone) is shown at once
        // instead of being scheduled into the past, so a renderer that is always a little late still shows pictures.
        if let deadline, rate > 0, let timebase, deadline > ProcessInfo.processInfo.systemUptime {
            // mpv supplied a host deadline, not a container PTS. Convert that
            // instant into this layer's media timeline (also used by PiP).
            let host = CMClockGetHostTimeClock()
            let lead = deadline - ProcessInfo.processInfo.systemUptime
            mpvScheduled += 1
            mpvLeadSum += lead
            mpvLeadMin = min(mpvLeadMin, lead)
            mpvLeadMax = max(mpvLeadMax, lead)
            let delta = CMTime(seconds: lead, preferredTimescale: 1_000_000)
            let target = CMTimeAdd(CMClockGetTime(host), delta)
            enqueue(buffer, at: CMSyncConvertTime(target, from: host, to: timebase), immediately: false)
        } else {
            mpvImmediate += 1
            enqueue(buffer, at: CMTime(seconds: position, preferredTimescale: 60_000))
        }
    }

    func flushMpvFrames() { v.displayLayer.sampleBufferRenderer.flush() }

    func syncMpvClock(position: Double, rate: Double) {
        guard position.isFinite else { return }
        syncTimebase(time: CMTime(seconds: position, preferredTimescale: 60_000), rate: rate)
    }

    func detach() {
        link?.invalidate()
        link = nil
        if let o = output { item?.remove(o) }
        output = nil
        mpvPlayer = nil
        v.displayLayer.controlTimebase = nil
        timebase = nil
        compose = nil
        v.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        player = nil
        item = nil
    }

    func makePiP() -> AVPictureInPictureController? {
        guard AVPictureInPictureController.isPictureInPictureSupported() else { return nil }
        return AVPictureInPictureController(contentSource: .init(sampleBufferDisplayLayer: v.displayLayer, playbackDelegate: self))
    }

    @objc private func tick(_ l: CADisplayLink) {
        guard let o = output, let p = player else { return }
        let rate = p.currentItem?.timebase.map { CMTimebaseGetRate($0) } ?? Double(p.rate)
        syncTimebase(time: p.currentTime(), rate: rate)
        let t = o.itemTime(forHostTime: l.targetTimestamp)
        guard o.hasNewPixelBuffer(forItemTime: t), let pb = o.copyPixelBuffer(forItemTime: t, itemTimeForDisplay: nil) else { return }
        pictureSize = CGSize(width: CVPixelBufferGetWidth(pb), height: CVPixelBufferGetHeight(pb))
        if let compose {
            compose(pb, t)
            composited += 1
        }
        enqueue(pb, at: t)
    }

    /// 图层的时间基准和播放器差得多了（跳转、暂停、缓冲）才校一次，平时让它自己走
    private func syncTimebase(time now: CMTime, rate: Double) {
        guard let tb = timebase, now.isNumeric else { return }
        if abs(CMTimebaseGetRate(tb) - rate) > 0.001 || abs(CMTimebaseGetTime(tb).seconds - now.seconds) > 0.05 {
            CMTimebaseSetTime(tb, time: now)
            CMTimebaseSetRate(tb, rate: rate)
            resyncs += 1
        }
    }

    private func enqueue(_ pb: CVPixelBuffer, at t: CMTime, immediately: Bool = true) {
        let r = v.displayLayer.sampleBufferRenderer
        if r.status == .failed || r.requiresFlushToResumeDecoding {
            failures += 1
            r.flush()
        }
        guard r.isReadyForMoreMediaData else {
            dropped += 1
            return
        }
        var fmt: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pb, formatDescriptionOut: &fmt)
        guard let fmt else { failures += 1; return }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: t, decodeTimeStamp: .invalid)
        var sb: CMSampleBuffer?
        CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pb, formatDescription: fmt, sampleTiming: &timing, sampleBufferOut: &sb)
        guard let sb else { failures += 1; return }
        // Display-link frames and paused redraws are already due.
        if immediately, let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true), CFArrayGetCount(arr) > 0 {
            let d = unsafeBitCast(CFArrayGetValueAtIndex(arr, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(d, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        r.enqueue(sb)
        enqueued += 1
        if mpvPlayer != nil { composited += 1 }
    }

    // MARK: 画中画小窗的播放控制（小窗上的播放 / 暂停 / 快进快退按钮问的是这里）

    func pictureInPictureController(_ c: AVPictureInPictureController, setPlaying playing: Bool) {
        if let mpvPlayer { mpvPlayer.setPlaying(playing); return }
        if playing { player?.play() } else { player?.pause() }
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ c: AVPictureInPictureController) -> CMTimeRange {
        if let mpvPlayer, mpvPlayer.duration > 0 {
            return CMTimeRange(start: .zero, duration: CMTime(seconds: mpvPlayer.duration, preferredTimescale: 60_000))
        }
        guard let d = item?.duration, d.isNumeric else { return CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity) }
        return CMTimeRange(start: .zero, duration: d)
    }

    func pictureInPictureControllerIsPlaybackPaused(_ c: AVPictureInPictureController) -> Bool {
        mpvPlayer?.paused ?? (player?.timeControlStatus == .paused)
    }

    func pictureInPictureController(_ c: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {}

    func pictureInPictureController(_ c: AVPictureInPictureController, skipByInterval skipInterval: CMTime, completion completionHandler: @escaping () -> Void) {
        if let mpvPlayer {
            mpvPlayer.skip(by: skipInterval.seconds, completion: completionHandler)
            return
        }
        guard let p = player else { return completionHandler() }
        p.seek(to: CMTimeAdd(p.currentTime(), skipInterval), toleranceBefore: .zero, toleranceAfter: .zero) { _ in completionHandler() }
    }

    // MARK: 测试用的「字幕」

    /// 位置验证：在帧的下方画一行带描边的字和当前媒体时间。真正的字幕位图以后从 `compose` 接进来。
    static func testSubtitle(_ pb: CVPixelBuffer, _ t: CMTime) {
        guard CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_32BGRA else { return }
        CVPixelBufferLockBaseAddress(pb, [])
        defer { CVPixelBufferUnlockBaseAddress(pb, []) }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        guard let base = CVPixelBufferGetBaseAddress(pb),
              let ctx = CGContext(data: base, width: w, height: h, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pb),
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return }
        ctx.translateBy(x: 0, y: CGFloat(h))
        ctx.scaleBy(x: 1, y: -1)
        UIGraphicsPushContext(ctx)
        let size = CGFloat(h) * 0.07
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let text = String(format: "画进帧里的字幕（测试） %.2f", t.seconds)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: size, weight: .heavy), .foregroundColor: UIColor.systemYellow,
            .strokeColor: UIColor.black, .strokeWidth: -4.0, .paragraphStyle: style,
        ]
        (text as NSString).draw(in: CGRect(x: 0, y: CGFloat(h) * 0.80, width: CGFloat(w), height: size * 1.4), withAttributes: attrs)
        UIGraphicsPopContext()
    }
}
