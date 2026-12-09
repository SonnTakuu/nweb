import Foundation
import Photos
import UIKit

/// Only a foreground web session may open this picker. No PhotoKit authorization requests.
enum MomentMedia {
    struct Scope {
        let key: String
        let account: String
        let sync: Bool
        let member: String
        let lang: String
    }
    static func object(_ method: String, _ origin: URL, _ path: String, _ cookie: String, _ json: Any? = nil, protocol2: Bool = false) -> [String: Any]? {
        let (status, body, _) = BackupAuth.request(method, origin, path, cookie: cookie, json: json, timeout: 8, protocol2: protocol2)
        return status == 200 ? body as? [String: Any] : nil
    }
    static func scope(_ origin: URL, cookie: String) -> Scope? {
        guard let user = object("GET", origin, "/api/auth/me", cookie)?["user"] as? [String: Any],
              let uid = OfflineStore.string(user["id"]), !uid.isEmpty,
              let cfg = object("GET", origin, "/api/photos/backup/config", cookie), cfg["enabled"] as? Bool == true,
              let account = OfflineStore.string(cfg["accountId"]), !account.isEmpty else { return nil }
        return Scope(key: OfflineStore.jsonString([OfflineStore.originString(origin), uid, account]), account: account, sync: PSCore.protocol2(fromConfig: cfg),
                     member: user["username"] as? String ?? uid, lang: user["lang"] as? String ?? "en")
    }
    static func deviceReady(_ scope: Scope, origin: URL, cookie: String) -> Bool {
        let sync = PhoneSyncEngine.shared
        guard scope.sync, sync.syncState == "ready", let d = sync.uploadDevice(), UUID(uuidString: d.id) != nil,
              let state = object("GET", origin, "/api/photos/phone-sync/devices/\(d.id)/state?limit=1", cookie) else { return false }
        return state["deviceId"] as? String == d.id && state["epoch"] as? Int == d.epoch && state["syncState"] as? String == "ready"
    }
    // The old upload extension already has a member-scoped registration. Match its public ID,
    // never its token, against the live session's device list. No new credential or registration.
    static func legacyExtension(_ scope: Scope, origin: URL, cookie: String) -> Bool? {
        guard BackupExtensionControl.isActive else { return nil }
        guard let base = BackupExtensionControl.uploadBase, let u = URL(string: base),
              OfflineStore.originString(u) == OfflineStore.originString(origin),
              let raw = SharedKeychain.get(account: base), let meta = OfflineStore.jsonObject(raw),
              meta["accountId"] as? String == scope.account, let id = meta["deviceId"] as? String,
              UUID(uuidString: id) != nil, let devices = object("GET", origin, "/api/photos/backup/devices", cookie)?["devices"] as? [[String: Any]] else { return false }
        return MomentMediaRules.legacyRegistration(devices, id: id, account: scope.account)
    }
    static var authorized: Bool {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return status == .authorized || status == .limited
    }
    static func asset(_ id: String) -> PHAsset? {
        guard authorized, let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
              !a.isHidden, a.mediaType == .image || a.mediaType == .video else { return nil }
        return a
    }
    static func page(offset: Int, limit: Int) -> ([PHAsset], Int?) {
        let opts = PHFetchOptions()
        opts.predicate = NSPredicate(format: "mediaType IN %@", [PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue])
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let all = PHAsset.fetchAssets(with: opts)
        let range = LocalPhotoMonths.page(count: all.count, offset: offset, limit: min(40, limit))
        return (range.map { all.object(at: $0) }.filter { !$0.isHidden }, range.upperBound < all.count ? range.upperBound : nil)
    }
    static func row(_ a: PHAsset, remoteId: String?) -> [String: Any] {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = false; options.isSynchronous = true; options.resizeMode = .exact
        var thumb: String?
        PHImageManager.default().requestImage(for: a, targetSize: CGSize(width: 160, height: 160), contentMode: .aspectFill, options: options) { image, _ in
            if let jpeg = image?.jpegData(compressionQuality: 0.65) { thumb = "data:image/jpeg;base64," + jpeg.base64EncodedString() }
        }
        let resourceType: PHAssetResourceType = a.mediaType == .video ? .video : .photo
        let resources = PHAssetResource.assetResources(for: a)
        let name = resources.first { $0.type == resourceType }?.originalFilename
            ?? resources.first { $0.type == (a.mediaType == .video ? .fullSizeVideo : .fullSizePhoto) }?.originalFilename
        return ["name": name as Any? ?? NSNull(), "localId": a.localIdentifier, "type": a.mediaType == .video ? "video" : "photo", "thumbnail": thumb as Any? ?? NSNull(),
                "remoteId": remoteId as Any? ?? NSNull(), "duration": a.duration,
                "takenAt": a.creationDate.map { ISO8601DateFormatter().string(from: $0) } as Any? ?? NSNull()]
    }
    /// Choose the local *display* resource, never a Live Photo motion half or a stale original.
    static func displayResource(_ a: PHAsset, protocol2: Bool) -> String? {
        let picks = PhoneSyncEngine.picks(for: a)
        let names = picks.resources.map(\.0)
        return MomentMediaRules.resource(video: picks.isVideo, live: picks.isLive, edited: picks.hasAdjustments, names: names, protocol2: protocol2)
    }
    static func candidate(_ a: PHAsset, ledger: BackupLedger, protocol2: Bool) -> BackupLedger.Item? {
        guard let role = displayResource(a, protocol2: protocol2), let date = a.modificationDate ?? a.creationDate,
              let item = ledger.items(where: "local_id=? AND resource=?", [a.localIdentifier, role], limit: 1).first,
              item.modified == date.timeIntervalSince1970, ["done", "skipped"].contains(item.state),
              let id = item.assetId, UUID(uuidString: id) != nil, item.sha1 != nil else { return nil }
        return item
    }
    static func visible(_ id: String, for asset: PHAsset, origin: URL, cookie: String) -> Bool {
        guard let detail = object("GET", origin, "/api/photos/" + id, cookie) else { return false }
        return MomentMediaRules.visible(detail, id: id, video: asset.mediaType == .video)
    }
    /// Bind each existing receipt to a fresh checksum lookup in this session's Immich library.
    static func checked(_ items: [BackupLedger.Item], origin: URL, cookie: String, requirePhoneReceipt: Bool = false) -> [String: String] {
        guard !items.isEmpty else { return [:] }
        let sync = PhoneSyncEngine.shared
        let device = requirePhoneReceipt ? sync.uploadDevice() : nil
        guard !requirePhoneReceipt || device != nil else { return [:] }
        let query = items.map {
            PSCore.checkItem(key: $0.key, sha1: $0.sha1 ?? "", ledgerName: $0.resource, localId: $0.localId,
                             revision: requirePhoneReceipt ? sync.revision($0.localId) : 1, bytes: $0.size, device: device)
        }
        guard let rows = object("POST", origin, "/api/photos/backup/check", cookie, ["items": query], protocol2: requirePhoneReceipt)?["results"] as? [[String: Any]] else { return [:] }
        return MomentMediaRules.receipts(items, rows, requirePhoneReceipt: requirePhoneReceipt)
    }
}
