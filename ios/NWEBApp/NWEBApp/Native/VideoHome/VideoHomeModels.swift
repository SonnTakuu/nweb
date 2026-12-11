import Foundation

// 视频首页与片库的数据（T-432 / 结构树 H）：字段照后端 GET /api/videos/home、/api/videos/library/:id、/api/videos/reco。
struct VideoItem: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String                 // movie / series / episode / video / folder
    let title: String
    let year: Int?
    let poster: String?
    let thumb: String?
    let durationSec: Double?
    let progress: Double?
    let played: Bool?
    let unplayedCount: Int?
    let seriesName: String?
    let season: Int?
    let episode: Int?
    let libraryId: String?
    let takenAt: String?

    var isLandscape: Bool { kind == "video" || kind == "episode" }
    var displayTitle: String { kind == "episode" ? (seriesName ?? title) : title }
}

struct VideoLibrary: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let type: String?                // movies / tvshows / mixed / homevideos
    var isHomeVideos: Bool { type == "homevideos" }
}

struct VideoLatestRow: Decodable, Identifiable {
    let libraryId: String
    let libraryName: String
    let type: String?
    let items: [VideoItem]
    var id: String { libraryId }
}

struct VideoHomeResponse: Decodable {
    let layout: String               // rows / single
    let resume: [VideoItem]
    let latest: [VideoLatestRow]?
    let library: VideoLibrary?
}

struct VideoLibraryPage: Decodable {
    let library: VideoLibrary?
    let items: [VideoItem]
    let total: Int?
    let nextCursor: String?
}

struct VideoRecoRow: Decodable, Identifiable {
    let key: String
    let title: String?
    let items: [VideoItem]
    var id: String { key }
}
struct VideoRecoHome: Decodable { let rows: [VideoRecoRow]? }
struct VideoRecoSora: Decodable { let items: [VideoItem]? }
