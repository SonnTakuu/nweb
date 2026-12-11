import DigitaqNativeKit
import Foundation
import Observation

/// 动态列表的状态（结构树 F1/F2）：三个视图（最新、收藏、已归档），分页、下拉刷新、收藏、回应。数据只走 NativeAPI。
@MainActor @Observable
final class FeedListStore {
    enum Tab: String, CaseIterable, Identifiable {
        case latest, fav, archived
        var id: String { rawValue }
        /// 网页地址里这个视图的那一段（rseg＝图标名，见 nweb.tpl.html tabs()）
        var webSegment: String { switch self { case .latest: return "clock"; case .fav: return "heart"; case .archived: return "archive" } }
        var icon: String { switch self { case .latest: return "clock"; case .fav: return "heart"; case .archived: return "archivebox" } }
    }
    enum Load { case idle, loading, loaded, failed(PageAPIError) }

    var tab: Tab = .latest
    private(set) var items: [FeedPost] = []
    private(set) var load: Load = .idle
    private(set) var moreLoad: Load = .idle
    private var next: String?
    private var token = 0

    var hasMore: Bool { next != nil }
    var isLoading: Bool { if case .loading = load { return true } else { return false } }

    func select(_ t: Tab) async { tab = t; await reload(keepItems: false) }

    func reload(keepItems: Bool = true) async {
        token += 1
        let me = token
        if !keepItems { items = []; next = nil }
        load = .loading
        do {
            let page = try await fetch(cursor: nil)
            guard me == token else { return }
            items = Self.dedupe(page.items); next = page.nextCursor; load = .loaded; moreLoad = .idle
        } catch let e as PageAPIError { if me == token { load = .failed(e) } } catch { if me == token { load = .failed(.network) } }
    }

    /// 离底不到提前量时接着取（页面里最后几张卡出现时调用）。
    func loadMore() async {
        guard let cursor = next else { return }
        if case .loading = moreLoad { return }
        if case .loading = load { return }
        let me = token
        moreLoad = .loading
        do {
            let page = try await fetch(cursor: cursor)
            guard me == token else { return }
            let seen = Set(items.map(\.id))
            items += page.items.filter { !seen.contains($0.id) }
            next = page.nextCursor; moreLoad = .loaded
        } catch let e as PageAPIError { if me == token { moreLoad = .failed(e) } } catch { if me == token { moreLoad = .failed(.network) } }
    }

    private func fetch(cursor: String?) async throws -> FeedPage {
        var q = ["tab": tab == .fav ? "fav" : tab.rawValue]
        if let cursor { q["cursor"] = cursor }
        return try await NWEBNative.api.get("/api/posts", query: q)
    }

    private static func dedupe(_ xs: [FeedPost]) -> [FeedPost] {
        var seen = Set<String>(); return xs.filter { seen.insert($0.id).inserted }
    }

    // MARK: 点赞（收藏）与回应——先改界面，失败回滚
    func toggleFav(_ p: FeedPost) async {
        guard let i = items.firstIndex(where: { $0.id == p.id }) else { return }
        let want = !items[i].fav
        items[i].fav = want
        struct Body: Encodable { let fav: Bool }
        do { _ = try await NWEBNative.api.send("PUT", "/api/posts/\(p.id)/fav", body: Body(fav: want), as: EmptyReply.self) }
        catch {
            if let j = items.firstIndex(where: { $0.id == p.id }) { items[j].fav = !want }
            return
        }
        if tab == .fav, !want { items.removeAll { $0.id == p.id } }
    }

    func toggleReaction(_ p: FeedPost, type: String) async {
        guard let i = items.firstIndex(where: { $0.id == p.id }), let k = items[i].reactions.firstIndex(where: { $0.type == type }) else { return }
        let old = items[i].reactions
        let mine = items[i].reactions[k].mine ?? false
        items[i].reactions[k].mine = !mine
        items[i].reactions[k].count += mine ? -1 : 1
        if items[i].reactions[k].count <= 0 { items[i].reactions.remove(at: k) }
        struct Body: Encodable { let type: String; let reacted: Bool }
        do { _ = try await NWEBNative.api.send("PUT", "/api/posts/\(p.id)/reactions", body: Body(type: type, reacted: !mine), as: EmptyReply.self) }
        catch { if let j = items.firstIndex(where: { $0.id == p.id }) { items[j].reactions = old } }
    }
}
