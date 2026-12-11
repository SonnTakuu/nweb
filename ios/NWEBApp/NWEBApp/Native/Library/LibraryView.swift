import DigitaqNativeKit
import SwiftUI

// NWEB「资料库与相册同步」原生版（T-432）。编号照 结构树.md：
// L1 NavigationStack（资料库及其二级页：锁定、标签、重复项、伙伴）＋ L1.1 ScrollView（List）；L1.2 锁定页照片格 ＝ LazyVGrid ＋ 视频角标；
// L2 重复项缩略图上的叠层；L4 Sheet（新建标签、解锁表单）＝ SwiftUI .sheet / alert；照片备份页＝ BackupEngine 的状态与设置。
// 未做：L3 分享相册地图、L5 人脸编辑器、P1 手机上已删除照片的待确认清单（见交回「没做的」）。
// 用词：服务名取实例设置（PageBrand）；其余固定词见 LibraryText。主题色取实例设置（environment tint）。

struct LibraryView: View {
    @Environment(PageBrand.self) private var brand
    @Environment(PageAccount.self) private var session
    @State private var access: LibLoad<LibraryAccess> = .loading

    private var lang: String { session.user?.lang ?? brand.config?.defaultLang ?? "en" }
    private var t: LText { LText(lang: lang) }

    var body: some View {
        NativePageFrame(t("library")) {
            Group {
                switch access {
                case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .failed(let e): LibProblem(error: e, t: t) { Task { await load() } }
                case .ready(let a): home(a)
                }
            }
            .navigationDestination(for: LibRoute.self) { r in
                switch r {
                case .sync: PhotoBackupView(t: t)
                case .locked: LockedFolderView(t: t)
                case .tags: TagsView(t: t)
                case .duplicates: DuplicatesView(t: t)
                case .partners: PartnersView(t: t)
                case .albums: SharedAlbumsView(t: t)
                }
            }
        }
        .task { await load() }
    }

    enum LibRoute: Hashable { case sync, locked, tags, duplicates, partners, albums }

    private func home(_ a: LibraryAccess) -> some View {
        List {
            Section {
                // 备份只在 App 里有（网页同）；功能开关来自 photos.features。
                if a.has("backup") { row(.sync, "arrow.up.circle", t("sync")) }
                if a.has("locked") { row(.locked, "lock", t("locked")) }
                if a.has("tags") { row(.tags, "tag", t("tags")) }
                if a.has("duplicates") { row(.duplicates, "square.on.square", t("duplicates")) }
                if a.has("partners") { row(.partners, "person.2", t("partners")) }
                if a.has("sharedAlbums") || a.has("albums") { row(.albums, "rectangle.stack.person.crop", t("albums")) }
            } footer: {
                if !a.isImmich { Text(t("noSource")) }
            }
        }
    }

    private func row(_ r: LibRoute, _ icon: String, _ title: String) -> some View {
        NavigationLink(value: r) { Label(title, systemImage: icon) }
    }

    private func load() async {
        access = .loading
        await session.refresh()
        do { access = .ready(try await NWEBNative.api.get("/api/media/config")) }
        catch let e as PageAPIError { access = .failed(e) }
        catch { access = .failed(.network) }
    }
}
