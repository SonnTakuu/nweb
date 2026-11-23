import Foundation

/// Quality switch: the page re-opens the item that is already playing, with a start time it saw last (stale,
/// native playback does not report position continuously). Keep where the player really is and keep playing/paused.
enum QualitySwitch {
    static func sameItem(_ a: Any, _ b: Any?) -> Bool {
        guard let b, !(b is NSNull), !(a is NSNull) else { return false }
        return "\(a)" == "\(b)"
    }

    /// The `startAt` / `autoplay` to use for the reopen, or nil when this open is not a switch of the playing item.
    static func resume(active: Bool, ended: Bool, currentID: Any, payloadID: Any?, position: Double, paused: Bool,
                       autoplay: Any?) -> (startAt: Double, autoplay: Any)? {
        guard active, !ended, sameItem(currentID, payloadID), position.isFinite, position > 0 else { return nil }
        return ((position * 10).rounded() / 10, autoplay ?? !paused)
    }
}
