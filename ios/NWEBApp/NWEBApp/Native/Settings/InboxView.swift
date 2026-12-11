import DigitaqNativeKit
import SwiftUI

// 通知抽屉（结构树 §四）：抽屉壳＝sheet，行＝ZStack（头像／未读点／文字／时间），左滑删除＝系统 swipeActions，「…」菜单＝Menu。
// 点一条：先标已读；有动态就回网页打开那条（原生动态详情页还没接时走网页）；内容已看不到就只标已读。
struct InboxView: View {
    let lang: String
    @Environment(SettingsStore.self) private var store
    @Environment(PageBrand.self) private var brand
    @Environment(\.nativeShell) private var shell
    @Environment(\.dismiss) private var dismiss
    private var s: STText { STText(lang: lang) }

    var body: some View {
        NavigationStack {
            Group {
                if store.notes.isEmpty {
                    if store.noteLoading { ProgressView() }
                    else if store.noteFailed {
                        VStack(spacing: 12) { Text(s.t("loadFail")).foregroundStyle(.secondary); KitCapsule(s.t("retry")) { Task { await store.loadNotes() } } }
                    } else {
                        ContentUnavailableView(s.t("inbox.empty"), systemImage: "bell", description: Text(s.t("inbox.emptySub")))
                    }
                } else { list }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle(s.t("inbox")).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel(Text(s.t("close"))) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(s.t("readAll")) { Task { await store.readAll() } }.disabled(!store.notes.contains { !$0.read })
                }
            }
        }
        .task { await store.loadNotes() }
    }

    private var list: some View {
        List {
            ForEach(store.notes) { n in
                row(n)
                    .swipeActions(edge: .trailing) { Button(role: .destructive) { Task { await store.remove(n) } } label: { Label(s.t("delete"), systemImage: "trash") } }
            }
            if store.noteNext != nil {
                Button(s.t("more")) { Task { await store.loadNotes(more: true) } }
                    .onAppear { Task { await store.loadNotes(more: true) } }
            }
        }
        .listStyle(.plain)
        .refreshable { await store.loadNotes() }
    }

    private func row(_ n: STNotification) -> some View {
        Button { Task { await open(n) } } label: {
            HStack(alignment: .top, spacing: 10) {
                Circle().fill(n.read ? Color.clear : brand.themeColor).frame(width: 8, height: 8).padding(.top, 8)
                Image(systemName: n.type == "system" ? "bell.fill" : "person.crop.circle.fill").font(.title2).foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(headline(n)).font(.subheadline).foregroundStyle(.primary).multilineTextAlignment(.leading)
                    if n.type != "system" {
                        Text(n.available == false ? s.t("inbox.gone") : (n.snippet ?? "")).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                Text(Self.relative(n.createdAt, lang: lang)).font(.caption).foregroundStyle(.secondary)
                Menu {
                    Button(n.read ? s.t("markUnread") : s.t("markRead"), systemImage: n.read ? "envelope.badge" : "envelope.open") { Task { await store.setRead(n, !n.read) } }
                    Button(s.t("delete"), systemImage: "trash", role: .destructive) { Task { await store.remove(n) } }
                } label: { Image(systemName: "ellipsis").frame(width: 32, height: 32) }
            }
        }
        .buttonStyle(.plain)
    }

    private func headline(_ n: STNotification) -> String {
        if n.type == "system" { return n.system?.title ?? "" }
        let who = n.sender?.displayName ?? s.t("inbox.someone")
        switch n.type {
        case "mention": return who + " " + s.t("inbox.mentioned")
        case "coedit": return who + " " + s.t("inbox.coedit")
        default: return who + " " + s.t("inbox.commented")
        }
    }

    private func open(_ n: STNotification) async {
        await store.setRead(n, true)
        guard n.type != "system", n.available != false, let post = n.postId else { return }
        dismiss()
        shell.openWeb("/" + (brand.slugs["posts"] ?? "posts") + "/" + post)
    }

    static func relative(_ iso: String, lang: String) -> String {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return "" }
        let r = RelativeDateTimeFormatter(); r.locale = Locale(identifier: lang); r.unitsStyle = .short
        return r.localizedString(for: d, relativeTo: Date())
    }
}
