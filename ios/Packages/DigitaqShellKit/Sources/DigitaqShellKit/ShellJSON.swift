import Foundation

/// Shared JSON helper (same output as the former `WebViewController.json`: sorted keys, "null" when not encodable).
public enum ShellJSON {
    public static func encode(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let d = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let s = String(data: d, encoding: .utf8) else { return "null" }
        return s
    }
}
