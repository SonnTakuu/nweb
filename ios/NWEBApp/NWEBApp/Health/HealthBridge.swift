import UIKit
import HealthKit

@MainActor
enum HealthBridge {
    static var capability: [String: Any] {
        ["version": 2, "available": HKHealthStore.isHealthDataAvailable(), "localOnly": true,
         "kinds": ["sleep_earlier", "sleep_longer", "hrv_higher", "move_goal", "exercise_goal", "workout"]]
    }

    static func handle(type: String, payload: [String: Any], host: WebViewController,
                       reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("health.") || type.hasPrefix("candidates.") else { return false }
        guard UIApplication.shared.applicationState == .active else {
            fail("foreground_required")
            return true
        }
        let store = HealthStore.shared
        store.start()
        let revision = host.healthPageRevision
        func run(_ operation: @escaping () async throws -> Any) {
            Task { @MainActor in
                do {
                    let result = try await operation()
                    guard host.healthPageRevision == revision, UIApplication.shared.applicationState == .active else {
                        fail("foreground_required")
                        return
                    }
                    reply(result)
                } catch let error as HealthStore.BridgeError { fail(error.rawValue) }
                catch let error as HealthReader.ReadError { fail(error.rawValue) }
                catch { fail("health_failed") }
            }
        }

        switch type {
        case "health.status":
            reply(store.state())
        case "health.authorize":
            run { try await store.authorize() }
        case "candidates.list":
            run { try store.candidates() }
        case "health.list":
            run {
                try await store.refresh()
                return store.list()
            }
        case "health.mark", "candidates.mark":
            guard let id = payload["id"] as? String, !id.isEmpty, id.count <= 100,
                  let action = payload["action"] as? String,
                  type != "candidates.mark" || ["dismissed", "published"].contains(action)
            else { fail("bad_request"); return true }
            run { try store.mark(id: id, action: action) }
        case "health.share":
            guard let id = payload["id"] as? String, id.count <= 100 else { fail("bad_request"); return true }
            run {
                let card = try store.shareCard(id: id)
                return ["text": card.text, "numbers": card.numbers] as [String: Any]
            }
        case "health.disable":
            run { try store.disable() }
        default:
            fail("unknown_type")
        }
        return true
    }
}
