import DigitaqNativeKit
import Foundation
import Observation
import PhotosUI
import SwiftUI

// NWEB 动态详情与发动态（T-432）的数据层。接口同网页同一份：
// GET /api/posts/:id → {post}；GET/POST /api/posts/:id/comments；PUT /api/posts/:id/reactions {type,reacted}；
// DELETE /api/posts/:id/comments/:cid；POST /api/attachments（file）→ {attachment}；POST /api/posts（表单）→ {post}；
// GET /api/settings/family-sharing → {items:[{userId,displayName}]}（共编者候选）；GET /api/config → posts.reactions。

struct PDAuthor: Decodable, Equatable {
    let id: Int?
    let username: String?
    let displayName: String?
    let avatarUrl: String?
    var name: String { displayName ?? username ?? "#\(id ?? 0)" }
}

struct PDAttachment: Decodable, Identifiable, Equatable {
    let id: String
    let type: String
    let filename: String?
    let url: String?
    let width: Double?
    let height: Double?
    let thumbnailUrl: String?
    var isImage: Bool { type.hasPrefix("image/") && url != nil }
    var isVideo: Bool { type.hasPrefix("video/") }
    var ratio: CGFloat { (width ?? 0) > 0 && (height ?? 0) > 0 ? CGFloat(width! / height!) : 4.0 / 3.0 }
}

struct PDReaction: Decodable, Equatable { var type: String; var count: Int; var mine: Bool }

struct PDPost: Decodable, Identifiable, Equatable {
    struct Can: Decodable, Equatable { let comment: Bool?; let react: Bool?; let edit: Bool? }
    struct Count: Decodable, Equatable { let count: Int }
    let id: String
    let content: String
    let author: PDAuthor
    let visibility: String?
    let createdAt: String
    let displayTime: String?
    let tags: [String]?
    let attachments: [PDAttachment]
    var reactions: [PDReaction]
    var comments: Count?
    let participants: [PDAuthor]?
    let can: Can?
    var media: [PDAttachment] { attachments.filter { $0.isImage } }
}

struct PDComment: Decodable, Identifiable, Equatable {
    struct Can: Decodable, Equatable { let edit: Bool?; let delete: Bool? }
    let id: String
    let content: String
    let author: PDAuthor
    let createdAt: String
    let can: Can?
}

private struct PDPostBox: Decodable { let post: PDPost }
private struct PDCommentBox: Decodable { let comment: PDComment }
private struct PDCommentPage: Decodable { let items: [PDComment]; let nextCursor: String? }
private struct PDReactionBody: Encodable { let type: String; let reacted: Bool }
private struct PDReactionResult: Decodable { let reactions: [PDReaction] }
private struct PDConfig: Decodable { struct P: Decodable { let reactions: [String]?; let disallowPublicVisibility: Bool?; let contentLengthLimit: Int? }; let posts: P? }

enum PDDate {
    static func parse(_ s: String) -> Date? {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }
    static func relative(_ s: String, lang: String) -> String {
        guard let d = parse(s) else { return "" }
        let f = RelativeDateTimeFormatter(); f.locale = Locale(identifier: lang); f.unitsStyle = .short
        return f.localizedString(for: d, relativeTo: Date())
    }
    static func absolute(_ s: String, lang: String) -> String {
        guard let d = parse(s) else { return "" }
        let f = DateFormatter(); f.locale = Locale(identifier: lang); f.dateStyle = .medium; f.timeStyle = .short
        return f.string(from: d)
    }
}

/// 用词（中／英／日）：只放界面上的通用词；服务名（动态）取实例设置 PageBrand.serviceName(.posts)。
struct PDText {
    let lang: String
    private func t(_ zh: String, _ en: String, _ ja: String) -> String { lang == "zh" ? zh : (lang == "ja" ? ja : en) }
    var comments: String { t("评论", "Comments", "コメント") }
    var noComments: String { t("还没有评论", "No comments yet", "コメントはまだありません") }
    var commentHint: String { t("写评论…", "Add a comment…", "コメントを書く…") }
    var send: String { t("发送", "Send", "送信") }
    var delete: String { t("删除", "Delete", "削除") }
    var retry: String { t("重试", "Retry", "再試行") }
    var failed: String { t("没有成功，请重试", "Something went wrong", "うまくいきませんでした") }
    var notFound: String { t("找不到这条，或者你看不到它", "Not found, or you can't see it", "見つからないか、表示できません") }
    var signIn: String { t("请先在网页里登录", "Please sign in on the web first", "先にウェブでサインインしてください") }
    var openWeb: String { t("去网页登录", "Open web to sign in", "ウェブでサインイン") }
    var newPost: String { t("发布", "New", "新規") }
    var compose: String { t("写新的", "Compose", "投稿を書く") }
    var cancel: String { t("取消", "Cancel", "キャンセル") }
    var publish: String { t("发布", "Post", "投稿") }
    var placeholder: String { t("写点什么…", "What's on your mind?", "いまどうしてる？") }
    var addMedia: String { t("照片和视频", "Photos & videos", "写真とビデオ") }
    var visibility: String { t("可见范围", "Visibility", "公開範囲") }
    var vPrivate: String { t("仅自己", "Only me", "自分のみ") }
    var vWorkspace: String { t("家人", "Everyone here", "メンバー全員") }
    var vPublic: String { t("公开", "Public", "公開") }
    var coeditors: String { t("共同编辑者", "Co-editors", "共同編集者") }
    var coeditorsNone: String { t("没有可选的人", "No one to choose", "選べる人がいません") }
    var coeditorsNote: String { t("共同编辑者可以修改正文和照片顺序。", "Co-editors can edit the text and photo order.", "共同編集者は本文と写真の順序を編集できます。") }
    var done: String { t("完成", "Done", "完了") }
    var uploading: String { t("上传中…", "Uploading…", "アップロード中…") }
    var emptyPost: String { t("写点什么或者选一个文件再发", "Write something or pick a file", "何か書くかファイルを選んでください") }
    func commentsTitle(_ n: Int) -> String { n > 0 ? "\(comments) · \(n)" : comments }
    func visibilityName(_ v: String) -> String { v == "private" ? vPrivate : (v == "public" ? vPublic : vWorkspace) }
}

@MainActor @Observable
final class PostDetailStore {
    enum Phase: Equatable { case loading, ready, notSignedIn, notFound, failed }
    private(set) var phase: Phase = .loading
    private(set) var post: PDPost?
    private(set) var comments: [PDComment] = []
    private(set) var emojis: [String] = ["👍", "❤️", "🎉", "😄"]
    var sending = false
    var message: String?

    func load(_ id: String) async {
        if post == nil { phase = .loading }
        do {
            let box: PDPostBox = try await NWEBNative.api.get("/api/posts/" + id)
            post = box.post
            phase = .ready
            async let c: Void = loadComments(id)
            async let e: Void = loadEmojis()
            _ = await (c, e)
        } catch let nse as PageAPIError where nse.isNotSignedIn { phase = .notSignedIn }
        catch let pe as PageAPIError where pe.status == 404 { phase = .notFound }
        catch { if post == nil { phase = .failed } }
    }

    private func loadComments(_ id: String) async {
        var all: [PDComment] = []; var cursor: String?
        for _ in 0..<10 {
            var q = ["limit": "50"]; if let cursor { q["cursor"] = cursor }
            guard let page: PDCommentPage = try? await NWEBNative.api.get("/api/posts/\(id)/comments", query: q) else { break }
            all += page.items
            guard let n = page.nextCursor else { break }
            cursor = n
        }
        comments = all
    }

    private func loadEmojis() async {
        if let c: PDConfig = try? await NWEBNative.api.get("/api/config"), let r = c.posts?.reactions, !r.isEmpty { emojis = r }
    }

    func toggle(_ emoji: String) async {
        guard let p = post else { return }
        let mine = p.reactions.first { $0.type == emoji }?.mine ?? false
        do {
            let r: PDReactionResult = try await NWEBNative.api.send("PUT", "/api/posts/\(p.id)/reactions", body: PDReactionBody(type: emoji, reacted: !mine))
            post?.reactions = r.reactions
        } catch { message = "failed" }
    }

    func sendComment(_ text: String) async -> Bool {
        guard let p = post else { return false }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        sending = true; defer { sending = false }
        do {
            let box: PDCommentBox = try await NWEBNative.api.form("/api/posts/\(p.id)/comments", fields: ["content": t])
            comments.append(box.comment)
            post?.comments = PDPost.Count(count: comments.count)
            return true
        } catch { message = "failed"; return false }
    }

    func deleteComment(_ c: PDComment) async {
        guard let p = post else { return }
        do {
            try await NWEBNative.api.send("DELETE", "/api/posts/\(p.id)/comments/\(c.id)", as: EmptyReply.self)
            comments.removeAll { $0.id == c.id }
            post?.comments = PDPost.Count(count: comments.count)
        } catch { message = "failed" }
    }
}

// MARK: 发动态

struct PDPicked: Identifiable, Equatable {
    enum State: Equatable { case uploading, ok(String), failed }
    let id = UUID()
    var thumb: UIImage?
    var isVideo: Bool
    var state: State
    static func == (a: PDPicked, b: PDPicked) -> Bool { a.id == b.id && a.state == b.state }
}

struct PDMember: Decodable, Identifiable, Equatable { let userId: Int; let displayName: String?; var id: Int { userId } }
private struct PDMembers: Decodable { let items: [PDMember] }
private struct PDAttachmentBox: Decodable { struct A: Decodable { let id: String }; let attachment: A }

@MainActor @Observable
final class PostComposerStore {
    var text = ""
    var visibility = "workspace"
    var picked: [PDPicked] = []
    var members: [PDMember] = []
    var chosen: Set<Int> = []
    var publishing = false
    var failure: String?
    var disallowPublic = false

    var uploading: Bool { picked.contains { $0.state == .uploading } }
    var attachmentIDs: [String] { picked.compactMap { if case .ok(let id) = $0.state { return id } else { return nil } } }
    var canPublish: Bool { !publishing && !uploading && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachmentIDs.isEmpty) }

    func loadOptions(me: Int?) async {
        if let items: PDMembers = try? await NWEBNative.api.get("/api/settings/family-sharing") { members = items.items.filter { $0.userId != me } }
        struct C: Decodable { struct P: Decodable { let disallowPublicVisibility: Bool? }; let posts: P? }
        if let c: C = try? await NWEBNative.api.get("/api/config") { disallowPublic = c.posts?.disallowPublicVisibility ?? false }
    }

    func add(_ items: [PhotosPickerItem]) async {
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let type = item.supportedContentTypes.first
            let isVideo = type?.conforms(to: .movie) ?? false
            let ext = type?.preferredFilenameExtension ?? (isVideo ? "mov" : "jpg")
            let mime = type?.preferredMIMEType ?? (isVideo ? "video/quicktime" : "image/jpeg")
            var p = PDPicked(thumb: isVideo ? nil : UIImage(data: data), isVideo: isVideo, state: .uploading)
            picked.append(p)
            let pid = p.id
            do {
                let box: PDAttachmentBox = try await NWEBNative.api.form("/api/attachments", files: [.init(field: "file", filename: "media.\(ext)", mime: mime, data: data)])
                p.state = .ok(box.attachment.id)
            } catch { p.state = .failed }
            if let i = picked.firstIndex(where: { $0.id == pid }) { picked[i].state = p.state }
        }
    }

    func remove(_ p: PDPicked) { picked.removeAll { $0.id == p.id } }

    /// 成功回新动态 id。
    func publish() async -> String? {
        publishing = true; defer { publishing = false }
        var f: [String: String] = ["content": text, "visibility": visibility]
        let ids = attachmentIDs
        if !ids.isEmpty, let d = try? JSONEncoder().encode(ids) { f["attachmentIds"] = String(decoding: d, as: UTF8.self) }
        if !chosen.isEmpty, let d = try? JSONEncoder().encode(chosen.sorted()) { f["participants"] = String(decoding: d, as: UTF8.self) }
        do {
            let box: PDPostBox = try await NWEBNative.api.form("/api/posts", fields: f)
            return box.post.id
        } catch let pe as PageAPIError { let code = pe.apiCode; failure = code ?? "failed"; return nil }
        catch { failure = "failed"; return nil }
    }
}
