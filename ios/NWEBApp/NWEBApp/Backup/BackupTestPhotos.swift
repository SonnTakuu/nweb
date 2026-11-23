#if DEBUG && targetEnvironment(simulator)
import AVFoundation
import CoreImage
import ImageIO
import Photos
import UIKit
import UniformTypeIdentifiers

/// 只在模拟器的 Debug 构建里：用启动参数 `-NWEBTestPhoto '<json>'` 往系统相册造测试照片（真的走 PhotoKit，造出「改过的照片」）。
/// 真机与 Release 构建里没有这个文件的内容。结果（本机标识）写在 Documents/nweb-test-photos.json。
/// json：{"op":"create","n":2,"daysAgo":0,"favorite":false,"album":"名字","edited":true,"live":true}  造 n 张；edited=true 时立刻改一遍（有编辑数据和渲染图）；live=true 造 Live Photo（照片＋配对短视频）
///       {"op":"edit","ids":["…"]}  把已有的照片改一遍（没给 ids 就改上次造的）
enum BackupTestPhotos {
    static func runIfRequested() {
        guard let raw = ShellConfig.launchArgument("NWEBTestPhoto"),
              let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { return }
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
            let op = o["op"] as? String
            let out = op == "edit" ? edit(o) : op == "info" ? info(o) : create(o)
            let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent(op == "info" ? "nweb-test-info.json" : "nweb-test-photos.json")
            try? JSONSerialization.data(withJSONObject: out).write(to: url)
            BackupEngine.shared.log("test photos: \(out)")
        }
    }

    private static let store = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("nweb-test-photos.json")

    private static func image(_ tag: String) -> UIImage {
        let r = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 900))
        return r.image { c in
            UIColor(hue: CGFloat.random(in: 0...1), saturation: 0.6, brightness: 0.9, alpha: 1).setFill()
            c.fill(CGRect(x: 0, y: 0, width: 1200, height: 900))
            (tag as NSString).draw(at: CGPoint(x: 60, y: 60), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 64), .foregroundColor: UIColor.white])
        }
    }

    /// Live Photo 的两半：带同一个 content identifier 的 JPEG 和 1 秒 MOV（Apple 配对 Live Photo 的办法）。
    private static func liveFiles(_ tag: String) -> (URL, URL)? {
        let id = UUID().uuidString
        let dir = FileManager.default.temporaryDirectory
        let photo = dir.appendingPathComponent("\(id).jpg"), video = dir.appendingPathComponent("\(id).mov")
        guard let cg = image(tag).cgImage, let dst = CGImageDestinationCreateWithURL(photo as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dst, cg, [kCGImagePropertyMakerAppleDictionary: ["17": id]] as CFDictionary)
        guard CGImageDestinationFinalize(dst) else { return nil }
        guard let w = try? AVAssetWriter(outputURL: video, fileType: .mov) else { return nil }
        let item = AVMutableMetadataItem()
        item.keySpace = .quickTimeMetadata; item.key = AVMetadataKey.quickTimeMetadataKeyContentIdentifier as NSString
        item.value = id as NSString; item.dataType = "com.apple.metadata.datatype.UTF-8"
        w.metadata = [item]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 480, AVVideoHeightKey: 360])
        let ad = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: 480, kCVPixelBufferHeightKey as String: 360])
        // 静态图时间点（Live Photo 要有这条定时元数据轨）
        let specs: [[String: Any]] = [[kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String: "mdta/com.apple.quicktime.still-image-time", kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String: "com.apple.metadata.datatype.int8"]]
        var fmt: CMFormatDescription?
        CMMetadataFormatDescriptionCreateWithMetadataSpecifications(allocator: kCFAllocatorDefault, metadataType: kCMMetadataFormatType_Boxed, metadataSpecifications: specs as CFArray, formatDescriptionOut: &fmt)
        let mInput = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: fmt)
        let mAd = AVAssetWriterInputMetadataAdaptor(assetWriterInput: mInput)
        w.add(input); w.add(mInput)
        guard w.startWriting() else { return nil }
        w.startSession(atSourceTime: .zero)
        let still = AVMutableMetadataItem()
        still.identifier = AVMetadataIdentifier("mdta/com.apple.quicktime.still-image-time"); still.dataType = "com.apple.metadata.datatype.int8"; still.value = 0 as NSNumber
        mAd.append(AVTimedMetadataGroup(items: [still], timeRange: CMTimeRange(start: .zero, duration: CMTime(value: 1, timescale: 30))))
        for f in 0..<30 {
            while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.01) }
            var pb: CVPixelBuffer?
            CVPixelBufferCreate(kCFAllocatorDefault, 480, 360, kCVPixelFormatType_32BGRA, nil, &pb)
            guard let pb else { return nil }
            CVPixelBufferLockBaseAddress(pb, [])
            if let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: 480, height: 360, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) {
                ctx.setFillColor(UIColor(hue: CGFloat(f) / 30, saturation: 0.7, brightness: 0.9, alpha: 1).cgColor); ctx.fill(CGRect(x: 0, y: 0, width: 480, height: 360))
            }
            CVPixelBufferUnlockBaseAddress(pb, [])
            ad.append(pb, withPresentationTime: CMTime(value: CMTimeValue(f), timescale: 30))
        }
        input.markAsFinished(); mInput.markAsFinished()
        let sem = DispatchSemaphore(value: 0)
        w.finishWriting { sem.signal() }
        sem.wait()
        return w.status == .completed ? (photo, video) : nil
    }

    private static func create(_ o: [String: Any]) -> [String: Any] {
        let n = o["n"] as? Int ?? 1
        let days = o["daysAgo"] as? Double ?? 0
        let fav = o["favorite"] as? Bool ?? false
        let tag = o["tag"] as? String ?? "NWEB test"
        var ids: [String] = []
        for i in 0..<n {
            var id: String?
            let when = Date().addingTimeInterval(-days * 86400 - Double(i) * 60)
            if o["live"] as? Bool == true, let (photo, video) = liveFiles("\(tag) \(i + 1)") {
                try? PHPhotoLibrary.shared().performChangesAndWait {
                    let req = PHAssetCreationRequest.forAsset()
                    req.addResource(with: .photo, fileURL: photo, options: nil)
                    req.addResource(with: .pairedVideo, fileURL: video, options: nil)
                    req.creationDate = when
                    req.isFavorite = fav
                    id = req.placeholderForCreatedAsset?.localIdentifier
                }
            } else {
                try? PHPhotoLibrary.shared().performChangesAndWait {
                    let req = PHAssetChangeRequest.creationRequestForAsset(from: image("\(tag) \(i + 1)"))
                    req.creationDate = when
                    req.isFavorite = fav
                    id = req.placeholderForCreatedAsset?.localIdentifier
                }
            }
            if let id { ids.append(id) }
        }
        var res: [String: Any] = ["ids": ids]
        if let name = o["album"] as? String, !ids.isEmpty {
            var cid: String?
            try? PHPhotoLibrary.shared().performChangesAndWait {
                let existing = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil)
                var found: PHAssetCollection?
                existing.enumerateObjects { c, _, stop in if c.localizedTitle == name { found = c; stop.pointee = true } }
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                if let found { PHAssetCollectionChangeRequest(for: found)?.addAssets(assets) }
                else { let r = PHAssetCollectionChangeRequest.creationRequestForAssetCollection(withTitle: name); r.addAssets(assets); cid = r.placeholderForCreatedAssetCollection.localIdentifier }
            }
            res["album"] = name; res["albumId"] = cid ?? NSNull()
        }
        if o["edited"] as? Bool == true { res["edited"] = editAssets(ids) }
        return res
    }

    /// 读回：每个本机标识是否还在、是不是 Live、有哪些资源、在哪些相册里（验证释放空间真的删了哪些）
    private static func info(_ o: [String: Any]) -> [String: Any] {
        var ids = o["ids"] as? [String] ?? []
        if ids.isEmpty, let d = try? Data(contentsOf: store), let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] { ids = j["ids"] as? [String] ?? [] }
        var rows: [[String: Any]] = []
        let found = o["all"] as? Bool == true ? PHAsset.fetchAssets(with: nil) : PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        var present = Set<String>()
        found.enumerateObjects { a, _, _ in
            present.insert(a.localIdentifier)
            let types = PHAssetResource.assetResources(for: a).map { r -> String in
                switch r.type { case .photo: return "photo"; case .fullSizePhoto: return "fullSizePhoto"; case .pairedVideo: return "pairedVideo"; case .fullSizePairedVideo: return "fullSizePairedVideo"; case .adjustmentData: return "adjustmentData"; case .video: return "video"; default: return "t\(r.type.rawValue)" }
            }
            var albums: [String] = []
            PHAssetCollection.fetchAssetCollectionsContaining(a, with: .album, options: nil).enumerateObjects { c, _, _ in albums.append(c.localizedTitle ?? "") }
            rows.append(["id": a.localIdentifier, "created": a.creationDate?.timeIntervalSince1970 ?? 0, "type": a.mediaType.rawValue, "live": a.mediaSubtypes.contains(.photoLive), "fav": a.isFavorite, "resources": types, "albums": albums])
        }
        return ["info": rows, "missing": ids.filter { !present.contains($0) }]
    }

    private static func edit(_ o: [String: Any]) -> [String: Any] {
        var ids = o["ids"] as? [String] ?? []
        if ids.isEmpty, let d = try? Data(contentsOf: store), let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] { ids = j["ids"] as? [String] ?? [] }
        return ["ids": ids, "edited": editAssets(ids)]
    }

    /// 真的「编辑」：PHContentEditingOutput 带编辑数据和渲染图，提交后系统里这张就有原图 + 编辑版（fullSizePhoto）+ 编辑数据。
    private static func editAssets(_ ids: [String]) -> Int {
        var done = 0
        PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil).enumerateObjects { a, _, _ in
            let sem = DispatchSemaphore(value: 0)
            let opt = PHContentEditingInputRequestOptions()
            opt.isNetworkAccessAllowed = false
            a.requestContentEditingInput(with: opt) { input, _ in
                var handedOff = false
                defer { if !handedOff { sem.signal() } }
                if let input, input.livePhoto != nil, let ctx = PHLivePhotoEditingContext(livePhotoEditingInput: input) {
                    // Live Photo：用 PHLivePhotoEditingContext 存，编辑后仍带动态视频（fullSizePairedVideo）。
                    // 保存的回调和这个回调在同一条队列上，不能在这里等它，交给它自己收尾。
                    ctx.frameProcessor = { frame, _ in frame.image.applyingFilter("CISepiaTone", parameters: [kCIInputIntensityKey: 0.9]) }
                    let out = PHContentEditingOutput(contentEditingInput: input)
                    out.adjustmentData = PHAdjustmentData(formatIdentifier: "nweb.test.edit", formatVersion: "1.0", data: Data("edit-\(UUID().uuidString)".utf8))
                    handedOff = true
                    ctx.saveLivePhoto(to: out, options: nil) { success, err in
                        if success { try? PHPhotoLibrary.shared().performChangesAndWait { PHAssetChangeRequest(for: a).contentEditingOutput = out }; done += 1 }
                        else { NSLog("[b7] live save error: %@", String(describing: err)) }
                        sem.signal()
                    }
                    return
                }
                guard let input, let src = input.fullSizeImageURL, let ui = UIImage(contentsOfFile: src.path) else { return }
                let out = PHContentEditingOutput(contentEditingInput: input)
                out.adjustmentData = PHAdjustmentData(formatIdentifier: "nweb.test.edit", formatVersion: "1.0", data: Data("edit-\(UUID().uuidString)".utf8))
                let r = UIGraphicsImageRenderer(size: ui.size)
                let img = r.image { c in
                    ui.draw(at: .zero)
                    UIColor.black.withAlphaComponent(0.35).setFill()
                    c.fill(CGRect(x: 0, y: ui.size.height - 160, width: ui.size.width, height: 160))
                    ("EDITED" as NSString).draw(at: CGPoint(x: 60, y: ui.size.height - 130), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 80), .foregroundColor: UIColor.white])
                }
                guard let jpeg = img.jpegData(compressionQuality: 0.9), (try? jpeg.write(to: out.renderedContentURL)) != nil else { return }
                try? PHPhotoLibrary.shared().performChangesAndWait {
                    PHAssetChangeRequest(for: a).contentEditingOutput = out
                }
                done += 1
            }
            sem.wait()
        }
        return done
    }
}
#endif
