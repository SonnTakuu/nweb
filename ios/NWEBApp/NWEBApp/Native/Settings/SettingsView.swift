import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// NWEB 登录、设置与通知抽屉（T-432）。节点编号同 handover/sdk-round-1206/NWEB-登录、设置与通知抽屉/结构树.md：
// 一 登录／首次欢迎页（NativeLoginView：FullScreenCover 的内容列，宽 ≤360 居中）
// 三 设置（S1 NavigationSplitView：中宽档侧栏＋详情；窄档 NavigationStack 逐级推入｜S2 Form／Section）
// 四 通知抽屉（InboxView，从右上铃铛以 sheet 打开）
// 用词：分组名里的服务名取实例设置（PageBrand.serviceName），其余走 STText；主题色取 PageBrand.themeColor。
enum STGroup: String, CaseIterable, Identifiable, Hashable {
    case account, general, notif, posts, video, chat, admin
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .account: return "person.crop.circle"
        case .general: return "gearshape"
        case .notif: return "bell"
        case .posts: return "text.bubble"
        case .video: return "play.rectangle"
        case .chat: return "message"
        case .admin: return "shield"
        }
    }
}

struct SettingsView: View {
    @Environment(PageAccount.self) private var session
    @Environment(PageBrand.self) private var brand

    var body: some View {
        switch session.state {
        case .signedIn(let u): SettingsSignedIn(user: u)
        case .unknown: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .signedOut, .offline: NativeLoginView()
        }
    }
}

// MARK: 已登录：设置各分组

private struct SettingsSignedIn: View {
    let user: PageAccount.User
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @Environment(\.pageTier) private var tier
    @State private var store = SettingsStore()
    @State private var selection: STGroup? = .account
    @State private var showInbox = false

    private var lang: String { user.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: STText { STText(lang: lang) }
    private var isAdmin: Bool { user.isAdmin == true || user.role == "admin" }

    private var groups: [STGroup] {
        STGroup.allCases.filter {
            switch $0 {
            case .chat: return brand.feature("chat") != false
            case .video: return brand.feature("videos") != false
            case .admin: return isAdmin
            default: return true
            }
        }
    }

    private func title(_ g: STGroup) -> String {
        switch g {
        case .account: return s.t("account")
        case .general: return s.t("general")
        case .notif: return s.t("notif")
        case .posts: return brand.serviceName(.posts, lang: lang)
        case .video: return brand.serviceName(.videos, lang: lang)
        case .chat: return brand.serviceName(.chat, lang: lang)
        case .admin: return s.t("admin")
        }
    }

    private var scheme: ColorScheme? {
        switch store.string("theme", "auto") { case "light": return .light; case "dark": return .dark; default: return nil }
    }

    var body: some View {
        NativePageFrame(s.t("settings"), sidebar: { sidebar }) { detail }
            .environment(store)
            .preferredColorScheme(scheme)
            .task { await store.loadAll(admin: isAdmin) }
            .sheet(isPresented: $showInbox) {
                InboxView(lang: lang).environment(store).environment(brand).environment(session)
                    .presentationDetents((tier.width != .narrow) ? [.large] : [.medium, .large])
            }
            .alert(s.t("failed"), isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(s.error(store.message)) }
    }

    // S1 侧栏（中宽档）
    private var sidebar: some View {
        List(groups, selection: $selection) { g in Label(title(g), systemImage: g.icon).tag(g as STGroup?) }
            .toolbar { bell }
    }

    // 窄档：分组列表逐级推入；中宽档：详情随侧栏选择
    @ViewBuilder private var detail: some View {
        if (tier.width != .narrow) {
            SettingsGroupView(group: selection ?? .account, title: selection.map(title) ?? s.t("account"), lang: lang, user: user)
                .toolbar { bell }
        } else {
            List(groups) { g in
                NavigationLink(value: g) { Label(title(g), systemImage: g.icon) }
            }
            .navigationDestination(for: STGroup.self) { g in SettingsGroupView(group: g, title: title(g), lang: lang, user: user) }
            .toolbar { bell }
        }
    }

    @ToolbarContentBuilder private var bell: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Button { showInbox = true } label: {
                Image(systemName: "bell").overlay(alignment: .topTrailing) {
                    if store.unread > 0 { KitCountBadge(store.unread).offset(x: 10, y: -8) }
                }
            }
            .accessibilityLabel(Text(s.t("inbox")))
        }
    }
}

// MARK: 一组设置（S2 Form／Section）

private struct SettingsGroupView: View {
    let group: STGroup
    let title: String
    let lang: String
    let user: PageAccount.User
    @Environment(SettingsStore.self) private var store
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @Environment(\.nativeShell) private var shell
    @State private var confirmSignOut = false
    private var s: STText { STText(lang: lang) }

    private func toggle(_ key: String, _ label: String, def: Bool = true) -> some View {
        Toggle(label, isOn: Binding(get: { store.bool(key, def) }, set: { v in Task { await store.set(key, v) } }))
    }

    private func picker(_ key: String, _ label: String, _ options: [(String, String)], def: String) -> some View {
        Picker(label, selection: Binding(get: { store.string(key, def) }, set: { v in Task { await store.set(key, v) } })) {
            ForEach(options, id: \.0) { Text($0.1).tag($0.0) }
        }
    }

    var body: some View {
        Form { content }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .confirmationDialog(s.t("signOutAsk"), isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button(s.t("signOut"), role: .destructive) {
                    Task { await NWEBNative.auth.signOut(); await session.refresh(); shell.openWeb("/") }
                }
            }
    }

    @ViewBuilder private var content: some View {
        switch group {
        case .account:
            Section {
                LabeledContent(s.t("displayName"), value: store.profile?.displayName ?? user.displayName ?? "")
                LabeledContent(s.t("username"), value: "@" + (store.profile?.username ?? user.username ?? ""))
                if let e = store.profile?.email, !e.isEmpty { LabeledContent(s.t("email")) { Text(e).lineLimit(1).truncationMode(.middle) } }
                LabeledContent(s.t("role"), value: user.role == "admin" ? s.t("admin.role") : s.t("member.role"))
                NavigationLink(s.t("editProfile")) { ProfileEditView(lang: lang) }
            }
            Section { NavigationLink(s.t("pw.title")) { PasswordView(lang: lang) } }
            Section(s.t("sessions")) {
                ForEach(store.sessions) { x in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text([x.device?.browser, x.device?.os].compactMap { $0 }.joined(separator: " · "))
                            if x.current { Text(s.t("thisDevice")).font(.footnote).foregroundStyle(.secondary) }
                        }
                        Spacer()
                        if !x.current { Button(role: .destructive) { Task { await store.endSession(x) } } label: { Image(systemName: "xmark.circle") }.accessibilityLabel(Text(s.t("signOut"))) }
                    }
                }
                if store.sessions.contains(where: { !$0.current }) {
                    Button(s.t("signOutOthers"), role: .destructive) { Task { await store.endOthers() } }
                }
            }
            Section { Button(s.t("signOut"), role: .destructive) { confirmSignOut = true } }
        case .general:
            Section {
                picker("lang", s.t("lang"), (store.publicConfig?.langs ?? ["en", "zh", "ja"]).map { ($0, s.langName($0)) }, def: lang)
                picker("theme", s.t("theme"), [("auto", s.t("theme.auto")), ("light", s.t("theme.light")), ("dark", s.t("theme.dark"))], def: "auto")
            }
            Section(s.t("aboutApp")) {
                LabeledContent(s.t("appVersion"), value: (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "")
                LabeledContent(s.t("server")) { Text(ShellConfig.serverOrigin.host ?? "").lineLimit(1) }
            }
        case .notif:
            Section(s.t("push.devices")) {
                if store.devices.isEmpty { Text(s.t("push.none")).foregroundStyle(.secondary) }
                ForEach(store.devices) { d in Label(d.device ?? (d.transport == "apns" ? "App" : "Web"), systemImage: d.transport == "apns" ? "iphone" : "globe") }
            }
            if brand.feature("chat") != false {
                Section(brand.serviceName(.chat, lang: lang)) {
                    toggle("push.chat.member", s.t("push.chat.member"))
                    toggle("push.chat.notify", s.t("push.chat.notify"))
                    toggle("push.chat.assistant", s.t("push.chat.assistant"))
                }
            }
            Section(brand.serviceName(.posts, lang: lang)) {
                toggle("push.posts.new", s.t("push.posts.new"))
                toggle("push.posts.comment", s.t("push.posts.comment"))
                toggle("push.posts.mention", s.t("push.posts.mention"))
                toggle("push.posts.reaction", s.t("push.posts.reaction"))
            }
            Section { toggle("push.preview", s.t("push.preview")) }
        case .posts:
            Section(s.t("vis")) {
                picker("post_visibility", s.t("vis"), [("private", s.t("vis.private")), ("workspace", s.t("vis.workspace")), ("public", s.t("vis.public"))], def: "workspace")
                    .pickerStyle(.inline).labelsHidden()
            }
            Section(s.t("sort")) {
                picker("post_sort", s.t("sort"), [("desc", s.t("sort.desc")), ("asc", s.t("sort.asc"))], def: "desc").pickerStyle(.inline).labelsHidden()
            }
            Section {
                toggle("location_suggest", s.t("locsug"), def: false)
                picker("location_map_app", s.t("mapapp"), [("auto", s.t("map.auto")), ("apple", s.t("map.apple")), ("google", s.t("map.google"))], def: "auto")
            }
        case .video:
            Section { toggle("video.autoplay_next", s.t("autoNext")) }
        case .chat:
            Section {
                toggle("chat.voice_autoplay", s.t("chat.voice_autoplay"))
                toggle("chat.stt_auto", s.t("chat.stt_auto"), def: false)
                toggle("chat.notify_mute", s.t("chat.notify_mute"), def: false)
            }
            Section(s.t("chat.enter_send")) {
                picker("chat.enter_send", s.t("chat.enter_send"), [("send", s.t("enter.send")), ("newline", s.t("enter.newline"))], def: "send").pickerStyle(.inline).labelsHidden()
            }
        case .admin:
            Section(s.t("users")) {
                ForEach(store.adminUsers) { u in
                    LabeledContent(u.displayName ?? u.username ?? "#\(u.id)") {
                        Text(u.disabled == true ? s.t("disabled") : (u.role == "admin" ? s.t("admin.role") : s.t("member.role"))).foregroundStyle(.secondary)
                    }
                }
            }
            Section { KitCapsule(s.t("manageWeb"), icon: "globe") { shell.openWeb("/settings/") } }
        }
    }
}

// MARK: 编辑资料／改密码（推入页）

private struct ProfileEditView: View {
    let lang: String
    @Environment(SettingsStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var email = ""
    @State private var about = ""
    @State private var busy = false
    private var s: STText { STText(lang: lang) }

    var body: some View {
        Form {
            Section {
                TextField(s.t("displayName"), text: $name).disabled(!store.can.changeDisplayName)
                TextField(s.t("email"), text: $email).textInputAutocapitalization(.never).keyboardType(.emailAddress)
            }
            Section(s.t("about")) { TextField(s.t("about"), text: $about, axis: .vertical).lineLimit(3...8) }
        }
        .navigationTitle(s.t("editProfile")).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button(s.t("save")) {
                    busy = true
                    Task { if await store.saveProfile(displayName: name, email: email, description: about) { await NWEBNative.account.refresh(); dismiss() }; busy = false }
                }.disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .onAppear { name = store.profile?.displayName ?? ""; email = store.profile?.email ?? ""; about = store.profile?.description ?? "" }
    }
}

private struct PasswordView: View {
    let lang: String
    @Environment(SettingsStore.self) private var store
    @State private var old = ""
    @State private var new1 = ""
    @State private var new2 = ""
    @State private var note: String?
    @State private var ok = false
    @State private var busy = false
    private var s: STText { STText(lang: lang) }

    var body: some View {
        Form {
            Section {
                SecureField(s.t("pw.old"), text: $old).textContentType(.password)
                SecureField(s.t("pw.new"), text: $new1).textContentType(.newPassword)
                SecureField(s.t("pw.new2"), text: $new2).textContentType(.newPassword)
            } footer: { if let note { Text(note).foregroundStyle(ok ? Color.secondary : Color.red) } }
            Section {
                Button(s.t("pw.title")) {
                    guard new1 == new2 else { note = s.t("pw.mismatch"); ok = false; return }
                    busy = true
                    Task {
                        let err = await store.changePassword(old: old, new: new1)
                        ok = err == nil
                        note = err == nil ? s.t("pw.done") : (err == "wrong_password" ? s.t("pw.wrong") : s.error(err))
                        if ok { old = ""; new1 = ""; new2 = "" }
                        busy = false
                    }
                }.disabled(busy || old.isEmpty || new1.isEmpty)
            }
        }
        .navigationTitle(s.t("pw.title")).navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: 登录／首次欢迎页（结构树一）

struct NativeLoginView: View {
    @Environment(PageAccount.self) private var session
    @Environment(PageBrand.self) private var brand
    @Environment(\.nativeShell) private var shell
    @State private var store = SettingsStore()
    @State private var username = ""
    @State private var displayName = ""
    @State private var password = ""
    @State private var password2 = ""
    @State private var errText: String?
    @State private var busy = false
    @FocusState private var focus: Int?

    private var lang: String { brand.config?.defaultLang ?? "en" }
    private var s: STText { STText(lang: lang) }
    private var setup: Bool { store.publicConfig?.needsSetup == true }
    private var passwordAllowed: Bool { store.publicConfig?.auth?.passwordAuthForUsers != false }

    var body: some View {
        NativePageFrame(brand.appName) {
            ScrollView {
                VStack(spacing: 14) {
                    Image(systemName: "person.crop.circle").font(.system(size: 56)).foregroundStyle(brand.themeColor).padding(.top, 24)
                    Text(brand.appName).font(.title2.weight(.semibold))
                    if session.state == .offline {
                        Text(s.t("offline")).foregroundStyle(.secondary)
                        KitCapsule(s.t("retry"), icon: "arrow.clockwise") { Task { await session.refresh(); await store.loadPublic() } }
                    } else {
                        if setup { Text(s.t("welcome")).foregroundStyle(.secondary) }
                        if !setup { ssoButtons }
                        if passwordAllowed || setup { fields }
                        if let errText { Text(errText).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center) }
                        if passwordAllowed || setup {
                            KitCapsule(setup ? s.t("create") : s.t("signIn"), tint: brand.themeColor) { Task { await submit() } }
                                .disabled(busy || username.isEmpty || password.isEmpty)
                        }
                        if !setup { KitCapsule(s.t("guest"), icon: "eye") { shell.close() } }
                    }
                }
                .frame(maxWidth: 360)
                .padding(.horizontal, 20).padding(.bottom, 24)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .task { await store.loadPublic() }
    }

    @ViewBuilder private var ssoButtons: some View {
        ForEach(store.publicConfig?.auth?.idps ?? []) { idp in
            KitCapsule(String(format: s.t("sso"), idp.title), icon: "person.badge.key") { shell.openWeb("/api/auth/sso/\(idp.id)/start") }
        }
    }

    @ViewBuilder private var fields: some View {
        VStack(spacing: 10) {
            field(s.t("username")) { TextField(s.t("username"), text: $username).textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.username).focused($focus, equals: 0) }
            if setup { field(s.t("displayName")) { TextField(s.t("displayName"), text: $displayName) } }
            field(s.t("password")) { SecureField(s.t("password"), text: $password).textContentType(setup ? .newPassword : .password).focused($focus, equals: 1).onSubmit { if !setup { Task { await submit() } } } }
            if setup { field(s.t("pw2")) { SecureField(s.t("pw2"), text: $password2).textContentType(.newPassword) } }
        }
    }

    private func field<C: View>(_ label: String, @ViewBuilder _ c: () -> C) -> some View {
        c().padding(.horizontal, 16).frame(minHeight: KitChrome.capsuleHeight)
            .background(.quaternary, in: Capsule())
    }

    private func submit() async {
        errText = nil
        if setup && password != password2 { errText = s.t("pw.mismatch"); return }
        busy = true; defer { busy = false }
        do {
            if setup { try await NWEBNative.auth.setup(username: username, displayName: displayName.isEmpty ? username : displayName, password: password, lang: lang) }
            else { try await NWEBNative.auth.signIn(username: username, password: password) }
            await NWEBNative.account.refresh()   // 共用包的 PageAuth 只写 Cookie；登录态由页面自己刷新
            password = ""; password2 = ""
        } catch let f as PageAuth.Failure {
            errText = f.status == 0 ? s.t("offline") : s.error(f.code)
        } catch { errText = s.t("failed") }
    }
}
