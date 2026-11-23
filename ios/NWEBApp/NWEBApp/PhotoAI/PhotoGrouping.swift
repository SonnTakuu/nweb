import Foundation

/// 分组、选优、「适合发动态」的推荐（PHOTO-AI.md §5）。纯函数，iOS / macOS 共用，不碰 PhotoKit。
/// 所有阈值在 `PhotoAIRules` 里，可经桥 `photoAI.rules.set` 调（存本机）。

/// 一张照片在规则眼里的样子（由引擎从本机账本拼出来）。
struct PAPhoto {
    var id: String                 // 本机 localIdentifier
    var t: Date                    // 拍摄时间
    var exam: PhotoExam?
    var feature: [Float]?
    var cameraKey: String = ""     // 同一台相机的粗略标识（文件名前缀＋扩展名），不同相机的不在一组
    var burst: String?             // 系统连拍标识（只有 iPhone 相机连拍才有）
    var burstPick: String?         // "auto"（系统标的候选）/ "user"（用户在「照片」里选的）
    var favorite = false
    var screenshot = false
    var lat: Double?
    var lng: Double?
}

struct PhotoAIRules: Codable, Equatable {
    // —— 分组 ——
    /// 相邻两张间隔 ≤ 这个秒数，并且特征距离 ≤ burstMaxDist，就算连拍
    var burstGap = 2.0
    var burstMaxDist = 1.2
    /// 相邻两张间隔 ≤ similarGap 秒并且特征距离 ≤ similarDist，就算相似
    var similarGap = 30.0
    var similarDist = 0.40
    /// 感知哈希相差 ≤ similarHash 位（64 位里）也算相似：模糊、明暗变化时特征距离会很大，哈希几乎不变
    var similarHash = 10
    /// 「失败照片」（美学分 < failAes：糊、黑、手抖）挨着一组时（≤ failGap 秒）用宽松的距离并进来——糊的照片特征距离会变得很大
    var failAes = -0.2
    var failGap = 10.0
    var failDist = 1.3
    /// 一组从第一张到最后一张最长多少秒
    var maxSpan = 180.0
    /// 不同相机（文件名前缀不同）的不在一组
    var splitByCamera = true

    // —— 选优（docs/24 §4.4 的初值，和 Mac 兜底同一套） ——
    var wAes = 0.40
    var wFaceQ = 0.40
    var wSmile = 0.10
    var wComplete = 0.10
    /// 任何一张主要人脸闭眼 → 分数乘这个
    var closedPenalty = 0.5
    /// 组里相对清晰度：最清楚那张的清晰度为 1；分数乘 (1 − sharpPenalty × (1 − 相对清晰度))。blurryRatio：低于最清楚的这个比例，理由写「糊了」
    var sharpPenalty = 0.5
    var blurryRatio = 0.45
    /// 眼睛开合比低于这个算闭眼（人脸关键点）；useCIBlink = 同时参考 Core Image 的闭眼判断（两只眼都说闭才算）
    var earClosed = 0.12
    var useCIBlink = true
    /// 面积 ≥ 最大那张脸的这个比例才算「主要人脸」（路人不算）
    var mainFaceRatio = 0.25
    /// 系统连拍标了「自动候选」的加分；用户自己选过的直接排第一
    var autoPickBonus = 0.05
    /// 第 2 张：分数不低于第 1 张减这个，且和第 1 张距离 ≥ pick2MinDist（构图确实不同），且没闭眼
    var pick2MaxDrop = 0.10
    var pick2MinDist = 0.35
    /// 组里只有 2 张时，也允许两张都留（满足上面条件时）
    var maxPicks = 2
    /// 理由：和保留的那张距离 < 这个算「几乎一样」
    var nearDupDist = 0.25
    /// 收藏的照片永远建议保留
    var keepFavorites = true

    // —— 适合发动态的推荐 ——
    /// 一段「事」：相邻两张间隔 ≥ segmentGapHours 小时就切开；或换了地方（> segmentMoveKm 公里）且间隔 ≥ segmentMoveGapMin 分钟
    var segmentGapHours = 3.0
    var segmentMoveKm = 1.0
    var segmentMoveGapMin = 45.0
    /// 一天从几点算起（凌晨 4 点前算前一天）
    var dayStartHour = 4
    /// 每段最多推荐几张；单张分数门槛；推荐出的几张之间至少隔开这个距离（不选几乎一样的）
    var momentMax = 9
    var momentMinScore = 0.55
    var momentMinDist = 0.30
    /// 值得推的条件（任一）：至少 momentWorthyCount 张好照片 / 有 ≥2 人的合影 / 有一张美学分 ≥ momentHighAes
    var momentWorthyCount = 3
    var momentHighAes = 0.6

    /// 这些场景标签（置信度 ≥ utilityLabelMin）也当「实用类」：不进发动态推荐（苹果的 isUtility 对拍下来的收据、证件不一定标）
    var utilityLabels = ["document", "printed_page", "screenshot", "receipt", "handwriting", "diagram", "chart", "whiteboard",
                         "credit_card", "ticket", "calendar", "map", "sign"]
    var utilityLabelMin = 0.35

    static let defaults = PhotoAIRules()

    /// 用 JSON 局部覆盖（只改给了的键）；未知键忽略
    func merged(with patch: [String: Any]) -> PhotoAIRules {
        guard let base = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self)) as? [String: Any] else { return self }
        var m = base
        for (k, v) in patch where base[k] != nil { m[k] = v }
        guard let d = try? JSONSerialization.data(withJSONObject: m), let r = try? JSONDecoder().decode(PhotoAIRules.self, from: d) else { return self }
        return r
    }
}

/// 一组连拍 / 相似照片的结论
struct PAGroup: Equatable {
    var id: String                       // 稳定 id：按第一张的 localId 算
    var kind: String                     // burst（系统连拍或 ≤2 秒）/ similar
    var members: [String]                // 按时间排
    var picks: [String]                  // 建议保留（1–2 张，第一张最好）
    var keep: [String]                   // 建议保留的全部（picks ＋ 收藏）
    var scores: [String: Double]
    var reasons: [String: [String]]      // 每张为什么留 / 为什么不留（PHOTO-AI.md §5.3 的理由码）
    var start: Date
    var end: Date
}

/// 一段「事」的推荐（适合发动态）
struct PAMoment: Equatable {
    var id: String
    var start: Date
    var end: Date
    var day: String                      // yyyy-MM-dd（按 dayStartHour 切）
    var count: Int                       // 这一段一共几张照片
    var picks: [String]                  // 推荐的几张，按分数
    var cover: String?
    var worthy: Bool
    var why: [String]                    // worthy 的理由：good_count / group_photo / high_aes
    var lat: Double?
    var lng: Double?
    var scores: [String: Double]
}

enum PhotoGrouping {

    // MARK: 分组

    /// 输入可以是任意顺序；输出的组按时间排。只有 ≥2 张的才算组。截图不参与。
    static func groups(_ photos: [PAPhoto], rules r: PhotoAIRules = .defaults) -> [PAGroup] {
        let ps = photos.filter { !$0.screenshot }.sorted { $0.t < $1.t }
        var byCam: [String: [PAPhoto]] = [:]
        for p in ps { byCam[r.splitByCamera ? p.cameraKey : "", default: []].append(p) }
        var out: [PAGroup] = []
        for (_, list) in byCam {
            var cur: [PAPhoto] = []
            var kind = "burst"
            func flush() {
                if cur.count >= 2 { out.append(rank(cur, kind: kind, rules: r)) }
                cur = []; kind = "burst"
            }
            for p in list {
                guard let last = cur.last else { cur = [p]; continue }
                let gap = p.t.timeIntervalSince(last.t)
                let span = p.t.timeIntervalSince(cur[0].t)
                let d = dist(last, p)
                var join = false, isBurst = false
                if let b = p.burst, b == last.burst { join = true; isBurst = true }
                else if gap <= r.burstGap && d <= r.burstMaxDist { join = true; isBurst = true }
                else if gap <= r.similarGap && cur.contains(where: { similar($0, p, r) }) { join = true }
                else if gap <= r.failGap && (isFail(p, r) || isFail(last, r)) && d <= r.failDist { join = true }
                if join && span <= r.maxSpan {
                    if !isBurst { kind = "similar" }
                    cur.append(p)
                } else {
                    flush(); cur = [p]
                }
            }
            flush()
        }
        return out.sorted { $0.start < $1.start }
    }

    /// 相似：特征距离近，或感知哈希几乎一样（和组里任何一张比；组最长 maxSpan，所以最多几十张）
    static func similar(_ a: PAPhoto, _ b: PAPhoto, _ r: PhotoAIRules) -> Bool {
        dist(a, b) <= r.similarDist || (PhotoExaminer.hamming(a.exam?.ph, b.exam?.ph) ?? 99) <= r.similarHash
    }

    /// 实用类：苹果的 isUtility，或场景标签像文档 / 屏幕 / 证件
    static func isUtility(_ e: PhotoExam?, _ r: PhotoAIRules) -> Bool {
        guard let e else { return false }
        if e.utility == true { return true }
        return e.labels.contains { $0.c >= r.utilityLabelMin && r.utilityLabels.contains($0.id) }
    }

    static func isFail(_ p: PAPhoto, _ r: PhotoAIRules) -> Bool { (p.exam?.aes ?? 0) < r.failAes }

    static func dist(_ a: PAPhoto, _ b: PAPhoto) -> Double {
        guard let x = a.feature, let y = b.feature else { return .infinity }
        return PhotoFeature.distance(x, y)
    }

    // MARK: 打分

    /// 主要人脸（面积 ≥ 最大脸 × mainFaceRatio）
    static func mainFaces(_ e: PhotoExam?, _ r: PhotoAIRules) -> [PhotoExam.Face] {
        guard let fs = e?.faces, let maxA = fs.map(\.area).max(), maxA > 0 else { return [] }
        return fs.filter { $0.area >= maxA * r.mainFaceRatio }
    }

    static func eyesClosed(_ f: PhotoExam.Face, _ r: PhotoAIRules) -> Bool {
        if let ear = f.ear, ear.count == 2, ear.min()! < r.earClosed { return true }
        if r.useCIBlink, let c = f.ciClosed, c.count == 2, c[0] && c[1] { return true }
        return false
    }

    /// 0–1 的分。groupMaxFaces = 组里主要人脸最多的那张有几张（算「人齐」）；单张评分时传 nil。
    static func score(_ p: PAPhoto, groupMaxFaces: Int?, groupMaxSharp: Double? = nil, rules r: PhotoAIRules) -> Double {
        let aes01 = ((p.exam?.aes ?? 0) + 1) / 2
        let mf = mainFaces(p.exam, r)
        var s: Double
        if mf.isEmpty {
            s = aes01
        } else {
            let q = mf.compactMap(\.q).reduce(0, +) / Double(max(1, mf.compactMap(\.q).count))
            let smile = Double(mf.filter { $0.smile == true }.count) / Double(mf.count)
            let complete = groupMaxFaces.map { $0 > 0 ? min(1, Double(mf.count) / Double($0)) : 1 } ?? 1
            s = r.wAes * aes01 + r.wFaceQ * q + r.wSmile * smile + r.wComplete * complete
            if mf.contains(where: { eyesClosed($0, r) }) { s *= r.closedPenalty }
        }
        if let ms = groupMaxSharp, ms > 0, let sh = p.exam?.sharp { s *= 1 - r.sharpPenalty * max(0, 1 - min(1, sh / ms)) }
        if p.burstPick == "auto" { s += r.autoPickBonus }
        return (s * 1000).rounded() / 1000
    }

    // MARK: 组内选优

    static func rank(_ members: [PAPhoto], kind: String, rules r: PhotoAIRules) -> PAGroup {
        let maxFaces = members.map { mainFaces($0.exam, r).count }.max() ?? 0
        let maxSharp = members.compactMap { $0.exam?.sharp }.max()
        func blurry(_ p: PAPhoto) -> Bool {
            if isFail(p, r) { return true }
            guard let ms = maxSharp, ms > 0, let sh = p.exam?.sharp else { return false }
            return sh < ms * r.blurryRatio
        }
        var scores: [String: Double] = [:]
        for p in members { scores[p.id] = score(p, groupMaxFaces: maxFaces, groupMaxSharp: maxSharp, rules: r) }
        var order = members.sorted { (scores[$0.id] ?? 0, $1.t) > (scores[$1.id] ?? 0, $0.t) }
        // 用户在「照片」App 里自己选过的，直接当第一张
        if let u = order.firstIndex(where: { $0.burstPick == "user" }) { order.insert(order.remove(at: u), at: 0) }
        var picks = [order[0]]
        var reasons: [String: [String]] = [:]
        reasons[order[0].id] = [order[0].burstPick == "user" ? "user_pick" : "best_score"]
        if r.maxPicks >= 2 {
            let top = scores[order[0].id] ?? 0
            if let second = order.dropFirst().first(where: { p in
                (scores[p.id] ?? 0) >= top - r.pick2MaxDrop && dist(p, order[0]) >= r.pick2MinDist
                    && !mainFaces(p.exam, r).contains(where: { eyesClosed($0, r) }) && !blurry(p)
            }) {
                picks.append(second); reasons[second.id] = ["different_composition"]
            }
        }
        var keep = picks.map(\.id)
        for p in members where r.keepFavorites && p.favorite && !keep.contains(p.id) {
            keep.append(p.id); reasons[p.id] = ["favorite"]
        }
        // 没选上的：说清为什么（最多两个理由，最主要的在前）
        let best = picks[0]
        for p in members where reasons[p.id] == nil {
            var why: [String] = []
            let mf = mainFaces(p.exam, r)
            if mf.contains(where: { eyesClosed($0, r) }) { why.append("eyes_closed") }
            if blurry(p) { why.append("blurry_or_dark") }
            if maxFaces > 0 && mf.count < maxFaces { why.append("missing_person") }
            if !mf.isEmpty, let bq = mainFaces(best.exam, r).compactMap(\.q).max(), let pq = mf.compactMap(\.q).max(), pq < bq - 0.15 { why.append("face_quality") }
            if dist(p, best) < r.nearDupDist { why.append("near_duplicate") }
            if why.isEmpty { why.append("lower_score") }
            reasons[p.id] = Array(why.prefix(2))
        }
        if let e = order.first, picks.count == 1, e.exam?.faces.isEmpty == false, !mainFaces(e.exam, r).contains(where: { eyesClosed($0, r) }) {
            reasons[e.id]?.append("eyes_open")
        }
        let sorted = members.sorted { $0.t < $1.t }
        return PAGroup(id: groupId(sorted[0].id), kind: kind, members: sorted.map(\.id), picks: picks.map(\.id), keep: keep,
                       scores: scores, reasons: reasons, start: sorted.first!.t, end: sorted.last!.t)
    }

    static func groupId(_ firstLocalId: String) -> String {
        // FNV-1a 64 位：稳定、不依赖进程（Swift 的 hashValue 每次启动都变）
        var h: UInt64 = 0xcbf29ce484222325
        for b in firstLocalId.utf8 { h ^= UInt64(b); h = h &* 0x100000001b3 }
        return "g" + String(h, radix: 36)
    }

    // MARK: 适合发动态的推荐

    /// photos：一段时间里的照片（含已分组的）；groups：同一批照片的分组结论（每组只取第一张进候选）。
    /// by：segment（按「事」切，默认）/ day（一天一条）/ range（整个范围一条，比如几天的旅行）
    static func moments(_ photos: [PAPhoto], groups: [PAGroup], by: String = "segment", tz: TimeZone = .current, rules r: PhotoAIRules = .defaults) -> [PAMoment] {
        let ps = photos.filter { !$0.screenshot }.sorted { $0.t < $1.t }
        guard !ps.isEmpty else { return [] }
        var inGroupNotFirst = Set<String>()
        for g in groups { for m in g.members where m != g.picks.first { inGroupNotFirst.insert(m) } }

        // 切段
        var segs: [[PAPhoto]] = []
        var cal = Calendar(identifier: .gregorian); cal.timeZone = tz
        func dayKey(_ d: Date) -> String {
            let s = d.addingTimeInterval(-Double(r.dayStartHour) * 3600)
            let c = cal.dateComponents([.year, .month, .day], from: s)
            return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
        }
        for p in ps {
            guard let last = segs.last?.last else { segs.append([p]); continue }
            var cut = false
            switch by {
            case "range": cut = false
            case "day": cut = dayKey(p.t) != dayKey(last.t)
            default:
                let gap = p.t.timeIntervalSince(last.t)
                if gap >= r.segmentGapHours * 3600 { cut = true }
                else if dayKey(p.t) != dayKey(last.t) && gap >= 3600 { cut = true }
                else if let a = lastGeo(segs.last!), let la = p.lat, let lo = p.lng,
                        km(a.0, a.1, la, lo) > r.segmentMoveKm && gap >= r.segmentMoveGapMin * 60 { cut = true }
            }
            if cut { segs.append([p]) } else { segs[segs.count - 1].append(p) }
        }

        return segs.map { seg in
            let cands = seg.filter { !inGroupNotFirst.contains($0.id) && $0.exam != nil && !isUtility($0.exam, r) }
            var scores: [String: Double] = [:]
            for p in cands { scores[p.id] = score(p, groupMaxFaces: nil, rules: r) }
            let ranked = cands.filter { (scores[$0.id] ?? 0) >= r.momentMinScore && !mainFaces($0.exam, r).contains(where: { eyesClosed($0, r) }) }
                .sorted { (scores[$0.id] ?? 0) > (scores[$1.id] ?? 0) }
            var chosen: [PAPhoto] = []
            func farEnough(_ p: PAPhoto) -> Bool { chosen.allSatisfy { dist($0, p) >= r.momentMinDist } }
            // 先保证：有人的至少一张、没人的（风景 / 食物）至少一张
            if let ppl = ranked.first(where: { !mainFaces($0.exam, r).isEmpty }) { chosen.append(ppl) }
            if let scene = ranked.first(where: { mainFaces($0.exam, r).isEmpty && farEnough($0) }) { chosen.append(scene) }
            for p in ranked where chosen.count < r.momentMax && !chosen.contains(where: { $0.id == p.id }) && farEnough(p) { chosen.append(p) }
            chosen.sort { (scores[$0.id] ?? 0) > (scores[$1.id] ?? 0) }
            var why: [String] = []
            if chosen.count >= r.momentWorthyCount { why.append("good_count") }
            if chosen.contains(where: { mainFaces($0.exam, r).count >= 2 }) { why.append("group_photo") }
            if chosen.contains(where: { ($0.exam?.aes ?? -1) >= r.momentHighAes }) { why.append("high_aes") }
            let cover = chosen.first(where: { !mainFaces($0.exam, r).isEmpty }) ?? chosen.first
            let geo = seg.compactMap { p in p.lat.flatMap { la in p.lng.map { (la, $0) } } }
            let mid = geo.isEmpty ? nil : (median(geo.map(\.0)), median(geo.map(\.1)))
            return PAMoment(id: "m" + groupId(seg[0].id).dropFirst() + "-" + String(Int(seg[0].t.timeIntervalSince1970)),
                            start: seg.first!.t, end: seg.last!.t, day: dayKey(seg.first!.t), count: seg.count,
                            picks: chosen.map(\.id), cover: cover?.id, worthy: !why.isEmpty, why: why,
                            lat: mid?.0, lng: mid?.1, scores: scores.filter { s in chosen.contains { $0.id == s.key } })
        }
    }

    private static func lastGeo(_ seg: [PAPhoto]) -> (Double, Double)? {
        for p in seg.reversed() { if let a = p.lat, let b = p.lng { return (a, b) } }
        return nil
    }

    static func km(_ la1: Double, _ lo1: Double, _ la2: Double, _ lo2: Double) -> Double {
        let r = 6371.0, d2r = Double.pi / 180
        let dLa = (la2 - la1) * d2r, dLo = (lo2 - lo1) * d2r
        let a = sin(dLa / 2) * sin(dLa / 2) + cos(la1 * d2r) * cos(la2 * d2r) * sin(dLo / 2) * sin(dLo / 2)
        return 2 * r * asin(min(1, a.squareRoot()))
    }

    private static func median(_ v: [Double]) -> Double { let s = v.sorted(); return s[s.count / 2] }
}
