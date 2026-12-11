import DigitaqNativeKit
import CoreImage
import CoreImage.CIFilterBuiltins
import UIKit

// 照片编辑（T-432）· 配方、几何、渲染、保存。几何与网页 photo-editor.js 的 peFxTargetToSource／peFaceTransform 逐行同一套
// （裁剪框在「旋转＋翻转之后的」归一化坐标里；rot 是逆时针四分之一圈的次数；先裁剪、再拉直、再旋转翻转取到原图）。
// 保存走网页同一条普通照片路径：POST /api/photo-edit/photos/:id/operations（renderVersion web-sdr-1＋faceTransform）→
// PUT /api/photo-edit/operations/:op/output（JPEG）→ POST …/commit。

struct EditRecipe: Equatable {
    var adj: [String: Double] = [:]          // 调整项：键见 EditAdjust，范围 -100…100（锐化、暗角 0…100）
    var filter = "none"
    var rot = 0                              // 0…3，逆时针
    var flip = false                         // 水平镜像
    var straighten = 0.0                     // 度，-45…45
    var crop = CGRect(x: 0, y: 0, width: 1, height: 1)
    var ar = "free"

    var isIdentity: Bool {
        adj.values.allSatisfy { abs($0) < 0.001 } && filter == "none" && rot == 0 && !flip && abs(straighten) < 0.001
            && abs(crop.minX) + abs(crop.minY) + abs(1 - crop.width) + abs(1 - crop.height) < 0.002
    }
}

/// 调整项：键、系统图标、范围。键与网页 PEA 同名，用词放在 EditorText。
enum EditAdjust: String, CaseIterable, Identifiable {
    case exp, hi, sh, con, sat, warm, vibrance, brightness, sharp, vignette
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .exp: return "sun.max"
        case .hi: return "sun.max.fill"
        case .sh: return "sun.min"
        case .con: return "circle.lefthalf.filled"
        case .sat: return "drop"
        case .warm: return "thermometer.medium"
        case .vibrance: return "sparkles"
        case .brightness: return "light.max"
        case .sharp: return "triangle"
        case .vignette: return "circle.dashed"
        }
    }
    var range: ClosedRange<Double> { (self == .sharp || self == .vignette) ? 0...100 : -100...100 }
}

enum EditFilter: String, CaseIterable, Identifiable {
    case none, vivid, warm, cool, mono, silver, dramatic, fade
    var id: String { rawValue }
}

/// 几何：源 → 目标的仿射矩阵（Canvas 2D 约定：x'=a·x+c·y+e，y'=b·x+d·y+f，像素、y 向下），服务端 faceTransform 要的就是它。
enum EditGeometry {
    struct Transform {
        let matrix: [Double]
        let sourceWidth: Double, sourceHeight: Double, targetWidth: Double, targetHeight: Double
    }

    static func fit(_ angle: Double, _ W: Double, _ H: Double) -> Double {
        let a = abs(angle), c = abs(cos(a)), s = abs(sin(a))
        return min(1, max(1, W) / (max(1, W) * c + max(1, H) * s), max(1, H) / (max(1, W) * s + max(1, H) * c))
    }

    private static func so(_ q: (Double, Double), _ rot: Int, _ flip: Bool) -> (Double, Double) {
        var x = q.0, y = q.1
        for _ in 0..<(rot % 4) { let t = x; x = 1 - y; y = t }
        if flip { x = 1 - x }
        return (x, y)
    }

    static func targetToSource(_ r: EditRecipe, _ w: Double, _ h: Double, _ x: Double, _ y: Double, _ W: Double, _ H: Double) -> (Double, Double) {
        let c = r.crop
        var q = (c.minX + x / max(1, W) * c.width, c.minY + y / max(1, H) * c.height)
        let a = r.straighten * .pi / 180
        if a != 0 {
            let fullW = r.rot % 2 == 1 ? h : w, fullH = r.rot % 2 == 1 ? w : h
            let f = fit(a, fullW, fullH), cs = cos(a), sn = sin(a)
            let dx = (q.0 - 0.5) * fullW, dy = (q.1 - 0.5) * fullH
            q = (0.5 + (cs * dx - sn * dy) * f / fullW, 0.5 + (sn * dx + cs * dy) * f / fullH)
        }
        let u = so(q, r.rot, r.flip)
        return (u.0 * w, u.1 * h)
    }

    static func faceTransform(_ r: EditRecipe, _ w: Double, _ h: Double) -> Transform? {
        let rot = r.rot % 4
        let W0 = rot % 2 == 1 ? h : w, H0 = rot % 2 == 1 ? w : h
        let W = max(1, (W0 * r.crop.width).rounded()), H = max(1, (H0 * r.crop.height).rounded())
        let p0 = targetToSource(r, w, h, 0, 0, W, H), p1 = targetToSource(r, w, h, 1, 0, W, H), p2 = targetToSource(r, w, h, 0, 1, W, H)
        let m00 = p1.0 - p0.0, m01 = p2.0 - p0.0, m10 = p1.1 - p0.1, m11 = p2.1 - p0.1
        let det = m00 * m11 - m01 * m10
        guard det.isFinite, abs(det) > 1e-8, w > 0, h > 0 else { return nil }
        let ia = m11 / det, ib = -m10 / det, ic = -m01 / det, id = m00 / det
        return Transform(matrix: [ia, ib, ic, id, -ia * p0.0 - ic * p0.1, -ib * p0.0 - id * p0.1],
                         sourceWidth: w, sourceHeight: h, targetWidth: W, targetHeight: H)
    }
}

enum EditRenderer {
    static let context = CIContext(options: [.workingColorSpace: CGColorSpace(name: CGColorSpace.sRGB) as Any])

    /// 颜色调整（在原图像素上做），再按几何变换到目标。`source` 的 extent 必须从 (0,0) 起。
    static func render(_ source: CIImage, _ r: EditRecipe) -> (image: CIImage, size: CGSize)? {
        let w = source.extent.width, h = source.extent.height
        guard let t = EditGeometry.faceTransform(r, Double(w), Double(h)) else { return nil }
        let colored = color(source, r)
        // CI 是 y 向上：源 y 翻成向下 → 矩阵 → 目标 y 再翻回向上
        let m = t.matrix
        let flipSource = CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: h)
        let affine = CGAffineTransform(a: m[0], b: m[1], c: m[2], d: m[3], tx: m[4], ty: m[5])
        let flipTarget = CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: CGFloat(t.targetHeight))
        let all = flipSource.concatenating(affine).concatenating(flipTarget)
        let out = colored.clampedToExtent().transformed(by: all, highQualityDownsample: true)
            .cropped(to: CGRect(x: 0, y: 0, width: t.targetWidth, height: t.targetHeight))
        return (out, CGSize(width: t.targetWidth, height: t.targetHeight))
    }

    static func color(_ src: CIImage, _ r: EditRecipe) -> CIImage {
        var img = src
        let extent = src.extent
        func a(_ k: EditAdjust) -> Double { r.adj[k.rawValue] ?? 0 }
        if a(.exp) != 0 { let f = CIFilter.exposureAdjust(); f.inputImage = img; f.ev = Float(a(.exp) / 100 * 2); img = f.outputImage ?? img }
        if a(.hi) != 0 || a(.sh) != 0 {
            let f = CIFilter.highlightShadowAdjust(); f.inputImage = img
            f.highlightAmount = Float(max(0, min(1, 1 + a(.hi) / 100)))
            f.shadowAmount = Float(a(.sh) / 100)
            img = f.outputImage ?? img
        }
        if a(.con) != 0 || a(.sat) != 0 || a(.brightness) != 0 {
            let f = CIFilter.colorControls(); f.inputImage = img
            f.contrast = Float(1 + a(.con) / 100 * 0.5); f.saturation = Float(1 + a(.sat) / 100); f.brightness = Float(a(.brightness) / 100 * 0.3)
            img = f.outputImage ?? img
        }
        if a(.warm) != 0 {
            let f = CIFilter.temperatureAndTint(); f.inputImage = img
            f.neutral = CIVector(x: 6500, y: 0)
            f.targetNeutral = CIVector(x: CGFloat(6500 - a(.warm) * 25), y: 0)       // 正值偏暖
            img = f.outputImage ?? img
        }
        if a(.vibrance) != 0 { let f = CIFilter.vibrance(); f.inputImage = img; f.amount = Float(a(.vibrance) / 100); img = f.outputImage ?? img }
        if a(.sharp) > 0 { let f = CIFilter.sharpenLuminance(); f.inputImage = img; f.sharpness = Float(a(.sharp) / 100 * 1.5); img = f.outputImage ?? img }
        switch EditFilter(rawValue: r.filter) ?? .none {
        case .none: break
        case .vivid: let f = CIFilter.colorControls(); f.inputImage = img; f.saturation = 1.4; f.contrast = 1.1; img = f.outputImage ?? img
        case .warm: let f = CIFilter.temperatureAndTint(); f.inputImage = img; f.neutral = CIVector(x: 6500, y: 0); f.targetNeutral = CIVector(x: 5000, y: 0); img = f.outputImage ?? img
        case .cool: let f = CIFilter.temperatureAndTint(); f.inputImage = img; f.neutral = CIVector(x: 6500, y: 0); f.targetNeutral = CIVector(x: 8500, y: 0); img = f.outputImage ?? img
        case .mono: let f = CIFilter.photoEffectMono(); f.inputImage = img; img = f.outputImage ?? img
        case .silver: let f = CIFilter.photoEffectTonal(); f.inputImage = img; img = f.outputImage ?? img
        case .dramatic: let f = CIFilter.photoEffectProcess(); f.inputImage = img; img = f.outputImage ?? img
        case .fade: let f = CIFilter.photoEffectFade(); f.inputImage = img; img = f.outputImage ?? img
        }
        if a(.vignette) > 0 { let f = CIFilter.vignette(); f.inputImage = img; f.intensity = Float(a(.vignette) / 100 * 1.6); f.radius = 2; img = f.outputImage ?? img }
        return img.cropped(to: extent)
    }

    static func uiImage(_ ci: CIImage, size: CGSize) -> UIImage? {
        guard let cg = context.createCGImage(ci, from: CGRect(origin: .zero, size: size)) else { return nil }
        return UIImage(cgImage: cg)
    }

    static func jpeg(_ ci: CIImage) -> Data? {
        context.jpegRepresentation(of: ci, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
                                   options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.95])
    }
}

// MARK: 编辑接口（与网页同一份）

struct PhotoEditContext: Decodable {
    let id: String
    let revision: Int
    let canReplace: Bool
    let baselineTag: String?
    let replaceReason: String?
    let canRevert: Bool?
    let canRevertOriginal: Bool?
    let kind: String?
}

enum PhotoEditAPI {
    private struct Open: Encodable {
        struct Face: Encodable { let sourceWidth, sourceHeight, targetWidth, targetHeight: Double; let matrix: [Double] }
        struct Recipe: Encodable { let renderVersion: String; let faceTransform: Face? }
        let operationId: String
        let action: String
        let expectedRevision: Int
        let baselineTag: String?
        let recipe: Recipe?
    }
    struct Settled: Decodable { let state: String?; let revision: Int? }

    static func context(_ id: String) async throws -> PhotoEditContext {
        try await NWEBNative.api.get("/api/photo-edit/photos/\(enc(id))")
    }

    static func baseline(_ id: String, _ c: PhotoEditContext) async throws -> Data {
        try await NWEBNative.api.data("GET", "/api/photo-edit/photos/\(enc(id))/baseline",
                                         query: ["revision": String(c.revision), "baselineTag": c.baselineTag ?? "", "role": "still"], body: nil)
    }

    /// 保存（替换）：返回新版本号。中途失败时把未提交的草稿取消掉，不留半截操作。
    static func replace(_ id: String, _ c: PhotoEditContext, _ t: EditGeometry.Transform, jpeg: Data, name: String) async throws -> Int {
        let api = NWEBNative.api
        let op = UUID().uuidString.lowercased()
        let face = Open.Face(sourceWidth: t.sourceWidth, sourceHeight: t.sourceHeight, targetWidth: t.targetWidth, targetHeight: t.targetHeight, matrix: t.matrix)
        let req = Open(operationId: op, action: "replace", expectedRevision: c.revision, baselineTag: c.baselineTag,
                       recipe: .init(renderVersion: "web-sdr-1", faceTransform: face))
        do {
            let _: Settled = try await api.send("POST", "/api/photo-edit/photos/\(enc(id))/operations", body: req)
            let up = try await api.data("PUT", "/api/photo-edit/operations/\(op)/output", query: ["filename": name], body: jpeg, contentType: "image/jpeg")
            guard (try? JSONDecoder().decode(Settled.self, from: up))?.state == "uploaded" else { throw PageAPIError(status: 409, code: "result_unknown", message: "") }
            let done: Settled = try await api.send("POST", "/api/photo-edit/operations/\(op)/commit", body: [String: String]())
            guard done.state == "committed" else { throw PageAPIError(status: 409, code: "result_unknown", message: "") }
            return done.revision ?? c.revision + 1
        } catch {
            _ = try? await api.data("DELETE", "/api/photo-edit/operations/\(op)", body: nil)
            throw error
        }
    }

    /// 还原：`revert`＝回到上一版，`revert-original`＝回到最初的原图。
    static func revert(_ id: String, _ c: PhotoEditContext, original: Bool) async throws -> Int {
        let api = NWEBNative.api
        let op = UUID().uuidString.lowercased()
        let req = Open(operationId: op, action: original ? "revert-original" : "revert", expectedRevision: c.revision, baselineTag: c.baselineTag, recipe: nil)
        let _: Settled = try await api.send("POST", "/api/photo-edit/photos/\(enc(id))/operations", body: req)
        let done: Settled = try await api.send("POST", "/api/photo-edit/operations/\(op)/commit", body: [String: String]())
        guard done.state == "committed" else { throw PageAPIError(status: 409, code: "result_unknown", message: "") }
        return done.revision ?? c.revision + 1
    }

    private static func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? s }
}
