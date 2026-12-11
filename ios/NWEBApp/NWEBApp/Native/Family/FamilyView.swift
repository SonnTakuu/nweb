import DigitaqNativeKit
import PhotosUI
import SwiftUI

// NWEB TYDD 家人页（T-432）。节点编号同 handover/sdk-round-1206/NWEB-TYDD 家人页/结构树.md：
// H1 NavigationStack＋Form/List（我的资料、家族成员列表、成员资料含管理员代填）｜H1.1 行（头像、待补徽标、箭头）｜H1.2 页头（头像 72＋名字＋动物）
// H1.3 管理员代填横幅｜H1.4 空状态｜H2 族谱（两列 Grid，每格一枚胶囊，空格「添加」）｜H3 .sheet（选动物、头像、关系、人脸）
// H4 家庭共享设置 Form｜H5 .fullScreenCover 首次选动物页。
// 用词取网页同一份字典（FamilyDict，三语），服务／品牌名、主题色取 PageBrand，不写死。
enum FamilyRoute: Hashable { case profile(Int), tree, sharing, members }

struct FamilyView: View {
    @State private var store = FamilyStore()
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @Environment(\.nativeShell) private var shell

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var t: FamilyText { FamilyText(lang: lang) }

    var body: some View {
        NativePageFrame(t("pf.title")) {
            Group {
                switch session.state {
                case .unknown: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .signedOut:
                    VStack(spacing: 12) {
                        Text(t("pf.saveFail")).foregroundStyle(.secondary)
                        KitCapsule("Web", icon: "globe", tint: brand.themeColor) { shell.openWeb("/") }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                case .offline:
                    VStack(spacing: 12) {
                        Text(t("pf.saveFail")).foregroundStyle(.secondary)
                        KitCapsule(t("common.retry"), icon: "arrow.clockwise") { Task { await session.refresh() } }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                case .signedIn(let me):
                    FamilyProfileView(store: store, uid: me.id, me: me, isRoot: true, t: t)
                        .navigationDestination(for: FamilyRoute.self) { r in
                            switch r {
                            case .profile(let id): FamilyProfileView(store: store, uid: id, me: me, isRoot: false, t: t)
                            case .tree: FamilyTreeView(store: store, me: me, t: t)
                            case .sharing: FamilySharingView(store: store, t: t)
                            case .members: FamilyMembersView(store: store, t: t)
                            }
                        }
                }
            }
        }
    }
}

// MARK: - 头像（H1.1/H1.2：引用共用 KitAvatar）

struct FamilyAvatar: View {
    let size: CGFloat
    let name: String
    let animal: String?
    let avatar: FamilyAvatarRef?
    let facePath: String?

    init(size: CGFloat, name: String, animal: String?, avatar: FamilyAvatarRef?, facePath: String? = nil) {
        self.size = size; self.name = name; self.animal = animal; self.avatar = avatar; self.facePath = facePath
    }

    var body: some View {
        let path = facePath ?? avatar.map { "/api/posts/att/\($0.imageId)" }
        KitAvatar(size: size, name: name, glyph: FamilyAnimal.glyph(animal), photo: path.map { PageImage(api: NWEBNative.api, path: $0).frame(width: size, height: size) })
    }
}

// MARK: - 我的资料／成员资料（H1、H1.2、H1.3、H1.4）

struct FamilyProfileView: View {
    let store: FamilyStore
    let uid: Int
    let me: PageAccount.User
    let isRoot: Bool
    let t: FamilyText
    @Environment(PageBrand.self) private var brand

    enum Sheet: Identifiable {
        case animal, avatar, face
        case rel(FamilyRelation)
        case addRel(anchor: Int, role: String?, title: String)
        var id: String {
            switch self {
            case .animal: return "animal"
            case .avatar: return "avatar"
            case .face: return "face"
            case .rel(let r): return "rel\(r.id)"
            case .addRel(let a, let r, _): return "add\(a)\(r ?? "")"
            }
        }
    }

    @State private var sheet: Sheet?
    @State private var started = false
    @State private var nameText = ""
    @State private var birthText = ""
    @State private var gateDone = false
    @FocusState private var focus: Field?
    enum Field { case name, birth }

    private var isSelf: Bool { uid == me.id }
    private var profile: FamilyProfile? { store.profiles[uid] }

    var body: some View {
        Group {
            if let p = profile { form(p) }
            else if store.error != nil {
                VStack(spacing: 12) {
                    Text(t("pf.saveFail")).foregroundStyle(.secondary)
                    KitCapsule(t("common.retry"), icon: "arrow.clockwise") { Task { await store.loadProfile(uid) } }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .navigationTitle(isRoot ? t("pf.title") : (profile?.name ?? ""))
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.loadProfile(uid) }
        .onChange(of: profile) { _, p in
            if let p { nameText = p.name; birthText = FamilyBirth.show(p.birthDate) }
        }
        .sheet(item: $sheet) { s in sheetView(s) }
        .fullScreenCover(isPresented: Binding(get: { isRoot && needsGate && !gateDone }, set: { _ in })) {
            FamilyGateView(store: store, uid: uid, t: t) { gateDone = true }
        }
        .alert(store.message ?? "", isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }

    /// H5：登录后第一次、还没选过动物也没传头像图 → 先选一个。
    private var needsGate: Bool {
        guard isRoot, let p = profile else { return false }
        return p.animal == nil && p.avatar == nil && brand.feature("family") != false
    }

    @ViewBuilder private func form(_ p: FamilyProfile) -> some View {
        let empty = p.animal == nil && p.birthDate == nil && p.avatar == nil
        List {
            Section {
                VStack(spacing: 8) {                                                   // H1.2 页头
                    FamilyAvatar(size: 72, name: p.name, animal: p.animal, avatar: p.avatar)
                    Text(p.name).font(.title3.bold())
                    Text(t("pf.animal.sub", ["name": p.animal.map { t.animal($0) } ?? t("pf.animal.none")])).font(.subheadline).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
                if !isSelf && p.canEdit {                                              // H1.3 代填横幅
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(t("pf.banner", ["name": p.name])).font(.subheadline.bold())
                            Text(t("pf.banner.sub", ["name": p.name])).font(.footnote).foregroundStyle(.secondary)
                        }
                    } icon: { Image(systemName: "person.2") }
                }
            }
            if empty && p.canEdit && !started {                                        // H1.4 空状态
                Section {
                    VStack(spacing: 8) {
                        Image(systemName: "face.smiling").font(.largeTitle).foregroundStyle(.secondary)
                        Text(t("pf.empty.t")).font(.headline)
                        Text(isSelf ? t("pf.empty.s") : t("pf.empty.sOther", ["name": p.name])).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        KitCapsule(t("pf.empty.go"), icon: "pencil", tint: brand.themeColor) { started = true }
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
            } else {
                basics(p)
                relations(p)
                if p.canEdit { faceSection(p) } else {
                    Section { } footer: { Text(t("pf.ro.note", ["name": p.name])) }
                }
            }
            if isRoot { extra }
        }
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private func basics(_ p: FamilyProfile) -> some View {
        Section {
            if p.canEdit {
                LabeledContent(t("pf.name")) {
                    TextField(t("pf.name"), text: $nameText).multilineTextAlignment(.trailing).focused($focus, equals: .name)
                        .submitLabel(.done).onSubmit { commitName(p) }
                }
                Button { sheet = .avatar } label: { row(t("pf.avatar"), p.avatar != nil ? t("pf.avatar.set") : t("pf.avatar.none")) }
                Button { sheet = .animal } label: { row(t("pf.animal"), p.animal != nil ? t.animal(p.animal) : t("pf.animal.none")) }
                LabeledContent(t("pf.birthday")) {
                    TextField(t("pf.birthday.empty"), text: $birthText).multilineTextAlignment(.trailing).focused($focus, equals: .birth)
                        .submitLabel(.done).onSubmit { commitBirth(p) }
                        .keyboardType(.numbersAndPunctuation)
                }
            } else {
                LabeledContent(t("pf.name"), value: p.name)
                LabeledContent(t("pf.avatar"), value: p.avatar != nil ? t("pf.avatar.set") : t("pf.avatar.none"))
                LabeledContent(t("pf.animal"), value: p.animal != nil ? t.animal(p.animal) : t("pf.animal.none"))
                LabeledContent(t("pf.birthday"), value: p.birthDate != nil ? FamilyBirth.show(p.birthDate) : t("pf.birthday.empty"))
            }
        } footer: { if p.canEdit && p.birthDate == nil { Text(t("pf.birthday.note")) } }
        .onChange(of: focus) { old, _ in
            if old == .name { commitName(p) } else if old == .birth { commitBirth(p) }
        }
    }

    private func row(_ k: String, _ v: String) -> some View {
        HStack { Text(k).foregroundStyle(.primary); Spacer(); Text(v).foregroundStyle(.secondary); Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary) }
    }

    private func commitName(_ p: FamilyProfile) {
        let v = nameText.trimmingCharacters(in: .whitespaces)
        if v.isEmpty || v == p.name { nameText = p.name; return }
        Task { if await !store.save(uid, ["name": .s(v)]) { store.message = t("pf.saveFail"); nameText = p.name } }
    }

    private func commitBirth(_ p: FamilyProfile) {
        guard let v = FamilyBirth.parse(birthText) else { store.message = t("pf.birthday.bad"); birthText = FamilyBirth.show(p.birthDate); return }
        let new: String? = { if case .s(let s) = v { return s } else { return nil } }()
        if new == p.birthDate { return }
        Task { if await !store.save(uid, ["birthDate": v]) { store.message = t("pf.saveFail") } }
    }

    @ViewBuilder private func relations(_ p: FamilyProfile) -> some View {
        let rels = store.relations(of: p.personId)
        if !rels.isEmpty || (p.canEdit && p.personId != nil) {
            Section(t("pf.rel")) {
                ForEach(rels) { r in
                    Button { sheet = .rel(r) } label: { row(r.node.name, t("pf.rel." + r.kind.rawValue)) }
                }
                if p.canEdit, let pid = p.personId {
                    Button { sheet = .addRel(anchor: pid, role: nil, title: t("pf.rel.add")) } label: { Label(t("pf.rel.add"), systemImage: "plus") }
                }
            }
        }
    }

    @ViewBuilder private func faceSection(_ p: FamilyProfile) -> some View {
        let f = store.face(of: p)
        Section {
            Button { sheet = .face } label: {
                HStack {
                    Text(isSelf ? t("pf.face.row") : t("pf.face.rowOther", ["name": p.name])).foregroundStyle(.primary)
                    Spacer()
                    if let f { FamilyAvatar(size: 36, name: p.name, animal: nil, avatar: nil, facePath: f.thumbUrl) }
                    Text(f != nil ? t("pf.face.bound") : t("pf.face.unbound")).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
        } header: { Text(isSelf ? t("pf.face.title") : t("pf.face.titleOther", ["name": p.name])) } footer: { Text(isSelf ? t("pf.face.note") : t("pf.face.noteOther", ["name": p.name])) }
    }

    /// 根页多出来的入口：族谱、和家人共享、家族成员（管理员）。
    @ViewBuilder private var extra: some View {
        Section {
            NavigationLink(value: FamilyRoute.tree) { Label(t("pf.tree.title"), systemImage: "person.3") }
            NavigationLink(value: FamilyRoute.sharing) { Label(t("familyShare.title"), systemImage: "photo.on.rectangle.angled") }
            if me.isAdmin == true || me.role?.uppercased() == "ADMIN" || me.role?.uppercased() == "HOST" {
                NavigationLink(value: FamilyRoute.members) { Label(t("pf.fam.title"), systemImage: "person.crop.rectangle.stack") }
            }
        }
    }

    // H3 面板
    @ViewBuilder private func sheetView(_ s: Sheet) -> some View {
        switch s {
        case .animal:
            FamilySheetFrame(title: t("pf.animal"), t: t) { dismiss in
                FamilyAnimalGrid(selected: profile?.animal, t: t) { a in
                    Task { if await store.save(uid, ["animal": .s(a)]) { dismiss() } else { store.message = t("pf.saveFail") } }
                }
            }
        case .avatar:
            FamilyAvatarSheet(store: store, uid: uid, hasAvatar: profile?.avatar != nil, t: t)
        case .face:
            if let p = profile { FamilyFaceSheet(store: store, profile: p, t: t) }
        case .rel(let r):
            FamilySheetFrame(title: r.node.name, t: t) { dismiss in
                List {
                    Section { LabeledContent(t("pf.rel." + r.kind.rawValue), value: "") }
                    if profile?.canEdit == true {
                        Section { Button(t("pf.rel.rm"), role: .destructive) {
                            Task { if await store.removeEdge(r.edge.id, reloadFor: uid) { dismiss() } else { store.message = t("pf.saveFail") } }
                        } }
                    }
                }
            }
        case .addRel(let anchor, let role, let title):
            FamilyAddRelSheet(store: store, uid: uid, anchor: anchor, role: role, title: title, isAdmin: true, t: t)
        }
    }
}

// MARK: - 共用的面板外框、动物格

struct FamilySheetFrame<Content: View>: View {
    let title: String
    let t: FamilyText
    @ViewBuilder var content: (_ dismiss: @escaping () -> Void) -> Content
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            content { dismiss() }
                .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(t("common.cancel")) { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

/// 十二生肖＋常见动物（网页 .t369ang 同一结构：auto-fill 格，选项是胶囊，选中项着色）。
struct FamilyAnimalGrid: View {
    let selected: String?
    let t: FamilyText
    let pick: (String) -> Void
    @Environment(PageBrand.self) private var brand
    private let cols = [GridItem(.adaptive(minimum: 104), spacing: 8)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                group(t("pf.pick.zodiac"), FamilyAnimal.zodiac)
                group(t("pf.pick.common"), FamilyAnimal.common)
            }.padding()
        }
    }

    private func group(_ title: String, _ list: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.footnote).foregroundStyle(.secondary)
            LazyVGrid(columns: cols, spacing: 8) {
                ForEach(list, id: \.self) { n in
                    let on = selected.map(FamilyAnimal.key) == n
                    Button { pick("animal." + n) } label: {
                        HStack(spacing: 6) { Text(FamilyAnimal.glyph(n) ?? ""); Text(t.animal(n)).lineLimit(1) }
                            .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule)
                    .tint(on ? brand.themeColor : .secondary)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
        }
    }
}

struct FamilyAvatarSheet: View {
    let store: FamilyStore; let uid: Int; let hasAvatar: Bool; let t: FamilyText
    @State private var item: PhotosPickerItem?
    @State private var busy = false
    var body: some View {
        FamilySheetFrame(title: t("pf.avatar"), t: t) { dismiss in
            List {
                PhotosPicker(selection: $item, matching: .images) { Label(t("pf.avatar.up"), systemImage: "square.and.arrow.up") }
                if hasAvatar {
                    Button(t("pf.avatar.rm"), role: .destructive) {
                        Task { if await store.save(uid, ["avatar": .null]) { dismiss() } else { store.message = t("pf.saveFail") } }
                    }
                }
            }
            .disabled(busy)
            .onChange(of: item) { _, it in
                guard let it else { return }
                busy = true
                Task {
                    defer { busy = false }
                    guard let d = try? await it.loadTransferable(type: Data.self),
                          let ref = await store.uploadAvatar(d, mime: it.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"),
                          await store.save(uid, ["avatar": .o(["imageId": .s(ref.imageId)])]) else { store.message = t("pf.saveFail"); return }
                    dismiss()
                }
            }
        }
    }
}

struct FamilyFaceSheet: View {
    let store: FamilyStore; let profile: FamilyProfile; let t: FamilyText
    @State private var un: FamilyUnplaced?
    @State private var loaded = false
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        FamilySheetFrame(title: t("pf.face.pickOther", ["name": profile.name]), t: t) { dismiss in
            List {
                if let f = store.face(of: profile) {
                    Section {
                        HStack { FamilyAvatar(size: 36, name: profile.name, animal: nil, avatar: nil, facePath: f.thumbUrl); Text(t("pf.face.bound")) }
                        Button(t("pf.face.rm"), role: .destructive) { Task { if await store.unbindFace(profile) { dismiss() } else { store.message = t("pf.saveFail") } } }
                    }
                }
                if !loaded { ProgressView() }
                else if un?.peopleStatus == "unavailable" {
                    Section { Label(t("pf.face.noLib"), systemImage: "photo") }
                } else if (un?.people ?? []).isEmpty {
                    Section { Label(t("pf.face.empty"), systemImage: "person.2") }
                } else {
                    Section {
                        ForEach(un?.people ?? [], id: \.immichPersonId) { p in
                            Button {
                                Task {
                                    if let e = await store.bindFace(p.immichPersonId, to: profile) {
                                        store.message = (e.status == 409 && e.apiCode == "immich_not_bound") ? t("pf.face.noLib") : t("pf.saveFail")
                                    } else { dismiss() }
                                }
                            } label: {
                                HStack { FamilyAvatar(size: 36, name: p.name, animal: nil, avatar: nil, facePath: p.thumbUrl); Text(p.name).foregroundStyle(.primary) }
                            }
                        }
                    }
                }
            }
        }
        .task { un = await store.unplaced(); loaded = true }
    }
}

struct FamilyAddRelSheet: View {
    let store: FamilyStore; let uid: Int; let anchor: Int; let role: String?; let title: String; let isAdmin: Bool; let t: FamilyText
    @State private var kind = "partner"
    @State private var un: FamilyUnplaced?
    @State private var newName = ""
    @State private var busy = false
    @Environment(PageBrand.self) private var brand
    private var effective: String { role ?? kind }

    var body: some View {
        FamilySheetFrame(title: title, t: t) { dismiss in
            List {
                if role == nil {
                    Section {
                        HStack(spacing: 8) {
                            ForEach(["partner", "father", "mother"], id: \.self) { k in
                                Button { kind = k } label: { Text(t("pf.rel." + (k == "partner" ? "spouse" : k))).lineLimit(1).frame(maxWidth: .infinity, minHeight: 36) }
                                    .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(kind == k ? brand.themeColor : .secondary)
                            }
                        }.listRowBackground(Color.clear)
                    }
                }
                let existing = (store.graph?.nodes ?? []).filter { $0.id != anchor && $0.scope == "family" }
                let accounts = un?.accounts ?? []
                if !existing.isEmpty || !accounts.isEmpty {
                    Section(t("pf.add.pick")) {
                        ForEach(existing, id: \.id) { n in
                            Button(n.name) { run(dismiss) { await store.addRelation(anchor: anchor, kind: effective, existingPid: n.id, reloadFor: uid) } }.foregroundStyle(.primary)
                        }
                        ForEach(accounts, id: \.userId) { a in
                            Button(a.name) { run(dismiss) { await store.addRelation(anchor: anchor, kind: effective, accountUid: a.userId, accountName: a.name, reloadFor: uid) } }.foregroundStyle(.primary)
                        }
                    }
                }
                Section(t("pf.add.new")) {
                    LabeledContent(t("pf.add.name")) { TextField(t("pf.add.name"), text: $newName).multilineTextAlignment(.trailing) }
                    Button { run(dismiss) { await store.addRelation(anchor: anchor, kind: effective, newName: newName.trimmingCharacters(in: .whitespaces), reloadFor: uid) } } label: { Label(t("pf.add.go"), systemImage: "plus") }
                        .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .disabled(busy)
        }
        .task { un = await store.unplaced() }
    }

    private func run(_ dismiss: @escaping () -> Void, _ op: @escaping () async -> Bool) {
        guard !busy else { return }
        busy = true
        Task { defer { busy = false }; if await op() { dismiss() } else { store.message = t("pf.saveFail") } }
    }
}

// MARK: - 族谱（H2）

struct FamilyTreeView: View {
    let store: FamilyStore; let me: PageAccount.User; let t: FamilyText
    @State private var card: FamilyCell?
    @State private var addSlot: AddSlot?
    @Environment(PageBrand.self) private var brand
    @Environment(\.pageTier) private var tier
    struct AddSlot: Identifiable { let anchor: Int?; let role: String; let who: String; var id: String { "\(anchor ?? -1)\(role)\(who)" } }
    private var isAdmin: Bool { me.isAdmin == true || ["ADMIN", "HOST"].contains(me.role?.uppercased() ?? "") }

    var body: some View {
        ScrollView {
            if let T = store.tree { content(T).frame(maxWidth: 560).frame(maxWidth: .infinity).padding(.horizontal, 16) }
            else if store.treeLoaded {
                VStack(spacing: 12) {
                    Text(t("pf.saveFail")).foregroundStyle(.secondary)
                    KitCapsule(t("common.retry"), icon: "arrow.clockwise") { Task { await store.loadTree() } }
                }.padding(.top, 60)
            } else { ProgressView().padding(.top, 60) }
        }
        .navigationTitle(t("pf.tree.title")).navigationBarTitleDisplayMode(.inline)
        .task { await store.loadTree(); if store.graph == nil { await store.loadProfile(me.id) } }
        .sheet(item: $card) { c in
            FamilySheetFrame(title: c.name, t: t) { dismiss in
                VStack(spacing: 8) {
                    FamilyAvatar(size: 64, name: c.name, animal: c.animal, avatar: c.avatar)
                    Text(c.name).font(.headline)
                    if let a = c.animal { Text(t.animal(a)).font(.subheadline).foregroundStyle(.secondary) }
                    if let u = c.userId {
                        NavigationLink(t("pf.card.view"), value: FamilyRoute.profile(u))
                            .buttonStyle(.bordered).buttonBorderShape(.capsule)
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
                .navigationDestination(for: FamilyRoute.self) { r in
                    if case .profile(let id) = r { FamilyProfileView(store: store, uid: id, me: me, isRoot: false, t: t) }
                }
            }
        }
        .sheet(item: $addSlot) { s in
            if let a = s.anchor { FamilyAddRelSheet(store: store, uid: me.id, anchor: a, role: s.role == "partner" ? "partner" : s.role, title: t("pf.add", ["who": s.who]), isAdmin: isAdmin, t: t) }
        }
    }

    private func cell(_ c: FamilyCell?, _ title: String, anchor: Int?, role: String) -> some View {
        Group {
            if let c {
                Button { card = c } label: {
                    HStack(spacing: 6) { Image(systemName: "person"); Text(c.name + (c.animal.map { " · " + t.animal($0) } ?? "")).lineLimit(1).truncationMode(.tail) }
                        .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44)
                }.buttonStyle(.bordered).buttonBorderShape(.capsule).tint(brand.themeColor)
            } else {
                Button {
                    if !isAdmin { store.message = t("pf.add.askAdmin") } else { addSlot = AddSlot(anchor: anchor, role: role, who: title) }
                } label: {
                    HStack(spacing: 6) { Image(systemName: "person.2"); Text(t("pf.add", ["who": title])).lineLimit(1).truncationMode(.tail) }
                        .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44)
                }.buttonStyle(.bordered).buttonBorderShape(.capsule).tint(.secondary)
            }
        }
    }

    private func row(_ lt: String, _ rt: String, _ l: FamilyCell?, _ r: FamilyCell?, _ lr: String, _ rr: String, _ al: Int?, _ ar: Int?, spouse: Bool) -> some View {
        HStack(spacing: 8) {
            cell(l, lt, anchor: al, role: lr)
            if spouse || r != nil { cell(r, rt, anchor: ar, role: rr) }
        }
    }

    private func head(_ s: String) -> some View { Text(s).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8) }

    @ViewBuilder private func content(_ T: FamilyTree) -> some View {
        let Me = T.me, Sp = T.spouse, M = T.sides.mine, S = T.sides.spouse
        if Me == nil || !T.hasAny {
            VStack(spacing: 10) {
                Image(systemName: "person.3").font(.largeTitle).foregroundStyle(.secondary)
                Text(t("pf.tree.only")).font(.headline)
                Text(t("pf.tree.onlyS")).font(.footnote).foregroundStyle(.secondary)
                if let Me {
                    cell(Me, "", anchor: nil, role: "").frame(maxWidth: 240)
                    KitCapsule(t("pf.rel.add"), icon: "plus", tint: brand.themeColor) { addSlot = AddSlot(anchor: Me.personId, role: "", who: "") }
                }
            }.padding(.top, 40)
        } else {
            let sn = Sp?.name ?? t("pf.t.spouse")
            let of = { (k: String) in t("pf.of", ["name": sn, "rel": t("pf.t." + k)]) }
            let ma = M.father?.personId, mm = M.mother?.personId, sa = S.father?.personId, sm = S.mother?.personId
            let sp = Sp != nil
            VStack(spacing: 8) {
                HStack {
                    Text(t("pf.tree.mine")).font(.footnote.bold()).frame(maxWidth: .infinity, alignment: .leading)
                    Text(Sp != nil ? t("pf.tree.side", ["name": sn]) : t("pf.t.spouse")).font(.footnote.bold()).frame(maxWidth: .infinity, alignment: .leading)
                }
                head(t("pf.tree.gpP"))
                row(t("pf.t.gf"), of("gf"), M.paternal.grandfather, S.paternal.grandfather, "father", "father", ma, sa, spouse: sp)
                row(t("pf.t.gm"), of("gm"), M.paternal.grandmother, S.paternal.grandmother, "mother", "mother", ma, sa, spouse: sp)
                head(t("pf.tree.gpM"))
                row(t("pf.t.mgf"), of("mgf"), M.maternal.grandfather, S.maternal.grandfather, "father", "father", mm, sm, spouse: sp)
                row(t("pf.t.mgm"), of("mgm"), M.maternal.grandmother, S.maternal.grandmother, "mother", "mother", mm, sm, spouse: sp)
                head(t("pf.tree.parents"))
                row(t("pf.t.father"), of("father"), M.father, S.father, "father", "father", Me?.personId, Sp?.personId, spouse: sp)
                row(t("pf.t.mother"), of("mother"), M.mother, S.mother, "mother", "mother", Me?.personId, Sp?.personId, spouse: sp)
                head(t("pf.tree.us"))
                HStack(spacing: 8) {
                    cell(Me, "", anchor: nil, role: "")
                    if let Sp { cell(Sp, "", anchor: nil, role: "") } else { cell(nil, t("pf.t.spouse"), anchor: Me?.personId, role: "partner") }
                }
                Text(t("pf.tree.note")).font(.footnote).foregroundStyle(.secondary).padding(.top, 8)
            }.padding(.vertical, 8)
        }
    }
}

// MARK: - 家族成员（管理员，H1.1）

struct FamilyMembersView: View {
    let store: FamilyStore; let t: FamilyText
    @Environment(PageBrand.self) private var brand
    var body: some View {
        Group {
            if let list = store.members {
                List {
                    Section { NavigationLink(value: FamilyRoute.tree) { Label(t("pf.tree.title"), systemImage: "person.3") } }
                    Section {
                        ForEach(list) { m in
                            NavigationLink(value: FamilyRoute.profile(m.id)) {
                                HStack(spacing: 12) {
                                    FamilyAvatar(size: 40, name: m.displayName, animal: m.animal, avatar: m.avatar)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(m.displayName).font(.body.bold())
                                        Text("@" + m.username + (m.animal.map { " · " + t.animal($0) } ?? "")).font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                                    }
                                    Spacer(minLength: 0)
                                    if m.todo {
                                        Text(t("pf.fam.todo")).font(.caption).padding(.horizontal, 8).padding(.vertical, 3)
                                            .background(Capsule().fill(brand.themeColor.opacity(0.18))).foregroundStyle(brand.themeColor)
                                    }
                                }
                            }
                        }
                    }
                }
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .navigationTitle(t("pf.fam.title")).navigationBarTitleDisplayMode(.inline)
        .task { await store.loadMembers() }
    }
}

// MARK: - 家庭共享设置（H4）

struct FamilySharingView: View {
    let store: FamilyStore; let t: FamilyText
    var body: some View {
        Group {
            if let items = store.sharing {
                if store.error != nil {
                    VStack(spacing: 12) {
                        Text(t("pf.saveFail")).foregroundStyle(.secondary)
                        KitCapsule(t("common.retry"), icon: "arrow.clockwise") { Task { await store.loadSharing() } }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if items.isEmpty {
                    Text(t("familyShare.empty")).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    Form {
                        Section { } footer: { Text(t("familyShare.note")) }
                        ForEach(items) { m in
                            Section(m.displayName) {
                                ForEach(["posts", "library"], id: \.self) { lv in
                                    Button { Task { await store.setSharing(m.userId, lv) } } label: {
                                        HStack { Text(t("familyShare." + lv)).foregroundStyle(.primary); Spacer(); if m.level == lv { Image(systemName: "checkmark") } }
                                    }
                                }
                            }
                        }
                    }
                }
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .navigationTitle(t("familyShare.title")).navigationBarTitleDisplayMode(.inline)
        .task { await store.loadSharing() }
    }
}

// MARK: - 首次选动物页（H5）

struct FamilyGateView: View {
    let store: FamilyStore; let uid: Int; let t: FamilyText; let done: () -> Void
    @State private var sel: String?
    @State private var avatar: FamilyAvatarRef?
    @State private var item: PhotosPickerItem?
    @State private var busy = false
    @Environment(PageBrand.self) private var brand

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Label(t("pf.pick.again"), systemImage: "info.circle").font(.subheadline.bold())
                    Text(t("pf.pick.sub")).font(.footnote).foregroundStyle(.secondary)
                    FamilyAnimalGrid(selected: sel, t: t) { sel = $0 }.padding(-16)
                    PhotosPicker(selection: $item, matching: .images) {
                        Label(t("pf.pick.upload"), systemImage: "photo").frame(minHeight: 44)
                    }.buttonStyle(.bordered).buttonBorderShape(.capsule)
                    if avatar != nil { Text(t("pf.avatar.set")).font(.footnote).foregroundStyle(.secondary) }
                    if sel == nil && avatar == nil { Text(t("pf.pick.need")).font(.footnote).foregroundStyle(.secondary) }
                }
                .frame(maxWidth: 608).frame(maxWidth: .infinity).padding(.horizontal, 16)
            }
            .navigationTitle(t("pf.pick.title")).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(t("common.done")) { commit() }.disabled((sel == nil && avatar == nil) || busy)
                }
            }
            .onChange(of: item) { _, it in
                guard let it else { return }
                Task {
                    if let d = try? await it.loadTransferable(type: Data.self), let r = await store.uploadAvatar(d, mime: it.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg") { avatar = r }
                    else { store.message = t("pf.saveFail") }
                }
            }
        }
        .interactiveDismissDisabled()
        .tint(brand.themeColor)
    }

    private func commit() {
        var body: [String: FJ] = [:]
        if let sel { body["animal"] = .s(sel) }
        if let avatar { body["avatar"] = .o(["imageId": .s(avatar.imageId)]) }
        busy = true
        Task {
            defer { busy = false }
            if await store.save(uid, body) { done() } else { store.message = t("pf.saveFail") }
        }
    }
}

extension FamilyCell: Hashable {
    func hash(into h: inout Hasher) { h.combine(personId) }
}
