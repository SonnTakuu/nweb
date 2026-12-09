import Photos
import UIKit
import WebKit

/// Both actions use the same original that the signed-in viewer can download.
@MainActor
final class PhotoViewerActions {
    static let shared = PhotoViewerActions()
    static let capability: [String: Any] = ["v": 1, "save": true, "share": true, "delete": true]
    private var busy = false

    func handleBridge(type: String, payload: [String: Any], host: WebViewController,
                      reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        if type == "photos.localMatch" { Self.localMatch(payload, reply: reply); return true }
        if type == "photos.deleteLocal" { Self.deleteLocal(payload, reply: reply, fail: fail); return true }
        guard type == "photos.save" || type == "photos.share" else { return false }
        guard !busy else { fail("busy"); return true }
        guard let asset = try? PhotoNativeContract.asset(payload),
              PhotoNativeContract.isViewerOriginal(asset, page: host.webView.url) else {
            fail("untrusted_url"); return true
        }
        busy = true
        let revision = host.healthPageRevision
        Task {
            defer { busy = false }
            let fm = FileManager.default
            let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            var presented = false
            defer { if !presented { try? fm.removeItem(at: directory) } }
            do {
                if type == "photos.save" {
                    let auth = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
                    guard auth == .authorized || auth == .limited else { return fail("photo_permission_denied") }
                }
                let cookies = await host.webView.configuration.websiteDataStore.httpCookieStore.allCookies()
                var request = URLRequest(url: asset.url)
                request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: NativePlayer.cookies(cookies, matching: asset.url))
                let config = URLSessionConfiguration.ephemeral
                config.httpCookieStorage = nil
                config.httpShouldSetCookies = false
                let session = URLSession(configuration: config, delegate: ViewerDownloadRedirects(), delegateQueue: nil)
                defer { session.finishTasksAndInvalidate() }
                let (temp, response) = try await session.download(for: request)
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let mime = response.mimeType, mime.hasPrefix(asset.kind + "/") || mime == "application/octet-stream" else {
                    return fail("download_failed")
                }
                guard revision == host.healthPageRevision else { return }
                try fm.createDirectory(at: directory, withIntermediateDirectories: false)
                let name = PhotoNativeContract.safeFilename(payload["filename"] as? String ?? response.suggestedFilename,
                                                             kind: asset.kind, mime: mime)
                let file = directory.appendingPathComponent(name)
                try fm.moveItem(at: temp, to: file)
                if type == "photos.save" {
                    try await PHPhotoLibrary.shared().performChanges {
                        let options = PHAssetResourceCreationOptions()
                        options.originalFilename = name
                        PHAssetCreationRequest.forAsset().addResource(with: asset.kind == "video" ? .video : .photo,
                                                                      fileURL: file, options: options)
                    }
                    reply(["saved": true])
                } else {
                    guard host.presentedViewController == nil else { return fail("busy") }
                    let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                    sheet.popoverPresentationController?.sourceView = host.view
                    sheet.popoverPresentationController?.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.midY, width: 1, height: 1)
                    sheet.completionWithItemsHandler = { _, _, _, _ in try? fm.removeItem(at: directory) }
                    presented = true
                    host.present(sheet, animated: true) { reply(["presented": true]) }
                }
            } catch { fail("photo_action_failed") }
        }
        return true
    }
}

// Trash / archive on a photo the phone also has (T-386). Same split as the Immich mobile app's asset viewer
// (immich-app/immich @ a703878 mobile/lib/presentation/actions/delete.action.dart — DeleteAction._moveToTrash / CleanupLocalAction,
// shown from mobile/lib/presentation/widgets/asset_viewer/bottom_bar.widget.dart; device copy first, server trash only if that was confirmed):
// "move to trash" = local copy removed through the system confirmation + server copy into the trash,
// "delete from device" = local copy only. The server step stays in the page (existing trash / archive API).
extension PhotoViewerActions {
    /// Which phone photo is the one already synced as this server asset? nil when the phone has no such photo.
    nonisolated static func localMatch(_ payload: [String: Any], reply: @escaping (Any) -> Void) {
        guard let assetId = payload["assetId"] as? String, !assetId.isEmpty, assetId.count < 100 else {
            return DispatchQueue.main.async { reply(["localId": NSNull()]) }
        }
        let url = BackupEngine.shared.ledger.url
        DispatchQueue.global(qos: .userInitiated).async {
            var found: Any = NSNull()
            if let ledger = BackupLedger(reading: url),
               let id = ledger.rows("SELECT local_id FROM items WHERE asset_id=? AND state IN ('done','skipped') LIMIT 1", [assetId]).first?["local_id"] as? String,
               PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject != nil { found = id }
            DispatchQueue.main.async { reply(["localId": found]) }
        }
    }

    /// One system confirmation. A photo the phone sync knows goes through its release path so the server learns it was
    /// removed on purpose (no "deleted locally, please confirm" later); anything else is a plain system removal.
    nonisolated static func deleteLocal(_ payload: [String: Any], reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) {
        guard let id = payload["localId"] as? String, !id.isEmpty, id.count < 200 else {
            return DispatchQueue.main.async { fail("bad_request") }
        }
        let done: ([String: Any]) -> Void = { r in DispatchQueue.main.async { reply(r) } }
        PhoneSyncEngine.shared.releaseOne(localId: id) { result in
            if let r = result {
                let n = r["count"] as? Int ?? 0
                done(["deleted": n > 0, "state": r["state"] as? String ?? "", "error": r["error"] as? String ?? NSNull()])
                return
            }
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else {
                return done(["deleted": false, "error": "missing_asset"])
            }
            PHPhotoLibrary.shared().performChanges({ PHAssetChangeRequest.deleteAssets([asset] as NSArray) }) { ok, err in
                let cancelled = (err as NSError?).map { $0.domain == PHPhotosErrorDomain && $0.code == PHPhotosError.userCancelled.rawValue } ?? false
                done(["deleted": ok, "error": ok || cancelled ? NSNull() : "delete_failed"])
            }
        }
    }
}

// NWEB streams the original itself. A redirect (including to a login page)
// cannot serve as the selected original and must not receive its session cookie.
private final class ViewerDownloadRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
