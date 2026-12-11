import DigitaqNativeKit
import PhotosUI
import SwiftUI

// NWEB 发动态（T-432，结构树 D3/D3.1）：窄档全屏 sheet、中宽档居中面板由系统 .sheet 按档位给；
// 内容：正文 TextEditor → 媒体格 LazyVGrid（选图、上传进度、移除）→ 可见范围 → 共同编辑者（选人 sheet）。
struct PostComposerView: View {
    let onPosted: (String?) -> Void
    let onClose: () -> Void
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var store = PostComposerStore()
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var choosing = false

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var s: PDText { PDText(lang: lang) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    ZStack(alignment: .topLeading) {
                        TextEditor(text: $store.text).frame(minHeight: 140).scrollContentBackground(.hidden)
                        if store.text.isEmpty { Text(s.placeholder).foregroundStyle(.tertiary).padding(.top, 8).padding(.leading, 5).allowsHitTesting(false) }
                    }
                    .padding(10).background(RoundedRectangle(cornerRadius: 16).fill(.quaternary))

                    media
                    PhotosPicker(selection: $pickerItems, maxSelectionCount: 20, matching: .any(of: [.images, .videos])) {
                        Label(s.addMedia, systemImage: "photo.on.rectangle.angled")
                            .padding(.horizontal, 16).frame(minHeight: 44).background(Capsule().fill(.quaternary))
                    }

                    HStack {
                        Text(s.visibility)
                        Spacer()
                        Menu {
                            Picker(s.visibility, selection: $store.visibility) {
                                Text(s.vPrivate).tag("private")
                                Text(s.vWorkspace).tag("workspace")
                                if !store.disallowPublic { Text(s.vPublic).tag("public") }
                            }
                        } label: {
                            Label(s.visibilityName(store.visibility), systemImage: "chevron.up.chevron.down")
                                .labelStyle(.titleAndIcon).padding(.horizontal, 14).frame(minHeight: 36).background(Capsule().fill(.quaternary))
                        }
                    }
                    HStack {
                        Text(s.coeditors)
                        Spacer()
                        Button { choosing = true } label: {
                            Text(store.chosen.isEmpty ? "—" : store.members.filter { store.chosen.contains($0.userId) }.compactMap(\.displayName).joined(separator: ", "))
                                .lineLimit(1).padding(.horizontal, 14).frame(minHeight: 36).background(Capsule().fill(.quaternary))
                        }.buttonStyle(.plain)
                    }
                    if let e = store.failure { Text(e == "empty_post" ? s.emptyPost : s.failed).font(.footnote).foregroundStyle(.red) }
                }
                .padding(16)
            }
            .navigationTitle(s.newPost).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(s.cancel, action: onClose) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(store.uploading ? s.uploading : s.publish) { Task { if let id = await store.publish() { onPosted(id) } } }
                        .disabled(!store.canPublish).fontWeight(.semibold)
                }
            }
            .sheet(isPresented: $choosing) { coeditorList }
        }
        .tint(brand.themeColor)
        .task { await store.loadOptions(me: session.user?.id) }
        .onChange(of: pickerItems) { _, items in
            guard !items.isEmpty else { return }
            pickerItems = []
            Task { await store.add(items) }
        }
    }

    // D3.1
    @ViewBuilder private var media: some View {
        if !store.picked.isEmpty {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 88), spacing: 8)], spacing: 8) {
                ForEach(store.picked) { p in
                    ZStack {
                        Rectangle().fill(.quaternary)
                        if let t = p.thumb { Image(uiImage: t).resizable().scaledToFill() }
                        else { Image(systemName: p.isVideo ? "video" : "photo").foregroundStyle(.secondary) }
                        if p.state == .uploading { Color.black.opacity(0.35); ProgressView().tint(.white) }
                        if p.state == .failed { Color.black.opacity(0.45); Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.white) }
                    }
                    .aspectRatio(1, contentMode: .fit).clipShape(RoundedRectangle(cornerRadius: 12))
                    .overlay(alignment: .topTrailing) {
                        Button { store.remove(p) } label: { Image(systemName: "xmark.circle.fill").font(.title3).symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6)) }
                            .padding(4).accessibilityLabel(Text(s.delete))
                    }
                }
            }
        }
    }

    private var coeditorList: some View {
        NavigationStack {
            List {
                Section { ForEach(store.members) { m in
                    Button {
                        if store.chosen.contains(m.userId) { store.chosen.remove(m.userId) } else { store.chosen.insert(m.userId) }
                    } label: {
                        HStack { Text(m.displayName ?? "#\(m.userId)"); Spacer()
                            if store.chosen.contains(m.userId) { Image(systemName: "checkmark").foregroundStyle(brand.themeColor) } }
                    }.foregroundStyle(.primary)
                } } footer: { Text(store.members.isEmpty ? s.coeditorsNone : s.coeditorsNote) }
            }
            .navigationTitle(s.coeditors).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(s.done) { choosing = false } } }
        }
        .presentationDetents([.medium, .large])
    }
}
