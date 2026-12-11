import AVFoundation
import AVKit
import UIKit

/// T-475 步 5：mpv 的显卡出画层。mpv 自己用 vo=gpu-next（libplacebo）经 MoltenVK 画进这块 CAMetalLayer，
/// 硬解的帧不拷回内存、缩放和换格式都在显卡上做；HDR / 杜比视界由显卡端色调映射。
/// 没有画中画：系统画中画只认 AVPlayerLayer 或 AVSampleBufferDisplayLayer（https://developer.apple.com/documentation/avkit/avpictureinpicturecontroller/contentsource-swift.class）。
/// 要画中画的人用 `-NWEBMpvVO sw` 回到老路。

/// MPVKit 示例里的写法：MoltenVK 会把 drawableSize 设成 1x1 来结束一次呈现，层会闪、尺寸卡在 1x1（mpv PR 13651）；
/// 打开 EDR 必须在主线程（https://github.com/mpvkit/MPVKit 的 Demo）。
final class MetalLayer: CAMetalLayer {
    override var drawableSize: CGSize {
        get { super.drawableSize }
        set { if Int(newValue.width) > 1 && Int(newValue.height) > 1 { super.drawableSize = newValue } }
    }
    override var wantsExtendedDynamicRangeContent: Bool {
        get { super.wantsExtendedDynamicRangeContent }
        set {
            if Thread.isMainThread { super.wantsExtendedDynamicRangeContent = newValue }
            else { DispatchQueue.main.sync { super.wantsExtendedDynamicRangeContent = newValue } }
        }
    }
}

/// 层是子层、不是视图自己的背后层：MoltenVK 在 mpv 的画面线程里改层属性，背后层会被 UIKit 的「非主线程改视图层」检查报错
/// （MPVKit 的 Demo 也是 addSublayer）。
final class MetalView: UIView {
    let metalLayer = MetalLayer()
    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        metalLayer.framebufferOnly = true
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.contentsScale = UIScreen.main.scale
        layer.addSublayer(metalLayer)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.frame = bounds
        CATransaction.commit()
    }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let s = window?.screen.scale { metalLayer.contentsScale = s }
    }
}

final class MetalRenderer: PlayerRenderer {
    let kind = "metal"
    private let v = MetalView()
    var view: UIView { v }
    var layer: CAMetalLayer { v.metalLayer }
    /// 迷你窗裁切铺满：mpv 的 panscan（1 = 铺满裁切，0 = 等比完整）
    var onFill: ((Bool) -> Void)?
    var fill = false { didSet { if fill != oldValue { onFill?(fill) } } }
    /// 画面本身的显示尺寸（mpv 的 dwidth/dheight）
    var pictureSize = CGSize.zero
    private var frames = 0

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
        ["pictureSize": ["w": pictureSize.width, "h": pictureSize.height],
         "drawable": ["w": layer.drawableSize.width, "h": layer.drawableSize.height]]
    }

    func attach(player: AVPlayer, item: AVPlayerItem) {}
    func replaceItem(_ item: AVPlayerItem) {}
    func detach() {}
    func makePiP() -> AVPictureInPictureController? { nil }
}
