import DigitaqChatKit
import DigitaqNativeKit
import SwiftUI

// 共享相册：列表（封面、名称、张数、我的角色）；点一个展开成员与角色；相册里的照片、地图、邀请在网页里（「在网页里打开」）。
struct SharedAlbumsView: View {
    let t: LText
    @State private var state: LibLoad<[LibAlbum]> = .loading
    @State private var scope = "shared"
    @Environment(\.nativeShell) private var shell
    private let api = NWEBNative.api

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: KitChrome.gapInGroup) {
                KitCapsule(t("alShared"), tint: scope == "shared" ? .accentColor : nil) { scope = "shared"; Task { await load() } }
                KitCapsule(t("alMine"), tint: scope == "mine" ? .accentColor : nil) { scope = "mine"; Task { await load() } }
                Spacer()
            }.padding(.horizontal, KitChrome.margin).padding(.vertical, 8)
            switch state {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let e): LibProblem(error: e, t: t) { Task { await load() } }
            case .ready(let albums):
                if albums.isEmpty { ContentUnavailableView(t("empty"), systemImage: "rectangle.stack") }
                else {
                    List(albums) { a in
                        DisclosureGroup {
                            ForEach(a.members ?? [], id: \.id) { m in
                                LabeledContent(m.name ?? "—", value: roleName(m.role))
                            }
                            KitCapsule(t("alOpenWeb"), icon: "globe") { shell.openWeb("/") }
                        } label: {
                            HStack(spacing: 12) {
                                LibThumb(path: a.cover?.thumb).frame(width: 56, height: 56)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(a.name).lineLimit(1)
                                    Text(t.fmt("alPhotos", a.count) + " · " + roleName(a.role)).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle(t("albums"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func roleName(_ r: String) -> String { t(r == "owner" ? "alOwner" : (r == "editor" ? "alEditor" : "alViewer")) }

    private func load() async {
        do { state = .ready(try await api.get("/api/photos/albums", query: ["scope": scope], as: LibAlbumList.self).items) }
        catch let e as PageAPIError { state = .failed(e) } catch { state = .failed(.network) }
    }
}
