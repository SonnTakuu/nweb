import DigitaqChatKit
import DigitaqNativeKit
import Photos
import SwiftUI
import UIKit

// 相册同步设置与进度（同步引擎 BackupEngine 已是原生，这里只做界面；设置项与网页「照片备份」页、BackupSettingsPage 注入的三项同一批）。
// 数据：BackupEngine.shared 的 status / albums / configure / setPaused / start / retry / reorganizeAlbums，不经网页桥。

@MainActor @Observable
final class BackupModel {
    struct Counts { var total = 0, done = 0, skipped = 0, queued = 0, uploading = 0, failed = 0 }
    struct Album: Identifiable { let id: String; let title: String; let count: Int; let kind: String; let include: Bool; let sync: Bool }

    var enabled = false
    var paused = false
    var permission = "undetermined"
    var phase = "idle"
    var blockedBy: String?
    var accountName: String?
    var counts = Counts()
    var current: (name: String, sent: Int, size: Int)?
    var bytesPerSec = 0
    var wifiOnly = true
    var photosCellular = false
    var videosCellular = false
    var chargingOnly = false
    var delay = 0
    var syncOn = false
    var syncInclude: [String] = []
    var include: [String] = ["all"]
    var albums: [Album] = []
    var reorganizing = false
    var loaded = false

    private let engine = BackupEngine.shared

    func refresh() async {
        let s: [String: Any] = await withCheckedContinuation { c in engine.status { d in DispatchQueue.main.async { c.resume(returning: d) } } }
        apply(s)
        if permission == "authorized" || permission == "limited" {
            let a: [String: Any] = await withCheckedContinuation { c in engine.albums { d in DispatchQueue.main.async { c.resume(returning: d) } } }
            albums = (a["albums"] as? [[String: Any]] ?? []).map {
                Album(id: $0["id"] as? String ?? "", title: $0["title"] as? String ?? "", count: $0["count"] as? Int ?? 0,
                      kind: $0["kind"] as? String ?? "", include: $0["selection"] as? String == "include", sync: $0["syncSelection"] as? String == "include")
            }
        }
        loaded = true
    }

    private func apply(_ s: [String: Any]) {
        enabled = s["enabled"] as? Bool ?? false
        paused = s["paused"] as? Bool ?? false
        permission = s["permission"] as? String ?? "undetermined"
        phase = s["phase"] as? String ?? "idle"
        blockedBy = s["blockedBy"] as? String
        accountName = (s["account"] as? [String: Any])?["name"] as? String
        let c = s["counts"] as? [String: Any] ?? [:]
        counts = Counts(total: c["total"] as? Int ?? 0, done: c["done"] as? Int ?? 0, skipped: c["skipped"] as? Int ?? 0,
                        queued: c["queued"] as? Int ?? 0, uploading: c["uploading"] as? Int ?? 0, failed: c["failed"] as? Int ?? 0)
        if let cur = (s["current"] as? [[String: Any]])?.first {
            current = (cur["name"] as? String ?? "", cur["sent"] as? Int ?? 0, cur["size"] as? Int ?? 0)
        } else { current = nil }
        bytesPerSec = s["bytesPerSec"] as? Int ?? 0
        let st = s["settings"] as? [String: Any] ?? [:]
        wifiOnly = st["wifiOnly"] as? Bool ?? true
        photosCellular = st["photosCellular"] as? Bool ?? false
        videosCellular = st["videosCellular"] as? Bool ?? false
        chargingOnly = st["chargingOnly"] as? Bool ?? false
        delay = st["delaySeconds"] as? Int ?? 0
        include = st["include"] as? [String] ?? ["all"]
        let sync = st["albumSync"] as? [String: Any] ?? [:]
        syncOn = sync["enabled"] as? Bool ?? false
        syncInclude = sync["include"] as? [String] ?? []
    }

    func configure(_ p: [String: Any]) async {
        let s: [String: Any] = await withCheckedContinuation { c in
            engine.configure(p, origin: ShellConfig.serverOrigin.absoluteString) { d in DispatchQueue.main.async { c.resume(returning: d) } }
        }
        apply(s)
        await refresh()
    }
    func setPaused(_ v: Bool) async {
        _ = await withCheckedContinuation { (c: CheckedContinuation<[String: Any], Never>) in engine.setPaused(v, done: { d in c.resume(returning: d) }) }
        await refresh()
    }
    func retry() async {
        _ = await withCheckedContinuation { (c: CheckedContinuation<[String: Any], Never>) in engine.retry(ids: nil) { d in c.resume(returning: d) } }
        await refresh()
    }
    func requestPermission() async {
        _ = await withCheckedContinuation { (c: CheckedContinuation<[String: Any], Never>) in engine.requestPermission { d in c.resume(returning: d) } }
        await refresh()
    }
    func reorganize() async {
        reorganizing = true
        _ = await withCheckedContinuation { (c: CheckedContinuation<[String: Any], Never>) in engine.reorganizeAlbums { d in c.resume(returning: d) } }
        reorganizing = false
        await refresh()
    }
}

struct PhotoBackupView: View {
    let t: LText
    @State private var m = BackupModel()
    @Environment(\.openURL) private var openURL

    var body: some View {
        List {
            Section {
                Toggle(t("bkOn"), isOn: Binding(get: { m.enabled }, set: { v in Task { await m.configure(["enabled": v]) } }))
                    .disabled(m.permission == "denied" || m.permission == "restricted")
                permissionRow
                if let a = m.accountName { LabeledContent(t("bkAccount"), value: a) }
            }

            if m.enabled {
                progressSection
                Section(t("bkNetwork")) {
                    Toggle(t("bkWifi"), isOn: network("wifiOnly", m.wifiOnly))
                    if !m.wifiOnly {
                        Toggle(t("bkPhotosCell"), isOn: network("photosCellular", m.photosCellular))
                        Toggle(t("bkVideosCell"), isOn: network("videosCellular", m.videosCellular))
                    }
                    Toggle(t("bkCharging"), isOn: Binding(get: { m.chargingOnly }, set: { v in Task { await m.configure(["chargingOnly": v]) } }))
                }
                Section {
                    Picker(t("bkDelay"), selection: Binding(get: { m.delay }, set: { v in Task { await m.configure(["delaySeconds": v]) } })) {
                        Text(t("bkNowOpt")).tag(0)
                        ForEach([5, 15, 30], id: \.self) { Text(t.fmt("bkMin", $0)).tag($0 * 60) }
                        Text(t("bkHour")).tag(3600)
                    }
                }
                if !m.albums.isEmpty { backupAlbums }
                albumSync
            }
        }
        .navigationTitle(t("sync"))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            // 进度：引擎在跑时每 2 秒读一次状态（引擎本身是后台会话，界面只读）。
            while !Task.isCancelled {
                await m.refresh()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func network(_ key: String, _ value: Bool) -> Binding<Bool> {
        Binding(get: { value }, set: { v in
            Task {
                var n: [String: Bool] = ["wifiOnly": m.wifiOnly, "photosCellular": m.photosCellular, "videosCellular": m.videosCellular]
                n[key] = v
                await m.configure(["network": n])
            }
        })
    }

    @ViewBuilder private var permissionRow: some View {
        switch m.permission {
        case "authorized", "limited":
            LabeledContent(t("bkPerm"), value: t("bkGranted"))
        case "denied", "restricted":
            VStack(alignment: .leading, spacing: 8) {
                LabeledContent(t("bkPerm"), value: "")
                Text(t("bkDenied")).font(.footnote).foregroundStyle(.secondary)
                KitCapsule(t("bkGrant"), icon: "gearshape") {
                    if let u = URL(string: UIApplication.openSettingsURLString) { openURL(u) }
                }
            }
        default:
            HStack { Text(t("bkPerm")); Spacer(); KitCapsule(t("bkGrant")) { Task { await m.requestPermission() } } }
        }
    }

    private var progressSection: some View {
        Section(t("bkProgress")) {
            let c = m.counts
            if c.total > 0 {
                ProgressView(value: Double(c.done + c.skipped), total: Double(max(1, c.total)))
                    .accessibilityLabel(t("bkProgress"))
            }
            LabeledContent(t("bkDone"), value: "\(c.done)")
            LabeledContent(t("bkUploading"), value: "\(c.uploading)")
            LabeledContent(t("bkQueued"), value: "\(c.queued)")
            if c.skipped > 0 { LabeledContent(t("bkSkipped"), value: "\(c.skipped)") }
            if c.failed > 0 { LabeledContent(t("bkFailed"), value: "\(c.failed)").foregroundStyle(.red) }
            if let cur = m.current {
                VStack(alignment: .leading, spacing: 4) {
                    Text(cur.name).font(.footnote).lineLimit(1)
                    if cur.size > 0 { ProgressView(value: Double(cur.sent), total: Double(cur.size)) }
                    if m.bytesPerSec > 0 {
                        Text(t.fmt("bkSpeed", ByteCountFormatter.string(fromByteCount: Int64(m.bytesPerSec), countStyle: .file)))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if let b = m.blockedBy { Text(t.fmt("bkBlocked", b)).font(.footnote).foregroundStyle(.secondary) }
            HStack(spacing: KitChrome.gapInGroup) {
                KitCapsule(t(m.paused ? "bkResume" : "bkPause"), icon: m.paused ? "play.fill" : "pause.fill") { Task { await m.setPaused(!m.paused) } }
                if c.failed > 0 { KitCapsule(t("bkRetry"), icon: "arrow.clockwise") { Task { await m.retry() } } }
            }
        }
    }

    private var backupAlbums: some View {
        Section(t("bkWhich")) {
            ForEach(m.albums) { a in
                Toggle(isOn: Binding(get: { a.id == "all" ? m.include.contains("all") : m.include.contains(a.id) }, set: { v in
                    Task {
                        var inc = m.include.filter { $0 != "all" || a.id == "all" }
                        if a.id == "all" { inc = v ? ["all"] : [] }
                        else if v { inc.removeAll { $0 == "all" }; inc.append(a.id) }
                        else { inc.removeAll { $0 == a.id } }
                        if inc.isEmpty { inc = ["all"] }
                        await m.configure(["albums": ["include": inc]])
                    }
                })) {
                    HStack { Text(a.id == "all" ? t("bkAll") : a.title); Spacer(); Text("\(a.count)").foregroundStyle(.secondary) }
                }
            }
        }
    }

    @ViewBuilder private var albumSync: some View {
        Section {
            Toggle(t("bkAlbumSync"), isOn: Binding(get: { m.syncOn }, set: { v in Task { await m.configure(["albumSync": ["enabled": v, "include": m.syncInclude]]) } }))
        } footer: { Text(t("bkAlbumNote")) }
        if m.syncOn {
            Section(t("bkAlbumPick")) {
                let local = m.albums.filter { $0.kind == "user" || $0.kind == "shared" }
                if local.isEmpty { Text(t("bkNoLocal")).foregroundStyle(.secondary) }
                ForEach(local) { a in
                    Toggle(isOn: Binding(get: { m.syncInclude.contains(a.id) }, set: { v in
                        Task {
                            var ids = m.syncInclude
                            if v { if !ids.contains(a.id) { ids.append(a.id) } } else { ids.removeAll { $0 == a.id } }
                            await m.configure(["albumSync": ["enabled": true, "include": ids]])
                        }
                    })) { HStack { Text(a.title); Spacer(); Text("\(a.count)").foregroundStyle(.secondary) } }
                }
            }
            Section {
                KitCapsule(t(m.reorganizing ? "bkReorging" : "bkReorg"), icon: "square.stack.3d.up") { Task { await m.reorganize() } }
                    .disabled(m.reorganizing || m.syncInclude.isEmpty)
            }
        }
    }
}
