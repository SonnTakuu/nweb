// The generic push.* bridge lives in DigitaqShellKit; NWEB only adds its candidate-settings broadcast after push.enable.
import Foundation
import DigitaqShellKit

/// 桥：`push.*`。NativeBridge 的 `default:` 里一行。协议见 DigitaqShellKit.PushBridge。
@MainActor
enum PushBridge {
    static var capability: [String: Any] { DigitaqShellKit.PushBridge.capability }

    static func handle(type: String, payload: [String: Any],
                       reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        DigitaqShellKit.PushBridge.handle(type: type, payload: payload, reply: reply, fail: fail, didEnable: {
            NotificationCenter.default.post(name: Notification.Name("NWEBCandidateNotificationSettingsChanged"), object: nil)
        })
    }
}
