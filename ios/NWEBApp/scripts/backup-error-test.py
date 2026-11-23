#!/usr/bin/env python3
"""Compile actual engine failure handlers against an in-memory ledger spy (not an iOS lifecycle test)."""
from pathlib import Path
import os
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
source = (root / 'NWEBApp/Backup/BackupEngine.swift').read_text()

def method(marker):
    start = source.index(marker)
    pos = source.index('{', start)
    depth = 1
    end = pos + 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[start:end]

handlers = method('    private func uploadFailed(') + '\n' + method('    static func errorCode(')
# Exercise the actual preparation catch body as well, including its retry/finish decision.
start = source.index('                    let status = (error as? BackupUpload.Failure)')
end = source.index('                    continue', start)
catch = source[start:end].replace('return finish(blocked)', 'finish(blocked); return')
harness = r'''
import Foundation
struct BackupLedger {
    struct Item { var key = "unit"; var localId = "unit"; var tempPath: String? = "original"; var taskId: Int? = 1; var state = "hashed"; var lastError: String?; var attempts = 0 }
    var saved: Item?
    mutating func update(_ it: Item) { saved = it }
    func set(_ key: String, _ value: String?) {}
}
final class PhoneSyncEngine {
    static let shared = PhoneSyncEngine()
    func invalidateDevice() {}
    func bumpRevision(_ localId: String) {}
}
final class Engine {
    var ledger = BackupLedger()
    var proto2 = false
    var blockedBy: String? = "stale_previous_block"
    var rerun = false
    var finished: String?
    var cleaned = false
    var noted: String?
    func cleanUpload(_ it: BackupLedger.Item) { cleaned = true }
    func requeue(_ it: BackupLedger.Item, error: String?, countAttempt: Bool, keepFile: Bool = false) {
        var it = it; it.taskId = nil
        if countAttempt { it.attempts += 1 }
        it.state = it.attempts >= 3 ? "failed" : "hashed"
        if !keepFile { it.tempPath = nil }
        ledger.update(it)
    }
    func note(_ e: String) { noted = e }
    func emit(_ name: String, _ value: [String: Any]) {}
    func finish(_ blocked: String) { finished = blocked }
'''
harness += handlers
harness += r'''
    func prepareFailure(_ statusCode: Int, attempt: Int = 0) {
        var it = BackupLedger.Item(); it.attempts = attempt
        let base = URL(string: "https://foo.example.test")!, origin = base
        let chunk = URL(fileURLWithPath: "/nonexistent/nweb-test-chunk")
        let error: Error = BackupUpload.Failure(status: statusCode)
'''
harness += catch
harness += r'''
    }
}
@main struct Tests {
    static func main() {
        let cases: [(Int, String, String?)] = [(401,"not_logged_in","not_logged_in"), (403,"immich_not_bound","not_bound"), (409,"account_changed","account_changed"), (413,"too_large",nil), (415,"unsupported_format",nil), (507,"quota_exceeded","quota_exceeded")]
        for (status, code, blocked) in cases {
            let e = Engine(); e.prepareFailure(status)
            precondition(e.noted == code && e.finished == blocked && !e.rerun)
            let item = e.ledger.saved!
            precondition(item.attempts == 0 && item.taskId == nil)
            if [413,415,507].contains(status) {
                precondition(item.state == "failed" && item.lastError == code && item.tempPath == nil && e.cleaned)
            } else { precondition(item.state == "hashed" && !e.cleaned) }
        }
        for status in [0,404,500] {
            let e = Engine(); e.prepareFailure(status)
            if status == 0 {
                // Offline is recoverable: preserve the exported file/state and
                // block immediate continuation without consuming attempts.
                precondition(e.finished == "network_unavailable" && !e.rerun && e.noted == "prepare_0")
                precondition(e.ledger.saved!.attempts == 0 && e.ledger.saved!.state == "hashed")
            } else {
                precondition(e.finished == nil && e.rerun && e.noted == "prepare_\(status)")
                precondition(e.ledger.saved!.attempts == 1)
                let exhausted = Engine(); exhausted.prepareFailure(status, attempt: 2)
                precondition(!exhausted.rerun && exhausted.ledger.saved!.state == "failed")
            }
        }
        let http = HTTPURLResponse(url: URL(string:"https://foo.example.test")!, statusCode:409, httpVersion:nil, headerFields:["x-nweb-error":"offset_mismatch"])!
        precondition(Engine.errorCode(code:409, error:nil, http:http) == "offset_mismatch")
        print("PASS actual preparation catch + shared error handler: six mapped statuses, stale block isolation, transient bounded retry, offset mismatch")
    }
}
'''
with tempfile.TemporaryDirectory(prefix='backup-errors.', dir=os.environ['TMPDIR']) as temp:
    swift = Path(temp) / 'test.swift'
    swift.write_text(harness)
    binary = Path(temp) / 'test'
    subprocess.run(['xcrun', 'swiftc', '-module-cache-path', str(Path(temp) / 'modules'), '-swift-version', '5', '-parse-as-library', str(root / 'NWEBApp/UploadRoute.swift'), str(root / 'NWEBApp/PhoneSync/PhoneSyncCore.swift'), str(root / 'NWEBApp/Backup/BackupUpload.swift'), str(swift), '-o', str(binary)], check=True)
    subprocess.run([str(binary)], check=True)
