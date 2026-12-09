import AVFoundation
import CoreMedia
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A video library exposed by the web page.  The editor never invents a
/// library id: the bridge supplies the ids from the authenticated page.
struct VideoPublishLibrary: Hashable {
    let id: String
    let name: String
    /// Server library type (`/api/videos/config` upload.libraries[].type).
    var type: String? = nil

    /// TYDD-style family video libraries only take a title and a summary.
    var isFamily: Bool { type == "homevideos" }
}

enum VideoPublishTrimHandle { case start, end }

/// Linear time <-> x mapping of the frame strip (x measured inside the strip).
struct VideoPublishTimeline {
    let duration: Double
    let width: Double

    func x(for time: Double) -> Double {
        guard duration > 0 else { return 0 }
        return max(0, min(duration, time)) / duration * width
    }

    func time(at x: Double) -> Double {
        guard width > 0 else { return 0 }
        return max(0, min(width, x)) / width * duration
    }
}

/// The fields in b40's video details form.  Optional fields stay as strings in
/// the form and are converted to the small, typed meta object at confirmation.
struct VideoPublishMetaForm {
    var title: String
    var overview = ""
    var collection = ""
    var originalTitle = ""
    var year = ""
    var premiereDate = ""
    var rating = ""
    var genres = ""
    var tags = ""
    var studios = ""
    var people = ""
    var imdb = ""
    var tmdb = ""

    init(title: String) {
        self.title = title
    }

    /// Family libraries drop every movie-only field.
    func keepingTitleAndOverview() -> VideoPublishMetaForm {
        var form = VideoPublishMetaForm(title: title)
        form.overview = overview
        return form
    }

    init(title: String, values: [String: String]) {
        self.title = title
        overview = values["overview"] ?? ""
        collection = values["collection"] ?? ""
        originalTitle = values["originalTitle"] ?? ""
        year = values["year"] ?? ""
        premiereDate = values["premiereDate"] ?? ""
        rating = values["rating"] ?? ""
        genres = values["genres"] ?? ""
        tags = values["tags"] ?? ""
        studios = values["studios"] ?? ""
        people = values["people"] ?? ""
        imdb = values["imdb"] ?? ""
        tmdb = values["tmdb"] ?? ""
    }
}

struct VideoPublishTrim: Equatable {
    let start: Double
    let end: Double
    let duration: Double

    var isNoOp: Bool {
        start <= 0.001 && duration - end <= 0.001
    }
}

struct VideoPublishProbe {
    let duration: Double
}

enum VideoPublishEditorCore {
    enum Error: LocalizedError {
        case invalidVideo
        case invalidTrim
        case invalidMetadata(String)
        case cannotCreateWorkspace
        case cannotStageVideo
        case cannotReadFrame
        case cannotReadImage
        case cannotExportTrim

        var errorDescription: String? {
            switch self {
            case .invalidVideo:
                return "无法读取这个视频。"
            case .invalidTrim:
                return "剪辑范围不正确，至少要保留 1 秒。"
            case let .invalidMetadata(field):
                return "「\(field)」的格式不符合要求。"
            case .cannotCreateWorkspace:
                return "无法准备临时空间。"
            case .cannotStageVideo:
                return "无法复制视频，原文件没有被修改。"
            case .cannotReadFrame:
                return "这个时间点没有可用画面。"
            case .cannotReadImage:
                return "无法读取这张图片。"
            case .cannotExportTrim:
                return "剪辑导出失败，原视频仍然保留。"
            }
        }
    }

    private static let videoExtensions: Set<String> = [
        "mp4", "m4v", "mov", "mkv", "webm", "avi", "ts", "m2ts", "mpg", "mpeg", "wmv", "flv", "3gp"
    ]

    // MARK: b40 metadata contract

    static func metadata(from form: VideoPublishMetaForm) throws -> [String: Any] {
        let title = try text(form.title, max: 200, field: "title")
        guard !title.isEmpty else { throw Error.invalidMetadata("title") }
        var output: [String: Any] = ["title": title]

        try addOptionalText(form.overview, key: "overview", max: 10_000, to: &output)
        try addOptionalText(form.collection, key: "collection", max: 200, to: &output)
        try addOptionalText(form.originalTitle, key: "originalTitle", max: 200, to: &output)
        try addOptionalText(form.rating, key: "rating", max: 40, to: &output)

        let year = form.year.trimmingCharacters(in: .whitespacesAndNewlines)
        if !year.isEmpty {
            guard year.range(of: "^[0-9]{4}$", options: .regularExpression) != nil,
                  let number = Int(year), (1800...2200).contains(number)
            else { throw Error.invalidMetadata("year") }
            output["year"] = number
        }

        let date = form.premiereDate.trimmingCharacters(in: .whitespacesAndNewlines)
        if !date.isEmpty {
            guard isISODate(date) else { throw Error.invalidMetadata("premiereDate") }
            output["premiereDate"] = date
        }

        for (key, value) in [("genres", form.genres), ("tags", form.tags), ("studios", form.studios)] {
            let items = try list(value, maxItems: 50, maxLength: 80, field: key)
            if !items.isEmpty { output[key] = items }
        }

        let names = try list(form.people, maxItems: 100, maxLength: 120, field: "people")
        if !names.isEmpty {
            output["people"] = names.map { ["name": $0, "role": "", "type": "Actor"] }
        }

        var providerIds: [String: String] = [:]
        if !form.imdb.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            providerIds["Imdb"] = try text(form.imdb, max: 200, field: "providerIds")
        }
        if !form.tmdb.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            providerIds["Tmdb"] = try text(form.tmdb, max: 200, field: "providerIds")
        }
        if !providerIds.isEmpty { output["providerIds"] = providerIds }
        return output
    }

    private static func addOptionalText(_ value: String, key: String, max: Int, to output: inout [String: Any]) throws {
        let cleaned = try text(value, max: max, field: key)
        if !cleaned.isEmpty { output[key] = cleaned }
    }

    private static func text(_ value: String, max: Int, field: String) throws -> String {
        let cleaned = value.trimmingCharacters(in: .whitespacesAndNewlines)
        // JavaScript's service validator measures UTF-16 code units.  Keep the
        // same boundary here so the native confirmation cannot be rejected by
        // the server for a different length calculation.
        guard cleaned.utf16.count <= max,
              !cleaned.unicodeScalars.contains(where: { scalar in
                  (scalar.value <= 8) || (scalar.value >= 11 && scalar.value <= 12) || (scalar.value >= 14 && scalar.value <= 31)
              })
        else { throw Error.invalidMetadata(field) }
        return cleaned
    }

    private static func list(_ value: String, maxItems: Int, maxLength: Int, field: String) throws -> [String] {
        let parts = value.split { $0 == "," || $0 == "，" || $0 == "、" || $0 == "\n" }
        guard parts.count <= maxItems else { throw Error.invalidMetadata(field) }
        var result: [String] = []
        var seen = Set<String>()
        for part in parts {
            let item = try text(String(part), max: maxLength, field: field)
            guard !item.isEmpty else { continue }
            if seen.insert(item).inserted { result.append(item) }
        }
        return result
    }

    private static func isISODate(_ value: String) -> Bool {
        guard value.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", options: .regularExpression) != nil else { return false }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.isLenient = false
        guard let date = formatter.date(from: value) else { return false }
        return formatter.string(from: date) == value
    }

    // MARK: local staging and trim

    static func makeWorkspace() throws -> URL {
        let roots = [
            FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0],
            FileManager.default.temporaryDirectory,
        ]
        for base in roots {
            let root = base.appendingPathComponent("nweb-video-publish", isDirectory: true)
            let workspace = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
                return workspace
            } catch {
                continue
            }
        }
        throw Error.cannotCreateWorkspace
    }

    static func stageVideo(from source: URL, into workspace: URL, suggestedName: String? = nil) throws -> (url: URL, name: String) {
        let suggested = displayFileName(suggestedName ?? source.lastPathComponent)
        let actualExtension = source.pathExtension.lowercased()
        let name = displayFileName(suggested, outputExtension: videoExtensions.contains(actualExtension) ? actualExtension : nil)
        // Keep the actual movie extension on the staged file.  Besides making
        // AVFoundation's type detection reliable, this lets a no-trim upload
        // preserve the server's accepted container type exactly.
        let destination = workspace.appendingPathComponent("source.\((name as NSString).pathExtension)", isDirectory: false)
        do {
            try? FileManager.default.removeItem(at: destination)
            try FileManager.default.copyItem(at: source, to: destination)
            return (destination, name)
        } catch {
            throw Error.cannotStageVideo
        }
    }

    static func displayFileName(_ raw: String, outputExtension: String? = nil) -> String {
        var name = raw.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? raw
        name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "video" }
        let originalExtension = (name as NSString).pathExtension.lowercased()
        var base = (name as NSString).deletingPathExtension
        if base.isEmpty { base = "video" }
        let allowedScalars = base.unicodeScalars.map { scalar -> UnicodeScalar in
            let value = scalar.value
            if value <= 31 || value == 127 { return UnicodeScalar(95)! }
            return scalar
        }
        base = String(String.UnicodeScalarView(allowedScalars)).trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base.hasPrefix(".") { base = "video" }
        let ext = (outputExtension ?? originalExtension).lowercased()
        let safeExt = videoExtensions.contains(ext) ? ext : "mov"
        return "\(base).\(safeExt)"
    }

    static func trimRange(start: Double, end: Double, duration: Double) throws -> VideoPublishTrim? {
        guard duration.isFinite, duration > 0, start.isFinite, end.isFinite else { throw Error.invalidTrim }
        let a = max(0, min(duration, start))
        let b = max(0, min(duration, end))
        // A very short original is still valid when the user leaves it intact.
        // The server's one-second floor applies to an explicit trim only.
        if a <= 0.001 && duration - b <= 0.001 { return nil }
        guard b > a, b - a >= 0.999 else { throw Error.invalidTrim }
        let trim = VideoPublishTrim(start: a, end: b, duration: duration)
        return trim
    }

    /// Shortest range a handle may leave behind (the server floor is 1 s).
    static func minimumKept(duration: Double) -> Double { min(1, max(0, duration)) }

    /// Move one trim handle to `time`; the other handle stays and the kept
    /// range never drops below the minimum.
    static func movedRange(start: Double, end: Double, duration: Double,
                           moving handle: VideoPublishTrimHandle, to time: Double) -> (start: Double, end: Double) {
        let gap = minimumKept(duration: duration)
        switch handle {
        case .start:
            return (max(0, min(time, end - gap)), end)
        case .end:
            return (start, min(duration, max(time, start + gap)))
        }
    }

    /// A cover frame must come from the kept range.
    static func coverTime(_ time: Double, start: Double, end: Double, duration: Double) -> Double {
        let upper = max(start, min(end, duration - 0.01))
        return max(start, min(upper, time))
    }

    /// Family libraries default the title to the capture date; others keep the file name.
    static func defaultTitle(captureDate: Date?, fileName: String, family: Bool) -> String {
        if family {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.calendar = Calendar(identifier: .gregorian)
            formatter.timeZone = .current
            formatter.dateFormat = "yyyy-MM-dd"
            return formatter.string(from: captureDate ?? Date())
        }
        return String((fileName as NSString).deletingPathExtension.prefix(200))
    }

    static func captureDate(of asset: AVAsset, fileURL: URL) async -> Date? {
        if let item = try? await asset.load(.creationDate),
           let date = try? await item.load(.dateValue) {
            return date
        }
        return (try? FileManager.default.attributesOfItem(atPath: fileURL.path))?[.creationDate] as? Date
    }

    static func timeLabel(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let secs = total % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, secs) : String(format: "%d:%02d", minutes, secs)
    }

    static func probeVideo(at url: URL) async throws -> VideoPublishProbe {
        try Task.checkCancellation()
        let asset = AVURLAsset(url: url)
        do {
            let duration = try await asset.load(.duration)
            let tracks = try await asset.loadTracks(withMediaType: .video)
            let seconds = duration.seconds
            guard seconds.isFinite, seconds > 0, !tracks.isEmpty else { throw Error.invalidVideo }
            try Task.checkCancellation()
            return VideoPublishProbe(duration: seconds)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as Error {
            throw error
        } catch {
            throw Error.invalidVideo
        }
    }

    static func exportTrimmed(asset: AVAsset, sourceURL: URL, trim: VideoPublishTrim, into workspace: URL) async throws -> URL {
        try Task.checkCancellation()
        do {
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard !tracks.isEmpty else { throw Error.invalidVideo }
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as Error {
            throw error
        } catch {
            throw Error.invalidVideo
        }
        guard let exporter = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetPassthrough) else {
            throw Error.cannotExportTrim
        }
        let sourceExtension = sourceURL.pathExtension.lowercased()
        let preferredRaw: String? = {
            switch sourceExtension {
            case "mp4": return "public.mpeg-4"
            case "m4v": return "com.apple.m4v-video"
            case "mov": return "com.apple.quicktime-movie"
            default: return nil
            }
        }()
        let preferred = preferredRaw.map(AVFileType.init(rawValue:))
        let compatibleTypes: [AVFileType] = await exporter.compatibleFileTypes
        let outputType = preferred.flatMap { wanted in compatibleTypes.first(where: { $0 == wanted }) }
            ?? compatibleTypes.first
        guard let outputType else { throw Error.cannotExportTrim }

        let outputExtension: String = {
            switch outputType.rawValue {
            case "public.mpeg-4": return "mp4"
            case "com.apple.m4v-video": return "m4v"
            case "com.apple.quicktime-movie": return "mov"
            default: return videoExtensions.contains(sourceExtension) ? sourceExtension : "mov"
            }
        }()
        let outputURL = workspace.appendingPathComponent("trimmed.\(outputExtension)")
        try? FileManager.default.removeItem(at: outputURL)
        exporter.shouldOptimizeForNetworkUse = false
        exporter.timeRange = CMTimeRange(
            start: CMTime(seconds: trim.start, preferredTimescale: 600),
            duration: CMTime(seconds: trim.end - trim.start, preferredTimescale: 600)
        )

        do {
            try await exporter.export(to: outputURL, as: outputType)
            try Task.checkCancellation()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Error.cannotExportTrim
        }
        guard FileManager.default.fileExists(atPath: outputURL.path) else { throw Error.cannotExportTrim }
        return outputURL
    }

    // MARK: cover JPEG

    static func frameJPEG(asset: AVAsset, seconds: Double) async throws -> Data {
        guard seconds.isFinite, seconds >= 0 else { throw Error.cannotReadFrame }
        try Task.checkCancellation()
        do {
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard !tracks.isEmpty else { throw Error.invalidVideo }
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as Error {
            throw error
        } catch {
            throw Error.cannotReadFrame
        }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 2048, height: 2048)
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        do {
            let result = try await generator.image(at: CMTime(seconds: seconds, preferredTimescale: 600))
            try Task.checkCancellation()
            return try jpegData(from: result.image)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Error.cannotReadFrame
        }
    }

    static func imageJPEG(from sourceURL: URL) throws -> Data {
        guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: 2048,
              ] as CFDictionary)
        else { throw Error.cannotReadImage }
        do {
            return try jpegData(from: image)
        } catch {
            throw Error.cannotReadImage
        }
    }

    static func jpegData(from image: CGImage, quality: CGFloat = 0.9) throws -> Data {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw Error.cannotReadFrame
        }
        let properties: [CFString: Any] = [
            kCGImagePropertyOrientation: 1,
            kCGImageDestinationLossyCompressionQuality: max(0.75, min(0.95, quality)),
        ]
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw Error.cannotReadFrame }
        return output as Data
    }

    static func write(_ data: Data, to url: URL) throws {
        try data.write(to: url, options: .atomic)
    }

    static func cleanup(_ workspace: URL?) {
        guard let workspace else { return }
        try? FileManager.default.removeItem(at: workspace)
    }
}
