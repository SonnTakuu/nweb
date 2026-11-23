// DigitaqShellKit: shared push.* bridge. Apps hook extra behaviour through `didEnable`.
import UIKit

/// 桥：`push.*`。NativeBridge 的 `default:` 里转进来。
/// 完整协议（给前端线）见 PUSH-NATIVE.md 第 3 节。
///
/// 网页 → 原生（都经 `NWEB_NATIVE_CALL`）：
/// - `push.status`            → `{state, alerts, lockScreen, badge, token?, env?, topic?, device?, revoked?, error?}`
/// - `push.enable`            → 同上（还没问过时弹系统权限框；必须由用户点按钮触发；最多等 10 秒令牌）
/// - `push.openSettings`      → `{}`（打开系统设置里本 App 的通知页）
/// - `push.badge` `{count}`   → `{}`（设角标；0 清掉）
/// 原生 → 网页（`nwebnative` 事件）：
/// - `push.token`    `{token, env, topic, device, previous?}`  每次启动拿到令牌都会发
/// - `push.revoked`  `{token, reason:"changed"|"denied"}`      这个令牌不能再用了，网页去后端注销它
/// - `push.received` `{kind?, url?, tag?, ts?, testId?}`       App 在前台时收到
/// - `push.opened`   `{kind?, url?, tag?, ts?, testId?}`       点了通知；外壳随后按 url 打开页面（PushOpen）
@MainActor
public enum PushBridge {
    public static var capability: [String: Any] { ["version": 1, "transport": "apns"] }

    /// `didEnable`: called after `push.enable` finishes, right before the reply (App-specific side effects).
    public static func handle(type: String, payload: [String: Any],
                              reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void,
                              didEnable: (() -> Void)? = nil) -> Bool {
        guard type.hasPrefix("push.") else { return false }
        let pc = PushCenter.shared
        switch type {
        case "push.status":
            Task { @MainActor in reply(await pc.status()) }
        case "push.enable":
            // 系统权限框只能在前台弹；不在前台就直接回当前状态
            guard UIApplication.shared.applicationState == .active else {
                Task { @MainActor in reply(await pc.status()) }
                return true
            }
            pc.enable { status in
                didEnable?()
                reply(status)
            }
        case "push.openSettings":
            pc.openSettings()
            reply([:] as [String: Any])
        case "push.badge":
            guard let num = payload["count"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { fail("bad_count"); return true }
            let n = num.intValue
            guard n >= 0, n < 100_000 else { fail("bad_count"); return true }
            pc.setBadge(n)
            reply([:] as [String: Any])
        default:
            fail("unknown_type")
        }
        return true
    }
}
