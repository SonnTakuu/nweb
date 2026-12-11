import DigitaqNativeKit
import SwiftUI

// NWEB 动态详情（T-432）。节点编号同 handover/sdk-round-1206/NWEB-动态详情与发动态/结构树.md：
// D1 页面框（窄档 NavigationStack 整页；中宽档且有图 NavigationSplitView 两栏：左媒体、右阅读）｜D1.1 大图轮播 TabView(.page)
// D1.2 正文、回应条、评论｜D2 .safeAreaInset(.bottom) 评论输入条｜D3 .sheet 发动态（PostComposerView）。
// 用词取实例设置（PageBrand.serviceName(.posts)），主题色取 PageBrand.themeColor。
// 地址里没有动态 id（从调试菜单打开）→ 直接是发动态页。
struct PostDetailView: View {
    @Environment(\.nativePath) private var path
    @Environment(\.pageTier) private var tier
    @Environment(\.nativeShell) private var shell
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var store = PostDetailStore()
    @State private var draft = ""
    @State private var composing = false
    @State private var reloadID: String?
    @FocusState private var typing: Bool

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: PDText { PDText(lang: lang) }
    private var postID: String? {
        if let reloadID { return reloadID }
        let segs = (path ?? "").split(separator: "/").map(String.init)
        guard let i = segs.firstIndex(of: "~p"), i + 1 < segs.count else { return nil }
        return segs[i + 1].removingPercentEncoding
    }

    var body: some View {
        if let id = postID {
            detail(id)
        } else {
            PostComposerView { _ in shell.close() } onClose: { shell.close() }
        }
    }

    @ViewBuilder private func detail(_ id: String) -> some View {
        let media = store.post?.media ?? []
        Group {
            if (tier.width != .narrow), !media.isEmpty {
                NativePageFrame(brand.serviceName(.posts, lang: lang), sidebar: {
                    PostMediaPane(media: media, fill: true)
                }, content: { reading(id, inlineMedia: []) })
            } else {
                NativePageFrame(brand.serviceName(.posts, lang: lang)) { reading(id, inlineMedia: media) }
            }
        }
        .task(id: id) { await store.load(id) }
        .sheet(isPresented: $composing) {
            PostComposerView { newID in composing = false; if let newID { reloadID = newID } } onClose: { composing = false }
        }
        .alert(s.failed, isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }

    @ViewBuilder private func reading(_ id: String, inlineMedia: [PDAttachment]) -> some View {
        Group {
            switch store.phase {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .notSignedIn:
                VStack(spacing: 12) {
                    Text(s.signIn).foregroundStyle(.secondary)
                    KitCapsule(s.openWeb, icon: "globe", tint: brand.themeColor) { shell.openWeb("/") }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            case .notFound: Text(s.notFound).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed:
                VStack(spacing: 12) {
                    Text(s.failed).foregroundStyle(.secondary)
                    KitCapsule(s.retry, icon: "arrow.clockwise") { Task { await store.load(id) } }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            case .ready:
                if let p = store.post { scroll(p, inlineMedia: inlineMedia) }
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { composing = true } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel(Text(s.compose))
            }
        }
        .safeAreaInset(edge: .bottom) { if store.phase == .ready, store.post?.can?.comment != false { commentBar } }   // D2
    }

    // D1.2
    private func scroll(_ p: PDPost, inlineMedia: [PDAttachment]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if !inlineMedia.isEmpty { PostMediaPane(media: inlineMedia, fill: false) }
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        PDAvatar(author: p.author, size: 40)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.author.name).font(.subheadline.weight(.semibold))
                            Text(PDDate.absolute(p.displayTime ?? p.createdAt, lang: lang)).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        if let v = p.visibility, v != "workspace" { Label(s.visibilityName(v), systemImage: v == "private" ? "lock" : "globe").font(.caption).foregroundStyle(.secondary) }
                    }
                    if !p.content.isEmpty { Text(PDMarkdown.text(p.content)).font(.body).textSelection(.enabled) }
                    if let tags = p.tags, !tags.isEmpty {
                        Text(tags.map { "#" + $0 }.joined(separator: "  ")).font(.subheadline).foregroundStyle(brand.themeColor)
                    }
                    if let parts = p.participants, !parts.isEmpty {
                        Label(parts.map(\.name).joined(separator: ", "), systemImage: "person.2").font(.caption).foregroundStyle(.secondary)
                    }
                    reactionBar(p)
                    Divider()
                    commentsSection
                }.padding(.horizontal, 16)
            }
            .padding(.bottom, 16)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func reactionBar(_ p: PDPost) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(store.emojis, id: \.self) { e in
                    let r = p.reactions.first { $0.type == e }
                    let mine = r?.mine ?? false
                    Button { Task { await store.toggle(e) } } label: {
                        HStack(spacing: 4) { Text(e); if let c = r?.count, c > 0 { Text("\(c)").font(.footnote.monospacedDigit()) } }
                            .padding(.horizontal, 12).frame(minHeight: 36)
                            .background(Capsule().fill(mine ? AnyShapeStyle(brand.themeColor.opacity(0.22)) : AnyShapeStyle(.quaternary)))
                            .overlay(Capsule().strokeBorder(mine ? brand.themeColor : .clear, lineWidth: 1))
                    }
                    .buttonStyle(.plain).disabled(p.can?.react == false)
                    .accessibilityAddTraits(mine ? .isSelected : [])
                }
            }
        }
    }

    private var commentsSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(s.commentsTitle(store.comments.count)).font(.headline)
            if store.comments.isEmpty { Text(s.noComments).font(.subheadline).foregroundStyle(.secondary) }
            ForEach(store.comments) { c in
                HStack(alignment: .top, spacing: 10) {
                    PDAvatar(author: c.author, size: 32)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(c.author.name).font(.footnote.weight(.semibold))
                            Text(PDDate.relative(c.createdAt, lang: lang)).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(c.content).font(.subheadline).textSelection(.enabled)
                    }
                    Spacer(minLength: 0)
                }
                .contextMenu { if c.can?.delete == true { Button(s.delete, role: .destructive) { Task { await store.deleteComment(c) } } } }
            }
        }
    }

    // D2
    private var commentBar: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(s.commentHint, text: $draft, axis: .vertical)
                .lineLimit(1...5).focused($typing)
                .padding(.horizontal, 16).padding(.vertical, 9).frame(minHeight: 44)
                .background(Capsule().fill(.quaternary))
            KitRoundButton("arrow.up", label: s.send, tint: brand.themeColor) {
                let t = draft
                Task { if await store.sendComment(t) { draft = "" } }
            }
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.sending)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .background(.bar)
    }
}

/// D1.1：大图轮播（窄档在正文上方，宽档占左栏；多张时下面一排缩略图＋计数）。
struct PostMediaPane: View {
    let media: [PDAttachment]
    let fill: Bool
    @State private var index = 0

    var body: some View {
        VStack(spacing: 8) {
            TabView(selection: $index) {
                ForEach(Array(media.enumerated()), id: \.element.id) { i, a in
                    PDFitImage(path: a.url ?? "").tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: fill ? nil : height)
            .frame(maxHeight: fill ? .infinity : nil)
            .overlay(alignment: .topTrailing) {
                if media.count > 1 {
                    Text("\(index + 1) / \(media.count)").font(.caption.monospacedDigit())
                        .padding(.horizontal, 10).padding(.vertical, 4).background(.ultraThinMaterial, in: Capsule()).padding(10)
                }
            }
            if media.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(media.enumerated()), id: \.element.id) { i, a in
                            Button { withAnimation { index = i } } label: {
                                PageImage(api: NWEBNative.api, path: a.thumbnailUrl ?? a.url ?? "").frame(width: 52, height: 52)
                                    .clipShape(RoundedRectangle(cornerRadius: 10))
                                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.accentColor, lineWidth: i == index ? 2 : 0))
                            }.buttonStyle(.plain)
                        }
                    }.padding(.horizontal, 12)
                }.frame(height: 56)
            }
        }
        .background(Color.black.opacity(fill ? 0.04 : 0))
    }

    private var height: CGFloat {
        let r = min(max(media[min(index, media.count - 1)].ratio, 0.75), 1.6)
        return min(UIScreen.main.bounds.width / r, 520)
    }
}

struct PDFitImage: View {
    let path: String
    @State private var image: UIImage?
    var body: some View {
        ZStack {
            if let image { Image(uiImage: image).resizable().scaledToFit() } else { ProgressView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: path) { image = await PageImageCache.shared.load(api: NWEBNative.api, path: path) }
    }
}

struct PDAvatar: View {
    let author: PDAuthor
    let size: CGFloat
    @Environment(PageBrand.self) private var brand
    var body: some View {
        ZStack {
            Circle().fill(brand.themeColor.opacity(0.18))
            if let u = author.avatarUrl, u.hasPrefix("/api/") { PageImage(api: NWEBNative.api, path: u).clipShape(Circle()) }
            else { Text(String(author.name.prefix(1)).uppercased()).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(brand.themeColor) }
        }
        .frame(width: size, height: size)
    }
}

enum PDMarkdown {
    /// 正文按 Markdown 显示（换行保留）；解析不了就原文。
    static func text(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
    }
}
