// macOS still-photo renderer for the NWEB photo editor.
//
// This executable is deliberately small and stateless.  The Node adapter
// starts it with one JSON request and receives one JSON response.  It uses
// ImageIO/Core Image for both SDR and HDR branches and Vision only for the
// face/landmark mask used by the two approved beauty controls.  It never
// accepts RAW input.

import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import Vision

// Keep the context deterministic for the headless Mac worker.  The renderer
// may have no attached display/Metal device, while software Core Image still
// preserves extended-range pixels and is the supported fallback.
private let ciContext = CIContext()

private enum StillError: Error {
    case invalidRequest(String)
    case unsupportedInput(String)
    case unsupportedOutput(String)
    case render(String)
}

private func fail(_ error: StillError) -> Never {
    let payload: [String: Any]
    switch error {
    case .invalidRequest(let message): payload = ["code": "invalid_request", "message": message]
    case .unsupportedInput(let message): payload = ["code": "unsupported_input", "message": message]
    case .unsupportedOutput(let message): payload = ["code": "unsupported_output", "message": message]
    case .render(let message): payload = ["code": "render_failed", "message": message]
    }
    emit(["ok": false, "error": payload])
    exit(1)
}

private func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
        FileHandle.standardError.write(Data("still-render: invalid response\n".utf8))
        exit(2)
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

private func finite(_ value: Any?) -> Double? {
    if let number = value as? NSNumber {
        let value = number.doubleValue
        return value.isFinite ? value : nil
    }
    return nil
}

private func number(_ dict: [String: Any], _ key: String, _ fallback: Double = 0) -> Double {
    finite(dict[key]) ?? fallback
}

private func bool(_ dict: [String: Any], _ key: String, _ fallback: Bool = false) -> Bool {
    if let value = dict[key] as? Bool { return value }
    if let n = finite(dict[key]) { return n != 0 }
    return fallback
}

private func clamp(_ value: Double, _ lower: Double, _ upper: Double) -> Double {
    min(max(value, lower), upper)
}

private func recipeParameters(_ recipe: [String: Any]) -> [String: Any] {
    if let object = recipe["parameters"] as? [String: Any] { return object }
    if let array = recipe["parameters"] as? [Any] {
        // The existing editor's compact array follows peR0/PEA: auto, exp,
        // highlights, shadows, contrast, saturation, warmth, then the
        // second-tier controls.  We only consume the six approved controls
        // and the two approved beauty controls here.
        let names = ["auto", "exposure", "highlights", "shadows", "contrast", "saturation", "warmth", "vivid", "brightness", "black", "vibrance", "tint", "sharp", "vignette", "skinSmoothing", "skinBrightening"]
        var result: [String: Any] = [:]
        for (index, name) in names.enumerated() where index < array.count {
            if let value = finite(array[index]) { result[name] = value }
        }
        return result
    }
    return recipe
}

private struct Controls {
    let exposure: Double
    let highlights: Double
    let shadows: Double
    let contrast: Double
    let saturation: Double
    let warmth: Double
    let skinSmoothing: Double
    let skinBrightening: Double

    init(recipe: [String: Any]) {
        let values = recipeParameters(recipe)
        func value(_ names: [String]) -> Double {
            for name in names {
                if let x = finite(values[name]) { return x }
            }
            return 0
        }
        // Web controls are -100...100 (beauty is 0...100).  Accept the
        // normalized -1...1 form as well; this keeps the contract useful for
        // native callers without changing the established UI semantics.
        func photo(_ x: Double) -> Double { abs(x) <= 1 ? x : x / 100 }
        func beauty(_ x: Double) -> Double { abs(x) <= 1 ? max(0, x) : x / 100 }
        exposure = clamp(photo(value(["exposure", "exp"])), -1, 1)
        highlights = clamp(photo(value(["highlights", "hi"])), -1, 1)
        shadows = clamp(photo(value(["shadows", "sh"])), -1, 1)
        contrast = clamp(photo(value(["contrast", "con"])), -1, 1)
        saturation = clamp(photo(value(["saturation", "sat"])), -1, 1)
        warmth = clamp(photo(value(["warmth", "warm"])), -1, 1)
        skinSmoothing = clamp(beauty(value(["skinSmoothing", "smooth"])), 0, 1)
        skinBrightening = clamp(beauty(value(["skinBrightening", "bright"])), 0, 1)
    }
}

private struct Geometry {
    let cropX: Double
    let cropY: Double
    let cropW: Double
    let cropH: Double
    let rotation: Int
    let mirror: String?

    init(recipe: [String: Any]) {
        let source = (recipe["geometry"] as? [String: Any]) ?? recipe
        var x = 0.0, y = 0.0, w = 1.0, h = 1.0
        if let crop = source["crop"] as? [Any], crop.count == 4 {
            let values = crop.map({ finite($0) })
            if values.allSatisfy({ $0 != nil }) {
                x = values[0] ?? x; y = values[1] ?? y; w = values[2] ?? w; h = values[3] ?? h
            }
        } else if let crop = source["crop"] as? [String: Any] {
            x = number(crop, "x", x); y = number(crop, "y", y)
            w = number(crop, "width", w); h = number(crop, "height", h)
        }
        cropX = clamp(x, 0, 1)
        cropY = clamp(y, 0, 1)
        cropW = clamp(w, 0.0001, 1)
        cropH = clamp(h, 0.0001, 1)

        let rawRotation = finite(source["rotation"]) ?? finite(source["rot"]) ?? 0
        let quarterTurns: Int
        if abs(rawRotation) > 3 { quarterTurns = Int((rawRotation / 90).rounded()) % 4 }
        else { quarterTurns = Int(rawRotation.rounded()) % 4 }
        rotation = (quarterTurns + 4) % 4

        if let value = source["mirror"] as? String {
            mirror = value == "horizontal" || value == "vertical" ? value : nil
        } else if bool(source, "flip") {
            mirror = "horizontal"
        } else {
            mirror = nil
        }
    }
}

private struct DecodedStill {
    let source: CGImageSource
    let typeIdentifier: String
    let orientation: Int32
    let sdr: CIImage
    let hdr: CIImage?
    let hasHDRGainMap: Bool
    let hasISOGainMap: Bool
    let width: Int
    let height: Int
}

private func sourceProperties(_ source: CGImageSource) -> NSDictionary {
    (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as NSDictionary?) ?? [:]
}

private func auxiliary(_ source: CGImageSource, _ kind: CFString) -> Bool {
    CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kind) != nil
}

private func decode(_ source: CGImageSource, _ request: CFString?) -> CGImage? {
    var options: [CFString: Any] = [:]
    if let request {
        options[kCGImageSourceDecodeRequest] = request
    }
    return CGImageSourceCreateImageAtIndex(source, 0, options as CFDictionary)
}

private func normalized(_ image: CIImage) -> CIImage {
    let extent = image.extent
    guard extent.origin.x != 0 || extent.origin.y != 0 else { return image }
    return image.transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
}

private func readStill(_ path: String) throws -> DecodedStill {
    let rawExtensions = ["dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "raw", "3fr", "erf", "kdc", "mos", "mrw", "x3f"]
    if rawExtensions.contains(URL(fileURLWithPath: path).pathExtension.lowercased()) {
        throw StillError.unsupportedInput("raw_not_supported")
    }
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          CGImageSourceGetCount(source) > 0,
          let type = CGImageSourceGetType(source) as String? else {
        throw StillError.unsupportedInput("imageio_decode_failed")
    }
    if type.localizedCaseInsensitiveContains("raw-image") {
        throw StillError.unsupportedInput("raw_not_supported")
    }
    let props = sourceProperties(source)
    let orientation = (props[kCGImagePropertyOrientation] as? NSNumber)?.int32Value ?? 1
    guard let sdrCG = decode(source, kCGImageSourceDecodeToSDR) ?? decode(source, nil) else {
        throw StillError.unsupportedInput("imageio_sdr_decode_failed")
    }
    var sdr = CIImage(cgImage: sdrCG).oriented(forExifOrientation: orientation)
    sdr = normalized(sdr)

    let hasLegacy = auxiliary(source, kCGImageAuxiliaryDataTypeHDRGainMap)
    var hasISO = false
    if #available(macOS 15.0, *) {
        hasISO = auxiliary(source, kCGImageAuxiliaryDataTypeISOGainMap)
    }
    var hdr: CIImage?
    // Prefer ImageIO/Core Image's own HDR expansion.  Do not manufacture a
    // content-headroom value: an SDR HEIC must not become HDR merely because
    // this worker uses the HDR decode request.  Auxiliary gain-map metadata
    // or the decoder-reported headroom are the only positive signals.
    let expandedCandidate: CIImage
    if (hasLegacy || hasISO), #available(macOS 15.0, *) {
        let base = CIImage(cgImageSource: source, index: 0, options: [:])
        let gainMap = CIImage(cgImageSource: source, index: 0,
                              options: [CIImageOption.auxiliaryHDRGainMap: true])
        expandedCandidate = base.applyingGainMap(gainMap)
    } else {
        expandedCandidate = CIImage(cgImageSource: source, index: 0,
                                    options: [CIImageOption.expandToHDR: true])
    }
    let orientedCandidate = normalized(expandedCandidate.oriented(forExifOrientation: orientation))
    if orientedCandidate.contentHeadroom > 1.001 || hasLegacy || hasISO {
        hdr = orientedCandidate
    } else if let hdrCG = decode(source, kCGImageSourceDecodeToHDR) {
        let candidate = normalized(CIImage(cgImage: hdrCG).oriented(forExifOrientation: orientation))
        if candidate.contentHeadroom > 1.001 || hasLegacy || hasISO { hdr = candidate }
    }
    let isHDR = hdr != nil || hasLegacy || hasISO
    if isHDR && hdr == nil {
        throw StillError.unsupportedInput("hdr_decode_unavailable")
    }
    let extent = sdr.extent.integral
    guard extent.width > 0, extent.height > 0 else {
        throw StillError.unsupportedInput("imageio_empty_image")
    }
    sdr = sdr.cropped(to: extent)
    hdr = hdr?.cropped(to: extent)
    return DecodedStill(source: source, typeIdentifier: type, orientation: orientation,
                        sdr: sdr, hdr: hdr, hasHDRGainMap: hasLegacy,
                        hasISOGainMap: hasISO, width: Int(extent.width), height: Int(extent.height))
}

private func applyFilter(_ name: String, _ image: CIImage, _ values: [String: Any]) -> CIImage {
    guard let filter = CIFilter(name: name) else { return image }
    filter.setValue(image, forKey: kCIInputImageKey)
    for (key, value) in values { filter.setValue(value, forKey: key) }
    return filter.outputImage ?? image
}

private func applyGlobal(_ image: CIImage, _ controls: Controls) -> CIImage {
    var result = image
    if abs(controls.exposure) > 0.0001 {
        result = applyFilter("CIExposureAdjust", result, [kCIInputEVKey: controls.exposure * 2.0])
    }
    if abs(controls.highlights) > 0.0001 || abs(controls.shadows) > 0.0001 {
        let highlightAmount = 1.0 - controls.highlights * 0.85
        let shadowAmount = max(0, controls.shadows) * 0.85
        result = applyFilter("CIHighlightShadowAdjust", result, [
            "inputHighlightAmount": highlightAmount,
            "inputShadowAmount": shadowAmount,
        ])
        if controls.shadows < 0 {
            result = applyFilter("CIColorControls", result, [kCIInputBrightnessKey: controls.shadows * 0.14])
        }
    }
    if abs(controls.contrast) > 0.0001 || abs(controls.saturation) > 0.0001 {
        result = applyFilter("CIColorControls", result, [
            kCIInputContrastKey: 1.0 + controls.contrast * 0.55,
            kCIInputSaturationKey: 1.0 + controls.saturation,
        ])
    }
    if abs(controls.warmth) > 0.0001 {
        let neutral = CIVector(x: 6500, y: 0)
        let target = CIVector(x: 6500 - controls.warmth * 1500, y: controls.warmth * 40)
        result = applyFilter("CITemperatureAndTint", result, [
            "inputNeutral": neutral,
            "inputTargetNeutral": target,
        ])
    }
    return result
}

private func drawLandmark(_ region: VNFaceLandmarkRegion2D?, _ observation: VNFaceObservation,
                          _ width: CGFloat, _ height: CGFloat, _ context: CGContext) {
    guard let region, region.pointCount > 0 else { return }
    let points = region.normalizedPoints
    let box = observation.boundingBox
    let path = CGMutablePath()
    for index in 0..<region.pointCount {
        let point = points[index]
        let absolute = CGPoint(x: (box.minX + point.x * box.width) * width,
                               y: (box.minY + point.y * box.height) * height)
        if index == 0 { path.move(to: absolute) } else { path.addLine(to: absolute) }
    }
    path.closeSubpath()
    context.addPath(path)
    context.fillPath()
}

private func visionMask(_ image: CIImage) -> (image: CIImage?, faces: Int) {
    let extent = image.extent.integral
    guard let cgImage = ciContext.createCGImage(image, from: extent),
          extent.width > 0, extent.height > 0 else { return (nil, 0) }
    let request = VNDetectFaceLandmarksRequest()
    let handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    do { try handler.perform([request]) } catch { return (nil, 0) }
    let observations = (request.results as? [VNFaceObservation]) ?? []
    guard !observations.isEmpty else { return (nil, 0) }

    let width = Int(extent.width), height = Int(extent.height)
    let data = NSMutableData(length: width * height)!
    guard let context = CGContext(data: data.mutableBytes, width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: width,
                                  space: CGColorSpaceCreateDeviceGray(),
                                  bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return (nil, observations.count) }
    context.setFillColor(gray: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(gray: 1, alpha: 1)
    for observation in observations {
        let box = observation.boundingBox
        if let contour = observation.landmarks?.faceContour, contour.pointCount > 2 {
            drawLandmark(contour, observation, CGFloat(width), CGFloat(height), context)
        } else {
            let insetX = box.width * 0.08, insetY = box.height * 0.05
            context.fillEllipse(in: CGRect(x: (box.minX + insetX) * CGFloat(width),
                                           y: (box.minY + insetY) * CGFloat(height),
                                           width: (box.width - insetX * 2) * CGFloat(width),
                                           height: (box.height - insetY * 2) * CGFloat(height)))
        }
        // Protect eyes, brows and mouth.  Vision's landmark coordinates are
        // normalized inside each face bounding box and use the same lower-left
        // origin as the Core Graphics bitmap context.
        context.setFillColor(gray: 0, alpha: 1)
        if let landmarks = observation.landmarks {
            drawLandmark(landmarks.leftEye, observation, CGFloat(width), CGFloat(height), context)
            drawLandmark(landmarks.rightEye, observation, CGFloat(width), CGFloat(height), context)
            drawLandmark(landmarks.leftEyebrow, observation, CGFloat(width), CGFloat(height), context)
            drawLandmark(landmarks.rightEyebrow, observation, CGFloat(width), CGFloat(height), context)
            drawLandmark(landmarks.outerLips, observation, CGFloat(width), CGFloat(height), context)
            drawLandmark(landmarks.innerLips, observation, CGFloat(width), CGFloat(height), context)
        }
        context.setFillColor(gray: 1, alpha: 1)
    }
    guard let cgMask = context.makeImage() else { return (nil, observations.count) }
    let mask = CIImage(cgImage: cgMask).cropped(to: extent)
        .applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: max(1, min(8, min(extent.width, extent.height) / 80))])
        .cropped(to: extent)
    return (mask, observations.count)
}

private func applyBeauty(_ image: CIImage, _ mask: CIImage?, _ controls: Controls) -> CIImage {
    guard let mask, controls.skinSmoothing > 0 || controls.skinBrightening > 0 else { return image }
    var result = image
    if controls.skinSmoothing > 0 {
        let radius = 1.0 + controls.skinSmoothing * 7.0
        let blurred = image.clampedToExtent().applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: radius]).cropped(to: image.extent)
        result = applyFilter("CIBlendWithMask", blurred, [kCIInputBackgroundImageKey: result, kCIInputMaskImageKey: mask])
    }
    if controls.skinBrightening > 0 {
        let amount = controls.skinBrightening * 0.12
        let bright = applyFilter("CIColorMatrix", result, [
            "inputRVector": CIVector(x: 1, y: 0, z: 0, w: 0),
            "inputGVector": CIVector(x: 0, y: 1, z: 0, w: 0),
            "inputBVector": CIVector(x: 0, y: 0, z: 1, w: 0),
            "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 1),
            "inputBiasVector": CIVector(x: amount, y: amount * 0.95, z: amount * 0.9, w: 0),
        ])
        result = applyFilter("CIBlendWithMask", bright, [kCIInputBackgroundImageKey: result, kCIInputMaskImageKey: mask])
    }
    return result
}

private func preserveHeadroom(_ image: CIImage, from source: CIImage?) -> CIImage {
    guard let source, source.contentHeadroom > 1.001 else { return image }
    if #available(macOS 26.0, *) {
        return image.settingContentHeadroom(Float(source.contentHeadroom))
    }
    return image
}

private func applyGeometry(_ image: CIImage, _ geometry: Geometry) -> CIImage {
    var result = normalized(image)
    // b92-photoedit.js defines rot=1 as a left/CCW turn.  EXIF 8 is the
    // corresponding 90-degree CCW orientation (EXIF 6 is clockwise).
    let rotationExif: [Int32] = [1, 8, 3, 6]
    if let mirror = geometry.mirror {
        result = normalized(result.oriented(forExifOrientation: mirror == "vertical" ? 4 : 2))
    }
    if geometry.rotation != 0 { result = normalized(result.oriented(forExifOrientation: rotationExif[geometry.rotation])) }
    let extent = result.extent.integral
    let x = extent.minX + CGFloat(geometry.cropX) * extent.width
    let y = extent.minY + CGFloat(1 - geometry.cropY - geometry.cropH) * extent.height
    let w = CGFloat(geometry.cropW) * extent.width
    let h = CGFloat(geometry.cropH) * extent.height
    let rect = CGRect(x: x, y: y, width: max(1, w), height: max(1, h)).intersection(extent)
    guard !rect.isNull, rect.width > 0, rect.height > 0 else { return result }
    return normalized(result.cropped(to: rect)).cropped(to: normalized(result.cropped(to: rect)).extent.integral)
}

private func outputColorSpace(_ image: CIImage) -> CGColorSpace {
    image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
}

private func writeSDRWithImageIO(_ image: CIImage, _ output: String, _ type: String, _ colorSpace: CGColorSpace) throws {
    let cgImage: CGImage?
    if #available(macOS 26.0, *) {
        cgImage = ciContext.createCGImage(image, from: image.extent.integral, format: .RGBA8,
                                          colorSpace: colorSpace, deferred: false, calculateHDRStats: false)
    } else {
        cgImage = ciContext.createCGImage(image, from: image.extent.integral)
    }
    guard let cgImage else {
        throw StillError.render("imageio_cgimage_unavailable_\(image.extent)")
    }
    guard let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: output) as CFURL,
                                                             type as CFString, 1, nil) else {
        throw StillError.render("imageio_destination_unavailable")
    }
    CGImageDestinationAddImage(destination, cgImage, nil)
    guard CGImageDestinationFinalize(destination) else {
        throw StillError.render("imageio_write_failed")
    }
}

private func writeImage(_ sdr: CIImage, _ hdr: CIImage?, _ output: String, _ sourceColorSpace: CGColorSpace? = nil) throws {
    let url = URL(fileURLWithPath: output)
    let ext = url.pathExtension.lowercased()
    let colorSpace = sourceColorSpace ?? outputColorSpace(sdr)
    var options: [CIImageRepresentationOption: Any] = [:]
    // Core Image's writer accepts the destination quality key, but some
    // macOS builds reject a bridged key for an otherwise valid image.  Keep
    // the default quality on the native path; the HDR auxiliary branch is
    // more important than a nonportable quality override.
    if let hdr {
        if #available(macOS 15.0, *) {
            options[.hdrImage] = hdr
        } else {
            throw StillError.unsupportedOutput("hdr_writer_requires_macos15")
        }
    }
    switch ext {
    case "heic", "heif":
        if hdr == nil {
            try writeSDRWithImageIO(sdr, output, "public.heic", colorSpace)
            return
        }
        do {
            try ciContext.writeHEIFRepresentation(of: sdr, to: url, format: .RGBA8,
                                                   colorSpace: colorSpace, options: options)
        } catch {
            throw StillError.render(error.localizedDescription)
        }
    case "jpg", "jpeg":
        if hdr == nil {
            try writeSDRWithImageIO(sdr, output, "public.jpeg", colorSpace)
            return
        }
        do {
            try ciContext.writeJPEGRepresentation(of: sdr, to: url, colorSpace: colorSpace,
                                                   options: options)
        } catch {
            throw StillError.render(error.localizedDescription)
        }
    case "png":
        if hdr != nil { throw StillError.unsupportedOutput("hdr_png_not_supported") }
        try writeSDRWithImageIO(sdr, output, "public.png", colorSpace)
    default:
        throw StillError.unsupportedOutput("extension_not_supported")
    }
}

private func inspect(_ path: String) throws -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let type = CGImageSourceGetType(source) as String? else {
        throw StillError.render("imageio_output_read_failed")
    }
    let props = sourceProperties(source)
    let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    let old = auxiliary(source, kCGImageAuxiliaryDataTypeHDRGainMap)
    var iso = false
    if #available(macOS 15.0, *) { iso = auxiliary(source, kCGImageAuxiliaryDataTypeISOGainMap) }
    let bytes = (try? Data(contentsOf: url).count) ?? 0
    return ["format": type, "width": width, "height": height,
            "hasHDRGainMap": old, "hasISOGainMap": iso, "bytes": bytes]
}

private func hdrStats(_ image: CIImage?) -> [String: Any]? {
    guard let image else { return nil }
    let sample = normalized(image)
    let extent = sample.extent.integral
    guard extent.width > 0, extent.height > 0 else { return nil }
    var headroom = sample.contentHeadroom
    var average = sample.contentAverageLightLevel
    if #available(macOS 26.0, *) {
        if let calculated = ciContext.createCGImage(sample, from: extent, format: .RGBAh,
                                                    colorSpace: CGColorSpace(name: CGColorSpace.extendedLinearSRGB),
                                                    deferred: false, calculateHDRStats: true) {
            if calculated.contentHeadroom > 1.001 { headroom = calculated.contentHeadroom }
            if calculated.contentAverageLightLevel > 0 { average = calculated.contentAverageLightLevel }
        }
    }
    return ["headroom": headroom > 1.001 ? Double(headroom) : NSNull(),
            "averageLightLevel": average > 0 ? Double(average) : NSNull(),
            // Core Image exposes HDR statistics as content headroom/AVLL;
            // it does not expose a portable per-pixel super-white count.
            "superWhitePixels": NSNull(), "superWhitePixelsReason": "native_hdr_stats_only"]
}

private func render(_ request: [String: Any]) throws -> [String: Any] {
    guard let input = request["input"] as? String,
          let output = request["output"] as? String else { throw StillError.invalidRequest("input_output_required") }
    guard input != output else { throw StillError.invalidRequest("input_output_must_differ") }
    let recipe = (request["recipe"] as? [String: Any]) ?? [:]
    let decoded = try readStill(input)
    let controls = Controls(recipe: recipe)
    let geometry = Geometry(recipe: recipe)
    let needsBeauty = controls.skinSmoothing > 0 || controls.skinBrightening > 0
    let maskResult = needsBeauty ? visionMask(decoded.sdr) : (image: nil, faces: 0)
    if needsBeauty && maskResult.image == nil {
        throw StillError.render("skin_face_detection_unavailable")
    }
    let sdrEdited = applyBeauty(applyGlobal(decoded.sdr, controls), maskResult.image, controls)
    let hdrEdited = decoded.hdr.map {
        preserveHeadroom(applyBeauty(applyGlobal($0, controls), maskResult.image, controls), from: $0)
    }
    let sdrOutput = applyGeometry(sdrEdited, geometry)
    let hdrOutput = hdrEdited.map { preserveHeadroom(applyGeometry($0, geometry), from: decoded.hdr) }
    try writeImage(sdrOutput, hdrOutput, output, decoded.sdr.colorSpace)
    var outputReport = try inspect(output)
    if decoded.hdr != nil && !(outputReport["hasHDRGainMap"] as? Bool == true || outputReport["hasISOGainMap"] as? Bool == true) {
        try? FileManager.default.removeItem(atPath: output)
        throw StillError.render("hdr_output_missing_gain_map")
    }
    outputReport["inputHDR"] = decoded.hdr != nil
    outputReport["inputHeadroom"] = decoded.hdr?.contentHeadroom ?? 1.0
    if let stats = hdrStats(decoded.hdr) {
        outputReport["inputHDRStats"] = stats
    }
    if let roundTrip = try? readStill(output), let stats = hdrStats(roundTrip.hdr) {
        outputReport["outputHDRStats"] = stats
    }
    outputReport["inputFormat"] = decoded.typeIdentifier
    outputReport["inputWidth"] = decoded.width
    outputReport["inputHeight"] = decoded.height
    outputReport["faceCount"] = maskResult.faces
    outputReport["skinMaskApplied"] = maskResult.image != nil && (controls.skinSmoothing > 0 || controls.skinBrightening > 0)
    outputReport["renderVersion"] = recipe["renderVersion"] as? String ?? "still-ci-1"
    return outputReport
}

private func writeSyntheticHDR(_ path: String) throws -> [String: Any] {
    let extent = CGRect(x: 0, y: 0, width: 128, height: 96)
    let sdr = CIImage(color: CIColor(red: 0.16, green: 0.2, blue: 0.25)).cropped(to: extent)
    let hdrBase = CIImage(color: CIColor(red: 0.16, green: 0.2, blue: 0.25)).cropped(to: extent)
    let hdrBaseEdited = applyFilter("CIColorMatrix", hdrBase, [
        "inputRVector": CIVector(x: 3, y: 0, z: 0, w: 0),
        "inputGVector": CIVector(x: 0, y: 3, z: 0, w: 0),
        "inputBVector": CIVector(x: 0, y: 0, z: 3, w: 0),
        "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 1),
        "inputBiasVector": CIVector(x: 0, y: 0, z: 0, w: 0),
    ])
    guard #available(macOS 26.0, *) else {
        throw StillError.unsupportedOutput("synthetic_hdr_requires_macos26")
    }
    let hdr = hdrBaseEdited.settingContentHeadroom(4.0)
    let url = URL(fileURLWithPath: path)
    var options: [CIImageRepresentationOption: Any] = [:]
    if #available(macOS 15.0, *) { options[.hdrImage] = hdr }
    do {
        if url.pathExtension.lowercased() == "jpg" || url.pathExtension.lowercased() == "jpeg" {
            try ciContext.writeJPEGRepresentation(of: sdr, to: url,
                                                   colorSpace: CGColorSpace(name: CGColorSpace.displayP3)!,
                                                   options: options)
        } else {
            try ciContext.writeHEIF10Representation(of: sdr, to: url,
                                                     colorSpace: CGColorSpace(name: CGColorSpace.displayP3)!,
                                                     options: options)
        }
    } catch {
        throw StillError.render(error.localizedDescription)
    }
    return try inspect(path)
}

private func probeRenderer() -> [String: Any] {
    let image = CIImage(color: CIColor(red: 0.25, green: 0.5, blue: 0.75)).cropped(to: CGRect(x: 0, y: 0, width: 8, height: 8))
    let canRender = ciContext.createCGImage(image, from: image.extent) != nil
    var heif10 = false
    if #available(macOS 15.0, *) { heif10 = true }
    var headroomSetter = false
    if #available(macOS 26.0, *) { headroomSetter = true }
    return ["coreImage": canRender, "vision": true, "heif10Writer": heif10, "headroomSetter": headroomSetter]
}

private func main() {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let object = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] else {
        fail(.invalidRequest("json_required"))
    }
    let operation = object["op"] as? String ?? "render"
    do {
        switch operation {
        case "render": emit(["ok": true, "report": try render(object)])
        case "inspect": emit(["ok": true, "report": try inspect(object["input"] as? String ?? "")])
        case "synthetic-hdr": emit(["ok": true, "report": try writeSyntheticHDR(object["output"] as? String ?? "")])
        case "probe": emit(["ok": true, "report": probeRenderer()])
        default: fail(.invalidRequest("unknown_operation"))
        }
    } catch let error as StillError {
        fail(error)
    } catch {
        fail(.render(error.localizedDescription))
    }
}

main()


