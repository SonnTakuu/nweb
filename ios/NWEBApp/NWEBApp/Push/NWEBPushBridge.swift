// The generic push.* bridge lives in DigitaqNativeKit; NWEB only adds its candidate-settings broadcast after push.enable.
import Foundation
import DigitaqNativeKit

/// 桥：`push.*`。NativeBridge 的 `default:` 里一行。协议见 DigitaqNativeKit.PushBridge。
@MainActor
enum NWEBPushBridge {
    static var capability: [String: Any] { DigitaqNativeKit.PushBridge.capability }

    static func handle(type: String, payload: [String: Any],
                       reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        DigitaqNativeKit.PushBridge.handle(type: type, payload: payload, reply: reply, fail: fail, didEnable: {
            NotificationCenter.default.post(name: Notification.Name("NWEBCandidateNotificationSettingsChanged"), object: nil)
        })
    }
}
