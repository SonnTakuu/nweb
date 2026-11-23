import Foundation

// 跟随手机相册（docs/34）纯逻辑单测：与 NWEBApp/PhoneSync/PhoneSyncCore.swift、PhoneSyncStore.swift 一起编译，在 Mac 命令行跑。
// 不要模拟器、不碰 PhotoKit / 网络。用法：scripts/phonesync-test.sh

var passed = 0, failed = 0
func check(_ cond: @autoclosure () -> Bool, _ name: String, file: String = #file, line: Int = #line) {
    if cond() { passed += 1 } else { failed += 1; print("FAIL \(name) (line \(line))") }
}
func section(_ s: String) { print("— \(s)") }
var idn = 0
func mkId() -> String { idn += 1; return "e\(idn)" }

// MARK: 事件规划：只认明确删除、上报前当场再核、基线期间零条目、重新出现撤销、代际栅栏、去重与排序
section("事件规划")
let recorded: [[String: Any]] = [["localId": "gone", "kind": "deleted"], ["localId": "back", "kind": "present"]]
check(PSCore.matchesPresence(events: recorded, present: ["back"]), "replay matches current photo library")
check(!PSCore.matchesPresence(events: recorded, present: ["gone", "back"]), "restored since recording: never replay stale deletion")
check(!PSCore.matchesPresence(events: recorded, present: []), "disappeared again: never replay stale restoration")

do {
    let photos: [String: PSCore.PhotoState] = [
        "A": .init(bound: true, acceptedGeneration: 1),
        "B": .init(bound: true, acceptedGeneration: 3),
        "C": .init(bound: false),
        "D": .init(bound: true, acceptedGeneration: 1, reportedAbsentSeq: 4),                          // 以前报过删除
        "E": .init(bound: true, acceptedGeneration: 2, reportedAbsentSeq: 7, releasedActionId: "act1"), // 本机释放删过
        "F": .init(bound: true, acceptedGeneration: 1, needsRebaseline: true),                         // 服务器代际已变
        "G": .init(bound: true, acceptedGeneration: 1),
        "H": .init(bound: true, acceptedGeneration: 1, needsRebaseline: true, reportedAbsentSeq: 2),
    ]
    // 基线期间：任何变化都不产生事件
    let b = PSCore.plan(deleted: ["A", "B"], touched: ["D"], presentNow: ["D"], photos: photos, ready: false, startSeq: 1, makeId: mkId)
    check(b.events.isEmpty, "baselining → zero events")
    check(b.dropped["A"] == "baselining", "baselining reason recorded")

    let p = PSCore.plan(deleted: ["A", "B", "C", "F", "G", "Z"], touched: ["D", "E", "G", "Y", "H"],
                        presentNow: ["D", "E", "G", "Y", "H"], photos: photos, ready: true, startSeq: 10, makeId: mkId)
    let kinds = Dictionary(uniqueKeysWithValues: p.events.map { ($0.localId, $0.kind) })
    check(kinds["A"] == "deleted" && kinds["B"] == "deleted", "explicit delete + absent now → deleted")
    check(kinds["C"] == nil && p.dropped["C"] == "not_bound", "no binding → not reported")
    check(kinds["Z"] == nil && p.dropped["Z"] == "not_bound", "unknown photo → not reported")
    check(kinds["G"] == nil && p.dropped["G"] == "present_conflict", "deleted but fetchable again → not a deletion")
    check(kinds["D"] == "present", "reappeared after reported deletion → present (withdraw)")
    check(kinds["Y"] == nil, "touched, never reported, unbound → nothing")
    check(kinds["F"] == nil && p.dropped["F"] == "stale_generation", "generation changed → history deletion dropped")
    check(p.acks.contains("F") && p.acks.contains("H"), "rebaseline photos are acked after token is fixed")
    check(kinds["H"] == "present", "rebaseline photo that reappeared still reports present")
    let e = p.events.first { $0.localId == "E" }
    check(e?.kind == "present" && e?.restoredFromActionId == "act1" && e?.absenceSeq == 7, "restore after NWEB release carries action + absenceSeq")
    let d = p.events.first { $0.localId == "D" }
    check(d?.restoredFromActionId == nil && d?.absenceSeq == nil, "ordinary present has no action fields")
    check(p.events.first { $0.localId == "B" }?.photoGeneration == 3, "deleted carries accepted generation")
    check(p.events.map { $0.seq } == Array(10..<(10 + p.events.count)), "seq consecutive from lastAck+1")
    check(p.events.map { $0.localId } == p.events.map { $0.localId }.sorted(), "deterministic order")
    // 已经报过删除的不再重复报
    let again = PSCore.plan(deleted: ["D"], touched: [], presentNow: [], photos: photos, ready: true, startSeq: 1, makeId: mkId)
    check(again.events.isEmpty && again.dropped["D"] == "already_reported", "duplicate deletion suppressed")
    // updated 但取不到、没有明确 deleted：不是删除证据（选相册取消、iCloud 失败等）
    let upd = PSCore.plan(deleted: [], touched: ["A"], presentNow: [], photos: photos, ready: true, startSeq: 1, makeId: mkId)
    check(upd.events.isEmpty && upd.dropped["A"] == "no_explicit_delete", "missing without explicit delete is not evidence")
    // 事件 JSON 形状
    let j = p.events[0].json()
    check(Set(j.keys) == ["eventId", "seq", "kind", "localId", "photoGeneration"], "event json shape")
    check(e!.json()["restoredFromActionId"] as? String == "act1", "restore json fields")
}

// MARK: 分批分片
section("分批分片")
do {
    func evs(_ n: Int) -> [PSCore.Event] { (0..<n).map { PSCore.Event(seq: $0 + 1, kind: "deleted", localId: "x\($0)", photoGeneration: 1, eventId: "u\($0)") } }
    check((try? PSCore.split([]))?.isEmpty == true, "empty round → no batches")
    let a = try! PSCore.split(evs(450))
    check(a.count == 1 && a[0].count == 3 && a[0].map { $0.events.count } == [200, 200, 50], "450 → 1 batch, parts 200/200/50")
    check(a[0].allSatisfy { !$0.overflowRound && $0.batchCount == 1 && $0.partCount == 3 }, "single batch not overflow")
    let b = try! PSCore.split(evs(10_001))
    check(b.count == 2 && b[0].count == 50 && b[1].count == 1, "10001 → 2 batches (50 parts + 1)")
    check(b.flatMap { $0 }.allSatisfy { $0.overflowRound && $0.batchCount == 2 }, "multi-batch round forced overflow/large")
    check(b.flatMap { $0 }.flatMap { $0.events }.map { $0.seq } == Array(1...10_001), "seq order preserved across parts")
    var threw = false
    do { _ = try PSCore.split(evs(10), partSize: 1, partsPerBatch: 1, maxBatches: 5) } catch { threw = true }
    check(threw, "more than maxBatches → error, not silent truncation")
    let body = PSCore.batchBody(deviceId: "d1", epoch: 2, roundId: "r", batchId: "b", observedAt: "t", part: a[0][1])
    check(body["partIndex"] as? Int == 1 && body["partCount"] as? Int == 3 && (body["events"] as? [Any])?.count == 200 && body["epoch"] as? Int == 2, "batch body shape")
}

// MARK: 批次回执
section("批次回执")
do {
    check(PSCore.parseBatchReply(status: 200, body: ["state": "applied", "lastAckSeq": 5]) == .applied(lastAckSeq: 5), "applied")
    check(PSCore.parseBatchReply(status: 200, body: ["state": "receiving", "receivedParts": [0]]) == .receiving, "receiving")
    check(PSCore.parseBatchReply(status: 409, body: ["error": ["code": "sequence_gap", "expectedSeq": 3]]) == .sequenceGap(expected: 3), "sequence gap")
    check(PSCore.parseBatchReply(status: 409, body: ["error": ["code": "baseline_required"]]) == .rebaseline("baseline_required"), "baseline_required → rebuild")
    check(PSCore.parseBatchReply(status: 409, body: ["error": ["code": "epoch_conflict"]]) == .rebaseline("epoch_conflict"), "epoch_conflict → rebuild")
    check(PSCore.parseBatchReply(status: 409, body: ["error": ["code": "idempotency_conflict"]]) == .conflict("idempotency_conflict"), "idempotency conflict stops")
    check(PSCore.parseBatchReply(status: 404, body: ["error": ["code": "feature_unavailable"]]) == .stop("feature_unavailable"), "feature off stops")
    check(PSCore.parseBatchReply(status: 502, body: nil) == .retry && PSCore.parseBatchReply(status: 0, body: nil) == .retry, "network/5xx → retry same batch")
}

// MARK: 原片必传：协议 2 的请求形状、426 处理
section("协议 2")
do {
    let h = PSCore.protocol2Headers(ledgerName: "live-video~cur", meta: .init(deviceId: "d1", epoch: 3, revision: 2, bytes: 12345))
    check(h["X-NWEB-Backup-Protocol"] == "2", "protocol header")
    check(h["X-NWEB-Resource"] == "live-video" && h["X-NWEB-Version"] == "current", "current live video → base resource + version")
    check(h["X-NWEB-Phone-Device"] == "d1" && h["X-NWEB-Phone-Epoch"] == "3" && h["X-NWEB-Manifest-Revision"] == "2" && h["X-NWEB-Resource-Bytes"] == "12345", "device/epoch/revision/bytes")
    let o = PSCore.protocol2Headers(ledgerName: "photo", meta: .init(deviceId: "d1", epoch: 1, revision: 0, bytes: 9))
    check(o["X-NWEB-Version"] == "original" && o["X-NWEB-Resource"] == "photo" && o["X-NWEB-Manifest-Revision"] == "1", "original photo, revision floor 1")
    let c1 = PSCore.checkItem(key: "L|photo", sha1: "ab", ledgerName: "photo", localId: "L", revision: 1, bytes: 9, device: nil)
    check(Set(c1.keys) == ["id", "sha1"], "protocol 1 check item unchanged")
    let c2 = PSCore.checkItem(key: "L|photo~cur", sha1: "ab", ledgerName: "photo~cur", localId: "L", revision: 2, bytes: 9, device: ("d1", 4))
    check(c2["deviceId"] as? String == "d1" && c2["epoch"] as? Int == 4 && c2["version"] as? String == "current" && c2["role"] as? String == "photo"
          && c2["manifestRevision"] as? Int == 2 && c2["bytes"] as? Int64 == 9 && c2["localId"] as? String == "L", "protocol 2 check item")
    check(PSCore.backupError(status: 426, xError: "backup_upgrade_required", protocol2: false) == "backup_upgrade_required", "426 → upgrade required")
    check(PSCore.backupError(status: 409, xError: nil, protocol2: false) == "account_changed", "protocol 1: 409 still account_changed")
    check(PSCore.backupError(status: 409, xError: "manifest_conflict", protocol2: false) == "account_changed", "protocol 1 ignores new codes")
    check(PSCore.backupError(status: 409, xError: "manifest_conflict", protocol2: true) == "manifest_conflict", "protocol 2: 409 split by code")
    check(PSCore.backupError(status: 409, xError: "offset_mismatch", protocol2: true) == "offset_mismatch", "offset mismatch kept")
    check(PSCore.backupError(status: 403, xError: "phone_device_required", protocol2: true) == "phone_device_required", "phone device required")
    check(PSCore.backupError(status: 507, xError: nil, protocol2: true) == "quota_exceeded", "old codes unchanged")
    check(PSCore.uploadFailureAction(code: "backup_upgrade_required", sentProtocol2: false) == .reloadConfigAndRestart, "426 on old protocol → reload config, restart as v2")
    check(PSCore.uploadFailureAction(code: "backup_upgrade_required", sentProtocol2: true) == .failPermanently, "426 although v2 sent → stop, no loop")
    check(PSCore.uploadFailureAction(code: "phone_device_required", sentProtocol2: true) == .reregisterDevice, "device required → re-register")
    check(PSCore.uploadFailureAction(code: "manifest_conflict", sentProtocol2: true) == .bumpRevision, "manifest conflict → bump revision")
    check(PSCore.uploadFailureAction(code: "quota_exceeded", sentProtocol2: true) == .other, "others fall through")
    check(PSCore.protocol2(fromConfig: ["enabled": true]) == false, "server off: no phoneSync → protocol 1")
    check(PSCore.protocol2(fromConfig: ["phoneSync": ["version": 1, "originalRequired": true]]) == true, "server on → protocol 2")
    check(PSCore.parse(ledgerName: "video").role == "video" && PSCore.parse(ledgerName: "live-photo~cur").role == "photo", "ledger name parsing")
}

// MARK: manifest
section("manifest")
do {
    let s1 = String(repeating: "a", count: 40), s2 = String(repeating: "b", count: 40), s3 = String(repeating: "c", count: 40)
    let plain = PSCore.manifest(isLive: false, isVideo: false, hasAdjustments: false, rows: [("photo", s1, 100)])
    check(plain.kind == "photo" && plain.currentUsesOriginalRoles == ["photo"] && plain.localProblems().isEmpty, "unedited photo complete, current reuses original")
    let edited = PSCore.manifest(isLive: false, isVideo: false, hasAdjustments: true, rows: [("photo", s1, 100), ("photo~cur", s2, 80)])
    check(edited.localProblems().isEmpty && edited.currentUsesOriginalRoles.isEmpty && edited.resources.count == 2, "edited photo: original + current")
    let noCur = PSCore.manifest(isLive: false, isVideo: false, hasAdjustments: true, rows: [("photo", s1, 100)])
    check(noCur.localProblems() == ["current_missing"], "edited without current → incomplete")
    let liveEdit = PSCore.manifest(isLive: true, isVideo: false, hasAdjustments: true, rows: [("live-photo", s1, 100), ("live-video", s2, 300), ("live-photo~cur", s3, 90)])
    check(liveEdit.kind == "live" && liveEdit.localProblems() == ["live_incomplete"], "edited live without current video is NOT assumed same")
    let liveHalf = PSCore.manifest(isLive: true, isVideo: false, hasAdjustments: false, rows: [("live-photo", s1, 100)])
    check(liveHalf.localProblems() == ["live_incomplete"], "live needs both originals")
    let bad = PSCore.manifest(isLive: false, isVideo: true, hasAdjustments: false, rows: [("video", "XYZ", 0)])
    check(bad.localProblems() == ["verification_unavailable"], "bad hash/size → not verifiable")
    let dupSha = PSCore.manifest(isLive: false, isVideo: false, hasAdjustments: true, rows: [("photo", s1, 100), ("photo~cur", s1, 100)])
    check(dupSha.estimatedBytes == 100 && edited.estimatedBytes == 180, "estimate dedupes identical bytes")
    let ignoredCur = PSCore.manifest(isLive: false, isVideo: false, hasAdjustments: false, rows: [("photo", s1, 100), ("photo~cur", s2, 1)])
    check(ignoredCur.resources.count == 1, "unedited: stray current rows ignored")
    let r1 = PSCore.manifest(isLive: true, isVideo: false, hasAdjustments: false, rows: [("live-video", s2, 300), ("live-photo", s1, 100)])
    let r2 = PSCore.manifest(isLive: true, isVideo: false, hasAdjustments: false, rows: [("live-photo", s1, 100), ("live-video", s2, 300)])
    check(r1.fingerprint == r2.fingerprint && r1.fingerprint != plain.fingerprint, "fingerprint order-insensitive")
    let mj = edited.json()
    check(mj["kind"] as? String == "photo" && (mj["resources"] as? [[String: Any]])?.first?["version"] as? String == "current", "manifest json")
}

// MARK: 释放：范围、状态机、崩溃恢复
section("释放")
do {
    let now = ISO8601DateFormatter().date(from: "2026-11-18T00:00:00Z")!
    let all = PSCore.scope(from: ["scope": "all"], now: now)!
    let d30 = PSCore.scope(from: ["scope": "d30", "keepFavorites": false], now: now)!
    let y1 = PSCore.scope(from: ["scope": "y1"], now: now)!
    let before = PSCore.scope(from: ["scope": "before", "before": "2025-09-01T00:00:00Z"], now: now)!
    check(PSCore.scope(from: ["scope": "before"], now: now) == nil && PSCore.scope(from: ["scope": "x"], now: now) == nil, "bad scope rejected")
    let recent = now.addingTimeInterval(-3 * 86400), mid = now.addingTimeInterval(-90 * 86400), old = now.addingTimeInterval(-500 * 86400)
    check(all.keepFavorites && PSCore.inScope(created: recent, favorite: false, all) && !PSCore.inScope(created: recent, favorite: true, all), "default keeps favorites")
    check(!PSCore.inScope(created: recent, favorite: false, d30) && PSCore.inScope(created: mid, favorite: true, d30), "d30 excludes recent, includes favorites when asked")
    check(!PSCore.inScope(created: mid, favorite: false, y1) && PSCore.inScope(created: old, favorite: false, y1), "y1 only older than a year")
    check(PSCore.inScope(created: old, favorite: false, before) && !PSCore.inScope(created: mid, favorite: false, before), "explicit before date (half-open)")
    let kept = PSCore.scope(from: ["scope": "before", "before": "2025-09-01T00:00:00Z", "keepAlbums": ["B", "A", "A", ""]], now: now)!
    check(kept.keepAlbums == ["A", "B"] && kept.before == before.before && PSCore.inScope(created: old, favorite: false, kept), "keepAlbums parsed: deduped, sorted, empty ids dropped; date rule unchanged")
    check(all.keepAlbums.isEmpty && PSCore.scope(from: ["scope": "all", "keepAlbums": "x"], now: now)!.keepAlbums.isEmpty, "keepAlbums defaults to none; non-array ignored")
    check(PSCore.ageBucket(created: recent, now: now) == "r" && PSCore.ageBucket(created: mid, now: now) == "m" && PSCore.ageBucket(created: old, now: now) == "o", "age buckets")

    let t = ["a", "b", "c"]
    var o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .success, presentAfter: [])
    check(o == ["a": "deleted", "b": "deleted", "c": "deleted"] && PSCore.aggregate(Array(o.values)) == "confirmed", "system success → deleted/confirmed")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .cancelled, presentAfter: ["a", "b", "c"])
    check(Set(o.values) == ["cancelled"] && PSCore.aggregate(Array(o.values)) == "cancelled", "user tapped Don't Allow → cancelled (re-fetched)")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .cancelled, presentAfter: ["a", "b"])
    check(o["c"] == "unknown" && PSCore.aggregate(Array(o.values)) == "partial", "cancelled but one missing → that one unknown, partial")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .success, presentAfter: ["b"])
    check(o["b"] == "unknown" && o["a"] == "deleted" && PSCore.aggregate(Array(o.values)) == "partial", "success but still present → unknown (partial)")
    o = PSCore.settle(targets: t, changedBefore: ["c"], invoked: true, system: .success, presentAfter: ["c"])
    check(o["c"] == "cancelled" && o["a"] == "deleted", "changed after prepare → not deleted, reported cancelled")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .failed(3301), presentAfter: ["a", "b", "c"])
    check(Set(o.values) == ["failed"] && PSCore.aggregate(Array(o.values)) == "failed", "system error → failed")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: true, system: .none, presentAfter: ["a"])
    check(o["a"] == "cancelled" && o["b"] == "deleted", "crash after invoke: settle from facts")
    o = PSCore.settle(targets: t, changedBefore: [], invoked: false, system: .none, presentAfter: ["a", "b"])
    check(o["a"] == "cancelled" && o["c"] == "unknown", "never invoked: present → cancelled, missing → unknown (not ours)")
    let deniedPayload = PSCore.actionResultItem(localId: "a", outcome: "cancelled", present: true)
    let failedPayload = PSCore.actionResultItem(localId: "a", outcome: "failed", present: true)
    let deletedPayload = PSCore.actionResultItem(localId: "b", outcome: "deleted")
    check(deniedPayload["present"] as? Bool == true, "v61 cancelled result carries present=true")
    check(failedPayload["present"] as? Bool == true, "v61 failed result carries present=true")
    check(deletedPayload["present"] == nil, "deleted result does not assert presence")
    check(PSCore.aggregate([]) == "cancelled" && PSCore.aggregate(["unknown"]) == "unknown" && PSCore.aggregate(["cancelled", "failed"]) == "failed", "aggregate edges")

    check(PSCore.canAdvance(from: "preparing", to: "prepared") && PSCore.canAdvance(from: "prepared", to: "marked") && PSCore.canAdvance(from: "marked", to: "invoked"), "forward steps")
    check(!PSCore.canAdvance(from: "preparing", to: "invoked") && !PSCore.canAdvance(from: "invoked", to: "prepared"), "no skipping, no going back")
    check(PSCore.canAdvance(from: "marked", to: "abandoned") && !PSCore.canAdvance(from: "invoked", to: "abandoned"), "abandon only before system delete")
    check(PSCore.recovery(state: "preparing") == .askServerThenCancel, "recover preparing: ask server")
    check(PSCore.recovery(state: "marked") == .reportCancelled, "recover marked: report cancelled, never delete")
    check(PSCore.recovery(state: "invoked") == .settleFromFacts, "recover invoked: settle from facts, never re-delete")
    check(PSCore.recovery(state: "settled") == .resendResult && PSCore.recovery(state: "reported") == .nothing, "recover settled: resend same result")
    check(PSCore.chunks(Array(0..<450)).map { $0.count } == [200, 200, 50], "chunks of 200")
}

// MARK: 账本：事务、状态映射、换 epoch 清绑定但保留删除标记
section("账本")
do {
    let lazyDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("psn-lazy-\(UUID().uuidString)")
    let lazy = PSStore(directory: lazyDir, lazyOpen: true)
    check(!FileManager.default.fileExists(atPath: lazyDir.path), "server-off lazy ledger creates no directory")
    check(lazy.get("installationId") == nil && !FileManager.default.fileExists(atPath: lazyDir.path), "server-off lazy ledger performs no read/write side effect")
    lazy.activate()
    check(FileManager.default.fileExists(atPath: lazyDir.path), "ledger activates only after feature is on")
    try? FileManager.default.removeItem(at: lazyDir)

    let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("psn-test-\(UUID().uuidString)")
    let s = PSStore(directory: dir)
    s.upsertPhoto("A"); s.upsertPhoto("B"); s.upsertPhoto("C")
    s.exec("UPDATE photos SET complete=1, binding_id='b1', accepted_gen=2, epoch=1 WHERE local_id='A'")
    s.exec("UPDATE photos SET complete=1, binding_id='b2', epoch=1, absent_seq=5, action_id='x', action_reason='release', action_state='confirmed' WHERE local_id='B'")
    s.exec("UPDATE photos SET action_id='y', action_reason='release', action_state='prepared' WHERE local_id='C'")
    let st = s.photoStates(["A", "B", "C", "Q"])
    check(st["A"]?.bound == true && st["A"]?.acceptedGeneration == 2, "bound state")
    check(st["B"]?.releasedActionId == "x" && st["B"]?.reportedAbsentSeq == 5, "confirmed release exposes action id")
    check(st["C"]?.bound == false && st["C"]?.releasedActionId == nil, "prepared (unsettled) action is not a confirmed release")
    check(st["Q"] == nil, "unknown photo")
    check(s.isComplete("A", epoch: 1) && !s.isComplete("A", epoch: 2), "complete is per epoch")
    s.exec("INSERT INTO outbox(batch_id, part_index, round_id, events) VALUES('b',0,'r','[]')")
    s.resetForEpoch(2)
    let st2 = s.photoStates(["A", "B", "C"])
    check(st2["A"]?.bound == false && st2["B"]?.reportedAbsentSeq == nil, "new epoch: bindings and absence records cleared")
    check(s.photo("C")?["action_state"] as? String == "prepared", "new epoch: local delete marks kept")
    check(s.pendingParts().isEmpty, "new epoch: outbox cleared")
    s.transaction { s.set("token", "t1"); s.setInt("lastAckSeq", 9) }
    check(s.get("token") == "t1" && s.int("lastAckSeq") == 9, "transaction commit")
    s.set("installationId", "keep"); s.wipe()
    check(s.get("installationId") == "keep" && s.get("token") == nil && s.photo("A") == nil, "account change wipes all but installation id")
    try? FileManager.default.removeItem(at: dir)
}

print("\n\(passed) passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
