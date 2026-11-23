import Foundation

/// Web-side pending-deletion UI for T-024.
///
/// WebViewController appends `script` to its existing document-start user
/// script. Keeping the JavaScript as a bundled resource makes the UI editable
/// without touching the browser mainline; the resource is
/// `PhoneSync/phone-sync-confirm.js`.
enum PhoneSyncWeb {
    static let resourceName = "phone-sync-confirm"

    static let script: String = {
        let url = Bundle.main.url(forResource: resourceName, withExtension: "js", subdirectory: "PhoneSync")
            ?? Bundle.main.url(forResource: resourceName, withExtension: "js")
        guard let url, let source = try? String(contentsOf: url, encoding: .utf8) else { return "" }
        return source
    }()
}
