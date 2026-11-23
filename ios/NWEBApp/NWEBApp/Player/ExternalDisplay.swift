import AVFoundation
import UIKit

/// 有线外接显示器（USB-C / DisplayPort）：视频在外接屏上全屏显示，手机上留按钮、照常浏览（产品决定；AirPlay 仍然不做）。
///
/// 模拟器上已跑通（`xcrun simctl io <设备> screenConfig --display=external-0 power off/on` 能让模拟器的外接屏接上，不用图形界面）：
/// 外屏出画面＋特效字幕，手机只留按钮和一行说明。真机接线仍只有 Owner 能确认。默认开（`ShellConfig.externalDisplay`，调试菜单里有开关）；
/// 只在正在播放时占用外接屏，关着或不播时系统照旧镜像手机屏幕。
///
/// 做法（苹果文档 Presenting content on a connected display，2026-11-19 读的版本）：
///  - 系统默认：接上外接屏就镜像手机画面（手机比例，两边黑边，分辨率不是外接屏的原生分辨率）。
///  - 要在外接屏上放自己的内容：提供一个「外接显示、不可交互」角色的场景，它铺满整块外接屏。
///  - iOS 27 起：先在一个界面控制器上登记「场景配件」（UISceneAccessory），系统才会在有外接屏时连上这个场景；
///    登记可以随时开关（isEnabled）——我们只在「正在播放」时打开，不播时系统继续镜像。
///  - iOS 26：系统自己连这个场景，App 用「不给内容」来退出。**这条旧路这次没写**（要在 AppDelegate 里加一个方法，影响主界面的启动路径，
///    模拟器上又验证不了；Owner 的手机是 27 就用不到）。
///  https://developer.apple.com/documentation/uikit/presenting-content-on-a-connected-display
///
/// 画面和字幕怎么过去：把「画面视图＋字幕层」（PlayerSurfaceView.videoView / overlayHost）整个搬到外接屏的窗口里，按外接屏的原生尺寸排；
/// 手机上的播放器只剩按钮和一行「正在外接显示器上播放」。所以不管画面是 AVPlayerLayer、逐帧的 AVSampleBufferDisplayLayer，
/// 还是以后 mpv 类引擎的输出层，字幕是叠在上面的一层还是已经画进帧里，都跟着过去，不需要各写一套。
final class ExternalDisplayCenter {
    static let shared = ExternalDisplayCenter()

    private(set) weak var controller: ExternalPictureViewController?
    private var registration: AnyObject?            // UISceneAccessoryRegistration（iOS 27+）
    private(set) var wanted = false
    var onChange: (() -> Void)?

    var isConnected: Bool { controller != nil }

    /// 现在要不要占用外接屏（开关开着、且正在播放）。`host` = 主界面的控制器（配件登记在它上面）。
    func setWanted(_ on: Bool, host: UIViewController?) {
        wanted = on
        if #available(iOS 27.0, *) {
            if on, registration == nil, let host {
                let cfg = UISceneConfiguration(name: nil, sessionRole: .windowExternalDisplayNonInteractive)
                cfg.delegateClass = ExternalDisplaySceneDelegate.self
                registration = host.registerSceneAccessory(.externalNonInteractive(sceneConfiguration: cfg))
                AudioSessionExperiment.shared.log("external display: accessory registered")
            }
            if let r = registration as? UISceneAccessoryRegistration, r.isEnabled != on { r.isEnabled = on }
        }
    }

    var snapshot: [String: Any] {
        var o: [String: Any] = ["enabled": ShellConfig.externalDisplay, "wanted": wanted, "connected": isConnected, "registered": registration != nil]
        if #available(iOS 27.0, *), let r = registration as? UISceneAccessoryRegistration { o["available"] = r.isAvailable }
        if let v = controller?.view { o["size"] = ["w": v.bounds.width, "h": v.bounds.height] }
        return o
    }

    fileprivate func connected(_ c: ExternalPictureViewController) {
        controller = c
        AudioSessionExperiment.shared.log("external display: scene connected")
        onChange?()
    }

    fileprivate func disconnected() {
        controller = nil
        AudioSessionExperiment.shared.log("external display: scene disconnected")
        onChange?()
    }
}

/// 外接屏上的那一页：黑底，画面等比铺满，字幕层盖在画面本身的范围上。
final class ExternalPictureViewController: UIViewController {
    private weak var picture: UIView?
    private weak var overlay: UIView?
    private weak var renderer: PlayerRenderer?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
    }

    func mount(picture: UIView, overlay: UIView, renderer: PlayerRenderer) {
        self.picture = picture
        self.overlay = overlay
        self.renderer = renderer
        renderer.fill = false
        view.addSubview(picture)
        view.addSubview(overlay)
        view.setNeedsLayout()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let picture, picture.superview === view else { return }
        picture.frame = view.bounds
        let r = renderer?.pictureRect ?? .zero
        overlay?.frame = r.width > 1 && r.height > 1 ? r : view.bounds
    }

    override var prefersHomeIndicatorAutoHidden: Bool { true }
}

final class ExternalDisplaySceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene, session.role == .windowExternalDisplayNonInteractive else { return }
        let w = UIWindow(windowScene: ws)
        let c = ExternalPictureViewController()
        w.rootViewController = c
        w.isHidden = false
        window = w
        ExternalDisplayCenter.shared.connected(c)
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        ExternalDisplayCenter.shared.disconnected()
        window = nil
    }
}
