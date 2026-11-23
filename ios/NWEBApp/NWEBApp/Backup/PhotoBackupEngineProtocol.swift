import Foundation

// 协议 `PhotoBackupEngine`、`BackupStatus`、`BackupRunResult` 在快捷指令线的 Intents/PhotoBackup.swift（13 §5.9）。
// 这里把真引擎接到那个接口上；`PhotoBackup.engine` 已指向 `BackupEngine.shared`。

/// 真引擎接到快捷指令的接口上。
extension BackupEngine: PhotoBackupEngine {
    func status() async -> BackupStatus {
        await withCheckedContinuation { c in
            status { d in
                let blocked = d["blockedBy"] as? String
                c.resume(returning: BackupStatus(supported: true, enabled: d["enabled"] as? Bool ?? false,
                                                 permission: d["permission"] as? String ?? "undetermined",
                                                 // 「disabled / paused」交给 enabled 判断，不当成阻塞原因
                                                 blockedBy: (blocked == "disabled" || blocked == "paused") ? nil : blocked))
            }
        }
    }

    func runOnce(budget: TimeInterval?) async -> BackupRunResult {
        await withCheckedContinuation { c in
            runOnce(budget: budget, kind: "shortcut") { r in
                c.resume(returning: BackupRunResult(queued: r["queued"] as? Int ?? 0, uploaded: r["uploaded"] as? Int ?? 0,
                                                    remaining: r["remaining"] as? Int ?? 0, blockedBy: r["blockedBy"] as? String))
            }
        }
    }

    func pause() async { await withCheckedContinuation { c in setPaused(true) { _ in c.resume() } } }
    func resume() async { await withCheckedContinuation { c in setPaused(false) { _ in c.resume() } } }
}
