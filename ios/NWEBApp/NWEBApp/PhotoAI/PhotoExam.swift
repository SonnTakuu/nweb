import CoreImage
import CoreML
import Foundation
import ImageIO
import Vision

/// 一张照片的「体检」（PHOTO-AI.md §3.4、§4）。
///
/// 这个文件只用 Vision / Core Image / ImageIO，**iOS 和 macOS 共用**：Mac 上的兜底体检程序直接编译同一个文件，
/// 这样手机和 Mac 用的是同一套请求、同一组修订号、同样的设备选择，分数口径一致（docs/24 §2.4）。
/// 不碰 PhotoKit、不碰 UIKit。
struct PhotoExam: Codable, Equatable {
    /// 体检格式版本（字段变了才升）
    var v = 1
    /// 美学总分（`VNCalculateImageAestheticsScoresRequest.overallScore`，-1…1，原值不换算）
    var aes: Double?
    /// 「实用类」（截图、文档、收据这类；苹果原话：not necessarily of poor image quality, but may not have memorable content）
    var utility: Bool?
    /// 图像特征（`VNGenerateImageFeaturePrintRequest`），半精度小端存储；距离用 `PhotoFeature.distance`
    var fp: Data?
    var fpDim: Int?
    /// 面积最大的若干张脸（最多 `PhotoExaminer.maxFaces`）。坐标是 0–1、**左上角为原点**（网页 / 服务器习惯）
    var faces: [Face] = []
    /// 检出的人脸总数（faces 只存前几张）
    var faceCount = 0
    /// 检出的人（上半身框）数；`backs` = 有人框、却没有对应的脸（≈ 背对镜头）
    var humans: Int?
    var backs: Int?
    /// 场景标签前几个（置信度 ≥ 阈值），[标识, 置信度]
    var labels: [Label] = []
    /// 感知哈希（dHash，64 位，16 位十六进制）：对模糊、明暗不敏感，补特征距离的短板（糊了的照片特征距离会变得很大）
    var ph: String?
    /// 清晰度：长边缩到 256 像素后的拉普拉斯方差。只在同一组里相对比较（内容不同绝对值没意义）
    var sharp: Double?
    /// 分析用的图的像素尺寸（不是原图）
    var w = 0
    var h = 0
    /// 各请求实际用的修订号：aes / fp / faceq / lmk / human / cls
    var rev: [String: Int] = [:]
    /// 主阶段算在哪：ane（神经引擎）/ cpu / mixed；`sim` 前缀 = 模拟器
    var dev = "auto"
    /// 各段耗时（毫秒）：decode（取图，由调用方填）/ vision / landmarks / ci / total
    var ms: [String: Double] = [:]
    /// 某个请求失败时记一笔（其余照常），例如 ["aes": "VNErrorDomain 9"]
    var errors: [String: String]?

    struct Face: Codable, Equatable {
        var x: Double, y: Double, w: Double, h: Double
        /// 拍摄质量 0–1（`VNDetectFaceCaptureQualityRequest`）
        var q: Double?
        /// 眼睛开合比（人脸关键点算的：眼睛轮廓短轴 / 长轴），[左, 右]；闭眼大约 < 0.12（规则里可调）
        var ear: [Double]?
        /// Core Image 的闭眼判断 [左, 右]（老接口，作参考）
        var ciClosed: [Bool]?
        /// 在笑（Core Image）
        var smile: Bool?
        /// 头部转向（弧度），Vision 给的
        var yaw: Double?
        var roll: Double?
        var area: Double { w * h }
    }

    /// 编成 `["outdoor", 0.82]` 这种两元数组（与 docs/24 §4.9 的格式一致）
    struct Label: Codable, Equatable {
        var id: String
        var c: Double
        init(id: String, c: Double) { self.id = id; self.c = c }
        init(from decoder: Decoder) throws {
            var u = try decoder.unkeyedContainer()
            id = try u.decode(String.self); c = try u.decode(Double.self)
        }
        func encode(to encoder: Encoder) throws {
            var u = encoder.unkeyedContainer()
            try u.encode(id); try u.encode((c * 1000).rounded() / 1000)
        }
    }

    func jsonString() -> String {
        let e = JSONEncoder(); e.outputFormatting = [.sortedKeys]
        return (try? e.encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    }

    static func from(json: String?) -> PhotoExam? {
        guard let d = json?.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(PhotoExam.self, from: d)
    }

    /// 特征向量还原成 Float
    var feature: [Float]? { fp.map(PhotoFeature.decode) }
}

/// 特征向量的存取与距离。
enum PhotoFeature {
    /// Float → 半精度小端（768 维约 1.5 KB）
    static func encode(_ v: [Float]) -> Data {
        var out = Data(capacity: v.count * 2)
        for f in v {
            let bits = Float16(f).bitPattern.littleEndian
            withUnsafeBytes(of: bits) { out.append(contentsOf: $0) }
        }
        return out
    }

    static func decode(_ d: Data) -> [Float] {
        let n = d.count / 2
        var out = [Float](repeating: 0, count: n)
        d.withUnsafeBytes { raw in
            for i in 0..<n {
                let lo = UInt16(raw[2 * i]), hi = UInt16(raw[2 * i + 1])
                out[i] = Float(Float16(bitPattern: lo | (hi << 8)))
            }
        }
        return out
    }

    /// 欧氏距离。和 `VNFeaturePrintObservation.computeDistance` 对修订 2 的结果一致（Mac 上用同一批图核对过，见 PHOTO-AI.md §7）。
    static func distance(_ a: [Float], _ b: [Float]) -> Double {
        guard a.count == b.count, !a.isEmpty else { return .infinity }
        var s: Float = 0
        for i in 0..<a.count { let d = a[i] - b[i]; s += d * d }
        return Double(s.squareRoot())
    }
}

/// 做体检的那个对象。**不是线程安全的**：一个线程用一个（内部缓存了 CIDetector）。
final class PhotoExaminer {
    /// 固定的修订号（手机和 Mac 必须一样；系统不支持某个时退回默认并如实记在 `rev` 里）
    static let pinnedRevisions: [String: Int] = [
        "aes": 1,      // VNCalculateImageAestheticsScoresRequestRevision1（curator 用的同一个）
        "fp": 2,       // VNGenerateImageFeaturePrintRequestRevision2（768 维）
        "faceq": 3,    // VNDetectFaceCaptureQualityRequestRevision3
        "lmk": 3,      // VNDetectFaceLandmarksRequestRevision3
        "human": 2,    // VNDetectHumanRectanglesRequestRevision2
        "cls": 2,      // VNClassifyImageRequestRevision2
    ]
    static let maxFaces = 8
    static let labelTop = 5
    static let labelMin = 0.3

    /// 分析用图的长边（像素）。手机上用系统相册给的这个尺寸的小图；Mac 兜底按同一个尺寸缩（PHOTO-AI.md §4.1）
    static let examLongEdge = 1024

    /// true：每个阶段优先神经引擎、没有就 CPU，**绝不选显卡**（iOS 后台不许用显卡；与 curator 的做法一致）
    var avoidGPU = true

    private lazy var ciContext = CIContext(options: [.useSoftwareRenderer: true, .cacheIntermediates: false])
    private lazy var ciDetector = CIDetector(ofType: CIDetectorTypeFace, context: ciContext,
                                             options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])

    init() {}

    /// 体检一张图。任何一个请求失败都不影响其余的（记在 errors 里）。
    func examine(_ image: CGImage, orientation: CGImagePropertyOrientation = .up) -> PhotoExam {
        let t0 = Self.now()
        var ex = PhotoExam()
        let oriented = [.left, .right, .leftMirrored, .rightMirrored].contains(orientation)
        ex.w = oriented ? image.height : image.width
        ex.h = oriented ? image.width : image.height
        var errors: [String: String] = [:]

        let aesReq = VNCalculateImageAestheticsScoresRequest()
        let fpReq = VNGenerateImageFeaturePrintRequest()
        let fqReq = VNDetectFaceCaptureQualityRequest()
        let humReq = VNDetectHumanRectanglesRequest()
        humReq.upperBodyOnly = true
        let clsReq = VNClassifyImageRequest()
        let all: [(String, VNRequest)] = [("aes", aesReq), ("fp", fpReq), ("faceq", fqReq), ("human", humReq), ("cls", clsReq)]
        var devs = Set<String>()
        for (k, r) in all {
            pin(r, k)
            devs.insert(configureDevice(r))
        }
        let handler = VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:])
        // 一次 perform 一个请求：某个请求在这台机器上不支持（例如模拟器上的美学分）时，不连累其他请求
        for (k, r) in all {
            do { try handler.perform([r]) } catch { errors[k] = Self.short(error) }
            ex.rev[k] = r.revision
        }
        let t1 = Self.now()

        if let o = aesReq.results?.first {
            ex.aes = Double(o.overallScore); ex.utility = o.isUtility
        }
        if let o = fpReq.results?.first, o.elementType == .float, o.elementCount > 0 {
            let floats: [Float] = o.data.withUnsafeBytes { Array($0.bindMemory(to: Float.self).prefix(o.elementCount)) }
            ex.fp = PhotoFeature.encode(floats); ex.fpDim = floats.count
        }
        let faceObs = (fqReq.results ?? []).sorted { $0.boundingBox.width * $0.boundingBox.height > $1.boundingBox.width * $1.boundingBox.height }
        ex.faceCount = faceObs.count
        let top = Array(faceObs.prefix(Self.maxFaces))

        // 人脸关键点：用质量请求找到的脸，不重新找（同一组脸，顺序一致）
        var lmkFaces: [VNFaceObservation] = []
        if !top.isEmpty {
            let lmk = VNDetectFaceLandmarksRequest()
            pin(lmk, "lmk"); devs.insert(configureDevice(lmk))
            lmk.inputFaceObservations = top
            do { try handler.perform([lmk]); lmkFaces = lmk.results ?? [] } catch { errors["lmk"] = Self.short(error) }
            ex.rev["lmk"] = lmk.revision
        }
        let t2 = Self.now()

        // Core Image：闭眼、笑（只在有脸时跑）
        var ciFaces: [CIFaceFeature] = []
        var ciExtent = CGRect.zero
        if !top.isEmpty, let det = ciDetector {
            let ci = CIImage(cgImage: image).oriented(orientation)
            ciExtent = ci.extent
            ciFaces = det.features(in: ci, options: [CIDetectorSmile: true, CIDetectorEyeBlink: true, CIDetectorImageOrientation: 1])
                .compactMap { $0 as? CIFaceFeature }
        }
        let t3 = Self.now()
        let upright: CGImage? = orientation == .up ? image : { let o = CIImage(cgImage: image).oriented(orientation); return ciContext.createCGImage(o, from: o.extent) }()
        if let up = upright {
            ex.ph = Self.dHash(up)
            ex.sharp = Self.sharpness(up)
        }

        for (i, o) in top.enumerated() {
            let b = o.boundingBox                                  // Vision：0–1，左下角原点；贴边的脸会略超出 0–1
            let c = b.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))   // 截到图内（服务器要求 0–1）
            var f = c.isNull ? PhotoExam.Face(x: 0, y: 0, w: 0, h: 0)
                             : PhotoExam.Face(x: Self.r(c.minX), y: Self.r(1 - c.maxY), w: Self.r(c.width), h: Self.r(c.height))
            f.q = o.faceCaptureQuality.map { Self.r(Double($0)) }
            f.yaw = o.yaw.map { Self.r($0.doubleValue) }
            f.roll = o.roll.map { Self.r($0.doubleValue) }
            let lm = lmkFaces.first { $0.uuid == o.uuid } ?? (i < lmkFaces.count ? lmkFaces[i] : nil)
            if let lm = lm?.landmarks {
                let l = Self.eyeRatio(lm.leftEye, face: b, w: ex.w, h: ex.h)
                let rr = Self.eyeRatio(lm.rightEye, face: b, w: ex.w, h: ex.h)
                if let l, let rr { f.ear = [Self.r(l), Self.r(rr)] }
            }
            if ciExtent.width > 0, let m = Self.match(b, ciFaces, extent: ciExtent) {
                f.ciClosed = [m.leftEyeClosed, m.rightEyeClosed]
                f.smile = m.hasSmile
            }
            ex.faces.append(f)
        }

        if let hs = humReq.results {
            ex.humans = hs.count
            // 人框里没有任何一张脸的中心 → 算背影
            ex.backs = hs.filter { h in !faceObs.contains { h.boundingBox.contains(CGPoint(x: $0.boundingBox.midX, y: $0.boundingBox.midY)) } }.count
        }
        if let cs = clsReq.results {
            ex.labels = cs.filter { Double($0.confidence) >= Self.labelMin }
                .sorted { $0.confidence > $1.confidence }
                .prefix(Self.labelTop)
                .map { PhotoExam.Label(id: $0.identifier, c: Double($0.confidence)) }
        }
        #if targetEnvironment(simulator)
        ex.dev = "sim-" + (devs.count == 1 ? devs.first! : "mixed")
        #else
        ex.dev = devs.count == 1 ? devs.first! : "mixed"
        #endif
        let t4 = Self.now()
        ex.ms = ["vision": Self.r1((t1 - t0) * 1000), "landmarks": Self.r1((t2 - t1) * 1000), "ci": Self.r1((t3 - t2) * 1000),
                 "hash": Self.r1((t4 - t3) * 1000), "total": Self.r1((t4 - t0) * 1000)]
        ex.errors = errors.isEmpty ? nil : errors
        return ex
    }

    // MARK: 感知哈希、清晰度（纯 CPU，各约 1 毫秒）

    private static func gray(_ img: CGImage, w: Int, h: Int) -> [UInt8]? {
        var buf = [UInt8](repeating: 0, count: w * h)
        let ok = buf.withUnsafeMutableBytes { raw -> Bool in
            guard let c = CGContext(data: raw.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            c.interpolationQuality = .medium
            c.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        return ok ? buf : nil
    }

    /// dHash：缩成 9×8 灰度，每行相邻像素比大小 → 64 位
    static func dHash(_ img: CGImage) -> String? {
        guard let g = gray(img, w: 9, h: 8) else { return nil }
        var bits: UInt64 = 0
        for y in 0..<8 { for x in 0..<8 { bits = (bits << 1) | (g[y * 9 + x] > g[y * 9 + x + 1] ? 1 : 0) } }
        return String(format: "%016llx", bits)
    }

    static func hamming(_ a: String?, _ b: String?) -> Int? {
        guard let a, let b, let x = UInt64(a, radix: 16), let y = UInt64(b, radix: 16) else { return nil }
        return (x ^ y).nonzeroBitCount
    }

    /// 拉普拉斯方差（长边 256）
    static func sharpness(_ img: CGImage) -> Double? {
        let s = 256.0 / Double(max(img.width, img.height))
        let w = max(8, Int(Double(img.width) * s)), h = max(8, Int(Double(img.height) * s))
        guard let g = gray(img, w: w, h: h) else { return nil }
        var sum = 0.0, sum2 = 0.0, n = 0.0
        for y in 1..<(h - 1) { for x in 1..<(w - 1) {
            let i = y * w + x
            let l = Double(g[i - 1]) + Double(g[i + 1]) + Double(g[i - w]) + Double(g[i + w]) - 4 * Double(g[i])
            sum += l; sum2 += l * l; n += 1
        } }
        guard n > 0 else { return nil }
        let mean = sum / n
        return r1(sum2 / n - mean * mean)
    }

    // MARK: 设备与修订号

    private func pin(_ r: VNRequest, _ key: String) {
        guard let want = Self.pinnedRevisions[key] else { return }
        if type(of: r).supportedRevisions.contains(want) { r.revision = want }
    }

    /// 每个阶段：神经引擎 > CPU，不选显卡。返回主阶段用的是什么。
    private func configureDevice(_ r: VNRequest) -> String {
        guard avoidGPU, let stages = try? r.supportedComputeStageDevices else { return "auto" }
        var main = "auto"
        for (stage, devices) in stages {
            let ane = devices.first { if case .neuralEngine = $0 { return true }; return false }
            let cpu = devices.first { if case .cpu = $0 { return true }; return false }
            guard let pick = ane ?? cpu else { continue }
            r.setComputeDevice(pick, for: stage)
            if stage == .main { main = ane != nil ? "ane" : "cpu" }
        }
        return main
    }

    // MARK: 小工具

    /// 眼睛开合比：轮廓点里最远的两点定长轴，短轴 = 各点到长轴的垂直跨度。换到像素坐标再算，不受脸框长宽比影响。
    static func eyeRatio(_ region: VNFaceLandmarkRegion2D?, face: CGRect, w: Int, h: Int) -> Double? {
        guard let region, region.pointCount >= 4 else { return nil }
        let pts = region.normalizedPoints.map { p in
            CGPoint(x: (face.minX + p.x * face.width) * CGFloat(w), y: (face.minY + p.y * face.height) * CGFloat(h))
        }
        var best: (CGPoint, CGPoint, CGFloat) = (pts[0], pts[0], 0)
        for i in 0..<pts.count { for j in (i + 1)..<pts.count {
            let d = hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y)
            if d > best.2 { best = (pts[i], pts[j], d) }
        } }
        guard best.2 > 0 else { return nil }
        let ux = (best.1.x - best.0.x) / best.2, uy = (best.1.y - best.0.y) / best.2
        let proj = pts.map { -uy * ($0.x - best.0.x) + ux * ($0.y - best.0.y) }
        return Double(((proj.max() ?? 0) - (proj.min() ?? 0)) / best.2)
    }

    /// Vision 的脸框（0–1、左下原点）对上 Core Image 的脸（像素、左下原点）：取交并比最大且 ≥ 0.3 的
    private static func match(_ b: CGRect, _ faces: [CIFaceFeature], extent: CGRect) -> CIFaceFeature? {
        var best: (CIFaceFeature, CGFloat)?
        for f in faces {
            let n = CGRect(x: (f.bounds.minX - extent.minX) / extent.width, y: (f.bounds.minY - extent.minY) / extent.height,
                           width: f.bounds.width / extent.width, height: f.bounds.height / extent.height)
            let i = n.intersection(b)
            guard !i.isNull else { continue }
            let iou = (i.width * i.height) / (n.width * n.height + b.width * b.height - i.width * i.height)
            if iou >= 0.3, iou > (best?.1 ?? 0) { best = (f, iou) }
        }
        return best?.0
    }

    /// 从文件取「长边 ≤ maxEdge」的图（按 EXIF 方向转正）。Mac 兜底和单元测试用；手机上用 PhotoKit 给的小图。
    static func loadImage(url: URL, maxEdge: Int = examLongEdge) -> CGImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let opt: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: maxEdge,
                                    kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, opt as CFDictionary)
    }

    static func short(_ e: Error) -> String { let n = e as NSError; return "\(n.domain) \(n.code)" }
    static func now() -> Double { ProcessInfo.processInfo.systemUptime }
    static func r(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }
    static func r(_ v: CGFloat) -> Double { r(Double(v)) }
    static func r1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
}
