// Live Portrait renderer for the NWEB photo editor.
//
// This executable owns the parts that cannot be represented by an FFmpeg
// colour filter: a Vision face/landmark mask is built for every decoded video
// frame, smoothed against the previous frame, and used by Core Image for the
// same two beauty controls as the still renderer.  A missing or ambiguous
// mask is an error.  There is deliberately no "best effort" path which blurs
// the whole frame or silently edits only the key photo.
//
// The package-live operation writes the two Apple Live Photo identifiers in
// their actual places: the content identifier in QuickTime metadata and
// still-image-time as a timed metadata track.  It also writes MakerApple key
// 17 into the still image and verifies all three values after the write.

import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import Vision

private let ciContext = CIContext(options: [CIContextOption.useSoftwareRenderer: false])
private let metadataKeyContentIdentifier = "com.apple.quicktime.content.identifier"
private let metadataKeyStillImageTime = "com.apple.quicktime.still-image-time"
private let metadataInt8 = "com.apple.metadata.datatype.int8"

private func mediaError(_ error: Error?, _ fallback: String) -> String {
    guard let error else { return fallback }
    let ns = error as NSError
    return "\(ns.localizedDescription) [domain=\(ns.domain), code=\(ns.code), userInfo=\(ns.userInfo)]"
}

private enum LivePortraitError: Error {
    case invalidRequest(String)
    case unsupportedInput(String)
    case unsupportedOutput(String)
    case maskUnavailable(String)
    case render(String)
    case metadata(String)
}

private func fail(_ error: LivePortraitError) -> Never {
    let code: String
    let message: String
    switch error {
    case .invalidRequest(let value): code = "invalid_request"; message = value
    case .unsupportedInput(let value): code = "unsupported_input"; message = value
    case .unsupportedOutput(let value): code = "unsupported_output"; message = value
    case .maskUnavailable(let value): code = "portrait_mask_unavailable"; message = value
    case .render(let value): code = "render_failed"; message = value
    case .metadata(let value): code = "live_metadata_not_verified"; message = value
    }
    let object: [String: Any] = ["ok": false, "error": ["code": code, "message": message]]
    if let data = try? JSONSerialization.data(withJSONObject: object, options: []) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }
    exit(1)
}

private func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
        fail(.render("invalid_response"))
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

private func number(_ value: Any?, _ fallback: Double = 0) -> Double {
    guard let value = value as? NSNumber else { return fallback }
    let result = value.doubleValue
    return result.isFinite ? result : fallback
}

private func bounded(_ value: Any?, lower: Double, upper: Double, name: String) throws -> Double {
    guard let raw = value as? NSNumber else { return 0 }
    let value = raw.doubleValue
    guard value.isFinite, value >= lower, value <= upper else {
        throw LivePortraitError.invalidRequest("\(name) must be between \(lower) and \(upper)")
    }
    return value
}

private func normaliseBeauty(_ value: Any?, name: String) throws -> Double {
    let raw = try bounded(value, lower: 0, upper: 100, name: name)
    return raw <= 1 ? raw : raw / 100
}

private struct Controls {
    let smooth: Double
    let bright: Double
    let exposure: Double
    let highlights: Double
    let shadows: Double
    let contrast: Double
    let saturation: Double
    let warmth: Double

    init(recipe: [String: Any]) throws {
        let beauty = (recipe["beauty"] as? [String: Any]) ?? recipe
        func first(_ names: [String]) -> Any? {
            for name in names where beauty[name] != nil { return beauty[name] }
            return nil
        }
        smooth = try normaliseBeauty(first(["smooth", "skinSmoothing"]), name: "skinSmoothing")
        bright = try normaliseBeauty(first(["bright", "skinBrightening"]), name: "skinBrightening")
        func colour(_ names: [String]) -> Double {
            for name in names where recipe[name] != nil { return number(recipe[name]) }
            if let colour = recipe["color"] as? [String: Any] {
                for name in names where colour[name] != nil { return number(colour[name]) }
            }
            return 0
        }
        exposure = min(max(colour(["exp", "exposure"]) / 100, -1), 1)
        highlights = min(max(colour(["hi", "highlights"]) / 100, -1), 1)
        shadows = min(max(colour(["sh", "shadows"]) / 100, -1), 1)
        contrast = min(max(colour(["con", "contrast"]) / 100, -1), 1)
        saturation = min(max(colour(["sat", "saturation"]) / 100, -1), 1)
        warmth = min(max(colour(["warm", "warmth", "temperature"]) / 100, -1), 1)
    }

    var beautyEnabled: Bool { smooth > 0.0001 || bright > 0.0001 }
}

private struct Geometry {
    let cropX: Double
    let cropY: Double
    let cropW: Double
    let cropH: Double
    let rotation: Int
    let mirror: String?

    init(recipe: [String: Any]) throws {
        let source = (recipe["geometry"] as? [String: Any]) ?? recipe
        var x = 0.0, y = 0.0, w = 1.0, h = 1.0
        if let crop = source["crop"] as? [Any], crop.count == 4 {
            x = number(crop[0]); y = number(crop[1]); w = number(crop[2], 1); h = number(crop[3], 1)
        } else if let crop = source["crop"] as? [String: Any] {
            x = number(crop["x"]); y = number(crop["y"])
            w = number(crop["width"], number(crop["w"], 1))
            h = number(crop["height"], number(crop["h"], 1))
        }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= 1.000001, y + h <= 1.000001 else {
            throw LivePortraitError.invalidRequest("crop must stay inside the displayed frame")
        }
        cropX = x; cropY = y; cropW = w; cropH = h
        let rawRotation = number(source["rotation"], number(source["rot"]))
        let quarterTurns = abs(rawRotation) > 3 ? Int((rawRotation / 90).rounded()) : Int(rawRotation.rounded())
        rotation = ((quarterTurns % 4) + 4) % 4
        if let value = source["mirror"] as? String {
            guard value == "horizontal" || value == "vertical" else {
                throw LivePortraitError.invalidRequest("mirror must be horizontal or vertical")
            }
            mirror = value
        } else if (source["flip"] as? Bool) == true {
            mirror = "horizontal"
        } else {
            mirror = nil
        }
    }

    var isIdentity: Bool { rotation == 0 && mirror == nil && cropX == 0 && cropY == 0 && cropW == 1 && cropH == 1 }
}

private func normalise(_ image: CIImage) -> CIImage {
    let extent = image.extent
    guard extent.origin.x != 0 || extent.origin.y != 0 else { return image }
    return image.transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
}

private func applyFilter(_ name: String, _ image: CIImage, _ values: [String: Any]) -> CIImage {
    guard let filter = CIFilter(name: name) else { return image }
    filter.setValue(image, forKey: kCIInputImageKey)
    values.forEach { filter.setValue($0.value, forKey: $0.key) }
    return filter.outputImage ?? image
}

private func applyGlobal(_ image: CIImage, _ controls: Controls) -> CIImage {
    var result = image
    if abs(controls.exposure) > 0.0001 {
        result = applyFilter("CIExposureAdjust", result, [kCIInputEVKey: controls.exposure * 2])
    }
    if abs(controls.highlights) > 0.0001 || abs(controls.shadows) > 0.0001 {
        result = applyFilter("CIHighlightShadowAdjust", result, [
            "inputHighlightAmount": 1 - controls.highlights * 0.85,
            "inputShadowAmount": max(0, controls.shadows) * 0.85,
        ])
        if controls.shadows < 0 {
            result = applyFilter("CIColorControls", result, [kCIInputBrightnessKey: controls.shadows * 0.14])
        }
    }
    if abs(controls.contrast) > 0.0001 || abs(controls.saturation) > 0.0001 {
        result = applyFilter("CIColorControls", result, [
            kCIInputContrastKey: 1 + controls.contrast * 0.55,
            kCIInputSaturationKey: 1 + controls.saturation,
        ])
    }
    if abs(controls.warmth) > 0.0001 {
        result = applyFilter("CITemperatureAndTint", result, [
            "inputNeutral": CIVector(x: 6500, y: 0),
            "inputTargetNeutral": CIVector(x: 6500 - controls.warmth * 1500, y: controls.warmth * 40),
        ])
    }
    return result
}

private func polygon(_ points: [CGPoint], width: CGFloat, height: CGFloat, _ context: CGContext) {
    guard points.count >= 3 else { return }
    let path = CGMutablePath()
    for (index, point) in points.enumerated() {
        let absolute = CGPoint(x: point.x * width, y: point.y * height)
        if index == 0 { path.move(to: absolute) } else { path.addLine(to: absolute) }
    }
    path.closeSubpath()
    context.addPath(path)
    context.fillPath()
}

private struct TrackedFace {
    var box: CGRect
    var contour: [CGPoint]
    var protectedRegions: [[CGPoint]]
}

private func globalPoints(_ region: VNFaceLandmarkRegion2D?, _ observation: VNFaceObservation) -> [CGPoint] {
    guard let region, region.pointCount >= 3 else { return [] }
    let points = region.normalizedPoints
    let box = observation.boundingBox
    return (0..<region.pointCount).map { index in
        let point = points[index]
        return CGPoint(x: box.minX + point.x * box.width, y: box.minY + point.y * box.height)
    }
}

private func observeFaces(_ pixelBuffer: CVPixelBuffer) throws -> [TrackedFace] {
    var observations: [VNFaceObservation] = []
    let request = VNDetectFaceLandmarksRequest()
    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
    if (try? handler.perform([request])) != nil {
        observations = request.results ?? []
    }
    // Some macOS command-line AVFoundation builds do not expose a usable
    // Vision pixel-buffer path even though the same frame is valid as a CGImage
    // (the GUI media services process normally hides this distinction).  Retry
    // through Core Image; this is still the same Vision landmarks algorithm,
    // not a skin-colour heuristic or whole-frame fallback.
    if observations.isEmpty {
        let image = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cgImage = ciContext.createCGImage(image, from: image.extent.integral) else {
            throw LivePortraitError.maskUnavailable("Vision face landmarks failed")
        }
        let fallbackRequest = VNDetectFaceLandmarksRequest()
        let fallbackHandler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
        guard (try? fallbackHandler.perform([fallbackRequest])) != nil else {
            throw LivePortraitError.maskUnavailable("Vision face landmarks failed")
        }
        observations = fallbackRequest.results ?? []
    }
    guard !observations.isEmpty, observations.count <= 5 else {
        throw LivePortraitError.maskUnavailable(observations.isEmpty ? "no reliable face mask" : "more than five faces")
    }
    var faces: [TrackedFace] = []
    for observation in observations {
        let contour = globalPoints(observation.landmarks?.faceContour, observation)
        guard contour.count >= 3 else { throw LivePortraitError.maskUnavailable("face contour unavailable") }
        var protected: [[CGPoint]] = []
        if let landmarks = observation.landmarks {
            for region in [landmarks.leftEye, landmarks.rightEye, landmarks.leftEyebrow,
                           landmarks.rightEyebrow, landmarks.outerLips, landmarks.innerLips] {
                let points = globalPoints(region, observation)
                if points.count >= 3 { protected.append(points) }
            }
        }
        guard !protected.isEmpty else { throw LivePortraitError.maskUnavailable("face landmarks unavailable") }
        faces.append(TrackedFace(box: observation.boundingBox, contour: contour, protectedRegions: protected))
    }
    return faces
}

private func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
    let intersection = a.intersection(b)
    guard !intersection.isNull else { return 0 }
    let area = a.width * a.height + b.width * b.height - intersection.width * intersection.height
    return area > 0 ? (intersection.width * intersection.height) / area : 0
}

private func blend(_ old: [CGPoint], _ new: [CGPoint], alpha: CGFloat) -> [CGPoint]? {
    guard old.count == new.count else { return nil }
    return zip(old, new).map { oldPoint, newPoint in
        CGPoint(x: oldPoint.x * alpha + newPoint.x * (1 - alpha),
                y: oldPoint.y * alpha + newPoint.y * (1 - alpha))
    }
}

private func smoothFaces(_ previous: [TrackedFace]?, _ current: [TrackedFace]) throws -> [TrackedFace] {
    guard let previous else { return current }
    guard previous.count == current.count else { throw LivePortraitError.maskUnavailable("face tracking changed during the clip") }
    var used = Set<Int>()
    var result: [TrackedFace] = []
    for old in previous {
        var best: (index: Int, score: CGFloat)?
        for (index, candidate) in current.enumerated() where !used.contains(index) {
            let score = overlap(old.box, candidate.box)
            if score >= 0.08, best == nil || score > best!.score { best = (index, score) }
        }
        guard let best else { throw LivePortraitError.maskUnavailable("face tracking was ambiguous") }
        used.insert(best.index)
        let candidate = current[best.index]
        guard let contour = blend(old.contour, candidate.contour, alpha: 0.65),
              candidate.protectedRegions.count == old.protectedRegions.count else {
            throw LivePortraitError.maskUnavailable("face landmark tracking was ambiguous")
        }
        var protected: [[CGPoint]] = []
        for (oldRegion, newRegion) in zip(old.protectedRegions, candidate.protectedRegions) {
            guard let region = blend(oldRegion, newRegion, alpha: 0.65) else {
                throw LivePortraitError.maskUnavailable("protected landmark tracking was ambiguous")
            }
            protected.append(region)
        }
        let box = CGRect(x: old.box.minX * 0.65 + candidate.box.minX * 0.35,
                         y: old.box.minY * 0.65 + candidate.box.minY * 0.35,
                         width: old.box.width * 0.65 + candidate.box.width * 0.35,
                         height: old.box.height * 0.65 + candidate.box.height * 0.35)
        result.append(TrackedFace(box: box, contour: contour, protectedRegions: protected))
    }
    return result
}

private func visionMask(_ faces: [TrackedFace], width: Int, height: Int) throws -> CIImage {
    guard width > 0, height > 0 else { throw LivePortraitError.maskUnavailable("invalid frame dimensions") }
    guard let data = NSMutableData(length: width * height),
          let context = CGContext(data: data.mutableBytes, width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: width,
                                  space: CGColorSpaceCreateDeviceGray(),
                                  bitmapInfo: CGImageAlphaInfo.none.rawValue) else {
        throw LivePortraitError.maskUnavailable("mask allocation failed")
    }
    context.setFillColor(gray: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(gray: 1, alpha: 1)
    for face in faces {
        polygon(face.contour, width: CGFloat(width), height: CGFloat(height), context)
        context.setFillColor(gray: 0, alpha: 1)
        for region in face.protectedRegions { polygon(region, width: CGFloat(width), height: CGFloat(height), context) }
        context.setFillColor(gray: 1, alpha: 1)
    }
    guard let cgMask = context.makeImage() else { throw LivePortraitError.maskUnavailable("mask image failed") }
    let extent = CGRect(x: 0, y: 0, width: width, height: height)
    return CIImage(cgImage: cgMask).applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: max(1, min(8, CGFloat(min(width, height)) / 80))]).cropped(to: extent)
}

private func applyBeauty(_ image: CIImage, _ mask: CIImage, _ controls: Controls) -> CIImage {
    var result = image
    if controls.smooth > 0 {
        let radius = 1 + controls.smooth * 7
        let blurred = image.clampedToExtent().applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: radius]).cropped(to: image.extent)
        result = applyFilter("CIBlendWithMask", blurred, [kCIInputBackgroundImageKey: result, kCIInputMaskImageKey: mask])
    }
    if controls.bright > 0 {
        let amount = controls.bright * 0.12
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

private func applyGeometry(_ image: CIImage, _ geometry: Geometry) -> CIImage {
    var result = normalise(image)
    let orientation: [Int32] = [1, 8, 3, 6]
    if let mirror = geometry.mirror { result = normalise(result.oriented(forExifOrientation: mirror == "vertical" ? 4 : 2)) }
    if geometry.rotation != 0 { result = normalise(result.oriented(forExifOrientation: orientation[geometry.rotation])) }
    let extent = result.extent.integral
    let x = extent.minX + CGFloat(geometry.cropX) * extent.width
    let y = extent.minY + CGFloat(1 - geometry.cropY - geometry.cropH) * extent.height
    let rect = CGRect(x: x, y: y, width: max(1, CGFloat(geometry.cropW) * extent.width), height: max(1, CGFloat(geometry.cropH) * extent.height)).intersection(extent)
    return rect.isNull ? result : normalise(result.cropped(to: rect)).cropped(to: normalise(result.cropped(to: rect)).extent.integral)
}

private func outputDimensions(_ source: CGSize, _ geometry: Geometry) -> CGSize {
    let rotated = geometry.rotation % 2 == 0 ? source : CGSize(width: source.height, height: source.width)
    let width = max(2, Int((rotated.width * geometry.cropW).rounded()) & ~1)
    let height = max(2, Int((rotated.height * geometry.cropH).rounded()) & ~1)
    return CGSize(width: width, height: height)
}

private func makeBGRAImageBuffer(_ bytes: Data, width: Int, height: Int) throws -> CVPixelBuffer {
    let rowBytes = width * 4
    guard bytes.count == rowBytes * height else { throw LivePortraitError.render("raw_frame_size_invalid") }
    var buffer: CVPixelBuffer?
    let attributes: [String: Any] = [
        kCVPixelBufferCGImageCompatibilityKey as String: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
    ]
    guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
                              attributes as CFDictionary, &buffer) == kCVReturnSuccess,
          let buffer else { throw LivePortraitError.render("raw_frame_buffer_failed") }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw LivePortraitError.render("raw_frame_address_failed") }
    let destinationStride = CVPixelBufferGetBytesPerRow(buffer)
    bytes.withUnsafeBytes { raw in
        guard let source = raw.baseAddress else { return }
        for row in 0..<height {
            memcpy(base.advanced(by: row * destinationStride), source.advanced(by: row * rowBytes), rowBytes)
        }
    }
    return buffer
}

private func rawBGRABytes(_ buffer: CVPixelBuffer, width: Int, height: Int) throws -> Data {
    CVPixelBufferLockBaseAddress(buffer, [.readOnly])
    defer { CVPixelBufferUnlockBaseAddress(buffer, [.readOnly]) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw LivePortraitError.render("raw_frame_address_failed") }
    let sourceStride = CVPixelBufferGetBytesPerRow(buffer)
    let rowBytes = width * 4
    var data = Data(count: rowBytes * height)
    data.withUnsafeMutableBytes { raw in
        guard let destination = raw.baseAddress else { return }
        for row in 0..<height {
            memcpy(destination.advanced(by: row * rowBytes), base.advanced(by: row * sourceStride), rowBytes)
        }
    }
    return data
}

private func renderRawFrames(_ request: [String: Any]) throws -> [String: Any] {
    guard let input = request["input"] as? String,
          let output = request["output"] as? String,
          let widthNumber = request["width"] as? NSNumber,
          let heightNumber = request["height"] as? NSNumber else {
        throw LivePortraitError.invalidRequest("raw_paths_and_dimensions_required")
    }
    let width = widthNumber.intValue
    let height = heightNumber.intValue
    guard width > 0, height > 0, width.isMultiple(of: 2), height.isMultiple(of: 2) else {
        throw LivePortraitError.invalidRequest("raw_dimensions_must_be_positive_even")
    }
    let controls = try Controls(recipe: (request["recipe"] as? [String: Any]) ?? [:])
    guard controls.beautyEnabled else { throw LivePortraitError.invalidRequest("portrait_control_required") }
    let bytesPerFrame = width * height * 4
    let raw = try Data(contentsOf: URL(fileURLWithPath: input), options: [.mappedIfSafe])
    guard raw.count > 0, raw.count <= 256 * 1024 * 1024, raw.count % bytesPerFrame == 0 else {
        throw LivePortraitError.render("raw_input_size_invalid")
    }
    let frameCount = raw.count / bytesPerFrame
    FileManager.default.createFile(atPath: output, contents: nil)
    guard let handle = FileHandle(forWritingAtPath: output) else { throw LivePortraitError.render("raw_output_open_failed") }
    defer { try? handle.close() }
    var previous: [TrackedFace]?
    for index in 0..<frameCount {
        let start = index * bytesPerFrame
        let frame = raw.subdata(in: start..<(start + bytesPerFrame))
        let inputBuffer = try makeBGRAImageBuffer(frame, width: width, height: height)
        let faces = try smoothFaces(previous, observeFaces(inputBuffer)); previous = faces
        let mask = try visionMask(faces, width: width, height: height)
        let image = applyBeauty(applyGlobal(CIImage(cvPixelBuffer: inputBuffer), controls), mask, controls)
        var outputBuffer: CVPixelBuffer?
        let attributes: [String: Any] = [
            kCVPixelBufferCGImageCompatibilityKey as String: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
        ]
        guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
                                  attributes as CFDictionary, &outputBuffer) == kCVReturnSuccess,
              let outputBuffer else { throw LivePortraitError.render("raw_output_buffer_failed") }
        ciContext.render(image, to: outputBuffer, bounds: CGRect(x: 0, y: 0, width: width, height: height), colorSpace: CGColorSpaceCreateDeviceRGB())
        try handle.write(contentsOf: rawBGRABytes(outputBuffer, width: width, height: height))
    }
    return ["output": output, "frames": frameCount, "width": width, "height": height,
            "faceMask": "vision-landmarks-temporal-v1", "renderVersion": request["renderVersion"] as? String ?? "liveportrait-ffmpeg-avf-v1"]
}

private func formatDescription(_ track: AVAssetTrack) -> CMFormatDescription? {
    let first: Any? = track.formatDescriptions.first
    guard first != nil else { return nil }
    return first as! CMFormatDescription
}

private func shifted(_ sample: CMSampleBuffer, by offset: CMTime) -> CMSampleBuffer? {
    if offset == .zero { return sample }
    let count = CMSampleBufferGetNumSamples(sample)
    var timing = Array(repeating: CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .invalid, decodeTimeStamp: .invalid), count: count)
    guard CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: count, arrayToFill: &timing, entriesNeededOut: nil) == noErr else { return nil }
    for index in timing.indices {
        if timing[index].presentationTimeStamp.isValid { timing[index].presentationTimeStamp = timing[index].presentationTimeStamp - offset }
        if timing[index].decodeTimeStamp.isValid { timing[index].decodeTimeStamp = timing[index].decodeTimeStamp - offset }
    }
    var output: CMSampleBuffer?
    let result = CMSampleBufferCreateCopyWithNewTiming(allocator: kCFAllocatorDefault, sampleBuffer: sample,
                                                       sampleTimingEntryCount: count, sampleTimingArray: &timing,
                                                       sampleBufferOut: &output)
    return result == noErr ? output : nil
}

private func append(_ sample: CMSampleBuffer, to input: AVAssetWriterInput, offset: CMTime) throws {
    guard let sample = shifted(sample, by: offset), input.append(sample) else {
        throw LivePortraitError.render("failed to append media sample")
    }
}

private func waitWriterInput(_ input: AVAssetWriterInput, timeout: TimeInterval = 120) throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !input.isReadyForMoreMediaData {
        if Date() >= deadline { throw LivePortraitError.render("media_writer_timeout") }
        usleep(1000)
    }
}

private func appendWhenReady(_ sample: CMSampleBuffer, to input: AVAssetWriterInput, offset: CMTime) throws {
    try waitWriterInput(input)
    try append(sample, to: input, offset: offset)
}

private func sampleTime(_ sample: CMSampleBuffer) -> CMTime {
    CMSampleBufferGetPresentationTimeStamp(sample)
}

private func makeOutputBuffer(_ pool: CVPixelBufferPool, _ image: CIImage, _ width: Int, _ height: Int) throws -> CVPixelBuffer {
    var buffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer) == kCVReturnSuccess,
          let buffer else { throw LivePortraitError.render("video output buffer allocation failed") }
    ciContext.render(image, to: buffer, bounds: CGRect(x: 0, y: 0, width: width, height: height), colorSpace: CGColorSpaceCreateDeviceRGB())
    return buffer
}

private func sourceDimensions(_ track: AVAssetTrack) -> CGSize {
    if let description = formatDescription(track) {
        let dimensions = CMVideoFormatDescriptionGetDimensions(description)
        return CGSize(width: Int(dimensions.width), height: Int(dimensions.height))
    }
    let size = track.naturalSize
    return CGSize(width: abs(size.width), height: abs(size.height))
}

private func rejectUnsupportedVideo(_ track: AVAssetTrack) throws {
    guard let description = formatDescription(track) else { return }
    let extensions = CMFormatDescriptionGetExtensions(description) as NSDictionary? ?? [:]
    let bitKeys = ["BitsPerComponent", "CVImageBufferBitsPerComponent", "BitsPerPixel"]
    for key in bitKeys {
        if let value = extensions[key] as? NSNumber, value.intValue > 8 {
            throw LivePortraitError.unsupportedInput("hdr_video_requires_verified_renderer")
        }
    }
    for key in ["CVImageBufferTransferFunction", "TransferFunction", "ColorTransferFunction"] {
        if let value = extensions[key] as? String {
            let transfer = value.lowercased()
            if transfer.contains("2084") || transfer.contains("hlg") || transfer.contains("2020") {
                throw LivePortraitError.unsupportedInput("hdr_video_requires_verified_renderer")
            }
        }
    }
}

private func metadataTrackIsStillTime(_ asset: AVAsset, _ track: AVAssetTrack) -> Bool {
    do {
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        let adaptor = AVAssetReaderOutputMetadataAdaptor(assetReaderTrackOutput: output)
        reader.add(output)
        guard reader.startReading() else { return false }
        var groups = 0
        while let group = adaptor.nextTimedMetadataGroup() {
            groups += 1
            guard !group.items.isEmpty else { return false }
            for item in group.items {
                guard (item.key as? String) == metadataKeyStillImageTime else { return false }
            }
        }
        return groups > 0
    } catch {
        return false
    }
}

private func sourceStillTime(_ asset: AVAsset) -> Double? {
    for track in asset.tracks(withMediaType: .metadata) {
        do {
            let reader = try AVAssetReader(asset: asset)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            let adaptor = AVAssetReaderOutputMetadataAdaptor(assetReaderTrackOutput: output)
            reader.add(output)
            guard reader.startReading() else { continue }
            while let group = adaptor.nextTimedMetadataGroup() {
                if group.items.contains(where: { ($0.key as? String) == metadataKeyStillImageTime }) {
                    return group.timeRange.start.seconds
                }
            }
        } catch {
            continue
        }
    }
    return nil
}

private func renderVideo(_ request: [String: Any]) throws -> [String: Any] {
    guard let input = request["input"] as? String, let output = request["output"] as? String else {
        throw LivePortraitError.invalidRequest("input_output_required")
    }
    guard input != output else { throw LivePortraitError.invalidRequest("input_output_must_differ") }
    let recipe = (request["recipe"] as? [String: Any]) ?? [:]
    let controls = try Controls(recipe: recipe)
    let requirePortraitMask = request["requirePortraitMask"] as? Bool ?? controls.beautyEnabled
    if requirePortraitMask && !controls.beautyEnabled { throw LivePortraitError.invalidRequest("portrait_control_required") }
    let geometry = try Geometry(recipe: recipe)
    let asset = AVURLAsset(url: URL(fileURLWithPath: input))
    guard let videoTrack = asset.tracks(withMediaType: .video).first else { throw LivePortraitError.unsupportedInput("video_track_required") }
    try rejectUnsupportedVideo(videoTrack)
    let metadataTracks = asset.tracks(withMediaType: .metadata)
    if !metadataTracks.isEmpty && !metadataTracks.allSatisfy({ metadataTrackIsStillTime(asset, $0) }) {
        throw LivePortraitError.unsupportedInput("metadata_tracks_require_verified_merge")
    }
    let audioTracks = asset.tracks(withMediaType: .audio)
    guard audioTracks.count <= 2 else { throw LivePortraitError.unsupportedInput("too_many_audio_tracks") }

    let sourceSize = sourceDimensions(videoTrack)
    let targetSize = outputDimensions(sourceSize, geometry)
    let width = Int(targetSize.width), height = Int(targetSize.height)
    let start = max(0, number(recipe["tin"], number(recipe["startSec"])))
    let duration: Double? = {
        let end = number(recipe["tout"], -1)
        return end > start ? end - start : nil
    }()
    let offset = CMTime(seconds: start, preferredTimescale: 600)

    let reader = try AVAssetReader(asset: asset)
    if let duration { reader.timeRange = CMTimeRange(start: offset, duration: CMTime(seconds: duration, preferredTimescale: 600)) }
    let videoSettings: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ]
    let videoOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: videoSettings)
    videoOutput.alwaysCopiesSampleData = false
    reader.add(videoOutput)
    let audioOutputs: [(AVAssetReaderTrackOutput, AVAssetTrack)] = audioTracks.map { track in
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        output.alwaysCopiesSampleData = false
        reader.add(output)
        return (output, track)
    }

    let writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: output), fileType: .mov)
    let videoInputSettings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width,
        AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: max(1_000_000, width * height * 6)],
    ]
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoInputSettings)
    videoInput.expectsMediaDataInRealTime = false
    if geometry.isIdentity { videoInput.transform = videoTrack.preferredTransform }
    writer.add(videoInput)
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: videoInput, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferMetalCompatibilityKey as String: true,
    ])
    var audioInputs: [AVAssetWriterInput] = []
    for (_, track) in audioOutputs {
        let hint = formatDescription(track)
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
        input.expectsMediaDataInRealTime = false
        writer.add(input); audioInputs.append(input)
    }

    // Validate the first frame's Vision mask before creating the output file.
    // This keeps a non-face clip from being reported as an encoder failure and
    // avoids leaving a misleading zero-byte candidate behind.
    var readerStarted = false
    var firstVideoSample: CMSampleBuffer?
    var firstFaces: [TrackedFace]?
    if controls.beautyEnabled {
        // Probe through a separate reader. Starting the main reader before
        // AVAssetWriter is ready makes AVFoundation report a misleading
        // "Cannot Decode" on some macOS releases.
        let probeReader = try AVAssetReader(asset: asset)
        let probeOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: videoSettings)
        probeReader.add(probeOutput)
        guard probeReader.startReading() else { throw LivePortraitError.render(mediaError(probeReader.error, "reader_start_failed")) }
        guard let sample = probeOutput.copyNextSampleBuffer(), let buffer = CMSampleBufferGetImageBuffer(sample) else {
            throw LivePortraitError.render(mediaError(probeReader.error, "video_has_no_frames"))
        }
        firstVideoSample = sample
        firstFaces = try observeFaces(buffer)
    }

    var metadataInput: AVAssetWriterInput?
    var metadataAdaptor: AVAssetWriterInputMetadataAdaptor?
    var metadataGroup: AVTimedMetadataGroup?
    if let requestedIdentifier = request["assetIdentifier"] as? String {
        guard validIdentifier(requestedIdentifier) else { throw LivePortraitError.invalidRequest("assetIdentifier_invalid") }
        guard let requestedTime = (request["stillPhotoTime"] as? NSNumber)?.doubleValue,
              requestedTime.isFinite, requestedTime >= 0 else {
            throw LivePortraitError.metadata("still_photo_time_required")
        }
        let group = timedStillGroup(requestedTime)
        guard let formatDescription = group.copyFormatDescription() else { throw LivePortraitError.metadata("still_time_format_unavailable") }
        let input = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: formatDescription)
        writer.add(input)
        metadataInput = input
        metadataAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: input)
        metadataGroup = group
        writer.metadata = [metadataItem(metadataKeyContentIdentifier, value: requestedIdentifier)]
    }

    guard writer.startWriting() else { throw LivePortraitError.render(mediaError(writer.error, "writer_start_failed")) }
    writer.startSession(atSourceTime: .zero)
    if let metadataInput, let metadataAdaptor, let metadataGroup {
        try waitWriterInput(metadataInput)
        guard metadataAdaptor.append(metadataGroup) else { throw LivePortraitError.metadata(writer.error?.localizedDescription ?? "metadata_append_failed") }
        metadataInput.markAsFinished()
    }
    if !readerStarted {
        guard reader.startReading() else { throw LivePortraitError.render(reader.error?.localizedDescription ?? "reader_start_failed") }
    }
    var previous: [TrackedFace]?
    var frames = 0
    let pool = adaptor.pixelBufferPool
    guard let pool else { throw LivePortraitError.render("video output buffer pool unavailable") }
    var pendingAudio = audioOutputs.map { $0.0.copyNextSampleBuffer() }
    func drainAudio(through time: CMTime, flush: Bool = false) throws {
        for index in pendingAudio.indices {
            while let sample = pendingAudio[index] {
                if !flush && CMTimeCompare(sampleTime(sample), time) > 0 { break }
                try appendWhenReady(sample, to: audioInputs[index], offset: offset)
                pendingAudio[index] = audioOutputs[index].0.copyNextSampleBuffer()
            }
        }
    }
    var nextVideoSample = firstVideoSample
    while true {
        guard let sample = nextVideoSample ?? videoOutput.copyNextSampleBuffer() else { break }
        nextVideoSample = nil
        guard let buffer = CMSampleBufferGetImageBuffer(sample) else { throw LivePortraitError.render("video frame decode failed") }
        var image = normalise(CIImage(cvPixelBuffer: buffer))
        if controls.beautyEnabled {
            let faces: [TrackedFace]
            if let cachedFaces = firstFaces {
                faces = cachedFaces
            } else {
                faces = try smoothFaces(previous, observeFaces(buffer))
            }
            firstFaces = nil
            previous = faces
            let mask = try visionMask(faces, width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
            image = applyBeauty(applyGlobal(image, controls), mask, controls)
        } else {
            image = applyGlobal(image, controls)
        }
        image = applyGeometry(image, geometry)
        image = normalise(image).cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
        let resultBuffer = try makeOutputBuffer(pool, image, width, height)
        let pts = CMSampleBufferGetPresentationTimeStamp(sample) - offset
        try drainAudio(through: CMSampleBufferGetPresentationTimeStamp(sample))
        try waitWriterInput(videoInput)
        guard adaptor.append(resultBuffer, withPresentationTime: pts) else { throw LivePortraitError.render(mediaError(writer.error, "video_append_failed")) }
        frames += 1
    }
    guard frames > 0 else { throw LivePortraitError.render("video_has_no_frames") }
    videoInput.markAsFinished()
    try drainAudio(through: .positiveInfinity, flush: true)
    audioInputs.forEach { $0.markAsFinished() }
    let finish = DispatchSemaphore(value: 0)
    writer.finishWriting { finish.signal() }
    if finish.wait(timeout: .now() + 120) == .timedOut {
        writer.cancelWriting()
        throw LivePortraitError.render("movie_write_timeout")
    }
    guard writer.status == .completed else { throw LivePortraitError.render(mediaError(writer.error, "video_write_failed")) }
    return ["output": output, "frames": frames, "faceMask": controls.beautyEnabled ? "vision-landmarks-temporal-v1" : "not-required", "audioTracks": audioTracks.count,
            "width": width, "height": height, "renderVersion": request["renderVersion"] as? String ?? "liveportrait-avf-v1",
            "contentIdentifierWritten": request["assetIdentifier"] != nil,
            "stillImageTimeTrackWritten": request["assetIdentifier"] != nil]
}

private func validIdentifier(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 256 && !value.unicodeScalars.contains(where: { $0.value == 0 || $0.value < 0x20 })
}

private func stillIdentifier(_ path: String) -> String? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let maker = properties[kCGImagePropertyMakerAppleDictionary] as? [AnyHashable: Any] else { return nil }
    if let value = maker["17"] as? String { return value.trimmingCharacters(in: CharacterSet(charactersIn: ".\0")) }
    if let value = maker["17"] as? NSString { return value.trimmingCharacters(in: CharacterSet(charactersIn: ".\0")) }
    return nil
}

private func stillHasHDRGainMap(_ path: String) -> Bool {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return false }
    if CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeHDRGainMap) != nil { return true }
    if #available(macOS 15.0, *) {
        return CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeISOGainMap) != nil
    }
    return false
}

private func stillProfileName(_ path: String) -> String? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return nil }
    return properties[kCGImagePropertyProfileName] as? String
}

private func stillHeadroom(_ path: String) -> CGFloat {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceDecodeRequest: kCGImageSourceDecodeToHDR] as CFDictionary) else { return 1 }
    return CGFloat(CIImage(cgImage: image).contentHeadroom)
}

private func writeStillIdentifier(_ input: String, _ output: String, _ identifier: String) throws {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: input) as CFURL, nil),
          CGImageSourceGetCount(source) == 1,
          let type = CGImageSourceGetType(source) else { throw LivePortraitError.metadata("still_image_read_failed") }
    guard let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: output) as CFURL, type, 1, nil) else {
        throw LivePortraitError.metadata("still_image_writer_unavailable")
    }
    let inputHDR = stillHasHDRGainMap(input)
    let inputProfile = stillProfileName(input)
    let inputHeadroom = stillHeadroom(input)
    var properties = (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]) ?? [:]
    var maker = (properties[kCGImagePropertyMakerAppleDictionary] as? [AnyHashable: Any]) ?? [:]
    // ImageIO's MakerApple dictionary uses the CFString key "17" for the
    // asset identifier.  A numeric NSNumber key makes JPEG ImageIO abort
    // while serialising the EXIF dictionary, so keep the key string-typed.
    maker["17"] = identifier
    properties[kCGImagePropertyMakerAppleDictionary] = maker
    if inputHDR {
        guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw LivePortraitError.metadata("still_image_decode_failed")
        }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        for auxiliaryType in [kCGImageAuxiliaryDataTypeHDRGainMap, kCGImageAuxiliaryDataTypeISOGainMap] {
            if let info = CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, auxiliaryType) {
                CGImageDestinationAddAuxiliaryDataInfo(destination, auxiliaryType, info)
            }
        }
    } else {
        CGImageDestinationAddImageFromSource(destination, source, 0, properties as CFDictionary)
    }
    guard CGImageDestinationFinalize(destination), stillIdentifier(output) == identifier,
          stillHasHDRGainMap(output) == inputHDR,
          stillProfileName(output) == inputProfile,
          (!inputHDR || stillHeadroom(output) >= inputHeadroom * 0.98) else {
        throw LivePortraitError.metadata("still_asset_identifier_not_verified")
    }
}

private func stampStill(_ request: [String: Any]) throws -> [String: Any] {
    guard let input = request["input"] as? String,
          let output = request["output"] as? String,
          let identifier = request["assetIdentifier"] as? String,
          validIdentifier(identifier) else { throw LivePortraitError.invalidRequest("still_paths_and_identifier_required") }
    guard input != output else { throw LivePortraitError.invalidRequest("input_output_must_differ") }
    if stillIdentifier(input) == identifier {
        try FileManager.default.copyItem(atPath: input, toPath: output)
    } else {
        try writeStillIdentifier(input, output, identifier)
    }
    guard stillIdentifier(output) == identifier else { throw LivePortraitError.metadata("still_asset_identifier_not_verified") }
    return ["output": output, "assetIdentifier": identifier, "hdrPreserved": stillHasHDRGainMap(input) == stillHasHDRGainMap(output), "verified": true]
}

private func metadataItem(_ key: String, value: Any, dataType: String? = nil) -> AVMutableMetadataItem {
    let item = AVMutableMetadataItem()
    item.keySpace = .quickTimeMetadata
    item.key = key as NSString
    if let string = value as? String { item.value = string as NSString }
    else if let number = value as? NSNumber { item.value = number }
    if let dataType { item.dataType = dataType }
    return item
}

private func timedStillGroup(_ seconds: Double) -> AVTimedMetadataGroup {
    let item = AVMutableMetadataItem()
    item.keySpace = .quickTimeMetadata
    item.key = metadataKeyStillImageTime as NSString
    item.value = NSNumber(value: 0)
    item.dataType = metadataInt8
    let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
    return AVTimedMetadataGroup(items: [item], timeRange: CMTimeRange(start: time, duration: CMTime(value: 1, timescale: 600)))
}

private func copyMovie(_ input: String, _ output: String, identifier: String, stillTime: Double) throws -> [String: Any] {
    let asset = AVURLAsset(url: URL(fileURLWithPath: input))
    let metadataTracks = asset.tracks(withMediaType: .metadata)
    if !metadataTracks.isEmpty && !metadataTracks.allSatisfy({ metadataTrackIsStillTime(asset, $0) }) {
        throw LivePortraitError.unsupportedInput("existing_metadata_track_requires_verified_merge")
    }
    let videoTracks = asset.tracks(withMediaType: .video)
    guard videoTracks.count == 1 else { throw LivePortraitError.unsupportedInput("one_video_track_required") }
    let audioTracks = asset.tracks(withMediaType: .audio)
    let reader = try AVAssetReader(asset: asset)
    let videoOutputs = videoTracks.map { AVAssetReaderTrackOutput(track: $0, outputSettings: nil) }
    videoOutputs.forEach { $0.alwaysCopiesSampleData = false; reader.add($0) }
    let audioOutputs = audioTracks.map { AVAssetReaderTrackOutput(track: $0, outputSettings: nil) }
    audioOutputs.forEach { $0.alwaysCopiesSampleData = false; reader.add($0) }
    let writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: output), fileType: .mov)
    var inputs: [(AVAssetReaderTrackOutput, AVAssetWriterInput)] = []
    for (index, track) in videoTracks.enumerated() {
        let hint = formatDescription(track)
        let writerInput = AVAssetWriterInput(mediaType: .video, outputSettings: nil, sourceFormatHint: hint)
        writerInput.transform = track.preferredTransform
        writer.add(writerInput); inputs.append((videoOutputs[index], writerInput))
    }
    for (index, track) in audioTracks.enumerated() {
        let hint = formatDescription(track)
        let writerInput = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
        writer.add(writerInput); inputs.append((audioOutputs[index], writerInput))
    }
    let group = timedStillGroup(stillTime)
    guard let formatDescription = group.copyFormatDescription() else { throw LivePortraitError.metadata("still_time_format_unavailable") }
    let metadataInput = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: formatDescription)
    writer.add(metadataInput)
    let metadataAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: metadataInput)
    writer.metadata = [metadataItem(metadataKeyContentIdentifier, value: identifier)]
    guard writer.startWriting() else { throw LivePortraitError.metadata(writer.error?.localizedDescription ?? "writer_start_failed") }
    writer.startSession(atSourceTime: .zero)
    guard reader.startReading() else { throw LivePortraitError.metadata(reader.error?.localizedDescription ?? "reader_start_failed") }
    // AVAssetWriter applies back-pressure across tracks. Consuming a full
    // video track before touching AAC can therefore block forever on a longer
    // clip. Drain each reader output on its own queue; each queue preserves
    // that track's sample order while the writer interleaves the tracks.
    let copyGroup = DispatchGroup()
    let failureLock = NSLock()
    var copyFailure: Error?
    for (readerOutput, writerInput) in inputs {
        copyGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                while let sample = readerOutput.copyNextSampleBuffer() {
                    try appendWhenReady(sample, to: writerInput, offset: .zero)
                }
                writerInput.markAsFinished()
            } catch {
                failureLock.lock()
                if copyFailure == nil { copyFailure = error }
                failureLock.unlock()
                writerInput.markAsFinished()
            }
            copyGroup.leave()
        }
    }
    if copyGroup.wait(timeout: .now() + 120) == .timedOut {
        writer.cancelWriting()
        throw LivePortraitError.metadata("media_copy_timeout")
    }
    failureLock.lock()
    let capturedFailure = copyFailure
    failureLock.unlock()
    if let capturedFailure {
        writer.cancelWriting()
        throw LivePortraitError.metadata("media_copy_failed: \(capturedFailure.localizedDescription)")
    }
    try waitWriterInput(metadataInput)
    guard metadataAdaptor.append(group) else { throw LivePortraitError.metadata(writer.error?.localizedDescription ?? "metadata_append_failed") }
    metadataInput.markAsFinished()
    let finish = DispatchSemaphore(value: 0)
    writer.finishWriting { finish.signal() }
    if finish.wait(timeout: .now() + 120) == .timedOut {
        writer.cancelWriting()
        throw LivePortraitError.metadata("movie_write_timeout")
    }
    guard writer.status == .completed else { throw LivePortraitError.metadata(writer.error?.localizedDescription ?? "movie_write_failed") }
    return ["output": output, "assetIdentifier": identifier, "stillPhotoTime": stillTime,
            "contentIdentifierWritten": true, "stillImageTimeTrackWritten": true,
            "videoTracks": videoTracks.count, "audioTracks": audioTracks.count]
}

private func verifyMovie(_ path: String, identifier: String, stillTime: Double) throws {
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    let items = asset.metadata(forFormat: .quickTimeMetadata)
    guard items.contains(where: { item in
        let key = (item.key as? String) ?? ""
        return key == metadataKeyContentIdentifier && ((item.value as? String) == identifier || (item.value as? NSString)?.description == identifier)
    }) else { throw LivePortraitError.metadata("content_identifier_not_verified") }
    guard let track = asset.tracks(withMediaType: .metadata).first else { throw LivePortraitError.metadata("still_image_time_track_missing") }
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
    let adaptor = AVAssetReaderOutputMetadataAdaptor(assetReaderTrackOutput: output)
    reader.add(output)
    guard reader.startReading() else { throw LivePortraitError.metadata("metadata_track_read_failed") }
    var found = false
    while let group = adaptor.nextTimedMetadataGroup() {
        for item in group.items {
            let key = (item.key as? String) ?? ""
            if key == metadataKeyStillImageTime,
               group.timeRange.start.isNumeric,
               abs(group.timeRange.start.seconds - stillTime) < 0.02,
               (item.value as? NSNumber)?.intValue == 0 { found = true }
        }
    }
    guard found else { throw LivePortraitError.metadata("still_image_time_not_verified") }
}

private func packageLive(_ request: [String: Any]) throws -> [String: Any] {
    guard let stillInput = request["stillInput"] as? String,
          let motionInput = request["motionInput"] as? String,
          let stillOutput = request["stillOutput"] as? String,
          let motionOutput = request["motionOutput"] as? String,
          let identifier = request["assetIdentifier"] as? String,
          validIdentifier(identifier) else { throw LivePortraitError.invalidRequest("live_paths_and_identifier_required") }
    guard stillInput != stillOutput, motionInput != motionOutput else { throw LivePortraitError.invalidRequest("live_outputs_must_differ") }
    let stillId = stillIdentifier(stillInput)
    if stillId == identifier {
        try FileManager.default.copyItem(atPath: stillInput, toPath: stillOutput)
    } else {
        try writeStillIdentifier(stillInput, stillOutput, identifier)
    }
    let stillTime = number(request["stillPhotoTime"])
    _ = try copyMovie(motionInput, motionOutput, identifier: identifier, stillTime: stillTime)
    try verifyMovie(motionOutput, identifier: identifier, stillTime: stillTime)
    guard stillIdentifier(stillOutput) == identifier else { throw LivePortraitError.metadata("still_asset_identifier_not_verified") }
    return ["stillOutput": stillOutput, "motionOutput": motionOutput, "assetIdentifier": identifier,
            "stillPhotoTime": stillTime, "contentIdentifierWritten": true,
            "stillImageTimeTrackWritten": true, "roundTripVerified": true]
}

private func stampMotion(_ request: [String: Any]) throws -> [String: Any] {
    guard let input = request["input"] as? String,
          let output = request["output"] as? String,
          let identifier = request["assetIdentifier"] as? String,
          let stillTime = (request["stillPhotoTime"] as? NSNumber)?.doubleValue,
          validIdentifier(identifier), stillTime.isFinite, stillTime >= 0 else {
        throw LivePortraitError.invalidRequest("motion_paths_identifier_and_time_required")
    }
    guard input != output else { throw LivePortraitError.invalidRequest("input_output_must_differ") }
    _ = try copyMovie(input, output, identifier: identifier, stillTime: stillTime)
    try verifyMovie(output, identifier: identifier, stillTime: stillTime)
    return ["output": output, "assetIdentifier": identifier, "stillPhotoTime": stillTime,
            "contentIdentifierWritten": true, "stillImageTimeTrackWritten": true, "roundTripVerified": true]
}

private func inspect(_ request: [String: Any]) throws -> [String: Any] {
    guard let path = request["input"] as? String else { throw LivePortraitError.invalidRequest("input_required") }
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    var identifier: String?
    for item in asset.metadata(forFormat: .quickTimeMetadata) {
        if ((item.key as? String) ?? "") == metadataKeyContentIdentifier {
            identifier = (item.value as? String) ?? (item.value as? NSString)?.description
        }
    }
    let stillTime = sourceStillTime(asset)
    return ["contentIdentifier": identifier ?? NSNull(), "stillPhotoTime": stillTime ?? NSNull(),
            "hasStillImageTimeTrack": stillTime != nil,
            "metadataTracks": asset.tracks(withMediaType: .metadata).count,
            "videoTracks": asset.tracks(withMediaType: .video).count, "audioTracks": asset.tracks(withMediaType: .audio).count]
}

private func main() {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        fail(.invalidRequest("json_required"))
    }
    do {
        switch request["op"] as? String ?? "render-video" {
        case "render-video": emit(["ok": true, "report": try renderVideo(request)])
        case "render-raw": emit(["ok": true, "report": try renderRawFrames(request)])
        case "package-live": emit(["ok": true, "report": try packageLive(request)])
        case "stamp-motion": emit(["ok": true, "report": try stampMotion(request)])
        case "stamp-still": emit(["ok": true, "report": try stampStill(request)])
        case "inspect": emit(["ok": true, "report": try inspect(request)])
        default: fail(.invalidRequest("unknown_operation"))
        }
    } catch let error as LivePortraitError {
        fail(error)
    } catch {
        fail(.render(error.localizedDescription))
    }
}

main()


