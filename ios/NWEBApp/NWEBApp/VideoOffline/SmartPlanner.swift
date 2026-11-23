import Foundation

/// 智能缓存的「装箱」：给一份推荐片单（`GET /api/videos/reco/offline` 的 entries）和预算，算出要存哪些。
/// 纯函数，不碰网络和磁盘（单独拿出来，方便在 Mac 上直接跑测试：scripts/video-offline-planner-test.sh）。
///
/// 规则（VIDEO-OFFLINE.md §4）：
/// 1. 正在看的（智能缓存里看到一半、7 天内看过）排最前，放得下就留。
/// 2. 其余按「预计会看的概率」p 从高到低（同分按片单原来的顺序），在预算内能放就放，放不下跳过、接着看后面更小的。
/// 3. 剧集打包（同一个 bundle 是同一部剧接下来的几集）：前面一集没放下，同包后面的集也不要（免得缺集）。
/// 4. 手动缓存里已经有的不占智能缓存的预算，也不重复存；看过的（本机看完、服务器标了已看、用户亲手删过的）不要。
/// 5. 大小：已经下好的用实际大小；片单里标了「估计」的多算 10%。
enum SmartPlanner {
    struct Entry: Codable, Equatable {
        var id: String
        var kind: String
        var title: String
        var seriesId: String?
        var seriesName: String?
        var season: Int?
        var episode: Int?
        var durationSec: Double?
        var sizeBytes: Int64
        var estimated: Bool
        var p: Double
        var bundle: String?
        var bundleIndex: Int?
        var rank: Int
        var reasons: [String]

        init(id: String, kind: String = "movie", title: String = "", sizeBytes: Int64, estimated: Bool = false, p: Double, bundle: String? = nil, bundleIndex: Int? = nil, rank: Int) {
            self.id = id; self.kind = kind; self.title = title; self.sizeBytes = sizeBytes; self.estimated = estimated
            self.p = p; self.bundle = bundle; self.bundleIndex = bundleIndex; self.rank = rank; self.reasons = []
        }

        init?(json o: [String: Any], rank: Int) {
            guard let id = (o["id"] as? String) ?? (o["id"] as? NSNumber)?.stringValue, VideoStore.safeID(id) else { return nil }
            self.id = id
            kind = o["kind"] as? String ?? "movie"
            title = o["title"] as? String ?? ""
            seriesId = o["seriesId"] as? String
            seriesName = o["seriesName"] as? String
            season = (o["season"] as? NSNumber)?.intValue
            episode = (o["episode"] as? NSNumber)?.intValue
            durationSec = (o["durationSec"] as? NSNumber)?.doubleValue
            sizeBytes = (o["sizeBytes"] as? NSNumber)?.int64Value ?? 0
            estimated = o["sizeEstimated"] as? Bool ?? true
            p = (o["p"] as? NSNumber)?.doubleValue ?? 0
            let b = o["bundle"] as? [String: Any]
            bundle = b.flatMap { ($0["id"] as? String) ?? ($0["id"] as? NSNumber)?.stringValue }
            bundleIndex = (b?["index"] as? NSNumber)?.intValue
            self.rank = rank
            reasons = (o["reasons"] as? [[String: Any]] ?? []).compactMap { $0["code"] as? String }
        }
    }

    struct Plan: Equatable {
        var want: [String]
        var used: Int64
        var skipped: [String: String]       // id → budget / bundle_gap / manual / watched / no_size
    }

    static func plan(entries: [Entry], budget: Int64, have: [String: Int64], manual: Set<String>, watched: Set<String>, keep: [String]) -> Plan {
        var want: [String] = []
        var used: Int64 = 0
        var skipped: [String: String] = [:]
        var taken = Set<String>()
        func size(_ id: String, _ e: Entry?) -> Int64? {
            if let h = have[id], h > 0 { return h }
            guard let e, e.sizeBytes > 0 else { return nil }
            return e.estimated ? e.sizeBytes + e.sizeBytes / 10 : e.sizeBytes
        }
        let byId = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // 1. 正在看的
        for id in keep where !taken.contains(id) && !manual.contains(id) && !watched.contains(id) {
            guard let s = size(id, byId[id]) else { continue }
            if used + s <= budget { used += s; want.append(id); taken.insert(id) }
        }
        // 2.–4. 片单
        var broken = Set<String>()
        let sorted = entries.sorted { $0.p != $1.p ? $0.p > $1.p : $0.rank < $1.rank }
        for e in stableBundleOrder(sorted) where !taken.contains(e.id) {
            if manual.contains(e.id) { skipped[e.id] = "manual"; continue }
            if watched.contains(e.id) { skipped[e.id] = "watched"; continue }
            if let b = e.bundle, broken.contains(b) { skipped[e.id] = "bundle_gap"; continue }
            guard let s = size(e.id, e) else { skipped[e.id] = "no_size"; if let b = e.bundle { broken.insert(b) }; continue }
            if used + s <= budget {
                used += s
                want.append(e.id)
                taken.insert(e.id)
            } else {
                skipped[e.id] = "budget"
                if let b = e.bundle { broken.insert(b) }
            }
        }
        return Plan(want: want, used: used, skipped: skipped)
    }

    /// 按价值排好的列表里，同一个包的集如果顺序颠倒了（后一集的 p 比前一集高，一般不会），把它们换回集的顺序，其余位置不动。
    static func stableBundleOrder(_ list: [Entry]) -> [Entry] {
        var out = list
        var slots: [String: [Int]] = [:]
        for (i, e) in list.enumerated() { if let b = e.bundle { slots[b, default: []].append(i) } }
        for (_, idx) in slots where idx.count > 1 {
            let members = idx.map { list[$0] }.sorted { ($0.bundleIndex ?? 0) < ($1.bundleIndex ?? 0) }
            for (k, i) in idx.enumerated() { out[i] = members[k] }
        }
        return out
    }
}
