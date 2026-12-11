import DigitaqNativeKit
import SwiftUI

// L1／L1.2 上锁文件夹：状态（要不要设 PIN、要不要 Immich 密码）→ 解锁 → 按月取的照片格（LazyVGrid，视频带角标）→ 立即上锁。
// 解锁态挂在网页会话上（后端按 nweb_sid 记），原生与网页共用。PIN 和密码只在本页内存里，不落盘、不写日志。

@MainActor @Observable
final class LockedModel {
    var status: LibLoad<LockStatus> = .loading
    var items: [LockItem] = []
    var months: [LockBuckets.B] = []
    var page = 0
    var loadingMore = false
    var errorText: String?
    var working = false
    private let api = NWEBNative.api

    func load() async {
        status = .loading; items = []; months = []; page = 0
        do {
            let s: LockStatus = try await api.get("/api/photos/locked/status")
            status = .ready(s)
            if s.unlocked { try await loadItems() }
        } catch let e as PageAPIError { status = .failed(e) } catch { status = .failed(.network) }
    }

    private func loadItems() async throws {
        let b: LockBuckets = try await api.get("/api/photos/locked")
        months = b.buckets; items = []; page = 0
        try await more()
    }

    func more() async throws {
        guard !loadingMore, page < months.count, let key = months[page].key else { return }
        loadingMore = true; defer { loadingMore = false }
        let m: LockMonth = try await api.get("/api/photos/locked/\(key)")
        items += m.items; page += 1
    }

    func submit(pin: String, password: String, setup: Bool, t: LText) async {
        working = true; errorText = nil; defer { working = false }
        let body = LockPinBody(pinCode: pin.isEmpty ? nil : pin, password: password.isEmpty ? nil : password)
        do {
            let _: LockStatus = try await api.send("POST", setup ? "/api/photos/locked/pin" : "/api/photos/locked/unlock", body: body)
            await load()
        } catch let e as PageAPIError {
            if e.apiCode == "locked_pin_required", case .ready(let s) = status {
                status = .ready(LockStatus(pinConfigured: false, needsPassword: false, unlocked: false, expiresAt: s.expiresAt)); return
            }
            errorText = e.message(t)
        } catch { errorText = t("failed") }
    }

    func lock() async {
        _ = try? await api.send("POST", "/api/photos/locked/lock", as: LockStatus.self)
        await load()
    }
}

struct LockedFolderView: View {
    let t: LText
    @State private var m = LockedModel()
    @State private var pin = ""
    @State private var password = ""
    @Environment(\.pageTier) private var tier

    var body: some View {
        Group {
            switch m.status {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let e): LibProblem(error: e, t: t) { Task { await m.load() } }
            case .ready(let s): s.unlocked ? AnyView(grid) : AnyView(form(s))
            }
        }
        .navigationTitle(t("locked"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if case .ready(let s) = m.status, s.unlocked {
                ToolbarItem(placement: .primaryAction) { KitRoundButton("lock.fill", label: t("lkLock")) { Task { await m.lock() } } }
            }
        }
        .task { await m.load() }
    }

    private func form(_ s: LockStatus) -> some View {
        let setup = s.pinConfigured == false
        return Form {
            Section {
                SecureField(t("lkPin"), text: $pin).keyboardType(.numberPad).textContentType(.oneTimeCode)
                    .onChange(of: pin) { _, v in pin = String(v.filter(\.isNumber).prefix(6)) }
                if s.needsPassword == true || s.pinConfigured == nil {
                    SecureField(t("lkPassword"), text: $password).textContentType(.password)
                }
            } footer: {
                if s.needsPassword == true || s.pinConfigured == nil { Text(t("lkReauth")) }
                if let e = m.errorText { Text(e).foregroundStyle(.red) }
            }
            Section {
                KitCapsule(t(setup ? "lkSetup" : "lkUnlock"), icon: "lock.open") {
                    Task { await m.submit(pin: pin, password: password, setup: setup, t: t); pin = ""; password = "" }
                }
                .disabled(m.working || pin.count != 6)
            }
        }
    }

    private var columns: [GridItem] {
        let n = tier.width == .narrow ? 3 : (tier.width == .medium ? 5 : 7)
        return Array(repeating: GridItem(.flexible(), spacing: 2), count: n)
    }

    private var grid: some View {
        Group {
            if m.items.isEmpty {
                ContentUnavailableView(t("lkEmpty"), systemImage: "lock", description: Text(t("lkEmptyHint")))
            } else {
                ScrollView {
                    LazyVGrid(columns: columns, spacing: 2) {
                        ForEach(m.items) { it in
                            LibThumb(path: it.thumb)
                                .aspectRatio(1, contentMode: .fit)
                                .overlay(alignment: .bottomTrailing) {
                                    if it.kind == "video" { Image(systemName: "video.fill").font(.caption).foregroundStyle(.white).padding(4).shadow(radius: 2) }
                                }
                                .accessibilityLabel(it.kind == "video" ? t("lkVideo") : "")
                                .task { if it.id == m.items.last?.id { try? await m.more() } }
                        }
                    }
                    .padding(.horizontal, 2)
                }
            }
        }
    }
}
