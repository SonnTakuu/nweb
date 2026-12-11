import DigitaqNativeKit
import Foundation
import Observation

/// 视频详情与播放页的数据（T-432，结构树 W 系）：同网页同一份接口——
/// GET /api/videos/item/:id（详情）、/api/videos/series/:id（选集）、/api/videos/reco/similar/:id（更多类似）、
/// PUT …/fav、PUT …/played、POST …/progress（原生播放器回报的进度）。
struct VideoCard: Decodable, Identifiable, Hashable {
    let id: String
    let kind: String?
    let title: String?
    let year: Int?
    let thumb: String?
    let poster: String?
    let durationSec: Double?
    let positionSec: Double?
    let progress: Double?
    let played: Bool?
    let season: Int?
    let episode: Int?
    let overview: String?
}

struct VideoDetailItem: Decodable {
    struct Chapter: Decodable, Identifiable { let index: Int; let startSec: Double; let name: String?; let image: String?; var id: Int { index } }
    struct Track: Decodable, Identifiable { let index: Int; let title: String?; let name: String?; let lang: String?; let codec: String?; let isDefault: Bool?; var id: Int { index } }
    struct Media: Decodable {
        let container: String?; let bitrate: Double?; let w: Int?; let h: Int?
        let videoCodec: String?; let audioCodec: String?; let videoRange: String?
        let audio: [Track]?; let subtitles: [Track]?
    }
    struct Playback: Decodable { let auto: String?; let direct: String?; let hls: String? }
    let id: String
    let kind: String?
    let title: String?
    let year: Int?
    let thumb: String?
    let poster: String?
    let durationSec: Double?
    let positionSec: Double?
    let played: Bool?
    let fav: Bool?
    let seriesId: String?
    let seriesName: String?
    let season: Int?
    let episode: Int?
    let overview: String?
    let backdrops: [String]?
    let chapters: [Chapter]?
    let media: Media?
    let playback: Playback?
}

struct VideoSeries: Decodable {
    struct Season: Decodable, Identifiable { let id: String?; let name: String?; let index: Int?; let episodes: [VideoCard]; var key: String { id ?? "loose" }
        var rowID: String { key } }
    struct Head: Decodable { let id: String; let title: String?; let overview: String? }
    let series: Head
    let seasons: [Season]
}

@MainActor @Observable
final class VideoDetailModel {
    enum Phase: Equatable { case loading, ready, signedOut, failed(String) }
    private(set) var phase: Phase = .loading
    private(set) var item: VideoDetailItem?
    private(set) var seasons: [VideoSeries.Season] = []
    private(set) var similar: [VideoCard] = []
    var seasonKey: String?
    private(set) var itemID: String?

    /// 没给条目（调试菜单直接打开）→ 取视频首页里「继续观看」或第一部，方便验图；网页地址进来一定带编号。
    func open(id: String?) async {
        phase = .loading
        let api = NWEBNative.api
        do {
            var target = id
            if target == nil {
                struct Home: Decodable { let resume: [VideoCard]?; let items: [VideoCard]?; let latest: [Row]?; struct Row: Decodable { let items: [VideoCard] } }
                let h: Home = try await api.get("/api/videos/home")
                target = h.resume?.first?.id ?? h.items?.first?.id ?? h.latest?.first?.items.first?.id
            }
            guard let target else { phase = .failed("empty"); return }
            let it: VideoDetailItem = try await api.get("/api/videos/item/\(target)")
            item = it; itemID = target; phase = .ready
            seasons = []; similar = []
            Task { await loadSeries(it) }
            Task { await loadSimilar(target) }
        } catch let nse as PageAPIError where nse.isNotSignedIn {
            phase = .signedOut
        } catch let pe as PageAPIError { let code = pe.apiCode;
            phase = .failed(code ?? "http")
        } catch { phase = .failed("network") }
    }

    private func loadSeries(_ it: VideoDetailItem) async {
        guard let sid = it.kind == "series" ? it.id : it.seriesId else { return }
        guard let s: VideoSeries = try? await NWEBNative.api.get("/api/videos/series/\(sid)") else { return }
        seasons = s.seasons
        seasonKey = s.seasons.first(where: { $0.episodes.contains { $0.id == it.id } })?.key ?? s.seasons.first?.key
    }

    private func loadSimilar(_ id: String) async {
        struct R: Decodable { let items: [VideoCard] }
        if let r: R = try? await NWEBNative.api.get("/api/videos/reco/similar/\(id)", query: ["limit": "12"]) { similar = r.items }
    }

    func toggleFav() async {
        guard let it = item else { return }
        struct B: Encodable { let fav: Bool }
        _ = try? await NWEBNative.api.send("PUT", "/api/videos/item/\(it.id)/fav", body: B(fav: !(it.fav ?? false)), as: EmptyReply.self)
        await refreshItem()
    }

    func togglePlayed() async {
        guard let it = item else { return }
        struct B: Encodable { let played: Bool }
        _ = try? await NWEBNative.api.send("PUT", "/api/videos/item/\(it.id)/played", body: B(played: !(it.played ?? false)), as: EmptyReply.self)
        await refreshItem()
    }

    func refreshItem() async {
        guard let id = itemID, let it: VideoDetailItem = try? await NWEBNative.api.get("/api/videos/item/\(id)") else { return }
        item = it
    }

    /// 原生播放器回报的状态 → 进度上报（和网页 playback.report 同一个接口）。
    func report(state: [String: Any]) async {
        guard let id = state["id"] as? String, id == itemID, let st = state["state"] as? String,
              ["playing", "paused", "ended", "closed"].contains(st), let pos = state["position"] as? Double else { return }
        struct B: Encodable { let positionSec: Double; let paused: Bool; let ended: Bool; let playMethod: String }
        let body = B(positionSec: pos, paused: st != "playing", ended: st == "ended", playMethod: "native")
        _ = try? await NWEBNative.api.send("POST", "/api/videos/item/\(id)/progress", body: body, as: EmptyReply.self)
        if st == "closed" || st == "ended" { await refreshItem() }
    }
}

enum VideoText {
    /// 页面用的字，随用户语言（en／zh／ja）。品牌名、服务名不在这里，从 PageBrand 取。
    static func t(_ k: String, _ lang: String) -> String {
        let table: [String: [String: String]] = [
            "play": ["en": "Play", "zh": "播放", "ja": "再生"],
            "resume": ["en": "Resume", "zh": "继续播放", "ja": "続きから"],
            "fav": ["en": "Favorite", "zh": "收藏", "ja": "お気に入り"],
            "played": ["en": "Mark as watched", "zh": "标为已看", "ja": "視聴済みにする"],
            "episodes": ["en": "Episodes", "zh": "选集", "ja": "エピソード"],
            "chapters": ["en": "Chapters", "zh": "章节", "ja": "チャプター"],
            "stills": ["en": "Stills", "zh": "剧照", "ja": "スチル"],
            "info": ["en": "Info", "zh": "影片信息", "ja": "情報"],
            "similar": ["en": "More like this", "zh": "更多类似", "ja": "似た作品"],
            "audio": ["en": "Audio", "zh": "音轨", "ja": "音声"],
            "subtitles": ["en": "Subtitles", "zh": "字幕", "ja": "字幕"],
            "video": ["en": "Video", "zh": "视频", "ja": "映像"],
            "season": ["en": "Season", "zh": "第%d季", "ja": "シーズン%d"],
            "signin": ["en": "Sign in on the web", "zh": "去网页登录", "ja": "ウェブでログイン"],
            "web": ["en": "Open web version", "zh": "回网页版", "ja": "ウェブ版へ"],
            "retry": ["en": "Retry", "zh": "重试", "ja": "再試行"],
            "loadfail": ["en": "Couldn’t load this video", "zh": "没能载入这部视频", "ja": "読み込めませんでした"],
            "close": ["en": "Close", "zh": "关闭", "ja": "閉じる"],
        ]
        return table[k]?[lang] ?? table[k]?["en"] ?? k
    }

    static func duration(_ s: Double?) -> String? {
        guard let s, s > 0 else { return nil }
        let m = Int(s) / 60
        return m >= 60 ? "\(m / 60):" + String(format: "%02d", m % 60) + ":" + String(format: "%02d", Int(s) % 60) : "\(m):" + String(format: "%02d", Int(s) % 60)
    }
    static func clock(_ s: Double) -> String { s < 1 ? "0:00" : (duration(s) ?? "0:00") }
}
