import Foundation

/// 动态列表的数据形状（GET /api/posts?tab=…，见 backend/src/routes/posts.mjs presentMany）。只解页面用到的字段。
struct FeedAuthor: Decodable, Hashable {
    let id: Int?
    let username: String?
    let displayName: String?
    let avatarUrl: String?
    var name: String { displayName ?? username ?? "?" }
}

struct FeedAttachment: Decodable, Hashable, Identifiable {
    let id: String
    let type: String?
    let url: String?
    let thumbnailUrl: String?
    let filename: String?
    let width: Double?
    let height: Double?
    var isImage: Bool { (type ?? "").hasPrefix("image/") }
    var isVideo: Bool { (type ?? "").hasPrefix("video/") }
    var aspect: CGFloat? { if let w = width, let h = height, w > 0, h > 0 { return CGFloat(w / h) } else { return nil } }
}

struct FeedReaction: Decodable, Hashable {
    let type: String
    var count: Int
    var mine: Bool?
}

struct FeedComments: Decodable, Hashable {
    let count: Int?
    let more: Bool?
    var label: String { (more ?? false) || (count ?? 0) > 99 ? "99+" : ((count ?? 0) > 0 ? "\(count ?? 0)" : "") }
}

struct FeedCan: Decodable, Hashable {
    let comment: Bool?
    let react: Bool?
}

struct FeedPost: Decodable, Identifiable, Hashable {
    let id: String
    let content: String
    let author: FeedAuthor
    let createdAt: String?
    let displayTime: String?
    let updatedAt: String?
    let pinned: Bool?
    let archived: Bool?
    var fav: Bool
    var reactions: [FeedReaction]
    let comments: FeedComments?
    let attachments: [FeedAttachment]
    let can: FeedCan?

    var date: Date? { (displayTime ?? createdAt).flatMap(Self.iso) }
    var edited: Bool {
        guard let c = createdAt.flatMap(Self.iso), let u = updatedAt.flatMap(Self.iso) else { return false }
        return u.timeIntervalSince(c) >= 1
    }
    var media: [FeedAttachment] { attachments.filter { ($0.isImage || $0.isVideo) && ($0.thumbnailUrl ?? $0.url) != nil } }

    /// 估计这张卡有多高（瀑布流放列用；只比大小，不是真实像素）。
    var weight: CGFloat {
        let text = CGFloat(min(content.count, 400)) / 40 * 22
        let m = media
        let pics: CGFloat = m.isEmpty ? 0 : (m.count == 1 ? 220 : (m.count <= 4 ? 190 : 260))
        return 110 + text + pics
    }

    static func iso(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}

struct FeedPage: Decodable {
    let items: [FeedPost]
    let nextCursor: String?
}

/// 瀑布流放列：每张卡放进当前估计最矮的一列；按顺序追加时已放的卡不动（列数不变时）。
enum FeedColumns {
    static func count(width: CGFloat, minColumn: CGFloat = 300, gap: CGFloat = 14, maxColumns: Int = 4) -> Int {
        max(1, min(maxColumns, Int((width + gap) / (minColumn + gap))))
    }

    static func split(_ posts: [FeedPost], columns n: Int) -> [[FeedPost]] {
        guard n > 1 else { return [posts] }
        var cols = Array(repeating: [FeedPost](), count: n)
        var h = Array(repeating: CGFloat(0), count: n)
        for p in posts {
            let i = h.indices.min { h[$0] < h[$1] } ?? 0
            cols[i].append(p); h[i] += p.weight
        }
        return cols
    }
}
