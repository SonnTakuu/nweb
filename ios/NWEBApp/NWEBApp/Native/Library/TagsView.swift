import DigitaqNativeKit
import SwiftUI

// 标签：列表（后端回的 value 是带 / 的全路径，按层缩进）、新建、重命名、删除。给照片打标签在看图页，不在这里。
struct TagsView: View {
    let t: LText
    @State private var state: LibLoad<[LibTag]> = .loading
    @State private var newName = ""
    @State private var adding = false
    @State private var renaming: LibTag?
    @State private var renameText = ""
    @State private var deleting: LibTag?
    @State private var errorText: String?
    private let api = NWEBNative.api

    var body: some View {
        Group {
            switch state {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let e): LibProblem(error: e, t: t) { Task { await load() } }
            case .ready(let tags):
                if tags.isEmpty { ContentUnavailableView(t("tgEmpty"), systemImage: "tag") }
                else {
                    List {
                        if let errorText { Text(errorText).foregroundStyle(.red) }
                        ForEach(tags) { tag in
                            let depth = tag.value.split(separator: "/").count - 1
                            Label(tag.name, systemImage: "tag")
                                .padding(.leading, CGFloat(depth) * 16)
                                .swipeActions {
                                    Button(t("delete"), role: .destructive) { deleting = tag }
                                    Button(t("tgRename")) { renameText = tag.name; renaming = tag }.tint(.accentColor)
                                }
                        }
                    }
                }
            }
        }
        .navigationTitle(t("tags"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .primaryAction) { KitRoundButton("plus", label: t("tgNew")) { newName = ""; adding = true } } }
        .alert(t("tgNew"), isPresented: $adding) {
            TextField(t("tgName"), text: $newName)
            Button(t("cancel"), role: .cancel) {}
            Button(t("add")) { Task { await create() } }
        }
        .alert(t("tgRename"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField(t("tgName"), text: $renameText)
            Button(t("cancel"), role: .cancel) {}
            Button(t("save")) { Task { await rename() } }
        }
        .confirmationDialog(t("tgDelConfirm"), isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
            Button(t("delete"), role: .destructive) { Task { await remove() } }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do { state = .ready(try await api.get("/api/photos/tags", as: LibTagList.self).items) }
        catch let e as PageAPIError { state = .failed(e) } catch { state = .failed(.network) }
    }

    private struct NameBody: Encodable { let name: String }
    private func create() async {
        let n = newName.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty else { return }
        await act { _ = try await api.send("POST", "/api/photos/tags", body: NameBody(name: n), as: EmptyReply.self) }
    }
    private func rename() async {
        guard let tag = renaming else { return }
        let n = renameText.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty else { return }
        await act { _ = try await api.send("PUT", "/api/photos/tags/\(tag.id)", body: NameBody(name: n), as: EmptyReply.self) }
    }
    private func remove() async {
        guard let tag = deleting else { return }
        await act { _ = try await api.send("DELETE", "/api/photos/tags/\(tag.id)", as: EmptyReply.self) }
    }
    private func act(_ op: () async throws -> Void) async {
        errorText = nil
        do { try await op() } catch let e as PageAPIError { errorText = e.message(t) } catch { errorText = t("failed") }
        await load()
    }
}
