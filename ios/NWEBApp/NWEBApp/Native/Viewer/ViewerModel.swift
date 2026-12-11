import DigitaqNativeKit
import Foundation
import Observation
import UIKit

// 看图与照片编辑（T-432）的数据层。接口与网页同一份：GET /api/photos（时间线）、GET /api/photos/:id（详情）、
// PUT /api/photos/:id/fav、GET /api/photo-edit/photos/:id（编辑上下文）。用词、服务名不在这里写。

/// 时间线里的一项（`/api/photos` 的 items；视频有 duration）。
struct PhotoItem: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String            // photo | video
    let w: Double?
    let h: Double?
    let ratio: Double?
    let takenAt: String?
    let thumb: String
    var read: Bool?
    var fav: Bool?
    let duration: Double?

    var isVideo: Bool { kind == "video" }
    var aspect: Double { ratio ?? ((w ?? 0) > 0 && (h ?? 0) > 0 ? w! / h! : 4.0 / 3.0) }
    var preview: String { thumb.replacingOccurrences(of: "size=thumb", with: "size=preview") }
}

struct PhotoPage: Decodable { let items: [PhotoItem]; let nextCursor: String? }

/// 详情（`/api/photos/:id`）：信息面板用。
struct PhotoDetail: Decodable, Equatable {
    struct Camera: Decodable, Equatable {
        let make: String?; let model: String?; let lens: String?
        let exposure: String?; let focalLength: Double?; let aperture: Double?; let iso: Double?
        let lat: Double?; let lon: Double?
    }
    struct Video: Decodable, Equatable {
        struct Playback: Decodable, Equatable { let direct: String?; let hls: String?; let auto: String?; let directPlayable: Bool? }
        let durationSec: Double?; let w: Double?; let h: Double?
        let videoCodec: String?; let audioCodec: String?; let container: String?; let bitrate: Double?
        let playback: Playback?
    }
    let id: String
    let kind: String
    let name: String?
    let fileName: String?
    let path: String?
    let w: Double?
    let h: Double?
    let takenAt: String?
    let createdAt: String?
    let camera: Camera?
    let fav: Bool?
    let preview: String?
    let original: String?
    let video: Video?
}

/// 时间 `takenAt`（ISO8601，带或不带小数秒）。
enum PhotoTime {
    static func date(_ s: String?) -> Date? {
        guard let s else { return nil }
        let a = ISO8601DateFormatter(); a.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let b = ISO8601DateFormatter(); b.formatOptions = [.withInternetDateTime]
        return a.date(from: s) ?? b.date(from: s)
    }
    static func text(_ s: String?, style: Date.FormatStyle = .dateTime.year().month().day().hour().minute()) -> String? {
        date(s).map { $0.formatted(style) }
    }
}

@MainActor @Observable
final class ViewerStore {
    enum Phase: Equatable { case loading, ready, empty, signedOut, failed(String) }

    private(set) var items: [PhotoItem] = []
    private(set) var phase: Phase = .loading
    private(set) var details: [String: PhotoDetail] = [:]
    var index = 0
    private var cursor: String?
    private var loadingMore = false
    private var started = false

    var current: PhotoItem? { items.indices.contains(index) ? items[index] : nil }

    /// 进来：有 id（网页叠层地址认领）就定位到它，没有就从最新一张开始。
    /// 范围＝整条时间线（最新在前）；时间线前几页里找不到这张时，只开这一张。
    func start(openID: String?) async {
        guard !started else { return }
        started = true
        let api = NWEBNative.api
        do {
            var all: [PhotoItem] = []
            var next: String?
            var found = openID == nil
            for _ in 0..<6 {
                let page: PhotoPage = try await api.get("/api/photos", query: ["limit": "100", "order": "desc"].merging(next.map { ["cursor": $0] } ?? [:]) { a, _ in a })
                all += page.items
                next = page.nextCursor
                if let openID, page.items.contains(where: { $0.id == openID }) { found = true }
                if found || next == nil { break }
            }
            if let openID, !found {
                let d: PhotoDetail = try await api.get("/api/photos/\(openID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? openID)")
                details[d.id] = d
                items = [PhotoItem(id: d.id, kind: d.kind, w: d.w, h: d.h, ratio: nil, takenAt: d.takenAt,
                                   thumb: "/api/photos/\(d.id)/image?size=thumb", read: nil, fav: d.fav, duration: d.video?.durationSec)]
                cursor = nil
                index = 0
            } else {
                items = all
                cursor = next
                index = openID.flatMap { id in all.firstIndex { $0.id == id } } ?? 0
            }
            phase = items.isEmpty ? .empty : .ready
        } catch let nse as PageAPIError where nse.isNotSignedIn {
            phase = .signedOut
        } catch {
            phase = .failed(String(describing: error))
        }
    }

    /// 翻到靠近末尾时接着取下一页。
    func loadMoreIfNeeded() async {
        guard let cursor, !loadingMore, index >= items.count - 8 else { return }
        loadingMore = true
        defer { loadingMore = false }
        if let page: PhotoPage = try? await NWEBNative.api.get("/api/photos", query: ["limit": "100", "order": "desc", "cursor": cursor]) {
            let known = Set(items.map(\.id))
            items += page.items.filter { !known.contains($0.id) }
            self.cursor = page.nextCursor
        }
    }

    func loadDetail(_ id: String) async {
        guard details[id] == nil else { return }
        let path = "/api/photos/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)"
        if let d: PhotoDetail = try? await NWEBNative.api.get(path) { details[id] = d }
    }

    func toggleFav(_ id: String) async {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        let want = !(items[i].fav ?? false)
        items[i].fav = want                                  // 先改界面，失败再退回
        struct Body: Encodable { let fav: Bool }
        struct Reply: Decodable { let fav: Bool }
        do {
            let r: Reply = try await NWEBNative.api.send("PUT", "/api/photos/\(id)/fav", body: Body(fav: want))
            if let j = items.firstIndex(where: { $0.id == id }) { items[j].fav = r.fav }
        } catch {
            if let j = items.firstIndex(where: { $0.id == id }) { items[j].fav = !want }
        }
    }

    /// 编辑保存后：缩略图、预览换成带新版本号的地址，缓存里旧图丢掉。
    func refreshAfterEdit(_ id: String, revision: Int) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        let it = items[i]
        let t = "/api/photos/\(id)/image?size=thumb&v=edit-r\(revision)"
        items[i] = PhotoItem(id: it.id, kind: it.kind, w: it.w, h: it.h, ratio: it.ratio, takenAt: it.takenAt, thumb: t, read: it.read, fav: it.fav, duration: it.duration)
        details[id] = nil
        ViewerImageCache.shared.removeAll()
    }
}

/// 带登录态取图并缓存（缩略图、预览、原图）。解码时按需要缩小，不把几千万像素原图整张放进内存。
@MainActor
final class ViewerImageCache {
    static let shared = ViewerImageCache()
    private let cache = NSCache<NSString, UIImage>()
    private var inflight: [String: Task<UIImage?, Never>] = [:]

    func removeAll() { cache.removeAllObjects() }

    func image(_ relative: String, maxPixel: CGFloat = 2600) async -> UIImage? {
        if let hit = cache.object(forKey: relative as NSString) { return hit }
        if let t = inflight[relative] { return await t.value }
        let t = Task { [weak self] () -> UIImage? in
            guard let data = try? await NWEBNative.api.bytes(relative) else { return nil }
            let img = Self.downsample(data, maxPixel: maxPixel)
            if let img { self?.cache.setObject(img, forKey: relative as NSString) }
            return img
        }
        inflight[relative] = t
        let r = await t.value
        inflight[relative] = nil
        return r
    }

    nonisolated static func downsample(_ data: Data, maxPixel: CGFloat) -> UIImage? {
        let opts: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let src = CGImageSourceCreateWithData(data as CFData, opts as CFDictionary) else { return nil }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}
