import DigitaqNativeKit
import SwiftUI

// 伙伴照片库：「共享给你的」可选是否显示在时间线；「你共享的」可移除。添加伙伴要选用户，本页不做（网页里做）。
struct PartnersView: View {
    let t: LText
    @State private var state: LibLoad<(with: [LibPartner], by: [LibPartner])> = .loading
    @State private var errorText: String?
    private let api = NWEBNative.api

    var body: some View {
        Group {
            switch state {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let e): LibProblem(error: e, t: t) { Task { await load() } }
            case .ready(let p):
                if p.with.isEmpty && p.by.isEmpty { ContentUnavailableView(t("ptEmpty"), systemImage: "person.2") }
                else {
                    List {
                        if let errorText { Text(errorText).foregroundStyle(.red) }
                        if !p.with.isEmpty {
                            Section(t("ptTheirs")) {
                                ForEach(p.with) { x in
                                    Toggle(isOn: Binding(get: { x.inTimeline ?? false }, set: { v in Task { await setTimeline(x, v) } })) {
                                        VStack(alignment: .leading) { Text(x.name ?? "—"); Text(t("ptTimeline")).font(.caption).foregroundStyle(.secondary) }
                                    }
                                }
                            }
                        }
                        if !p.by.isEmpty {
                            Section(t("ptMine")) {
                                ForEach(p.by) { x in
                                    Text(x.name ?? "—").swipeActions { Button(t("ptRemove"), role: .destructive) { Task { await remove(x) } } }
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle(t("partners"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            async let w: [LibPartner] = api.get("/api/photos/partners", query: ["direction": "shared-with"])
            async let b: [LibPartner] = api.get("/api/photos/partners", query: ["direction": "shared-by"])
            state = .ready((try await w, try await b))
        } catch let e as PageAPIError { state = .failed(e) } catch { state = .failed(.network) }
    }

    private struct TimelineBody: Encodable { let inTimeline: Bool }
    private func setTimeline(_ p: LibPartner, _ v: Bool) async {
        errorText = nil
        do { _ = try await api.send("PUT", "/api/photos/partners/\(p.id)", body: TimelineBody(inTimeline: v), as: EmptyReply.self) }
        catch let e as PageAPIError { errorText = e.message(t) } catch { errorText = t("failed") }
        await load()
    }
    private func remove(_ p: LibPartner) async {
        errorText = nil
        do { _ = try await api.send("DELETE", "/api/photos/partners/\(p.id)", as: EmptyReply.self) }
        catch let e as PageAPIError { errorText = e.message(t) } catch { errorText = t("failed") }
        await load()
    }
}
