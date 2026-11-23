import Foundation

// These shims isolate persistent state and replace only unavailable platform services.
@MainActor
enum CandidateNotifications {
    static var notified: [String] = []
    static var removed: [String] = []
    static func notifyHealth(id: String) async { notified.append(id) }
    static func removeHealth(id: String) { removed.append(id) }
}

final class FileManager {
    static let `default` = FileManager()
    func urls(for directory: Foundation.FileManager.SearchPathDirectory,
              in domain: Foundation.FileManager.SearchPathDomainMask) -> [URL] {
        [URL(fileURLWithPath: ProcessInfo.processInfo.environment["HEALTH_STORE_TEST_DIR"]!)]
    }
    func fileExists(atPath path: String) -> Bool {
        Foundation.FileManager.default.fileExists(atPath: path)
    }
    func createDirectory(at url: URL, withIntermediateDirectories: Bool,
                         attributes: [FileAttributeKey: Any]? = nil) throws {
        try Foundation.FileManager.default.createDirectory(at: url, withIntermediateDirectories: withIntermediateDirectories)
    }
    func removeItem(at url: URL) throws {
        try Foundation.FileManager.default.removeItem(at: url)
    }
}
final class UserDefaults {
    static let standard = UserDefaults()
    var values: [String: Bool] = [:]
    func bool(forKey key: String) -> Bool { values[key] ?? false }
    func set(_ value: Bool, forKey key: String) { values[key] = value }
}
final class UIApplication {
    enum State { case active, background }
    static let shared = UIApplication()
    static let protectedDataDidBecomeAvailableNotification = Notification.Name("test-unlocked")
    static let protectedDataWillBecomeUnavailableNotification = Notification.Name("test-locked")
    static let didBecomeActiveNotification = Notification.Name("test-active")
    var isProtectedDataAvailable = true
    var applicationState: State = .active
}
final class HKObserverQuery {
    init(sampleType: Int, predicate: Any?,
         updateHandler: @escaping (HKObserverQuery, @escaping () -> Void, Error?) -> Void) {}
}
final class HKHealthStore {
    enum Frequency { case hourly }
    static func isHealthDataAvailable() -> Bool { true }
    func requestAuthorization(toShare: Set<Int>, read: Set<Int>) async throws {}
    func execute(_ query: HKObserverQuery) {}
    func stop(_ query: HKObserverQuery) {}
    func enableBackgroundDelivery(for type: Int, frequency: Frequency,
                                  completion: (Bool, Error?) -> Void) { completion(true, nil) }
    func disableAllBackgroundDelivery(completion: (Bool, Error?) -> Void) { completion(true, nil) }
}
@MainActor
final class HealthReader {
    enum ReadError: String, Error { case sample_limit, query_timeout, query_failed, locked }
    static let sampleTypes: [Int] = []
    static let readTypes: Set<Int> = []
    static var calls = 0
    static var pending: CheckedContinuation<[HealthDay], Error>?
    let store = HKHealthStore()
    func days() async throws -> [HealthDay] {
        Self.calls += 1
        return try await withCheckedThrowingContinuation { Self.pending = $0 }
    }
    static func finish(_ result: Result<[HealthDay], Error>) {
        let continuation = pending!
        pending = nil
        continuation.resume(with: result)
    }
}
final class WebView { var url: URL? = URL(string: "https://example.invalid") }
final class WebViewController {
    var healthPageRevision = 0
    var webView = WebView()
    var presentedViewController: UIAlertController?
    func present(_ alert: UIAlertController, animated: Bool) { presentedViewController = alert }
}
final class UIAlertAction {
    enum Style { case cancel, `default` }
    let style: Style
    let handler: ((UIAlertAction) -> Void)?
    init(title: String, style: Style, handler: ((UIAlertAction) -> Void)?) {
        self.style = style
        self.handler = handler
    }
    func tap() { handler?(self) }
}
final class UIAlertController {
    enum Style { case alert }
    var actions: [UIAlertAction] = []
    init(title: String, message: String, preferredStyle: Style) {}
    func addAction(_ action: UIAlertAction) { actions.append(action) }
}

@main
struct HealthStoreTests {
    @MainActor
    static func waitUntil(_ condition: () -> Bool, _ message: String) async {
        for _ in 0..<200 {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        fatalError("timeout: \(message)")
    }
    static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else { fatalError(message) }
    }

    @MainActor
    static func resetPersistentState() throws {
        UIApplication.shared.applicationState = .active
        UserDefaults.standard.set(true, forKey: "NWEBHealthEnabled")
        let store = HealthStore()
        _ = try? store.disable()
        UserDefaults.standard.set(true, forKey: "NWEBHealthEnabled")
        HealthReader.pending = nil
        HealthReader.calls = 0
        CandidateNotifications.notified = []
        CandidateNotifications.removed = []
    }

    @MainActor
    static func refresh(_ store: HealthStore, days: [HealthDay], now: Date,
                        background: Bool = false) async throws {
        store.clock = { now }
        UIApplication.shared.applicationState = background ? .background : .active
        let task = Task { try await store.refresh() }
        await waitUntil({ HealthReader.pending != nil }, "candidate query")
        HealthReader.finish(.success(days))
        try await task.value
        UIApplication.shared.applicationState = .active
    }

    @MainActor
    static func failRefresh(_ store: HealthStore, now: Date) async {
        store.clock = { now }
        let task = Task { try await store.refresh() }
        await waitUntil({ HealthReader.pending != nil }, "failed candidate query")
        HealthReader.finish(.failure(HealthReader.ReadError.query_failed))
        do { try await task.value; fatalError("query failure did not propagate") }
        catch { check((error as? HealthReader.ReadError) == .query_failed, "wrong candidate failure") }
    }
    @MainActor
    static func concurrentRefresh(failing: Bool) async {
        let store = HealthStore()
        let before = HealthReader.calls
        let first = Task { try await store.refresh() }
        await waitUntil({ HealthReader.pending != nil }, "first query")
        let second = Task { try await store.refresh() }
        // Give the second caller an opportunity to join the suspended query.
        for _ in 0..<20 { await Task.yield() }
        check(HealthReader.calls == before + 1, "duplicate read")
        HealthReader.finish(failing ? .failure(HealthReader.ReadError.query_failed) : .success([]))
        for task in [first, second] {
            do {
                try await task.value
                check(!failing, "failure did not propagate")
            } catch {
                check(failing && (error as? HealthReader.ReadError) == .query_failed,
                      "wrong refresh result: \(error)")
            }
        }
        check(HealthReader.calls == before + 1, "refresh read more than once")
        check(!store.busy, "busy not cleared")
        if failing {
            let retry = Task { try await store.refresh() }
            await waitUntil({ HealthReader.pending != nil }, "refresh retry")
            check(HealthReader.calls == before + 2, "failed task was not cleared")
            HealthReader.finish(.success([]))
            do { try await retry.value }
            catch { fatalError("retry failed: \(error)") }
            check(!store.busy, "busy not cleared after retry")
        }
    }
    @MainActor
    static func quietRefresh() async {
        let store = HealthStore()
        let before = HealthReader.calls
        let quiet = Task { await store.refreshQuietly() }
        await waitUntil({ HealthReader.pending != nil }, "quiet query")
        var finished = false
        let manual = Task {
            defer { finished = true }
            try await store.refresh()
        }
        for _ in 0..<20 { await Task.yield() }
        check(!finished, "manual view did not wait for quiet refresh")
        check(HealthReader.calls == before + 1, "quiet refresh duplicated")
        HealthReader.finish(.success([]))
        await quiet.value
        do { try await manual.value }
        catch { fatalError("manual view failed: \(error)") }
        check(finished && !store.busy, "quiet refresh did not release view")
    }
    @MainActor
    static func marks() throws {
        let store = HealthStore()
        let now = Date()
        for i in 0..<65 {
            let date = now.addingTimeInterval(Double(i - 65))
            store.marks.seen[String(format: "s%03d", i)] = date
            store.marks.shared[String(format: "h%03d", i)] = date
            store.marks.ignored[String(format: "i%03d", i)] = date
        }
        try store.saveMarks()
        check(store.marks.seen.count == 60 && store.marks.shared.count == 60 && store.marks.ignored.count == 6,
              "marks limits not enforced")
        check(store.marks.seen["s000"] == nil && store.marks.seen["s005"] != nil,
              "seen eviction wrong")
        check(store.marks.shared["h000"] == nil && store.marks.shared["h005"] != nil,
              "shared eviction wrong")
        check(store.marks.ignored["i058"] == nil && store.marks.ignored["i059"] != nil,
              "ignored eviction wrong")
        store.marks.seen["new"] = now
        try store.saveMarks()
        let saved = try JSONDecoder().decode(HealthStore.Marks.self, from: Data(contentsOf: store.marksURL))
        check(saved.seen.count == 60 && saved.seen["new"] != nil && saved.seen["s005"] == nil,
              "subsequent save failed")
    }
    @MainActor
    static func bridge(background: Bool) async {
        let host = WebViewController()
        var replies = 0
        var failures: [String] = []
        let before = HealthReader.calls
        _ = HealthBridge.handle(type: "health.list", payload: [:], host: host,
                                reply: { _ in replies += 1 }, fail: { failures.append($0) })
        await waitUntil({ HealthReader.calls == before + 1 && HealthReader.pending != nil }, "bridge query")
        if background { UIApplication.shared.applicationState = .background }
        else { host.healthPageRevision += 1 }
        HealthReader.finish(.success([]))
        await waitUntil({ !failures.isEmpty || replies != 0 }, "bridge callback")
        check(replies == 0 && failures == ["foreground_required"], "unsafe bridge result")
        UIApplication.shared.applicationState = .active
    }

    @MainActor
    static func candidateLifecycle() async throws {
        try resetPersistentState()
        let calendar = Calendar.current
        let base = calendar.startOfDay(for: Date()).addingTimeInterval(12 * 3600)
        func day(_ offset: Int) -> Date { calendar.date(byAdding: .day, value: offset, to: calendar.startOfDay(for: base))! }
        func workout(_ offset: Int, _ minutes: Double = 30) -> HealthDay {
            HealthDay(day: day(offset), workoutMinutes: minutes)
        }

        var now = base
        let first = HealthStore()
        first.clock = { now }
        var changes = 0
        first.onCandidatesChanged = { changes += 1 }
        try await refresh(first, days: [workout(0), workout(-1)], now: now, background: true)
        check(changes == 1, "new candidates changed event")
        try await refresh(first, days: [workout(0), workout(-1)], now: now)
        check(changes == 1, "stable refresh does not duplicate changed event")
        let firstCards = try first.candidates()
        check(firstCards.count == 2, "admit max two recent data days")
        check(firstCards.allSatisfy { $0["type"] as? String == "workout" }, "candidate type")
        check(firstCards.allSatisfy { ($0["title"] as? String)?.isEmpty == false }, "candidate title")
        check(firstCards.allSatisfy { ($0["draft"] as? String)?.contains("运动") == true }, "candidate draft")
        check(firstCards.allSatisfy { ($0["dataDate"] as? String)?.count == 10 }, "candidate local date")
        check(firstCards.allSatisfy { ($0["expiresAt"] as? Double ?? 0) > now.timeIntervalSince1970 * 1000 }, "candidate expiry")
        check(CandidateNotifications.notified.count == 2, "background notification for each newly admitted card")
        check(Set(CandidateNotifications.notified) == Set(firstCards.compactMap { $0["id"] as? String }),
              "notification ids match candidates")

        // A late admission can overlap a new data day for 48 hours; the new
        // bridge returns all valid snapshots instead of truncating the old one.
        now = calendar.date(byAdding: .day, value: 1, to: now)!
        try await refresh(first, days: [workout(1), workout(0)], now: now)
        let overlapCards = try first.candidates()
        check(overlapCards.count == 3, "return all overlapping valid candidates")

        // A new HealthStore instance reads durable snapshots and returns the same ids.
        let second = HealthStore()
        second.clock = { now }
        let afterRestart = try second.candidates()
        check(afterRestart.compactMap { $0["id"] as? String } == overlapCards.compactMap { $0["id"] as? String },
              "candidate ids stable across restart")

        let ids = overlapCards.compactMap { $0["id"] as? String }
        for id in ids { _ = try second.mark(id: id, action: "dismissed") }
        _ = try second.mark(id: ids[0], action: "dismissed")
        let dismissedCards = try second.candidates()
        check(dismissedCards.isEmpty, "dismissal hides exact ids")
        check(CandidateNotifications.removed.contains(ids[0]), "dismissal removes notification")
        let third = HealthStore()
        third.clock = { now }
        let restartedCards = try third.candidates()
        check(restartedCards.isEmpty, "dismissal survives restart")

        // Same kind is cooled down, then becomes eligible after three days.
        now = calendar.date(byAdding: .day, value: 1, to: now)!
        try await refresh(third, days: [workout(2)], now: now)
        let cooledCards = try third.candidates()
        check(cooledCards.isEmpty, "same-kind cooldown")
        now = calendar.date(byAdding: .day, value: 2, to: now)!
        try await refresh(third, days: [workout(4)], now: now)
        let resumedCards = try third.candidates()
        check(resumedCards.count == 1, "same-kind cooldown expires")

        // A publish mark is exact-id and harmless to repeat after a restart.
        let publishedID = resumedCards.compactMap { $0["id"] as? String }.first!
        _ = try third.mark(id: publishedID, action: "published")
        _ = try third.mark(id: publishedID, action: "published")
        let fourth = HealthStore()
        fourth.clock = { now }
        let publishedCards = try fourth.candidates()
        check(publishedCards.allSatisfy { $0["id"] as? String != publishedID }, "published survives restart")

        // A read failure leaves valid durable cards available.
        now = calendar.date(byAdding: .day, value: 1, to: now)!
        try await refresh(fourth, days: [workout(5)], now: now)
        let kept = try fourth.candidates()
        await failRefresh(fourth, now: now)
        let keptAfterFailure = try fourth.candidates()
        check(keptAfterFailure.compactMap { $0["id"] as? String } == kept.compactMap { $0["id"] as? String },
              "query failure preserves saved candidates")
        fourth.clock = { now }
        try await refresh(fourth, days: [workout(5)], now: now)
        let retried = try fourth.candidates()
        check(retried.compactMap { $0["id"] as? String } == kept.compactMap { $0["id"] as? String },
              "query retry keeps stable candidate")

        // Two-day expiry is measured from admission, not data-day midnight.
        now = calendar.date(byAdding: .day, value: 2, to: now)!
        fourth.clock = { now }
        let expiredCards = try fourth.candidates()
        check(expiredCards.isEmpty, "two-day expiry \(expiredCards)")

        UserDefaults.standard.set(false, forKey: "NWEBHealthEnabled")
        let disabled = HealthStore()
        disabled.clock = { now }
        let disabledCards = try disabled.candidates()
        check(disabledCards.isEmpty, "disabled candidates are empty")
        UserDefaults.standard.set(true, forKey: "NWEBHealthEnabled")
        UIApplication.shared.applicationState = .active
    }

    @MainActor
    static func legacyMarksMigration() async throws {
        try resetPersistentState()
        let calendar = Calendar.current
        let now = calendar.startOfDay(for: Date()).addingTimeInterval(12 * 3600)
        let c = calendar.dateComponents([.era, .year, .month, .day], from: now)
        let cardID = "\(c.era ?? 0)-\(c.year ?? 0)-\(c.month ?? 0)-\(c.day ?? 0)-workout"
        let old: [String: [String: Date]] = ["seen": [:], "ignored": [:], "shared": [cardID: now]]
        let data = try JSONEncoder().encode(old)
        let url = HealthStore().marksURL
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url)

        let store = HealthStore()
        store.clock = { now }
        try store.loadMarks()
        check(store.marks.version == 2 && store.marks.published[cardID] == now, "old shared mark migration")
        try await refresh(store, days: [HealthDay(day: now, workoutMinutes: 30)], now: now)
        let cards = try store.candidates()
        check(cards.isEmpty, "old shared mark keeps same-day card hidden")
    }
    @MainActor
    static func main() async throws {
        UserDefaults.standard.set(true, forKey: "NWEBHealthEnabled")
        let selected = CommandLine.arguments.dropFirst().first ?? "all"
        if selected == "all" || selected == "refresh" {
            await quietRefresh()
            await concurrentRefresh(failing: false)
            await concurrentRefresh(failing: true)
            let store = HealthStore()
            let initial = Task { await store.refreshQuietly() }
            await waitUntil({ HealthReader.pending != nil }, "initial observation")
            var processed = false
            let delivery = Task {
                await store.healthSamplesChanged()
                processed = true
            }
            for _ in 0..<20 { await Task.yield() }
            check(!processed, "background delivery acknowledged before reading")
            HealthReader.finish(.success([]))
            await initial.value
            await waitUntil({ HealthReader.pending != nil }, "read the newer samples")
            HealthReader.finish(.success([]))
            await delivery.value
            print("concurrent refresh passed")
        }
        if selected == "all" || selected == "marks" {
            try marks()
            print("bounded marks passed")
        }
        if selected == "all" || selected == "bridge" {
            await bridge(background: false)
            await bridge(background: true)
            print("bridge lifecycle passed")
        }
        if selected == "all" || selected == "candidates" {
            try await candidateLifecycle()
            print("candidate lifecycle passed")
        }
        if selected == "all" || selected == "migration" {
            try await legacyMarksMigration()
            print("legacy mark migration passed")
        }
        precondition(["all", "refresh", "marks", "bridge", "candidates", "migration"].contains(selected), "unknown test selection")
    }
}
