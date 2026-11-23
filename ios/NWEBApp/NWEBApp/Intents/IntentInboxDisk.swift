import Foundation

/// A file that an app extension wants to hand to the containing app.
/// `sourceURL` is copied while the extension still owns its security scope;
/// the shared container never receives a caller-controlled path.
struct IntentInboxDiskFile {
    let id: String
    let name: String
    let mime: String
    let kind: String
    let sourceURL: URL
}

struct IntentInboxDiskMedia {
    let id: String
    let name: String
    let mime: String
    let kind: String
    let size: Int64
    let fileName: String
}

struct IntentInboxDiskItem {
    let id: String
    let type: String
    let payload: [String: Any]
    let createdAt: Date
    let media: [IntentInboxDiskMedia]
    let directory: URL

    func fileURL(for media: IntentInboxDiskMedia) -> URL {
        directory.appendingPathComponent(media.fileName, isDirectory: false)
    }

    /// Only a receipt naming every attachment in this specific draft handoff can consume it.
    func acknowledge(receivedMediaIDs: [String]?) throws {
        guard let receivedMediaIDs, receivedMediaIDs.count == media.count,
              Set(receivedMediaIDs) == Set(media.map(\.id)) else { throw IntentInboxDisk.StoreError.invalidReceipt }
        try FileManager.default.removeItem(at: directory)
    }
}

/// Durable handoff between a Share Extension and NWEB.
///
/// The host and the extension are separate processes.  An in-memory
/// `IntentInbox` therefore cannot be the handoff itself: the extension writes
/// one small metadata file plus copied media into the App Group container,
/// and the signed-in page reads it using `intent.share.take`.
/// Both targets resolve the shared container using their NWEBShareInAppGroup Info.plist key.
enum IntentInboxDisk {
    static let folderName = "nweb-intent-share-inbox"

    enum StoreError: Error {
        case invalidReceipt
        case invalidPayload
        case invalidSource
        case copyFailed
        case metadataFailed
    }

    static func groupContainer(identifier: String) -> URL? {
        guard !identifier.isEmpty, !identifier.contains("$(") else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
    }

    /// `container` is the App Group container itself, not a caller-selected
    /// subdirectory.  This overload is also used by the offline self-test.
    static func root(in container: URL) -> URL {
        container.appendingPathComponent(folderName, isDirectory: true)
    }

    @discardableResult
    static func stage(in container: URL, type: String, payload: [String: Any], files: [IntentInboxDiskFile], createdAt: Date = Date()) throws -> String {
        guard JSONSerialization.isValidJSONObject(payload) else { throw StoreError.invalidPayload }
        guard files.count <= 20 else { throw StoreError.copyFailed }

        let fm = FileManager.default
        let rootURL = root(in: container)
        try fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
        let id = "s" + UUID().uuidString.lowercased()
        let temp = rootURL.appendingPathComponent("." + id + ".pending", isDirectory: true)
        let destination = rootURL.appendingPathComponent(id, isDirectory: true)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)

        do {
            var media: [[String: Any]] = []
            for (index, input) in files.enumerated() {
                guard input.sourceURL.isFileURL,
                      fm.fileExists(atPath: input.sourceURL.path),
                      let values = try? input.sourceURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                      values.isRegularFile == true else { throw StoreError.invalidSource }
                let fileName = "data-\(index)"
                let target = temp.appendingPathComponent(fileName, isDirectory: false)
                try fm.copyItem(at: input.sourceURL, to: target)
                let size = Int64((try? fm.attributesOfItem(atPath: target.path)[.size] as? NSNumber)?.int64Value ?? 0)
                media.append(["id": input.id, "name": safeName(input.name),
                              "mime": input.mime, "kind": safeKind(input.kind),
                              "size": size, "fileName": fileName])
            }

            let iso = ISO8601DateFormatter()
            let metadata: [String: Any] = [
                "id": id,
                "type": type,
                "createdAt": iso.string(from: createdAt),
                "payload": payload,
                "media": media,
            ]
            guard JSONSerialization.isValidJSONObject(metadata) else { throw StoreError.metadataFailed }
            let data = try JSONSerialization.data(withJSONObject: metadata, options: [.sortedKeys])
            try data.write(to: temp.appendingPathComponent("metadata.json"), options: .atomic)
            try fm.moveItem(at: temp, to: destination)
            return id
        } catch {
            try? fm.removeItem(at: temp)
            if let e = error as? StoreError { throw e }
            throw StoreError.copyFailed
        }
    }

    /// Unacknowledged shares survive sign-out and restarts, regardless of age.
    static func pending(in container: URL) -> [IntentInboxDiskItem] {
        let fm = FileManager.default
        let rootURL = root(in: container)
        guard let dirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: [.isDirectoryKey]) else { return [] }
        let iso = ISO8601DateFormatter()
        var out: [IntentInboxDiskItem] = []

        for dir in dirs {
            let id = dir.lastPathComponent
            guard isSafeID(id),
                  (try? dir.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { continue }
            let metadataURL = dir.appendingPathComponent("metadata.json")
            guard let data = try? Data(contentsOf: metadataURL),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let storedID = object["id"] as? String, storedID == id,
                  let type = object["type"] as? String,
                  let createdString = object["createdAt"] as? String,
                  let createdAt = iso.date(from: createdString),
                  let payload = object["payload"] as? [String: Any],
                  let mediaObjects = object["media"] as? [[String: Any]] else { continue }
            var media: [IntentInboxDiskMedia] = []
            var valid = true
            for m in mediaObjects {
                guard let mid = m["id"] as? String, !mid.isEmpty,
                      let name = m["name"] as? String,
                      let mime = m["mime"] as? String,
                      let kind = m["kind"] as? String,
                      let fileName = m["fileName"] as? String,
                      isSafeFileName(fileName) else { valid = false; break }
                let url = dir.appendingPathComponent(fileName)
                guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                      values.isRegularFile == true else { valid = false; break }
                let size = Int64(values.fileSize ?? 0)
                media.append(IntentInboxDiskMedia(id: mid, name: name, mime: mime,
                                                  kind: safeKind(kind), size: size, fileName: fileName))
            }
            if valid { out.append(IntentInboxDiskItem(id: id, type: type, payload: payload,
                                                       createdAt: createdAt, media: media, directory: dir)) }
        }
        return out.sorted { $0.createdAt < $1.createdAt }
    }

    private static func isSafeID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { byte in
            (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90) ||
            (byte >= 97 && byte <= 122) || byte == 45 || byte == 95 || byte == 46
        }
    }

    private static func isSafeFileName(_ value: String) -> Bool {
        value.hasPrefix("data-") && value.dropFirst(5).allSatisfy { $0.isNumber }
    }

    private static func safeName(_ value: String) -> String {
        let name = (value as NSString).lastPathComponent
        return name.isEmpty ? "file" : name.replacingOccurrences(of: "\u{0}", with: "_")
    }

    private static func safeKind(_ value: String) -> String {
        ["image", "video", "file"].contains(value) ? value : "file"
    }
}
