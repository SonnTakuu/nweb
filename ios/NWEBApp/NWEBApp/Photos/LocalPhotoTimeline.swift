import Photos
import UIKit

/// The web timeline requests month counts, then pages, then visible thumbnails.
enum LocalPhotoTimeline {
    private static let queue = DispatchQueue(label: "nweb.local-photos", qos: .userInitiated)
    private static let unknownDate = Date(timeIntervalSince1970: 0)

    static func handle(type: String, payload: [String: Any], reply: @escaping (Any) -> Void,
                       fail: @escaping (String) -> Void) {
        let send: ([String: Any]) -> Void = { result in DispatchQueue.main.async { reply(result) } }
        let reject: (String) -> Void = { error in DispatchQueue.main.async { fail(error) } }
        if type == "localPhotos.thumbnail" {
            guard let id = payload["id"] as? String, id.hasPrefix("local:"), id.count > 6 else { return fail("bad_id") }
            let side = min(max((payload["size"] as? Int) ?? 360, 360), 2048)
            queue.async { thumbnail(String(id.dropFirst(6)), side: side, send: send, reject: reject) }
            return
        }
        let list = type == "localPhotos.list"
        guard list || type == "localPhotos.buckets" else { return fail("unknown_type") }
        let months = LocalPhotoMonths()
        let key = payload["key"] as? String ?? ""
        let month = list ? months.interval(for: key) : nil
        guard !list || month != nil else { return fail("bad_month") }
        let kind = payload["kind"] as? String ?? "all"
        guard ["all", "image", "video"].contains(kind) else { return fail("bad_kind") }
        let offset = payload["offset"] as? Int ?? 0
        let limit = payload["limit"] as? Int ?? 100
        let url = BackupEngine.shared.ledger.url
        queue.async {
            guard let ledger = BackupLedger(reading: url) else { return reject("ledger_unavailable") }
            let backedUp = LocalPhotoMonths.backedUpIDs(in: ledger)
            let permission = BackupEngine.permissionName(PHPhotoLibrary.authorizationStatus(for: .readWrite))
            var buckets: [String: Int] = [:]
            var items: [PHAsset] = []
            if permission == "full" || permission == "limited" {
                let options = fetchOptions(kind: kind, month: month)
                PHAsset.fetchAssets(with: options).enumerateObjects { asset, _, _ in
                    guard !backedUp.contains(asset.localIdentifier) else { return }
                    if list { items.append(asset) }
                    else { buckets[months.key(for: asset.creationDate ?? unknownDate), default: 0] += 1 }
                }
            }
            if list {
                items.sort {
                    let lhs = $0.creationDate ?? unknownDate
                    let rhs = $1.creationDate ?? unknownDate
                    return lhs == rhs ? $0.localIdentifier < $1.localIdentifier : lhs > rhs
                }
                let range = LocalPhotoMonths.page(count: items.count, offset: offset, limit: limit)
                let timestamp = ISO8601DateFormatter()
                timestamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let page = items[range].map { row($0, months: months, timestamp: timestamp) }
                send(["permission": permission, "key": key, "items": page,
                      "nextOffset": range.upperBound < items.count ? range.upperBound as Any : NSNull()])
            } else {
                let result = buckets.keys.sorted(by: >).map { ["key": $0, "count": buckets[$0]!] as [String: Any] }
                send(["permission": permission, "buckets": result, "total": buckets.values.reduce(0, +)])
            }
        }
    }

    private static func fetchOptions(kind: String, month: DateInterval?) -> PHFetchOptions {
        let options = PHFetchOptions()
        let types: [PHAssetMediaType] = kind == "all" ? [.image, .video] : [kind == "image" ? .image : .video]
        var filters = [NSPredicate(format: "mediaType IN %@", types.map { $0.rawValue })]
        if let month {
            let dates = NSPredicate(format: "creationDate >= %@ AND creationDate < %@", month.start as NSDate, month.end as NSDate)
            if month.start <= unknownDate && unknownDate < month.end {
                filters.append(NSCompoundPredicate(orPredicateWithSubpredicates: [dates, NSPredicate(format: "creationDate == nil")]))
            } else { filters.append(dates) }
        }
        options.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: filters)
        return options
    }

    private static func row(_ asset: PHAsset, months: LocalPhotoMonths, timestamp: ISO8601DateFormatter) -> [String: Any] {
        let date = asset.creationDate ?? unknownDate
        let video = asset.mediaType == .video
        return ["id": "local:" + asset.localIdentifier, "kind": video ? "video" : "image",
                "localOnly": true, "takenAt": timestamp.string(from: date),
                "tzOffsetHours": Double(months.calendar.timeZone.secondsFromGMT(for: date)) / 3600,
                "width": asset.pixelWidth, "height": asset.pixelHeight, "fav": asset.isFavorite,
                "live": asset.mediaSubtypes.contains(.photoLive), "duration": video ? asset.duration as Any : NSNull()]
    }

    private static func thumbnail(_ id: String, side: Int, send: @escaping ([String: Any]) -> Void, reject: @escaping (String) -> Void) {
        let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard permission == .authorized || permission == .limited else { return reject("permission_required") }
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
              !asset.isHidden else { return reject("missing_asset") }
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = false
        options.isSynchronous = true  // Dedicated worker queue, one final callback.
        options.resizeMode = .exact
        options.deliveryMode = .highQualityFormat
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: side, height: side),
                                               contentMode: side > 360 ? .aspectFit : .aspectFill, options: options) { image, _ in
            guard let data = image?.jpegData(compressionQuality: 0.75) else { return reject("thumbnail_unavailable") }
            send(["dataUrl": "data:image/jpeg;base64," + data.base64EncodedString()])
        }
    }
}
