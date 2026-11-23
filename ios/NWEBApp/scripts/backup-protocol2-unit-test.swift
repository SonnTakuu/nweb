import Foundation

@main struct BackupProtocol2UnitTest {
    static func main() {
        let meta = PSCore.UploadMeta(deviceId: "device-1", epoch: 7, revision: 3, bytes: 4096)
        let headers = PSCore.protocol2Headers(ledgerName: "photo~cur", meta: meta)
        precondition(headers[PSCore.protocolHeader] == "2")
        precondition(headers["X-NWEB-Resource"] == "photo")
        precondition(headers["X-NWEB-Version"] == "current")
        precondition(headers["X-NWEB-Phone-Epoch"] == "7")
        precondition(headers["X-NWEB-Manifest-Revision"] == "3")
        precondition(headers["X-NWEB-Resource-Bytes"] == "4096")

        let item = PSCore.checkItem(key: "local|photo", sha1: String(repeating: "a", count: 40),
                                    ledgerName: "photo", localId: "local", revision: 3, bytes: 4096,
                                    device: (id: "device-1", epoch: 7))
        precondition(item["deviceId"] as? String == "device-1")
        precondition(item["epoch"] as? Int == 7)
        precondition(item["version"] as? String == "original")
        precondition(item["role"] as? String == "photo")
        precondition(item["manifestRevision"] as? Int == 3)
        print("PASS protocol2 upload headers/check item: device, epoch, version, role, revision, bytes")
    }
}
