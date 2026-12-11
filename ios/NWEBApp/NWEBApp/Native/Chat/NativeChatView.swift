import DigitaqNativeKit
import DigitaqChatKit
import SwiftUI
import UIKit

// NWEB「聊天」原生页（T-432，结构树 C1–C5）：
//   C1 NavigationSplitView{ 会话列表 } detail:{ 线程 }（中宽档以上）／窄档 NavigationStack 列表→线程
//   C2 List（会话行，分页）  C3 ChatScroll（ScrollView 锚底）  C4 Composer（safeAreaInset 底部输入条）  C5 contextMenu（ChatKit 内）
// 用词（服务名、助手名）和主题色都取实例设置，不写死品牌。

struct NativeChatView: View {
    @Environment(\.pageTier) private var tier
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @Environment(\.nativeShell) private var shell
    @Environment(\.scenePhase) private var scenePhase
    @State private var list = NativeChatListModel()
    @State private var threads = NativeChatThreads()
    @State private var selected: String?          // 宽档：当前线程；窄档：导航路径的栈顶
    @State private var path: [String] = []

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var title: String { brand.serviceName(.chat) }

    var body: some View {
        Group {
            switch session.state {
            case .unknown: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .signedOut: signedOut
            default: content
            }
        }
        .task { await list.refresh() }
        .onChange(of: scenePhase) { _, p in if p == .active { Task { await list.refresh() } } }
        .onChange(of: session.state) { _, _ in Task { await list.refresh() } }
        .onAppear { threads.events.start() }
        .onDisappear { threads.events.stop() }
        .environment(\.chatEffects, threads.effects)
    }

    @ViewBuilder private var content: some View {
        if (tier.width != .narrow) {
            NativePageFrame(title, sidebar: { sidebar }) {
                detail
            }
        } else {
            NavigationStack(path: $path) {
                convList(selection: nil)
                    .navigationTitle(title)
                    .toolbar { closeItem }
                    .navigationDestination(for: String.self) { id in thread(id) }
            }
        }
    }

    // MARK: 宽档

    private var sidebar: some View { convList(selection: $selected) }

    @ViewBuilder private var detail: some View {
        if let id = selected { thread(id).id(id) }
        else { ContentUnavailableView(placeholderText, systemImage: "message") }
    }

    // MARK: 会话列表（C2）

    private func convList(selection: Binding<String?>?) -> some View {
        List(selection: selection) {
            if list.phase == .failed {
                Section { Label(text(.offline), systemImage: "wifi.slash").foregroundStyle(.secondary) }
            }
            ForEach(sections, id: \.key) { sec in
                if !sec.rows.isEmpty {
                    Section(sec.title) {
                        ForEach(sec.rows) { row in
                            rowView(row, in: sec.key, last: row.id == sec.rows.last?.id, wide: selection != nil)
                        }
                    }
                }
            }
            if list.phase == .loading { HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear) }
        }
        .listStyle(.insetGrouped)
        .overlay { if list.phase == .ready && list.agents.isEmpty && list.people.isEmpty { ContentUnavailableView(text(.empty), systemImage: "message") } }
        .refreshable { await list.refresh() }
    }

    private struct Sec { let key: String; let title: String; let rows: [NativeChatConv] }
    private var sections: [Sec] {
        [Sec(key: "agents", title: text(.agents), rows: list.agents), Sec(key: "people", title: text(.people), rows: list.people)]
    }

    @ViewBuilder private func rowView(_ row: NativeChatConv, in section: String, last: Bool, wide: Bool) -> some View {
        let label = ConvRow(row: row, name: name(of: row), lang: lang)
            .onAppear { if last && list.hasMore(section) { Task { await list.more(section) } } }
        if wide {
            label.tag(row.id).contentShape(Rectangle())
                .onTapGesture { Task { if let id = await list.open(row) { selected = id } } }
        } else {
            Button {
                Task { if let id = await list.open(row) { path.append(id) } }
            } label: { label }
            .buttonStyle(.plain)
        }
    }

    // MARK: 线程（C3 C4）

    private func thread(_ id: String) -> some View {
        let row = (list.agents + list.people).first { $0.convID == id }
        return NativeChatThread(conv: id, name: row.map(name(of:)) ?? title, canSend: row?.can?.send ?? true, threads: threads, lang: lang) {
            Task { await list.refresh() }
        }
    }

    // MARK: 未登录

    private var signedOut: some View {
        NativePageFrame(title) {
            ContentUnavailableView {
                Label(text(.signedOut), systemImage: "person.crop.circle.badge.exclamationmark")
            } actions: {
                Button(text(.signIn)) { shell.close() }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
            }
        }
    }

    @ToolbarContentBuilder private var closeItem: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button { shell.close() } label: { Image(systemName: "xmark") }.accessibilityLabel(Text(text(.close)))
        }
    }

    private var placeholderText: String { text(.pick) }

    // MARK: 叫法（服务名、助手名取实例设置；其余是通用词，按用户语言）

    private func name(of row: NativeChatConv) -> String {
        switch row.type {
        case "notify": return text(.notify)
        case "assistant": return row.title.flatMap { $0.isEmpty ? nil : $0 } ?? brand.assistantName(lang: lang) ?? text(.assistant)
        case "group": return row.title.flatMap { $0.isEmpty ? nil : $0 } ?? text(.group)
        default: return row.peer?.displayName ?? row.peer?.username ?? text(.group)
        }
    }

    enum Word { case agents, people, notify, assistant, group, offline, empty, signedOut, signIn, close, pick }
    private func text(_ w: Word) -> String { ChatWords.text(w, lang) }
}

enum ChatWords {
    typealias Word = NativeChatView.Word
    static func text(_ w: Word, _ lang: String) -> String {
        let t: (String, String, String)    // en, zh, ja
        switch w {
        case .agents: t = ("Assistants", "助手", "アシスタント")
        case .people: t = ("People", "人", "人")
        case .notify: t = ("Notifications", "通知", "通知")
        case .assistant: t = ("Assistant", "助手", "アシスタント")
        case .group: t = ("Group", "群聊", "グループ")
        case .offline: t = ("Can't reach the server", "连不上服务器", "サーバーに接続できません")
        case .empty: t = ("No conversations yet", "还没有会话", "会話はまだありません")
        case .signedOut: t = ("Not signed in", "还没有登录", "ログインしていません")
        case .signIn: t = ("Sign in on the web", "去网页登录", "Web でログイン")
        case .close: t = ("Close", "关闭", "閉じる")
        case .pick: t = ("Select a conversation", "选一个会话", "会話を選択")
        }
        return lang == "zh" ? t.1 : lang == "ja" ? t.2 : t.0
    }
}

// MARK: - 会话行

private struct ConvRow: View {
    let row: NativeChatConv
    let name: String
    let lang: String
    private let avatar: CGFloat = 44

    var body: some View {
        HStack(spacing: 12) {
            avatarView
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text(name).font(.headline).lineLimit(1)
                    if row.muted == true { Image(systemName: "bell.slash.fill").font(.caption).foregroundStyle(.secondary) }
                    Spacer(minLength: 8)
                    if let t = timeText { Text(t).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                HStack(alignment: .center) {
                    Text(preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 8)
                    if row.unreadN > 0 {
                        Text(row.more == true ? "\(row.unreadN)+" : "\(row.unreadN)")
                            .font(.caption.weight(.semibold).monospacedDigit()).foregroundStyle(.white)
                            .padding(.horizontal, 7).frame(minWidth: 20, minHeight: 20)
                            .background(Capsule().fill(row.muted == true ? Color.secondary : Color.accentColor))
                    } else if row.unread == true {
                        Circle().fill(Color.accentColor).frame(width: 10, height: 10)
                    }
                }
            }
        }
        .frame(minHeight: avatar + 8)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var avatarView: some View {
        ZStack {
            Circle().fill(.quaternary)
            if row.type == "dm", let url = row.peer?.avatarUrl, !url.isEmpty, url.hasPrefix("/") {
                PageImage(api: NWEBNative.api, path: url).clipShape(Circle())
            } else if row.type == "dm" {
                Text(String(name.prefix(1)).uppercased()).font(.headline).foregroundStyle(.secondary)
            } else {
                Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(.secondary)
            }
        }
        .frame(width: avatar, height: avatar)
    }

    private var symbol: String {
        switch row.type {
        case "notify": return "bell"
        case "assistant": return "sparkles"
        default: return "person.2"
        }
    }

    private var preview: String {
        guard let l = row.lastMessage else { return "" }
        if l.recalled == true { return lang == "zh" ? "消息已撤回" : lang == "ja" ? "メッセージは取り消されました" : "Message recalled" }
        if l.preview != nil { return "•••" }
        if let s = l.snippet, !s.isEmpty {
            if row.type == "group", let n = l.senderName, !n.isEmpty { return "\(n): \(s)" }
            return s
        }
        return ""
    }

    private static let iso: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
    private static let isoPlain = ISO8601DateFormatter()
    private var timeText: String? {
        guard let s = row.activityAt ?? row.lastMessage?.createdAt, let d = Self.iso.date(from: s) ?? Self.isoPlain.date(from: s) else { return nil }
        if Calendar.current.isDateInToday(d) { return d.formatted(date: .omitted, time: .shortened) }
        return d.formatted(.dateTime.month(.abbreviated).day())
    }
}

// MARK: - 线程

struct NativeChatThread: View {
    let conv: String
    let name: String
    let canSend: Bool
    let threads: NativeChatThreads
    let lang: String
    let onLeave: () -> Void
    @Environment(\.pageTier) private var tier

    var body: some View {
        let model = threads.model(for: conv)
        GeometryReader { g in
            VStack(spacing: 0) {
                ChatScroll(model: model) { item, grouping in
                    MessageRow(message: item, grouping: grouping, side: side(of: item),
                               density: (tier.width != .narrow) ? .column(width: g.size.width) : .fullWidth,
                               onQuote: { model.draft.quotes.append($0) }) { action in
                        handle(action, item, model)
                    }
                }
                .id(conv)
                if canSend {
                    Composer(draft: Bindable(model).draft, conv: conv, api: threads.api, placeholder: placeholder,
                             capabilities: NativeChatThreads.capabilities, draftKey: conv) { draft in
                        Task { await model.send(draft) }
                    }
                }
            }
        }
        .environment(\.chatConversationID, conv)
        .environment(\.chatAssetLoader, threads.assetLoader)
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: conv) { await model.open() }
        .onDisappear { onLeave() }
    }

    private var placeholder: String {
        lang == "zh" ? "发消息给 \(name)" : lang == "ja" ? "\(name) にメッセージ" : "Message \(name)"
    }

    private func side(of item: ChatItem) -> ChatSide { item.basic.kind == "system" ? .system : item.basic.mine ? .me : .peer }

    private func handle(_ action: MessageAction, _ item: ChatItem, _ model: ThreadModel) {
        switch action {
        case .replyWhole: model.draft.replyTo = item.id
        case .jump(let id, let seq): Task { await model.jump(id: id, seq: seq) }
        case .retry(let clientID): Task { await model.retry(clientID: clientID) }
        case .recall: Task { try? await threads.api.remove(conv, item.id, forAll: true) }
        case .deleteForMe: Task { try? await threads.api.remove(conv, item.id, forAll: false) }
        case .copy: UIPasteboard.general.string = item.basic.text
        case .replayEffect: if let e = item.effect { threads.effects.play(e, id: item.id) }
        case .edit, .toTicket, .openCard, .openAttachment: break    // 编辑、附件查看、看板卡片：本卡未做（见交回）
        }
    }
}
