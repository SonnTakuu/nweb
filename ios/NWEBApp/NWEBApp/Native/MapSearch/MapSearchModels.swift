import DigitaqNativeKit
import CoreLocation
import Foundation
import MapKit
import Observation

// NWEB 地图与搜索（T-432）的数据层。节点编号同 handover/sdk-round-1206/NWEB-地图与搜索/结构树.md。
// 接口（与网页同一份）：GET /api/media/config（photos.features：search／map／partners）；
// POST /api/photos/search {q?,mode?,filters,limit,cursor?} → {items:[GridItem],nextCursor?}；
// GET /api/photos/search/suggest?type=city|country|make；GET /api/photos/map/markers?fav&partners&takenAfter&takenBefore
// → {items:[{id,lat,lng,ownerId,city}],total,truncated,owners:[{id,name,mine}]}；PUT /api/photos/batch {ids,fav}。

struct MSFeatures: Decodable {
    struct Search: Decodable { var text: Bool?; var smart: Bool?; var ocr: Bool?; var filters: [String]? }
    var search: Search?
    var map: Bool?
    var partners: Bool?
}
private struct MSMediaConfig: Decodable {
    struct Photos: Decodable { let features: MSFeatures? }
    let photos: Photos?
}

enum MSFeatureLoader {
    /// 取不到时按「只有文字搜索」处理（和网页没连上能力接口时一致），不报错。
    static func load() async -> MSFeatures {
        let c: MSMediaConfig? = try? await NWEBNative.api.get("/api/media/config")
        return c?.photos?.features ?? MSFeatures(search: .init(text: true, smart: false, ocr: false, filters: ["kind", "fav", "date"]), map: false, partners: false)
    }
}

enum MSDate {
    /// 带本机时区偏移的完整 ISO（后端不收缩写，例：2026-01-01T00:00:00+09:00）。
    static func iso(_ d: Date) -> String {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; f.timeZone = .current
        return f.string(from: d)
    }
    static func dayStart(_ d: Date) -> Date { Calendar.current.startOfDay(for: d) }
    static func dayEnd(_ d: Date) -> Date { Calendar.current.date(byAdding: DateComponents(day: 1, second: -1), to: dayStart(d)) ?? d }
}

// MARK: - S 搜索

enum MSMode: String, CaseIterable, Identifiable { case smart, filename, description, ocr; var id: String { rawValue } }

struct MSFilters: Equatable {
    var kind: String?            // photo / video
    var fav = false
    var from: Date?
    var to: Date?
    var country: String?
    var city: String?
    var make: String?
    /// 筛选组数（筛选钮上的数字）：类型、收藏、日期、地点、相机各算一组。
    var groups: Int { [kind != nil, fav, from != nil || to != nil, country != nil || city != nil, make != nil].filter { $0 }.count }
}

private struct MSBodyFilters: Encodable {
    var kind: String?; var fav: Bool?; var takenAfter: String?; var takenBefore: String?
    var country: String?; var city: String?; var make: String?
}
private struct MSBody: Encodable { var q: String?; var mode: String?; var filters: MSBodyFilters; var limit = 100; var cursor: String? }
private struct MSPage: Decodable { let items: [PGItem]; let nextCursor: String? }
private struct MSSuggest: Decodable { let items: [String] }
private struct MSBatch: Encodable { let ids: [String]; let fav: Bool }

struct MSRecent: Codable, Hashable { let q: String; let m: String }

@MainActor @Observable
final class MapSearchStore {
    enum Phase: Equatable { case idle, loading, ok, empty, failed, notSignedIn }

    var features = MSFeatures(search: .init(text: true, smart: false, ocr: false, filters: ["kind", "fav", "date"]), map: false, partners: false)
    var q = ""
    var mode: MSMode = .smart
    var filters = MSFilters()
    private(set) var phase: Phase = .idle
    private(set) var items: [PGItem] = []
    private(set) var next: String?
    private(set) var loadingMore = false
    private(set) var smartOff = false
    var selecting = false
    var selection: Set<String> = []
    var message: String?
    private var gen = 0
    private var seen: Set<String> = []
    private var debounce: Task<Void, Never>?

    // 能力
    var modes: [MSMode] {
        var m: [MSMode] = []
        let s = features.search
        if s?.smart == true && !smartOff { m.append(.smart) }
        if s?.text != false { m += [.filename, .description]; if s?.ocr == true { m.append(.ocr) } }
        return m
    }
    func hasFilter(_ g: String) -> Bool { features.search?.filters?.contains(g) ?? false }
    var anyFilter: Bool { ["kind", "fav", "date", "place", "camera"].contains(where: hasFilter) }
    var activeMode: MSMode? { modes.contains(mode) ? mode : modes.first }
    var hasQuery: Bool { !q.trimmingCharacters(in: .whitespaces).isEmpty && activeMode != nil }
    var isIdle: Bool { !hasQuery && filters.groups == 0 }

    func loadFeatures() async {
        features = await MSFeatureLoader.load()
        if let m = activeMode { mode = m }
    }

    // MARK: 搜
    func schedule(now: Bool = false) {
        debounce?.cancel()
        debounce = Task { [weak self] in
            if !now { try? await Task.sleep(nanoseconds: 380_000_000) }
            guard !Task.isCancelled else { return }
            await self?.run()
        }
    }

    func run() async {
        gen += 1; let g = gen
        items = []; seen = []; next = nil; selection = []; selecting = false; loadingMore = false
        if isIdle { phase = .idle; return }
        phase = .loading
        await page(cursor: nil, gen: g)
    }

    func more() async {
        guard phase == .ok, !loadingMore, let c = next else { return }
        loadingMore = true
        await page(cursor: c, gen: gen)
    }

    private func body(_ cursor: String?) -> MSBody {
        var f = MSBodyFilters()
        f.kind = filters.kind; f.fav = filters.fav ? true : nil
        f.takenAfter = filters.from.map { MSDate.iso(MSDate.dayStart($0)) }
        f.takenBefore = filters.to.map { MSDate.iso(MSDate.dayEnd($0)) }
        f.country = filters.country; f.city = filters.city; f.make = filters.make
        var b = MSBody(filters: f)
        if hasQuery { b.q = q.trimmingCharacters(in: .whitespaces); b.mode = activeMode?.rawValue }
        b.cursor = cursor
        return b
    }

    private func page(cursor: String?, gen g: Int) async {
        do {
            let r: MSPage = try await NWEBNative.api.send("POST", "/api/photos/search", body: body(cursor))
            guard g == gen else { return }
            for it in r.items where !seen.contains(it.id) { seen.insert(it.id); items.append(it) }
            next = r.nextCursor; loadingMore = false
            if phase == .loading, items.isEmpty, next != nil { await page(cursor: next, gen: g); return }   // 这页没命中但还有后面
            phase = items.isEmpty ? .empty : .ok
        } catch let nse as PageAPIError where nse.isNotSignedIn {
            guard g == gen else { return }; phase = .notSignedIn; loadingMore = false
        } catch let pe as PageAPIError where pe.status == 409 && body(nil).mode == "smart" && !smartOff {
            guard g == gen else { return }
            smartOff = true; mode = modes.first ?? .filename; loadingMore = false
            await run()                                                 // 服务器没开智能搜索：退回文字搜索
        } catch {
            guard g == gen else { return }
            phase = .failed; loadingMore = false
        }
    }

    func suggest(_ type: String) async -> [String] {
        var qy = ["type": type]
        if type == "city", let c = filters.country { qy["country"] = c }
        let r: MSSuggest? = try? await NWEBNative.api.get("/api/photos/search/suggest", query: qy)
        return r?.items ?? []
    }

    // MARK: 最近搜索（本机，按成员）
    private func recentKey(_ uid: Int?) -> String { "nweb.native.mapSearch.recent.\(uid.map(String.init) ?? "-")" }
    func recent(uid: Int?) -> [MSRecent] {
        guard let d = UserDefaults.standard.data(forKey: recentKey(uid)), let a = try? JSONDecoder().decode([MSRecent].self, from: d) else { return [] }
        return a
    }
    func saveRecent(uid: Int?) {
        let t = q.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty, let m = activeMode else { return }
        var a = recent(uid: uid).filter { !($0.q == t && $0.m == m.rawValue) }
        a.insert(MSRecent(q: t, m: m.rawValue), at: 0)
        store(Array(a.prefix(12)), uid: uid)
    }
    func store(_ a: [MSRecent], uid: Int?) {
        if a.isEmpty { UserDefaults.standard.removeObject(forKey: recentKey(uid)) }
        else if let d = try? JSONEncoder().encode(a) { UserDefaults.standard.set(d, forKey: recentKey(uid)) }
    }

    // MARK: 选择与收藏（只有自己的照片能收藏）
    func toggle(_ id: String) { if selection.contains(id) { selection.remove(id) } else { selection.insert(id) } }
    func setSelecting(_ on: Bool) { selecting = on; if !on { selection = [] } }
    var selectedMine: [PGItem] { items.filter { selection.contains($0.id) && $0.mine != false } }

    func setFav(_ fav: Bool) async {
        let mine = selectedMine
        guard !mine.isEmpty else { message = "mine"; return }
        do {
            try await NWEBNative.api.send("PUT", "/api/photos/batch", body: MSBatch(ids: mine.map(\.id), fav: fav), as: EmptyReply.self)
            for i in items.indices where selection.contains(items[i].id) && items[i].mine != false { items[i].fav = fav }
            setSelecting(false)
        } catch { message = "error" }
    }
}

// MARK: - M 地图

struct MMarkerResponse: Decodable {
    struct P: Decodable { let id: String; let lat: Double; let lng: Double; let ownerId: String? }
    struct Owner: Decodable { let id: String; let name: String?; let mine: Bool? }
    let items: [P]
    let truncated: Bool?
    let owners: [Owner]?
}

struct MMapQuery: Equatable {
    enum Range: String, CaseIterable, Identifiable { case all, d30, y1, y3, custom; var id: String { rawValue } }
    var fav = false
    var partners = true
    var range: Range = .all
    var from = Date()
    var to = Date()
    var filtered: Bool { fav || range != .all || !partners }

    func params(partnersOn: Bool) -> [String: String] {
        var o: [String: String] = [:]
        if fav { o["fav"] = "1" }
        let now = Date(); let day: TimeInterval = 86400
        switch range {
        case .all: break
        case .d30: o["takenAfter"] = MSDate.iso(now - 30 * day)
        case .y1: o["takenAfter"] = MSDate.iso(now - 365 * day)
        case .y3: o["takenAfter"] = MSDate.iso(now - 3 * 365 * day)
        case .custom: o["takenAfter"] = MSDate.iso(MSDate.dayStart(from)); o["takenBefore"] = MSDate.iso(MSDate.dayEnd(to))
        }
        if partnersOn { o["partners"] = partners ? "1" : "0" }
        return o
    }
}

struct MPoint: Identifiable, Equatable { let id: String; let lat: Double; let lng: Double; let owner: Int }
struct MOwner: Identifiable, Equatable { let id: Int; let name: String?; let mine: Bool; let count: Int }
struct MDisc: Identifiable { let id: Int; let center: CLLocationCoordinate2D; let owner: Int }

@MainActor @Observable
final class PhotoMapStore {
    enum Phase: Equatable { case loading, ready, off, failed, notSignedIn }
    var query = MMapQuery()
    private(set) var phase: Phase = .loading
    private(set) var points: [MPoint] = []
    private(set) var owners: [MOwner] = []
    private(set) var truncated = false
    private(set) var fitRegion: MKCoordinateRegion?
    private var gen = 0

    func load(features: MSFeatures) async {
        gen += 1; let g = gen
        if features.map != true { phase = .off; return }
        phase = .loading
        do {
            let r: MMarkerResponse = try await NWEBNative.api.get("/api/photos/map/markers", query: query.params(partnersOn: features.partners == true))
            guard g == gen else { return }
            let ids = (r.owners ?? []).map(\.id)
            func idx(_ o: String?) -> Int { o.flatMap { ids.firstIndex(of: $0) } ?? 0 }
            points = r.items.filter { abs($0.lat) <= 90 && abs($0.lng) <= 180 }.map { MPoint(id: $0.id, lat: $0.lat, lng: $0.lng, owner: idx($0.ownerId)) }
            var cnt = [Int: Int](); points.forEach { cnt[$0.owner, default: 0] += 1 }
            let named = r.owners ?? []
            owners = named.enumerated().map { MOwner(id: $0.offset, name: $0.element.name, mine: $0.element.mine == true, count: cnt[$0.offset] ?? 0) }
            if owners.isEmpty, !points.isEmpty { owners = [MOwner(id: 0, name: nil, mine: true, count: points.count)] }
            truncated = r.truncated == true
            fitRegion = Self.fit(points)
            phase = .ready
        } catch let nse as PageAPIError where nse.isNotSignedIn { if g == gen { phase = .notSignedIn }
        } catch let pe as PageAPIError where pe.code == "feature_unavailable" { if g == gen { phase = .off }
        } catch { if g == gen { phase = .failed } }
    }

    /// 把全部点框进视野（留 12% 边）；跨日期变更线的点按 0..360 重算再取更窄的一种。
    static func fit(_ P: [MPoint]) -> MKCoordinateRegion? {
        guard !P.isEmpty else { return nil }
        let lats = P.map(\.lat), lngs = P.map(\.lng)
        var w = lngs.min()!, e = lngs.max()!
        let shifted = lngs.map { $0 < 0 ? $0 + 360 : $0 }
        if shifted.max()! - shifted.min()! < e - w { w = shifted.min()!; e = shifted.max()! }
        let s = lats.min()!, n = lats.max()!
        var cLng = (w + e) / 2; if cLng > 180 { cLng -= 360 }
        let span = MKCoordinateSpan(latitudeDelta: min(170, max(0.02, (n - s) * 1.24)), longitudeDelta: min(350, max(0.02, (e - w) * 1.24)))
        return MKCoordinateRegion(center: CLLocationCoordinate2D(latitude: (s + n) / 2, longitude: cLng), span: span)
    }

    /// 「走过的地方」：每个点涂一个实心圆（半径 22 km，换成像素后夹在 16–48 px，宽档 20–64），
    /// 屏幕上按 0.5～1 个半径的格子并成一个圆，免得几万个点都画。返回（圆，米半径）。
    func discs(region: MKCoordinateRegion, size: CGSize, wide: Bool) -> (discs: [MDisc], radius: CLLocationDistance) {
        guard size.width > 0, size.height > 0, region.span.latitudeDelta > 0 else { return ([], 1) }
        let mpp = region.span.latitudeDelta * 111_320 / Double(size.height)
        let rpx = max(wide ? 20 : 16, min(wide ? 64 : 48, 22_000 / max(mpp, 0.01)))
        let lngPerPx = region.span.longitudeDelta / Double(size.width), latPerPx = region.span.latitudeDelta / Double(size.height)
        let cellLng = lngPerPx * rpx, cellLat = latPerPx * rpx
        let w = region.center.longitude - region.span.longitudeDelta * 0.75, e = region.center.longitude + region.span.longitudeDelta * 0.75
        let s = region.center.latitude - region.span.latitudeDelta * 0.75, n = region.center.latitude + region.span.latitudeDelta * 0.75
        var cells = Set<[Int]>()
        for p in points {
            var x = p.lng
            if x < w { x += 360 } else if x > e { x -= 360 }
            guard x >= w, x <= e, p.lat >= s, p.lat <= n else { continue }
            cells.insert([p.owner, Int(floor((x - w) / cellLng)), Int(floor((p.lat - s) / cellLat))])
        }
        // 点最多的账号放最后画（在最上面）
        let order = owners.sorted { $0.count < $1.count }.map(\.id)
        let sorted = cells.sorted { (order.firstIndex(of: $0[0]) ?? 0, $0[1], $0[2]) < (order.firstIndex(of: $1[0]) ?? 0, $1[1], $1[2]) }
        let out = sorted.prefix(2500).enumerated().map { i, c in
            MDisc(id: i, center: CLLocationCoordinate2D(latitude: s + (Double(c[2]) + 0.5) * cellLat, longitude: w + (Double(c[1]) + 0.5) * cellLng), owner: c[0])
        }
        return (out, rpx * mpp)
    }

    /// 点按处 22pt 内有没有照片。
    func hit(at c: CLLocationCoordinate2D, region: MKCoordinateRegion, size: CGSize) -> Bool {
        guard size.width > 0 else { return false }
        let lngPerPx = region.span.longitudeDelta / Double(size.width), latPerPx = region.span.latitudeDelta / Double(size.height)
        for p in points {
            var dx = p.lng - c.longitude; if dx > 180 { dx -= 360 } else if dx < -180 { dx += 360 }
            let dy = p.lat - c.latitude
            if (dx / lngPerPx) * (dx / lngPerPx) + (dy / latPerPx) * (dy / latPerPx) <= 484 { return true }
        }
        return false
    }
}
