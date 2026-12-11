// The generic APNs push center lives in DigitaqNativeKit. This wrapper keeps the NWEB call sites unchanged
// and installs the NWEB-only foreground rule: health-candidate local notifications are not shown while the App is open.
import UIKit
import UserNotifications
import DigitaqNativeKit

@MainActor
final class NWEBPushCenter {
    static let shared = NWEBPushCenter()
    let core = DigitaqNativeKit.PushCenter.shared

    private init() {
        core.suppressForeground = { $0.request.identifier.hasPrefix("health.candidate.") }
    }

    var onEvent: ((String, [String: Any]) -> Void)? {
        get { core.onEvent }
        set { core.onEvent = newValue }
    }
    var onOpen: ((String, UUID) -> Bool)? {
        get { core.onOpen }
        set { core.onOpen = newValue }
    }
    var tokenHex: String? { core.tokenHex }

    func start() { core.start() }
    func didRegister(deviceToken: Data) { core.didRegister(deviceToken: deviceToken) }
    func didFailToRegister(error: Error) { core.didFailToRegister(error: error) }
    func tokenPayload(_ hex: String) -> [String: Any] { core.tokenPayload(hex) }
    func debugInfo() async -> [String: Any] { await core.debugInfo() }
    func takePendingOpen() -> String? { core.takePendingOpen() }
    /// 点灵动岛／锁屏卡（T-113）和点通知走同一段：页面准备好就交给网页，没准备好就存着等首次加载。
    func handleOpen(_ payload: [String: Any], via: String) { core.handleOpen(payload, via: via) }
}
