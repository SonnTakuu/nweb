import AVFoundation
import Foundation

@main
struct VideoPublishEditorTest {
    static func main() async throws {
        let projectRoot = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        let sourceURL = CommandLine.arguments.dropFirst().first.map(URL.init(fileURLWithPath:))
            ?? projectRoot.appendingPathComponent("src/kit/sample.mp4")
        let fileManager = FileManager.default
        let workspace = try VideoPublishEditorCore.makeWorkspace()
        defer { VideoPublishEditorCore.cleanup(workspace) }

        func check(_ condition: @autoclosure () -> Bool, _ message: String) {
            precondition(condition(), message)
        }

        let originalBytes = try Data(contentsOf: sourceURL)
        let staged = try VideoPublishEditorCore.stageVideo(from: sourceURL, into: workspace, suggestedName: "test-source.MP4")
        check(staged.url.pathExtension == "mp4", "staged source keeps its movie extension")
        let stagedBytes = try Data(contentsOf: staged.url)
        check(stagedBytes == originalBytes, "staging copies instead of moving or editing the source")

        let probe = try await VideoPublishEditorCore.probeVideo(at: staged.url)
        check(probe.duration > 0, "sample video has a duration")

        let shortDuration = min(probe.duration, 0.5)
        let shortTrim = try VideoPublishEditorCore.trimRange(start: 0, end: shortDuration, duration: shortDuration)
        check(shortTrim == nil, "a short original can be published without a trim")

        let asset = AVURLAsset(url: staged.url)
        let frameTime = min(max(0.05, probe.duration / 2), max(0, probe.duration - 0.05))
        let frame = try await VideoPublishEditorCore.frameJPEG(asset: asset, seconds: frameTime)
        check(frame.count > 3 && frame.prefix(3).elementsEqual([0xff, 0xd8, 0xff]), "frame extraction returns JPEG")
        let frameSource = workspace.appendingPathComponent("frame-source.jpg")
        try frame.write(to: frameSource)
        let normalizedCover = try VideoPublishEditorCore.imageJPEG(from: frameSource)
        check(normalizedCover.count > 3 && normalizedCover.prefix(3).elementsEqual([0xff, 0xd8, 0xff]), "ImageIO cover path returns JPEG")

        if probe.duration > 1.2 {
            let fullTrim = try VideoPublishEditorCore.trimRange(start: 0, end: probe.duration, duration: probe.duration)
            check(fullTrim == nil, "full range does not request an export")
            let trimStart = min(2.0, probe.duration / 4)
            let trimEnd = max(trimStart + 1, probe.duration - 2.0)
            let trim = try VideoPublishEditorCore.trimRange(start: trimStart, end: trimEnd, duration: probe.duration)
            check(trim != nil, "a real head/tail trim is accepted")
            let trimmed = try await VideoPublishEditorCore.exportTrimmed(asset: asset, sourceURL: staged.url, trim: trim!, into: workspace)
            check(fileManager.fileExists(atPath: trimmed.path), "passthrough trim creates an output file")
            let stagedAfterTrim = try Data(contentsOf: staged.url)
            check(stagedAfterTrim == originalBytes, "trimming never changes the staged source")
            let trimmedProbe = try await VideoPublishEditorCore.probeVideo(at: trimmed)
            let requestedDuration = trim!.end - trim!.start
            let durationDelta = abs(trimmedProbe.duration - requestedDuration)
            check(trimmedProbe.duration > 0 && trimmedProbe.duration < probe.duration - 0.25 && durationDelta < 2.0,
                  "trimmed output duration matches the selected range and is shorter than the source")
            print(String(format: "CHECK passthrough duration: selected=%.2fs output=%.2fs source=%.2fs", requestedDuration, trimmedProbe.duration, probe.duration))
        }

        var form = VideoPublishMetaForm(title: "  海边：第一天 ")
        form.overview = "简介"
        form.collection = "夏天"
        form.originalTitle = "Original"
        form.year = "2026"
        form.premiereDate = "2026-08-01"
        form.rating = "PG"
        form.genres = "旅行, 旅行，家庭"
        form.tags = "手机、家庭"
        form.studios = "NWEB"
        form.people = "甲, 乙"
        form.imdb = "tt0000000"
        form.tmdb = "123"
        let meta = try VideoPublishEditorCore.metadata(from: form)
        check(meta["title"] as? String == "海边：第一天", "metadata trims the required title")
        check((meta["genres"] as? [String]) == ["旅行", "家庭"], "metadata deduplicates b40 lists")
        check((meta["people"] as? [[String: String]])?.first?["type"] == "Actor", "people use the backend Actor shape")
        check((meta["providerIds"] as? [String: String])?["Imdb"] == "tt0000000", "provider ids use the backend keys")

        var invalid = VideoPublishMetaForm(title: "ok")
        invalid.year = "1799"
        do {
            _ = try VideoPublishEditorCore.metadata(from: invalid)
            preconditionFailure("invalid year should be rejected")
        } catch {
            // expected
        }

        let originalAfter = try Data(contentsOf: sourceURL)
        check(originalAfter == originalBytes, "original source remains byte-identical")
        print("PASS native video publish core: metadata, protected staging, frame JPEG, short no-trim, and passthrough trim")
    }
}
