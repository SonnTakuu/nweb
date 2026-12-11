import DigitaqNativeKit
import Foundation
import Observation

// NWEB 照片网格（T-432，结构树 P3/P3.1/P3.2/P6）的数据层：
// GET /api/photos/timeline → {buckets:[{key:"2026-11-01",count}],total}；
// GET /api/photos/timeline/:key?limit=200&cursor= → {key,items:[GridItem],nextCursor?}；
// PUT /api/photos/batch {ids,fav?,archived?}；DELETE /api/photos {ids}（管理员没开「移入回收站」时后端拒绝）。

struct PGItem: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String              // photo / video
    let takenAt: String?
    let tzOffsetHours: Double?
    let thumb: String
    var fav: Bool?
    let duration: Double?
    let live: Bool?
    let mine: Bool?
    var isVideo: Bool { kind == "video" }
}

struct PGBucket: Decodable, Identifiable, Equatable {
    let key: String               // 该月第一天
    let count: Int
    var id: String { key }
    var month: String { String(key.prefix(7)) }
}

struct PGDay: Identifiable, Equatable {
    let id: String                // yyyy-MM-dd，没有日期时 "nodate"
    let items: [PGItem]
}

private struct PGTimeline: Decodable { let buckets: [PGBucket] }
private struct PGPage: Decodable { let items: [PGItem]; let nextCursor: String? }
private struct PGBatch: Encodable { let ids: [String]; var fav: Bool?; var archived: Bool? }
private struct PGDelete: Encodable { let ids: [String] }

enum PGKind: String, CaseIterable, Identifiable { case all, photo, video; var id: String { rawValue } }

@MainActor @Observable
final class PhotoGridStore {
    enum Phase: Equatable { case loading, ready, notSignedIn, failed }

    var kind: PGKind = .all
    private(set) var phase: Phase = .loading
    private(set) var buckets: [PGBucket] = []
    private(set) var days: [String: [PGDay]] = [:]       // 月 key → 按天分组（已载入的月）
    var selecting = false
    var selection: Set<String> = []
    var message: String?                                  // 批量操作失败等，页面用 alert 显示
    private var inflight: Set<String> = []
    private var generation = 0

    func reload() async {
        generation += 1
        let gen = generation
        if buckets.isEmpty { phase = .loading }
        do {
            let t: PGTimeline = try await NWEBNative.api.get("/api/photos/timeline", query: kind == .all ? [:] : ["kind": kind.rawValue])
            guard gen == generation else { return }
            buckets = t.buckets; days = [:]; inflight = []
            selection = []; phase = .ready
            // 先载入最新的两个月，其余按滚动进入视野再取
            for b in t.buckets.prefix(2) { await loadBucket(b.key) }
        } catch let nse as PageAPIError where nse.isNotSignedIn {
            phase = .notSignedIn
        } catch {
            if gen == generation { phase = .failed }
        }
    }

    func loadBucket(_ key: String) async {
        guard days[key] == nil, !inflight.contains(key) else { return }
        inflight.insert(key); defer { inflight.remove(key) }
        let gen = generation
        var items: [PGItem] = []
        var cursor: String?
        repeat {
            var q = ["limit": "200"]
            if kind != .all { q["kind"] = kind.rawValue }
            if let cursor { q["cursor"] = cursor }
            guard let p: PGPage = try? await NWEBNative.api.get("/api/photos/timeline/\(key)", query: q) else { return }
            items += p.items; cursor = p.nextCursor
        } while cursor != nil
        guard gen == generation else { return }
        days[key] = Self.group(items)
    }

    // MARK: 选择与批量
    func toggle(_ id: String) { if selection.contains(id) { selection.remove(id) } else { selection.insert(id) } }
    func setSelecting(_ on: Bool) { selecting = on; if !on { selection = [] } }
    func allIDs(in day: PGDay) -> Set<String> { Set(day.items.map(\.id)) }
    func toggleDay(_ day: PGDay) {
        let ids = allIDs(in: day)
        if ids.isSubset(of: selection) { selection.subtract(ids) } else { selection.formUnion(ids) }
    }

    func setFav(_ fav: Bool) async { await run { try await NWEBNative.api.send("PUT", "/api/photos/batch", body: PGBatch(ids: Array(self.selection), fav: fav), as: EmptyReply.self) } }
    func archive() async { await run { try await NWEBNative.api.send("PUT", "/api/photos/batch", body: PGBatch(ids: Array(self.selection), archived: true), as: EmptyReply.self) } }
    func trash() async { await run { try await NWEBNative.api.send("DELETE", "/api/photos", body: PGDelete(ids: Array(self.selection)), as: EmptyReply.self) } }

    private func run(_ op: () async throws -> EmptyReply) async {
        do { _ = try await op(); setSelecting(false); await reload() }
        catch let pe as PageAPIError { let code = pe.apiCode; message = code ?? "error" }
        catch { message = "error" }
    }

    // MARK: 按天分组（日期按条目自己的时区：takenAt + tzOffsetHours）
    static func group(_ items: [PGItem]) -> [PGDay] {
        var order: [String] = []; var map: [String: [PGItem]] = [:]
        for it in items {
            let k = dayKey(it)
            if map[k] == nil { order.append(k) }
            map[k, default: []].append(it)
        }
        return order.map { PGDay(id: $0, items: map[$0]!) }
    }

    nonisolated static func dayKey(_ it: PGItem) -> String {
        guard let s = it.takenAt, let d = parse(s) else { return "nodate" }
        let shifted = d.addingTimeInterval((it.tzOffsetHours ?? 0) * 3600)
        var cal = Calendar(identifier: .gregorian); cal.timeZone = TimeZone(identifier: "UTC")!
        let c = cal.dateComponents([.year, .month, .day], from: shifted)
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    nonisolated static func parse(_ s: String) -> Date? {
        let a = ISO8601DateFormatter(); a.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = a.date(from: s) { return d }
        let b = ISO8601DateFormatter(); b.formatOptions = [.withInternetDateTime]
        return b.date(from: s)
    }
}
