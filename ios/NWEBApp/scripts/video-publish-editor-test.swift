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

        // Handle dragging: the other handle stays and at least 1 s is kept.
        let r1 = VideoPublishEditorCore.movedRange(start: 0, end: 10, duration: 10, moving: .start, to: 3)
        check(r1.start == 3 && r1.end == 10, "start handle moves, end stays")
        let r2 = VideoPublishEditorCore.movedRange(start: 3, end: 10, duration: 10, moving: .start, to: 9.9)
        check(abs((r2.end - r2.start) - 1) < 0.0001 && r2.end == 10, "start handle cannot pass end minus 1 s")
        let r3 = VideoPublishEditorCore.movedRange(start: 3, end: 8, duration: 10, moving: .end, to: 3.2)
        check(r3.start == 3 && abs(r3.end - 4) < 0.0001, "end handle cannot pass start plus 1 s")
        let r4 = VideoPublishEditorCore.movedRange(start: 3, end: 8, duration: 10, moving: .end, to: 99)
        check(r4.end == 10, "end handle stops at the duration")
        let r5 = VideoPublishEditorCore.movedRange(start: 0, end: 10, duration: 10, moving: .start, to: -5)
        check(r5.start == 0, "start handle stops at zero")
        let shortMoved = VideoPublishEditorCore.movedRange(start: 0, end: 0.5, duration: 0.5, moving: .start, to: 0.4)
        check(shortMoved.start == 0, "a sub-second video cannot be trimmed")
        // A handle result near the 1 s floor must still be a valid trim, not a silent "no trim".
        let edge = VideoPublishEditorCore.movedRange(start: 4.3, end: 5.3, duration: 12, moving: .start, to: 5.3)
        check((try? VideoPublishEditorCore.trimRange(start: edge.start, end: edge.end, duration: 12)) != nil, "floating-point 1 s gap is still a valid trim")
        let mapped = try VideoPublishEditorCore.trimRange(start: 3, end: 8, duration: 10)
        check(mapped == VideoPublishTrim(start: 3, end: 8, duration: 10), "range maps to a trim")

        // Cover frame must stay inside the kept range.
        check(VideoPublishEditorCore.coverTime(1, start: 3, end: 8, duration: 10) == 3, "cover before the range snaps to the start")
        check(VideoPublishEditorCore.coverTime(9, start: 3, end: 8, duration: 10) == 8, "cover after the range snaps to the end")
        check(VideoPublishEditorCore.coverTime(5, start: 3, end: 8, duration: 10) == 5, "cover inside the range is kept")
        check(VideoPublishEditorCore.coverTime(10, start: 0, end: 10, duration: 10) < 10, "cover never lands on the final timestamp")

        // Strip geometry.
        let timeline = VideoPublishTimeline(duration: 20, width: 200)
        check(timeline.x(for: 5) == 50 && timeline.time(at: 50) == 5, "timeline maps both ways")
        check(timeline.time(at: -10) == 0 && timeline.time(at: 999) == 20, "timeline clamps")

        // Library kind and default title.
        check(VideoPublishLibrary(id: "a", name: "TYDD.VLOG", type: "homevideos").isFamily, "homevideos is a family library")
        check(!VideoPublishLibrary(id: "b", name: "电影", type: "movies").isFamily && !VideoPublishLibrary(id: "c", name: "x").isFamily, "other libraries keep movie fields")
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let day = calendar.date(from: DateComponents(year: 2026, month: 8, day: 1, hour: 12))!
        check(VideoPublishEditorCore.defaultTitle(captureDate: day, fileName: "IMG_0001.MOV", family: true) == "2026-08-01", "family title defaults to the capture date")
        check(VideoPublishEditorCore.defaultTitle(captureDate: day, fileName: "IMG_0001.MOV", family: false) == "IMG_0001", "movie library title keeps the file name")
        var movieForm = VideoPublishMetaForm(title: "t")
        movieForm.overview = "简介"
        movieForm.collection = "合集"
        movieForm.imdb = "tt1"
        let familyMeta = try VideoPublishEditorCore.metadata(from: movieForm.keepingTitleAndOverview())
        check(Set(familyMeta.keys) == ["title", "overview"], "family metadata only carries title and overview")
        check(VideoPublishEditorCore.timeLabel(75) == "1:15" && VideoPublishEditorCore.timeLabel(3725) == "1:02:05", "time label")

        let originalAfter = try Data(contentsOf: sourceURL)
        check(originalAfter == originalBytes, "original source remains byte-identical")
        print("PASS native video publish core: handle ranges, cover frame, family fields, metadata, protected staging, frame JPEG, short no-trim, and passthrough trim")
    }
}
