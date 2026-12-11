import DigitaqNativeKit
import Foundation
import Observation

/// 视频首页与片库的状态（结构树 H1/H5/H6）：首页（继续观看、助手挑的、按类型几行、最新·库名）＋ 库页（筛选、排序、翻页）。
/// 数据只走 NativeAPI；排序按库记在本机（与网页 nweb-vlib 同一种做法，各记各的）。
@MainActor @Observable
final class VideoHomeStore {
    enum Load { case idle, loading, loaded, failed(PageAPIError) }

    struct Sort: Hashable { let key: String; let order: String; let label: String; let icon: String }
    enum Played: String, CaseIterable { case all, unplayed, played }

    private(set) var load: Load = .idle
    private(set) var home: VideoHomeResponse?
    private(set) var recoRows: [VideoRecoRow] = []
    private(set) var soraItems: [VideoItem] = []
    private(set) var hidden: Set<String> = []     // 「不感兴趣」的条目，本次拿掉

    // 库页
    var selected: String = "home"                  // "home" 或库 id
    var played: Played = .all
    private(set) var items: [VideoItem] = []
    private(set) var total: Int?
    private(set) var nextCursor: String?
    private(set) var libLoad: Load = .idle
    private var libToken = 0

    var libraries: [VideoLibrary] {
        if let l = home?.library { return [l] }
        return (home?.latest ?? []).map { VideoLibrary(id: $0.libraryId, name: $0.libraryName, type: $0.type) }
    }
    var library: VideoLibrary? { libraries.first { $0.id == selected } }

    // MARK: 排序（label 是本地化键，由视图翻译）
    func sorts(for lib: VideoLibrary?) -> [Sort] {
        if lib?.isHomeVideos == true {
            return [Sort(key: "date", order: "desc", label: "newest", icon: "calendar.badge.clock"),
                    Sort(key: "date", order: "asc", label: "oldest", icon: "calendar"),
                    Sort(key: "added", order: "desc", label: "added", icon: "calendar.badge.plus"),
                    Sort(key: "name", order: "asc", label: "name", icon: "textformat")]
        }
        return [Sort(key: "name", order: "asc", label: "name", icon: "textformat"),
                Sort(key: "added", order: "desc", label: "added", icon: "calendar.badge.plus"),
                Sort(key: "date", order: "desc", label: "premiere", icon: "calendar"),
                Sort(key: "rating", order: "desc", label: "rating", icon: "star")]
    }
    func sort(for lib: VideoLibrary?) -> Sort {
        let opts = sorts(for: lib)
        guard let lib, let raw = UserDefaults.standard.string(forKey: "nweb.native.vlib.sort." + lib.id),
              let hit = opts.first(where: { "\($0.key)|\($0.order)" == raw }) else { return opts[0] }
        return hit
    }
    func setSort(_ s: Sort) {
        guard let lib = library else { return }
        UserDefaults.standard.set("\(s.key)|\(s.order)", forKey: "nweb.native.vlib.sort." + lib.id)
        Task { await loadLibrary(reset: true) }
    }

    // MARK: 首页
    func loadHome() async {
        if case .loading = load { return }
        if home == nil { load = .loading }
        let api = NWEBNative.api
        do {
            async let h: VideoHomeResponse = api.get("/api/videos/home")
            async let r: VideoRecoHome? = try? api.get("/api/videos/reco", query: ["surface": "home"])
            async let s: VideoRecoSora? = try? api.get("/api/videos/reco", query: ["surface": "sora"])
            home = try await h
            recoRows = (await r)?.rows ?? []
            soraItems = (await s)?.items ?? []
            load = .loaded
            if selected != "home", library == nil { selected = "home" }
        } catch let e as PageAPIError { load = .failed(e) } catch { load = .failed(.network) }
    }

    func select(_ id: String) async {
        selected = id
        if id == "home" { return }
        played = .all
        await loadLibrary(reset: true)
    }

    func setPlayed(_ p: Played) async { played = p; await loadLibrary(reset: true) }

    // MARK: 库页
    func loadLibrary(reset: Bool) async {
        guard let lib = library else { return }
        if reset { items = []; nextCursor = nil; total = nil; libToken += 1 }
        else if nextCursor == nil { return }
        if case .loading = libLoad, !reset { return }
        let token = libToken
        libLoad = .loading
        let s = sort(for: lib)
        var q = ["view": "all", "sort": s.key, "order": s.order, "limit": "60"]
        if played != .all { q["played"] = played == .played ? "true" : "false" }
        if !reset, let c = nextCursor { q["cursor"] = c }
        do {
            let page: VideoLibraryPage = try await NWEBNative.api.get("/api/videos/library/" + lib.id, query: q)
            guard token == libToken else { return }
            items += page.items.filter { $0.kind != "folder" }
            if reset { total = page.total }
            nextCursor = page.nextCursor
            libLoad = .loaded
        } catch let e as PageAPIError { if token == libToken { libLoad = .failed(e) } } catch { if token == libToken { libLoad = .failed(.network) } }
    }

    // MARK: 推荐反馈（卡片「…」菜单）
    func notInterested(_ item: VideoItem) async {
        hidden.insert(item.id)
        struct Body: Encodable { let itemId: String; let action: String; let scope: String }
        _ = try? await NWEBNative.api.send("POST", "/api/videos/reco/feedback", body: Body(itemId: item.id, action: "not_interested", scope: "item"), as: EmptyReply.self)
    }

    /// 一行被「不感兴趣」拿到不足 3 张就整行藏起来（同网页）。
    func visible(_ row: VideoRecoRow, excluding seen: Set<String> = []) -> [VideoItem]? {
        let its = row.items.filter { !hidden.contains($0.id) && !seen.contains($0.id) }
        return its.isEmpty || its.count < min(3, row.items.count) ? nil : its
    }
}
