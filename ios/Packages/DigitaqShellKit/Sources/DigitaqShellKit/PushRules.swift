// DigitaqShellKit: shared push rules (generic part). Foundation only; NWEB-specific candidate/upload settings stay in the App.
import Foundation

/// 推送的纯规则（只用 Foundation）：解析通知内容、判断点通知后能不能打开、令牌打码、判断 APNs 环境。
/// 和 App 其它部分无关，`scripts/push-rules-test.sh` 直接在 Mac 上编译这个文件做单元测试。
public enum PushRules {
    /// 通知里的 url 只认站内路径：/ 开头、不是 // 或 /\ 开头、无空白和控制字符、不超过 500 字。
    /// 与后端 push.mjs 的 APP_PATH_RE 是同一条规则；主机一律取 App 当前配置的服务器，不信通知。
    public static func safePath(_ v: Any?) -> String? {
        guard let s = v as? String, !s.isEmpty, s.count <= 500, s.hasPrefix("/"),
              !s.hasPrefix("//"), !s.hasPrefix("/\\"),
              s.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              s.rangeOfCharacter(from: .controlCharacters) == nil,
              !s.contains("\\") else { return nil }
        return s
    }

    /// 把站内路径拼到 base（当前通道或本机测试后端）上；拼完后协议、主机、端口必须和 base 完全一致，否则拒绝。
    public static func target(path: String, base: URL) -> URL? {
        guard let p = safePath(path),
              let u = URL(string: p, relativeTo: base)?.absoluteURL,
              u.scheme == base.scheme, u.host == base.host, u.port == base.port,
              u.user == nil, u.password == nil else { return nil }
        return u
    }

    /// 发给网页的事件内容：只挑这几个字段，类型不对的丢掉；url 不安全的也丢掉（网页拿到的 url 一定是站内路径）。
    public static func eventPayload(_ info: [AnyHashable: Any]) -> [String: Any] {
        var p: [String: Any] = [:]
        for k in ["kind", "tag", "testId"] {
            if let s = info[k] as? String, s.count <= 200 { p[k] = s }
        }
        if let u = safePath(info["url"]) { p["url"] = u }
        if let ts = info["ts"] as? NSNumber, CFGetTypeID(ts) != CFBooleanGetTypeID() { p["ts"] = ts }
        return p
    }

    /// 设备令牌（Data）→ 小写十六进制。
    public static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// 调试菜单 / 诊断里显示的令牌：只留前后各 4 位。
    public static func mask(_ token: String?) -> String {
        guard let t = token, !t.isEmpty else { return "（无）" }
        guard t.count > 8 else { return String(repeating: "•", count: t.count) }
        return "\(t.prefix(4))…\(t.suffix(4))（共 \(t.count) 位）"
    }

    /// 从 embedded.mobileprovision 的内容判断 APNs 环境。
    /// 苹果：aps-environment 由描述文件决定——Xcode 直接装（开发描述文件）是 development（＝sandbox），TestFlight / App Store 是 production。
    /// 没有描述文件（App Store / TestFlight 的包，推断：通行做法，苹果没有明文）→ production；
    /// 有描述文件但里面没有 aps-environment（安装包没有推送能力）→ "none"。
    public static func environment(provision: Data?) -> String {
        guard let data = provision else { return "production" }
        guard let text = String(data: data, encoding: .isoLatin1),
              let a = text.range(of: "<?xml"), let b = text.range(of: "</plist>"),
              let plistData = String(text[a.lowerBound..<b.upperBound]).data(using: .isoLatin1),
              let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
              let ent = plist["Entitlements"] as? [String: Any] else { return "unknown" }
        guard let env = ent["aps-environment"] as? String else { return "none" }
        return env == "development" ? "sandbox" : "production"
    }

    /// 登记失败的原因归类。没有 aps-environment 权限时系统回 NSCocoaErrorDomain 3000
    /// （「no valid aps-environment entitlement string found」）。
    public static func failureKind(domain: String, code: Int) -> String {
        (domain == "NSCocoaErrorDomain" && code == 3000) ? "no_entitlement" : "register_failed"
    }
}
