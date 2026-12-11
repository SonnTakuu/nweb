import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// 重复项：每组一排缩略图（L2：缩略图上叠勾选与文件名），默认勾选后端建议保留的；「清理其余副本」只提交这一组。
struct DuplicatesView: View {
    let t: LText
    @State private var state: LibLoad<[LibDupGroup]> = .loading
    @State private var keep: [String: Set<String>] = [:]
    @State private var busy: String?
    @State private var message: String?
    private let api = NWEBNative.api

    var body: some View {
        Group {
            switch state {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let e): LibProblem(error: e, t: t) { Task { await load() } }
            case .ready(let groups):
                if groups.isEmpty { ContentUnavailableView(t("dpEmpty"), systemImage: "square.on.square") }
                else {
                    List {
                        Section { if let message { Text(message) } } footer: { Text(t("dpHint")) }
                        ForEach(groups) { g in group(g) }
                    }
                }
            }
        }
        .navigationTitle(t("duplicates"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func group(_ g: LibDupGroup) -> some View {
        let kept = keep[g.id] ?? []
        return Section(t.fmt("dpGroup", g.assets.count)) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: KitChrome.gapInGroup) {
                    ForEach(g.assets) { a in
                        Button { toggle(g, a.id) } label: {
                            LibThumb(path: "/api/photos/\(a.id)/image?size=thumb")
                                .frame(width: 110, height: 110)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(alignment: .topTrailing) {
                                    Image(systemName: kept.contains(a.id) ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(kept.contains(a.id) ? Color.accentColor : .white).padding(6).shadow(radius: 2)
                                }
                                .overlay(alignment: .bottomLeading) {
                                    Text(a.name).font(.caption2).lineLimit(1).foregroundStyle(.white).padding(.horizontal, 6).padding(.vertical, 4)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(.black.opacity(0.4))
                                }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(a.name)
                        .accessibilityAddTraits(kept.contains(a.id) ? .isSelected : [])
                    }
                }
            }
            KitCapsule(t("dpResolve"), icon: "trash") { Task { await resolve(g) } }
                .disabled(busy != nil || kept.isEmpty || kept.count == g.assets.count)
        }
    }

    private func toggle(_ g: LibDupGroup, _ id: String) {
        var s = keep[g.id] ?? []
        if s.contains(id) { s.remove(id) } else { s.insert(id) }
        keep[g.id] = s
    }

    private func load() async {
        do {
            let groups = try await api.get("/api/photos/duplicates", as: LibDupList.self).items
            for g in groups where keep[g.id] == nil {
                keep[g.id] = Set(g.suggestedKeepAssetIds ?? g.assets.prefix(1).map(\.id))
            }
            state = .ready(groups)
        } catch let e as PageAPIError { state = .failed(e) } catch { state = .failed(.network) }
    }

    private func resolve(_ g: LibDupGroup) async {
        let kept = keep[g.id] ?? []
        let body = LibDupResolve(groups: [.init(duplicateId: g.id, keepAssetIds: g.assets.map(\.id).filter(kept.contains),
                                                trashAssetIds: g.assets.map(\.id).filter { !kept.contains($0) })])
        busy = g.id; defer { busy = nil }
        do {
            _ = try await api.send("POST", "/api/photos/duplicates/resolve", body: body, as: EmptyReply.self)
            message = t("dpDone")
        } catch let e as PageAPIError { message = e.message(t) } catch { message = t("failed") }
        await load()
    }
}
