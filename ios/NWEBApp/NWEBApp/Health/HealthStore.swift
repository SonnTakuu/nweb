import UIKit
import HealthKit

/// 原始样本只在内存里计算。候选草稿及处理记录使用完整文件保护，并排除在备份之外。
@MainActor
final class HealthStore {
    static let shared = HealthStore()

    private let reader = HealthReader()
    private var observers: [HKObserverQuery] = []
    private var cards: [HealthNews] = []
    private var busy = false
    private var refreshTask: Task<Void, Error>?
    private var generation = 0
    private var started = false
    private(set) var status = "off"
    private(set) var backgroundStatus = "not_requested"
    private let enabledKey = "NWEBHealthEnabled"

    /// 只为合成测试留的时钟入口；正式运行始终取当前时间。
    var clock: () -> Date = { Date() }
    var onCandidatesChanged: (() -> Void)?

    var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    private struct Marks: Codable {
        var version: Int = 2
        var seen: [String: Date] = [:]
        // 旧版 ignored 以 kind 为键，值为冷却截止时间；保留以兼容旧文件。
        var ignored: [String: Date] = [:]
        // 旧版 shared 以 id 为键；新版本同时复制到 published。
        var shared: [String: Date] = [:]
        var dismissed: [String: Date] = [:]
        var published: [String: Date] = [:]
        // 已准入的摘要快照。只保留仍在两日窗口内的候选，绝不保存原始样本。
        var admitted: [String: HealthNews] = [:]
        // 候选实际进入候选池的时间，用于每天最多准入两条。
        var admissionDates: [String: Date] = [:]

        init() {}

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
            seen = try c.decodeIfPresent([String: Date].self, forKey: .seen) ?? [:]
            ignored = try c.decodeIfPresent([String: Date].self, forKey: .ignored) ?? [:]
            shared = try c.decodeIfPresent([String: Date].self, forKey: .shared) ?? [:]
            dismissed = try c.decodeIfPresent([String: Date].self, forKey: .dismissed) ?? [:]
            published = try c.decodeIfPresent([String: Date].self, forKey: .published) ?? [:]
            admitted = try c.decodeIfPresent([String: HealthNews].self, forKey: .admitted) ?? [:]
            admissionDates = try c.decodeIfPresent([String: Date].self, forKey: .admissionDates) ?? [:]
        }
    }

    private var marks = Marks()
    private var marksLoaded = false
    private var marksURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Health/marks.json")
    }

    private let candidateLifetimeDays = 2
    private let candidateLimit = 2
    private let dismissalCooldownDays = 3
    private var newlyAdmittedIDs: [String] = []

    // MARK: 生命周期与观察

    func start() {
        guard !started else { return }
        started = true
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in await self.refreshQuietly() }
        }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in await self.refreshQuietly() }
        }
        nc.addObserver(forName: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in
                let hadCandidates = !self.visibleCards(now: self.clock()).isEmpty
                self.generation += 1
                self.cards = []
                self.marks = Marks()
                self.marksLoaded = false
                self.status = "locked"
                if hadCandidates { self.onCandidatesChanged?() }
            }
        }
        if enabled { observe() }
    }

    private func loadMarks() throws {
        guard !marksLoaded else { return }
        guard UIApplication.shared.isProtectedDataAvailable else { throw HealthReader.ReadError.locked }
        let originalMarks = marks
        var migrated = false
        if FileManager.default.fileExists(atPath: marksURL.path) {
            let data = try Data(contentsOf: marksURL)
            guard data.count <= 64 * 1024 else { throw HealthReader.ReadError.sample_limit }
            marks = try JSONDecoder().decode(Marks.self, from: data)
        }

        // marks.json 在首版只有 ignored/shared。复制到新字段后仍留下旧字段，
        // 这样旧版本回退时也不会把用户已经处理的卡重新显示出来。
        for (id, date) in marks.shared where marks.published[id] == nil {
            marks.published[id] = date
            migrated = true
        }
        if marks.version < 2 {
            marks.version = 2
            migrated = true
        }
        marksLoaded = true
        if migrated {
            do {
                try saveMarks()
            } catch {
                marks = originalMarks
                marksLoaded = false
                throw error
            }
        }
    }

    private func saveMarks() throws {
        let now = clock()
        let cutoff = now.addingTimeInterval(-30 * 86400)

        func newest(_ entries: [String: Date], limit: Int) -> [String: Date] {
            let sorted = entries.filter { $0.value > cutoff }.sorted {
                if $0.value == $1.value { return $0.key < $1.key }
                return $0.value > $1.value
            }
            return Dictionary(uniqueKeysWithValues: sorted.prefix(limit).map { ($0.key, $0.value) })
        }

        marks.version = 2
        marks.seen = newest(marks.seen, limit: 60)
        marks.ignored = newest(marks.ignored, limit: 6)
        marks.shared = newest(marks.shared, limit: 60)
        marks.dismissed = newest(marks.dismissed, limit: 60)
        marks.published = newest(marks.published, limit: 60)

        // 过期即清除草稿。只留下近期标识和日期，避免在改时区或拨慢时钟后再次生成。
        marks.admitted = marks.admitted.filter { live($0.value, now: now) }
        marks.admissionDates = newest(marks.admissionDates, limit: 60)

        let directory = marksURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.complete])
        var excluded = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try excluded.setResourceValues(values)
        try JSONEncoder().encode(marks).write(to: marksURL, options: [.atomic, .completeFileProtection])
    }

    // MARK: HealthKit

    func authorize() async throws -> [String: Any] {
        guard HKHealthStore.isHealthDataAvailable() else { throw BridgeError.unavailable }
        guard !busy else { throw BridgeError.busy }
        busy = true
        do {
            defer { busy = false }
            try await reader.store.requestAuthorization(toShare: [], read: HealthReader.readTypes)
        }
        // 系统面板完成不等于所有读取类型都同意；真实读取失败仍只反映在 status。
        UserDefaults.standard.set(true, forKey: enabledKey)
        status = "ready"
        observe()
        // 授权刚结束时立即补一次缓存；读取失败不把授权本身变成失败。
        await refreshQuietly()
        return state()
    }

    private func observe() {
        guard enabled, HKHealthStore.isHealthDataAvailable(), observers.isEmpty else { return }
        for type in HealthReader.sampleTypes {
            let query = HKObserverQuery(sampleType: type, predicate: nil) { _, completion, error in
                Task { @MainActor in
                    if error == nil { await self.healthSamplesChanged() }
                    completion()
                }
            }
            observers.append(query)
            reader.store.execute(query)
            reader.store.enableBackgroundDelivery(for: type, frequency: .hourly) { success, _ in
                Task { @MainActor in
                    if !success { self.backgroundStatus = "unavailable" }
                    else if self.backgroundStatus != "unavailable" { self.backgroundStatus = "registered" }
                }
            }
        }
    }

    func refresh() async throws {
        guard enabled else {
            let hadCandidates = !cards.isEmpty
            cards = []
            status = "off"
            if hadCandidates { onCandidatesChanged?() }
            return
        }
        guard UIApplication.shared.isProtectedDataAvailable else {
            let hadCandidates = !cards.isEmpty
            cards = []
            status = "locked"
            if hadCandidates { onCandidatesChanged?() }
            throw HealthReader.ReadError.locked
        }
        if let refreshTask {
            try await refreshTask.value
            return
        }
        guard !busy else { throw BridgeError.busy }
        busy = true
        let task = Task {
            defer {
                refreshTask = nil
                busy = false
            }
            try await readNews()
        }
        refreshTask = task
        try await task.value
    }

    private func readNews() async throws {
        let version = generation
        do {
            try loadMarks()
            let days = try await reader.days()
            let now = clock()
            guard version == generation, enabled, UIApplication.shared.isProtectedDataAvailable else {
                throw HealthReader.ReadError.locked
            }
            // A mark may arrive while HealthKit is suspended. Snapshot only
            // after the await so a failed write cannot roll that newer mark back.
            let previousCards = cards
            let previousMarks = marks
            let generated = HealthRules().generate(days: days, now: now, calendar: .current)
            let oldVisible = visibleIDs(now: now)
            cards = admit(generated, now: now, calendar: .current)
            do {
                if !newlyAdmittedIDs.isEmpty || previousMarks.admitted.count != cards.count {
                    try saveMarks()
                }
            } catch {
                marks = previousMarks
                cards = previousCards
                newlyAdmittedIDs.removeAll()
                throw error
            }
            status = visibleCards(now: now).isEmpty ? "no_data_or_no_news" : "ready"

            if oldVisible != visibleIDs(now: now) { onCandidatesChanged?() }

            // CandidateNotifications owns permission and its persistent one/day
            // quota. HealthStore only tells it about genuinely new background cards.
            if UIApplication.shared.applicationState == .background {
                for id in newlyAdmittedIDs {
                    await CandidateNotifications.notifyHealth(id: id)
                }
            }
            newlyAdmittedIDs.removeAll()
        } catch {
            // A transient query failure must not erase a still-valid snapshot.
            // Protected-data loss is the sole case where the in-memory summary is
            // intentionally cleared for privacy.
            let now = clock()
            if error is HealthReader.ReadError, (error as? HealthReader.ReadError) == .locked ||
                !UIApplication.shared.isProtectedDataAvailable {
                cards = []
                status = "locked"
            } else {
                cards = liveAdmittedCards(now: now)
                status = "read_unavailable"
            }
            newlyAdmittedIDs.removeAll()
            throw error
        }
    }

    private func healthSamplesChanged() async {
        // 已经开始的查询可能刚好错过新样本。等它结束，再把同时到达的投递合并到下一次读取。
        if let refreshTask { _ = try? await refreshTask.value }
        await refreshQuietly()
    }

    private func refreshQuietly() async {
        guard enabled else { return }
        try? await refresh()
    }

    // MARK: Candidate admission and representation

    private func candidateExpiration(for id: String, card: HealthNews, calendar: Calendar) -> Date? {
        guard card.at.timeIntervalSince1970.isFinite else { return nil }
        // New snapshots expire 48 hours after admission. The fallback keeps
        // snapshots written by the old build bounded while they migrate.
        let base = marks.admissionDates[id] ?? calendar.startOfDay(for: card.at)
        guard base.timeIntervalSince1970.isFinite else { return nil }
        return base.addingTimeInterval(Double(candidateLifetimeDays) * 86400)
    }

    private func dayKey(_ date: Date, calendar: Calendar) -> String {
        let c = calendar.dateComponents([.era, .year, .month, .day], from: calendar.startOfDay(for: date))
        return "\(c.era ?? 0)-\(c.year ?? 0)-\(c.month ?? 0)-\(c.day ?? 0)"
    }

    private func cardSort(_ lhs: HealthNews, _ rhs: HealthNews) -> Bool {
        if lhs.at != rhs.at { return lhs.at > rhs.at }
        return lhs.id < rhs.id
    }

    /// 每个数据日只保留一张；每个实际日最多新增两张。已准入快照优先，
    /// 因而后台刷新、前台刷新和冷启动不会把同一天的文案换来换去。
    private func admit(_ generated: [HealthNews], now: Date, calendar: Calendar) -> [HealthNews] {
        let recentStart = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: now))!
        let recent = generated.filter { $0.at >= recentStart }.sorted(by: cardSort)
        marks.admitted = marks.admitted.filter { live($0.value, now: now) }
        // 规则标识的最后一段是类型，前面是数据日。已过期的标识也占住原来的数据日。
        var occupiedDays = Set(marks.admissionDates.keys.map { $0.split(separator: "-").dropLast().joined(separator: "-") })
        let actualDay = dayKey(now, calendar: calendar)
        let admittedToday = marks.admissionDates.values.filter { dayKey($0, calendar: calendar) == actualDay }.count
        var budget = max(0, candidateLimit - admittedToday)
        newlyAdmittedIDs = []

        for card in recent {
            let dataDay = dayKey(card.at, calendar: calendar)
            guard !occupiedDays.contains(dataDay), budget > 0 else { continue }
            guard eligible(card, now: now) else { continue }
            marks.admitted[card.id] = card
            marks.admissionDates[card.id] = now
            occupiedDays.insert(dataDay)
            budget -= 1
            newlyAdmittedIDs.append(card.id)
        }

        return liveAdmittedCards(now: now)
    }

    private func eligible(_ card: HealthNews, now: Date) -> Bool {
        guard marks.dismissed[card.id] == nil,
              marks.published[card.id] == nil,
              !sharedOnDataDay(card) else { return false }
        if let until = marks.ignored[card.kind], until > now { return false }
        return true
    }

    private func sharedOnDataDay(_ card: HealthNews) -> Bool {
        let prefix = dayKey(card.at, calendar: .current) + "-"
        return marks.shared.keys.contains { $0.hasPrefix(prefix) }
    }

    private func visible(_ card: HealthNews, now: Date) -> Bool {
        live(card, now: now) && eligible(card, now: now)
    }

    private func live(_ card: HealthNews, now: Date) -> Bool {
        candidateExpiration(for: card.id, card: card, calendar: .current).map({ $0 > now }) == true
    }

    private func visibleCards(now: Date) -> [HealthNews] {
        cards.filter { visible($0, now: now) }.sorted(by: cardSort)
    }

    private func liveAdmittedCards(now: Date) -> [HealthNews] {
        marks.admitted.values.filter { live($0, now: now) }.sorted(by: cardSort)
    }

    private func visibleIDs(now: Date) -> Set<String> {
        Set(visibleCards(now: now).map(\.id))
    }

    private func hydrateFromMarks(now: Date) throws {
        try loadMarks()
        let live = liveAdmittedCards(now: now)
        let before = visibleIDs(now: now)
        cards = live
        if before != visibleIDs(now: now) { onCandidatesChanged?() }
    }

    private func title(for kind: String) -> String {
        switch kind {
        case "sleep_earlier": return "早睡了一点"
        case "sleep_longer": return "睡得更足"
        case "hrv_higher": return "心跳间隔的小变化"
        case "move_goal": return "活动目标达成"
        case "exercise_goal": return "运动目标达成"
        case "workout": return "完成了一次运动"
        default: return "有个好消息"
        }
    }

    private func localDateString(_ date: Date, calendar: Calendar) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: calendar.startOfDay(for: date))
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    private func payload(for card: HealthNews, now: Date) -> [String: Any]? {
        guard let expires = candidateExpiration(for: card.id, card: card, calendar: .current), visible(card, now: now) else { return nil }
        return ["id": card.id, "type": card.kind, "title": title(for: card.kind), "draft": card.text,
                "dataDate": localDateString(card.at, calendar: .current),
                "expiresAt": expires.timeIntervalSince1970 * 1000, "numbers": card.numbers]
    }

    func candidates() throws -> [[String: Any]] {
        guard enabled else {
            cards = []
            status = "off"
            return []
        }
        guard UIApplication.shared.isProtectedDataAvailable else {
            cards = []
            status = "locked"
            throw HealthReader.ReadError.locked
        }
        let now = clock()
        try hydrateFromMarks(now: now)
        // The daily admission budget is enforced when snapshots are added. A
        // late-admitted yesterday card can overlap a new today card for a full
        // 48 hours, so the new bridge returns every still-valid snapshot.
        let result = visibleCards(now: now).compactMap { payload(for: $0, now: now) }
        status = result.isEmpty ? "no_data_or_no_news" : "ready"
        return Array(result)
    }

    func state() -> [String: Any] {
        ["enabled": enabled, "available": HKHealthStore.isHealthDataAvailable(), "status": status,
         "readAuthorization": "unknown", "background": backgroundStatus]
    }

    func list() -> [String: Any] {
        let now = clock()
        var output = state()
        output["cards"] = visibleCards(now: now).prefix(candidateLimit).map { card -> [String: Any] in
            ["id": card.id, "kind": card.kind, "text": card.text, "numbers": card.numbers,
             "at": card.at.timeIntervalSince1970 * 1000, "seen": marks.seen[card.id] != nil]
        }
        return output
    }

    // MARK: Marks and legacy API

    func mark(id: String, action: String) throws -> [String: Any] {
        try loadMarks()
        let now = clock()
        let card = cards.first(where: { $0.id == id }) ?? marks.admitted[id]
        let normalized: String
        switch action {
        case "seen": normalized = "seen"
        case "ignored", "dismissed": normalized = "dismissed"
        case "shared", "published": normalized = "published"
        default: throw BridgeError.bad_request
        }

        if normalized != "seen" {
            // Repeating a terminal action is deliberately idempotent, even after
            // the card has expired or the app has restarted.
            if normalized == "dismissed", marks.dismissed[id] != nil { return ["ok": true] }
            if normalized == "published", marks.published[id] != nil || marks.shared[id] != nil { return ["ok": true] }
            // A second card of the same kind may already be hidden by the
            // cooldown started by the first explicit dismissal. It is still a
            // live admitted id and must accept that dismissal idempotently.
            guard let card, live(card, now: now) else { throw BridgeError.missing }
            let previousMarks = marks
            let before = visibleIDs(now: now)

            if normalized == "dismissed" {
                marks.dismissed[id] = now
                let until = now.addingTimeInterval(Double(dismissalCooldownDays) * 86400)
                if let old = marks.ignored[card.kind] { marks.ignored[card.kind] = max(old, until) }
                else { marks.ignored[card.kind] = until }
            } else {
                marks.published[id] = now
                marks.shared[id] = now             // old readers also stay hidden
            }
            do {
                try saveMarks()
            } catch {
                marks = previousMarks
                throw error
            }
            cards = liveAdmittedCards(now: now)
            if before != visibleIDs(now: now) { onCandidatesChanged?() }
            CandidateNotifications.removeHealth(id: id)
            return ["ok": true]
        }

        if marks.seen[id] != nil { return ["ok": true] }
        guard let card, visible(card, now: now) else { throw BridgeError.missing }
        let previousMarks = marks
        marks.seen[id] = now
        do {
            try saveMarks()
        } catch {
            marks = previousMarks
            throw error
        }
        return ["ok": true]
    }

    func shareCard(id: String) throws -> HealthNews {
        guard enabled, UIApplication.shared.isProtectedDataAvailable else { throw BridgeError.missing }
        try hydrateFromMarks(now: clock())
        guard let card = cards.first(where: { $0.id == id }), visible(card, now: clock()) else { throw BridgeError.missing }
        return card
    }

    func disable() throws -> [String: Any] {
        guard !busy else { throw BridgeError.busy }
        let hadCandidates = !cards.isEmpty
        generation += 1
        UserDefaults.standard.set(false, forKey: enabledKey)
        for query in observers { reader.store.stop(query) }
        observers.removeAll()
        reader.store.disableAllBackgroundDelivery { _, _ in }
        cards = []
        marks = Marks()
        marksLoaded = false
        if FileManager.default.fileExists(atPath: marksURL.path) { try FileManager.default.removeItem(at: marksURL) }
        status = "off"
        backgroundStatus = "not_requested"
        if hadCandidates { onCandidatesChanged?() }
        return state()
    }

    enum BridgeError: String, Error {
        case unavailable, busy, bad_request, missing, confirm_required, foreground_required
    }
}
