import AVFoundation
import ImageIO
import Photos
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import WebKit

/// 原生相册多选（I6）：网页「从照片与视频里选」在外壳里直接打开系统相册（PHPickerViewController），
/// 选完把文件落到 App 的缓存目录，量好元数据、做好缩略图，交给网页的两步发图流程。
///
/// 为什么要原生：WKWebView 里 `<input type=file>` 在 iOS 上一定先弹「照片图库 / 拍照 / 选取文件」三项菜单（F5 从 WebKit 源码核实过），
/// 没法一步进相册。PHPicker 不需要相册授权（系统在另一个进程里画界面，只把用户选中的交给 App）。
///
/// 网页 ↔ 原生（完整契约见 ios/PHOTO-PICKER.md）：
///   - `photos.pick {limit, types, heic}` → `{items:[…], cancelled, errors}`；加载过程中发事件 `photos.progress {done,total}`
///   - 文件字节：`nweb-offline://picked/<id>/file`（支持 Range、从文件流式读，不进内存）——需要页面 CSP 放行 `nweb-offline:`；
///     放行之前用 `photos.read {id, offset, length}` → `{base64, offset, length, size, eof}` 分块读（同 intent.media.read 的形状）
///   - 缩略图：结果里的 `thumb`（data: URL，CSP 已放行 data:）；`thumbUrl` 是同一张图的协议地址
///   - 用完：`photos.release {ids}` 或 `{all:true}`
final class PhotoPicker: NSObject, PHPickerViewControllerDelegate {
    static let shared = PhotoPicker()
    /// 文件挂在 `nweb-offline://picked/…` 下（复用离线前端那个协议：页面 CSP 只要放行一个 `nweb-offline:`）。
    static let schemeHost = "picked"
    static let capability: [String: Any] = ["v": 1, "base": "\(OfflineBundle.scheme)://\(schemeHost)/", "read": true]

    struct Item {
        let id: String
        let dir: URL
        let file: URL
        let thumb: URL?
        let name: String
        let mime: String
        let size: Int64
        let info: [String: Any]
    }

    /// 只在主线程读写。
    private var items: [String: Item] = [:]
    private var pending: ((Any) -> Void)?
    private var pendingFail: ((String) -> Void)?
    private var options = Options()
    private var stopped = Set<ObjectIdentifier>()
    private let io = DispatchQueue(label: "nweb.picked.io", qos: .userInitiated, attributes: .concurrent)

    struct Options {
        var limit = 20
        var images = true
        var videos = true
        /// "jpeg"（默认）：HEIC / HEIF 照片在本机转成 JPEG（保留 EXIF、GPS、方向）；"keep"：原样交出
        var heic = "jpeg"
        var thumbMax: CGFloat = 360
    }

    static var root: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("nweb-picked", isDirectory: true)
    }

    private override init() {
        super.init()
        // 上次运行留下的文件：内存里的登记已经没了，网页也拿不到，整个删掉。
        try? FileManager.default.removeItem(at: Self.root)
    }

    // MARK: 桥

    /// 认识这个消息就处理并返回 true。
    func handleBridge(type: String, payload: [String: Any], host: WebViewController, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        switch type {
        case "photos.pick":
            pick(payload: payload, host: host, reply: reply, fail: fail)
        case "photos.read":
            guard let id = payload["id"] as? String, let it = items[id] else { fail("no_such_item"); return true }
            let which = payload["part"] as? String == "thumb" ? it.thumb : it.file
            guard let url = which else { fail("no_such_item"); return true }
            let offset = max(0, (payload["offset"] as? NSNumber)?.int64Value ?? 0)
            let length = min(max(1, (payload["length"] as? NSNumber)?.intValue ?? (1 << 20)), 4 << 20)   // 一次最多 4 MB
            io.async {
                let size = Self.fileSize(url)
                var data = Data()
                if let h = try? FileHandle(forReadingFrom: url) {
                    try? h.seek(toOffset: UInt64(min(offset, size)))
                    data = (try? h.read(upToCount: length)) ?? Data()
                    try? h.close()
                }
                let b64 = data.base64EncodedString()
                DispatchQueue.main.async {
                    reply(["base64": b64, "offset": offset, "length": data.count, "size": size, "eof": offset + Int64(data.count) >= size])
                }
            }
        case "photos.release":
            let ids: [String] = (payload["all"] as? Bool == true) ? Array(items.keys) : (payload["ids"] as? [String] ?? [])
            var n = 0
            for id in ids { if let it = items.removeValue(forKey: id) { try? FileManager.default.removeItem(at: it.dir); n += 1 } }
            reply(["released": n, "left": items.count])
        case "photos.list":
            reply(["items": items.values.sorted { $0.id < $1.id }.map { $0.info }])
        default:
            return false
        }
        return true
    }

    private func pick(payload: [String: Any], host: WebViewController, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) {
        guard pending == nil, host.presentedViewController == nil else { return fail("busy") }
        var o = Options()
        if let n = (payload["limit"] as? NSNumber)?.intValue { o.limit = max(0, min(n, 100)) }   // 0 = 不限（系统上限）
        if let t = payload["types"] as? [String], !t.isEmpty {
            o.images = t.contains("image"); o.videos = t.contains("video")
            if !o.images && !o.videos { return fail("bad_types") }
        }
        if let h = payload["heic"] as? String, h == "keep" || h == "jpeg" { o.heic = h }
        options = o

        var cfg = PHPickerConfiguration(photoLibrary: .shared())          // 带 assetIdentifier（有相册授权时可读 PHAsset 的位置、时间）
        cfg.selectionLimit = o.limit
        cfg.selection = .ordered                                            // 选的顺序 = 交给网页的顺序（缩略图上显示序号）
        cfg.preferredAssetRepresentationMode = .current                     // 不让系统转码（视频转码很慢）；HEIC 照片下面自己转
        cfg.filter = o.images && o.videos ? .any(of: [.images, .videos]) : (o.images ? .images : .videos)
        let vc = PHPickerViewController(configuration: cfg)
        vc.delegate = self
        pending = reply
        pendingFail = fail
        host.present(vc, animated: true)
        purge(olderThan: 6 * 3600)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let reply = pending else { return }
        pending = nil; pendingFail = nil
        if results.isEmpty { return reply(["items": [], "cancelled": true]) }
        let total = results.count, o = options
        var out = [[String: Any]?](repeating: nil, count: total)
        var errors: [[String: Any]] = []
        var done = 0, next = 0, running = 0
        let started = Date()
        emit("photos.progress", ["done": 0, "total": total])

        func pump() {
            while running < 3, next < total {                                // 同时最多 3 个（iCloud 下载、视频拷贝都慢）
                let i = next; next += 1; running += 1
                load(results[i], index: i, o: o) { [weak self] item, err in
                    running -= 1; done += 1
                    if let item { self?.items[item.id] = item; out[i] = item.info } else { errors.append(["index": i, "error": err ?? "load_failed"]) }
                    self?.emit("photos.progress", ["done": done, "total": total])
                    if done == total {
                        NSLog("[NWEB picker] %ld picked, %ld failed, %.1fs", total - errors.count, errors.count, Date().timeIntervalSince(started))
                        reply(["items": out.compactMap { $0 }, "cancelled": false, "errors": errors])
                    } else { pump() }
                }
            }
        }
        pump()
    }

    private func emit(_ type: String, _ payload: [String: Any]) {
        NWEBHost.controller()?.emit(type, payload)
    }

    // MARK: 加载一项

    /// 完成回调在主线程。
    private func load(_ r: PHPickerResult, index: Int, o: Options, done: @escaping (Item?, String?) -> Void) {
        let p = r.itemProvider
        let regs = p.registeredTypeIdentifiers.compactMap { UTType($0) }
        // 原始表示优先（registeredTypeIdentifiers 的第一个通常就是原件，例如 public.heic / com.apple.quicktime-movie）
        // 实况照片同时带静态图和 live-photo 包：按照片处理（只取静态图）
        let isVideo = regs.contains { $0.conforms(to: .movie) } && !regs.contains { $0.conforms(to: .image) }
        guard let type = regs.first(where: { isVideo ? $0.conforms(to: .movie) : ($0.conforms(to: .image) && !$0.conforms(to: .livePhoto)) }) else {
            return DispatchQueue.main.async { done(nil, "unsupported_type") }
        }
        let id = UUID().uuidString.lowercased()
        let dir = Self.root.appendingPathComponent(id, isDirectory: true)
        let assetId = r.assetIdentifier
        let base = (p.suggestedName?.isEmpty == false ? p.suggestedName! : (isVideo ? "video" : "photo"))
        _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] url, error in
            // 这个临时文件在回调返回后就会被系统删掉：必须在这里同步拿走
            guard let self, let url else {
                NSLog("[NWEB picker] load %ld failed: %@", index, String(describing: error))
                return DispatchQueue.main.async { done(nil, "load_failed") }
            }
            let fm = FileManager.default
            let ext = url.pathExtension.isEmpty ? (type.preferredFilenameExtension ?? "bin") : url.pathExtension
            var file = dir.appendingPathComponent("orig." + ext.lowercased())
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                do { try fm.linkItem(at: url, to: file) } catch { try fm.copyItem(at: url, to: file) }   // 同一卷上硬链接是瞬间的
            } catch {
                NSLog("[NWEB picker] stage %ld failed: %@", index, error.localizedDescription)
                return DispatchQueue.main.async { done(nil, "stage_failed") }
            }
            self.io.async {
                var fileType = UTType(filenameExtension: ext) ?? type
                var converted = false
                let original = fileType.preferredMIMEType ?? "application/octet-stream"
                if !isVideo, o.heic == "jpeg", fileType.conforms(to: .heic) || fileType.conforms(to: .heif) {
                    let jpg = dir.appendingPathComponent("photo.jpg")
                    if Self.toJPEG(file, jpg) { try? fm.removeItem(at: file); file = jpg; fileType = .jpeg; converted = true }
                }
                let finish: ([String: Any]) -> Void = { meta in
                    var m = meta
                    if let assetId { self.mergeAsset(assetId, into: &m) }
                    let thumb = dir.appendingPathComponent("thumb.jpg")
                    let thumbOK = isVideo ? false : Self.imageThumb(file, thumb, max: o.thumbMax)
                    let complete: (Bool) -> Void = { ok in
                        let mime = fileType.preferredMIMEType ?? (isVideo ? "video/quicktime" : "application/octet-stream")
                        let name = (base as NSString).deletingPathExtension + "." + (fileType.preferredFilenameExtension ?? ext)
                        let size = Self.fileSize(file)
                        let thumbData = ok ? (try? Data(contentsOf: thumb)) : nil
                        let u = "\(OfflineBundle.scheme)://\(Self.schemeHost)/\(id)/"
                        var info: [String: Any] = [
                            "id": id, "index": index, "kind": isVideo ? "video" : "image", "name": name, "mime": mime, "size": size,
                            "fileUrl": u + "file", "converted": converted, "originalMime": original,
                            "assetId": assetId ?? NSNull(),
                        ]
                        for k in ["width", "height", "duration", "takenAt", "lat", "lng", "metaSource", "orientation"] { info[k] = m[k] ?? NSNull() }
                        info["thumbUrl"] = thumbData != nil ? u + "thumb" : NSNull()
                        info["thumb"] = thumbData.map { "data:image/jpeg;base64," + $0.base64EncodedString() } ?? NSNull()
                        let item = Item(id: id, dir: dir, file: file, thumb: thumbData != nil ? thumb : nil, name: name, mime: mime, size: size, info: info)
                        DispatchQueue.main.async { done(item, nil) }
                    }
                    if isVideo { Self.videoThumb(file, thumb, max: o.thumbMax, completion: complete) } else { complete(thumbOK) }
                }
                if isVideo { Self.videoMeta(file, completion: finish) } else { finish(Self.imageMeta(file)) }
            }
        }
    }

    /// 有相册授权（全部或「所选照片」里含这张）时，用 PHAsset 的位置、拍摄时间补齐（文件里被抹掉位置时也能拿到）。
    /// 不在这里请求授权：选图本身不需要，弹授权框会打断发动态。
    private func mergeAsset(_ assetId: String, into m: inout [String: Any]) {
        let st = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard st == .authorized || st == .limited,
              let a = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else { return }
        var used = false
        if m["lat"] == nil, let loc = a.location {
            m["lat"] = loc.coordinate.latitude; m["lng"] = loc.coordinate.longitude; used = true
        }
        if m["takenAt"] == nil, let d = a.creationDate { m["takenAt"] = Self.iso(d, tz: nil); used = true }
        if m["width"] == nil { m["width"] = a.pixelWidth; m["height"] = a.pixelHeight }
        if a.mediaType == .video, m["duration"] == nil { m["duration"] = a.duration }
        if used { m["metaSource"] = (m["metaSource"] as? String).map { $0 + "+asset" } ?? "asset" }
    }

    // MARK: 图片

    static func toJPEG(_ src: URL, _ dst: URL) -> Bool {
        guard let s = CGImageSourceCreateWithURL(src as CFURL, nil),
              let d = CGImageDestinationCreateWithURL(dst as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        // AddImageFromSource 连同元数据（EXIF、GPS、TIFF 方向）一起拷；像素不转正（和相机原片一样靠 Orientation）
        CGImageDestinationAddImageFromSource(d, s, 0, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        return CGImageDestinationFinalize(d)
    }

    static func imageMeta(_ url: URL) -> [String: Any] {
        guard let s = CGImageSourceCreateWithURL(url as CFURL, nil),
              let p = CGImageSourceCopyPropertiesAtIndex(s, 0, nil) as? [CFString: Any] else { return [:] }
        var m: [String: Any] = ["metaSource": "file"]
        var w = p[kCGImagePropertyPixelWidth] as? Int, h = p[kCGImagePropertyPixelHeight] as? Int
        let orient = p[kCGImagePropertyOrientation] as? Int ?? 1
        if orient >= 5 { swap(&w, &h) }                                     // 宽高按转正后的方向给
        m["width"] = w; m["height"] = h; m["orientation"] = orient
        if let g = p[kCGImagePropertyGPSDictionary] as? [CFString: Any],
           var lat = (g[kCGImagePropertyGPSLatitude] as? NSNumber)?.doubleValue, var lng = (g[kCGImagePropertyGPSLongitude] as? NSNumber)?.doubleValue {
            if (g[kCGImagePropertyGPSLatitudeRef] as? String)?.uppercased() == "S" { lat = -lat }
            if (g[kCGImagePropertyGPSLongitudeRef] as? String)?.uppercased() == "W" { lng = -lng }
            if lat != 0 || lng != 0 { m["lat"] = lat; m["lng"] = lng }
        }
        if let e = p[kCGImagePropertyExifDictionary] as? [CFString: Any], let s = e[kCGImagePropertyExifDateTimeOriginal] as? String {
            m["takenAt"] = exifDate(s, offset: e[kCGImagePropertyExifOffsetTimeOriginal] as? String) ?? NSNull()
        }
        return m
    }

    /// "2024:05:01 12:34:56" + "+09:00" → "2024-05-01T12:34:56+09:00"（没有时区就不带，交给网页按本地时间理解）
    static func exifDate(_ s: String, offset: String?) -> String? {
        let parts = s.split(separator: " ")
        guard parts.count == 2 else { return nil }
        let d = parts[0].replacingOccurrences(of: ":", with: "-")
        return d + "T" + parts[1] + (offset ?? "")
    }

    static func imageThumb(_ src: URL, _ dst: URL, max: CGFloat) -> Bool {
        guard let s = CGImageSourceCreateWithURL(src as CFURL, nil) else { return false }
        let o: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                  kCGImageSourceThumbnailMaxPixelSize: max, kCGImageSourceShouldCacheImmediately: true]
        guard let img = CGImageSourceCreateThumbnailAtIndex(s, 0, o as CFDictionary) else { return false }
        return writeJPEG(img, dst)
    }

    static func writeJPEG(_ img: CGImage, _ dst: URL) -> Bool {
        guard let d = CGImageDestinationCreateWithURL(dst as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(d, img, [kCGImageDestinationLossyCompressionQuality: 0.75] as CFDictionary)
        return CGImageDestinationFinalize(d)
    }

    // MARK: 视频

    static func videoMeta(_ url: URL, completion: @escaping ([String: Any]) -> Void) {
        let asset = AVURLAsset(url: url)
        Task {
            var m: [String: Any] = ["metaSource": "file"]
            if let d = try? await asset.load(.duration), d.isNumeric { m["duration"] = (d.seconds * 1000).rounded() / 1000 }
            if let t = try? await asset.loadTracks(withMediaType: .video).first,
               let (size, tf) = try? await t.load(.naturalSize, .preferredTransform) {
                let r = CGRect(origin: .zero, size: size).applying(tf)
                m["width"] = Int(abs(r.width).rounded()); m["height"] = Int(abs(r.height).rounded())
            }
            let md = (try? await asset.load(.metadata)) ?? []
            let common = (try? await asset.load(.commonMetadata)) ?? []
            // iPhone 写 mdta 的 com.apple.quicktime.location.ISO6709；别的设备 / 工具常写 udta ©xyz——都经「通用」位置项拿到
            if let loc = AVMetadataItem.metadataItems(from: md, filteredByIdentifier: .quickTimeMetadataLocationISO6709).first
                ?? AVMetadataItem.metadataItems(from: common, filteredByIdentifier: .commonIdentifierLocation).first,
               let s = try? await loc.load(.stringValue), let (lat, lng) = iso6709(s) {
                m["lat"] = lat; m["lng"] = lng
            }
            if let c = AVMetadataItem.metadataItems(from: md, filteredByIdentifier: .quickTimeMetadataCreationDate).first,
               let s = try? await c.load(.stringValue) {
                // 相机写的是带时区的 ISO 8601，时区常是「+0900」：补成「+09:00」（Safari 的 Date 不认没有冒号的写法）
                m["takenAt"] = s.replacingOccurrences(of: #"([+-]\d{2})(\d{2})$"#, with: "$1:$2", options: .regularExpression)
            } else if let c = try? await asset.load(.creationDate), let d = try? await c.load(.dateValue) {
                m["takenAt"] = iso(d, tz: nil)
            }
            completion(m)
        }
    }

    /// "+35.6895+139.6917+040.000/" → (35.6895, 139.6917)
    static func iso6709(_ s: String) -> (Double, Double)? {
        var nums: [Double] = []
        var cur = ""
        for ch in s {
            if (ch == "+" || ch == "-" || ch == "/"), !cur.isEmpty { if let v = Double(cur) { nums.append(v) }; cur = "" }
            if ch != "/" { cur.append(ch) }
        }
        if !cur.isEmpty, let v = Double(cur) { nums.append(v) }
        guard nums.count >= 2, abs(nums[0]) <= 90, abs(nums[1]) <= 180 else { return nil }
        return (nums[0], nums[1])
    }

    static func videoThumb(_ src: URL, _ dst: URL, max: CGFloat, completion: @escaping (Bool) -> Void) {
        let g = AVAssetImageGenerator(asset: AVURLAsset(url: src))
        g.appliesPreferredTrackTransform = true
        g.maximumSize = CGSize(width: max, height: max)
        g.requestedTimeToleranceBefore = .positiveInfinity
        g.requestedTimeToleranceAfter = CMTime(seconds: 1, preferredTimescale: 600)
        g.generateCGImageAsynchronously(for: CMTime(seconds: 0.1, preferredTimescale: 600)) { img, _, _ in
            completion(img.map { writeJPEG($0, dst) } ?? false)
        }
    }

    // MARK: 协议 nweb-offline://picked/<id>/file|thumb

    /// 由 OfflineBundle 转过来（主线程）。支持 Range（`<video>` 拖动、网页按块读上传），从文件分段读、分段回，不整块进内存。
    func serve(_ task: WKURLSchemeTask, url: URL) {
        let seg = url.path.split(separator: "/").map(String.init)
        var headers: [String: String] = ["Cache-Control": "no-store", "Accept-Ranges": "bytes"]
        if let o = task.request.value(forHTTPHeaderField: "Origin"), let ou = URL(string: o), let h = ou.host,
           ou.scheme == OfflineBundle.scheme || ShellConfig.isAppOrigin(scheme: ou.scheme ?? "", host: h, port: ou.port) {
            headers["Access-Control-Allow-Origin"] = o
            headers["Access-Control-Expose-Headers"] = "Content-Range, Content-Length, Accept-Ranges"
            headers["Vary"] = "Origin"
        }
        if task.request.httpMethod == "OPTIONS" {
            headers["Access-Control-Allow-Methods"] = "GET, HEAD"
            headers["Access-Control-Allow-Headers"] = "Range"
            headers["Access-Control-Max-Age"] = "600"
            return respond(task, url, 204, headers)
        }
        guard seg.count == 2, let it = items[seg[0]], let file = seg[1] == "file" ? it.file : (seg[1] == "thumb" ? it.thumb : nil) else {
            headers["Content-Type"] = "text/plain"
            return respond(task, url, 404, headers, body: Data("not found".utf8))
        }
        let size = Self.fileSize(file)
        headers["Content-Type"] = seg[1] == "thumb" ? "image/jpeg" : it.mime
        var start: Int64 = 0, end: Int64 = size - 1, status = 200
        if let r = task.request.value(forHTTPHeaderField: "Range"), let rg = Self.range(r, size: size) {
            (start, end) = rg; status = 206
            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
        } else if task.request.value(forHTTPHeaderField: "Range") != nil {
            headers["Content-Range"] = "bytes */\(size)"
            return respond(task, url, 416, headers)
        }
        let len = size == 0 ? 0 : end - start + 1
        headers["Content-Length"] = String(len)
        guard let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
        task.didReceive(resp)
        if task.request.httpMethod == "HEAD" || len == 0 { return task.didFinish() }
        let key = ObjectIdentifier(task)
        stopped.remove(key)
        let chunk = 512 * 1024
        io.async { [weak self] in
            guard let h = try? FileHandle(forReadingFrom: file) else {
                return DispatchQueue.main.async { if self?.stopped.remove(key) == nil { task.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist)) } }
            }
            defer { try? h.close() }
            try? h.seek(toOffset: UInt64(start))
            var left = len
            while left > 0 {
                let d = (try? h.read(upToCount: Int(min(Int64(chunk), left)))) ?? Data()
                if d.isEmpty { break }
                left -= Int64(d.count)
                let last = left <= 0
                // 回主线程交给 WebKit；等它交完再读下一段（背压：网页读得慢时不会把整个文件堆进内存）
                let sem = DispatchSemaphore(value: 0)
                var gone = false
                DispatchQueue.main.async {
                    if self?.stopped.contains(key) ?? true { gone = true } else {
                        task.didReceive(d)
                        if last { task.didFinish() }
                    }
                    sem.signal()
                }
                sem.wait()
                if gone { break }
            }
            DispatchQueue.main.async { self?.stopped.remove(key) }
        }
    }

    func stop(_ task: WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
    }

    private func respond(_ task: WKURLSchemeTask, _ url: URL, _ status: Int, _ headers: [String: String], body: Data = Data()) {
        var h = headers
        h["Content-Length"] = String(body.count)
        guard let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: h) else { return }
        task.didReceive(resp)
        if !body.isEmpty { task.didReceive(body) }
        task.didFinish()
    }

    /// "bytes=a-b" / "bytes=a-" / "bytes=-n"（只认单段）
    static func range(_ s: String, size: Int64) -> (Int64, Int64)? {
        guard s.hasPrefix("bytes="), size > 0 else { return nil }
        let spec = s.dropFirst(6)
        guard !spec.contains(","), let dash = spec.firstIndex(of: "-") else { return nil }
        let a = spec[..<dash].trimmingCharacters(in: .whitespaces), b = spec[spec.index(after: dash)...].trimmingCharacters(in: .whitespaces)
        if a.isEmpty {
            guard let n = Int64(b), n > 0 else { return nil }
            return (max(0, size - n), size - 1)
        }
        guard let st = Int64(a), st < size else { return nil }
        let en = b.isEmpty ? size - 1 : min(Int64(b) ?? (size - 1), size - 1)
        return en >= st ? (st, en) : nil
    }

    // MARK: 工具

    static func fileSize(_ url: URL) -> Int64 {
        (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
    }

    static func iso(_ d: Date, tz: TimeZone?) -> String {
        let f = ISO8601DateFormatter()
        f.timeZone = tz ?? .current
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: d)
    }

    /// 网页忘了 release 的：超过时限的整目录删掉（内存登记一起删）。
    private func purge(olderThan seconds: TimeInterval) {
        let fm = FileManager.default
        guard let dirs = try? fm.contentsOfDirectory(at: Self.root, includingPropertiesForKeys: [.creationDateKey]) else { return }
        for u in dirs {
            let d = (try? u.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? .distantPast
            if Date().timeIntervalSince(d) > seconds { try? fm.removeItem(at: u); items[u.lastPathComponent] = nil }
        }
    }

    var diag: [String: Any] {
        ["items": items.count, "bytes": items.values.reduce(Int64(0)) { $0 + $1.size }, "pending": pending != nil]
    }
}
