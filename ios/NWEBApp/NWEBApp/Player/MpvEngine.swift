import CoreMedia
import CryptoKit
import CoreVideo
import Foundation
import Libmpv
import QuartzCore
import Security

/// One core per open. The control queue owns the client API, the render queue
/// owns the software context, and the inline player receives callbacks on main.
final class MpvEngine {
    struct State {
        var loaded = false
        var ended = false
        var error: String?
        var paused = true
        var buffering = false
        var seeking = false
        var speed = 1.0
        var volume: Float = 1
        var muted = false
        var duration = 0.0
        var mediaTime = 0.0
        var anchor = ProcessInfo.processInfo.systemUptime
        var hwdec = ""
        // mpv counters: frames the VO dropped, frames the decoder skipped, frames shown late
        var voDrops = 0
        var decoderDrops = 0
        var delayedFrames = 0
        var effectiveRate: Double { loaded && !ended && !paused && !buffering && !seeking && error == nil ? speed : 0 }
        func position(at host: Double = ProcessInfo.processInfo.systemUptime) -> Double {
            let time = max(0, mediaTime + (host - anchor) * effectiveRate)
            return duration > 0 ? min(time, duration) : time
        }
    }

    struct Track {
        let id: Int
        let kind: String
        let title: String
        let lang: String
        let selected: Bool
        /// FFmpeg stream index inside the file (`ff-index`); equals the Emby / ffprobe stream index for embedded tracks.
        var ffIndex: Int? = nil
        var external = false
        var row: [String: Any] {
            var r: [String: Any] = ["index": id, "title": title, "lang": lang, "selected": selected]
            if let ffIndex { r["stream"] = ffIndex }
            return r
        }
    }

    /// NP1: the subtitle the web page chose, in the page's terms (Emby stream index, plus the
    /// server's ASS / text URL for tracks that are not inside the file).
    enum SubtitleChoice: Equatable {
        case off
        /// `fonts`: the server's font files for this media (the page's `subtitle.fonts`). An external ASS has no font
        /// attachments of its own, so without them libass falls back to system fonts (wrong look, missing glyphs).
        case stream(Int, url: URL?, fonts: [URL] = [])
    }

    private(set) var state = State()                 // main
    private var subtitlePosition = 100.0             // main; controls' bottom clearance

    func setSubtitlePosition(_ position: Double) {
        guard position != subtitlePosition else { return }
        subtitlePosition = position
        control.async {
            guard let h = self.handle else { return }
            _ = mpv_set_property_string(h, "sub-ass-override", position < 100 ? "yes" : "no")
            _ = mpv_set_property_string(h, "sub-pos", String(position))
        }
    }
    var onState: ((State, State) -> Void)?
    // Host uptime of mpv's presentation deadline. Paused/redraw frames have no deadline.
    var onFrame: ((CVPixelBuffer, Double?) -> Void)?
    private let control = DispatchQueue(label: "nweb.mpv.control", qos: .userInitiated)
    private let render = DispatchQueue(label: "nweb.mpv.render", qos: .userInitiated)
    private let events: DispatchSourceUserDataAdd
    private let frames: DispatchSourceUserDataAdd
    private var handle: OpaquePointer?
    private var context: OpaquePointer?
    private var observed = State()                  // control
    private var pool: CVPixelBufferPool?             // render
    private var targetSize = CGSize.zero             // render
    private var closed = false                       // main
    private var seekReplies: [() -> Void] = []       // control
    private var replacement = 0                      // main; TLS callbacks can finish out of order
    private var openingCore = false                  // main; first TLS probe still pending
    private var waitingForLoad = false               // control; hold subtitle changes until new loadfile
    private var expectedEntry: Int64?                // control; playlist entry installed by loadfile
    private var startedEntry: Int64?                 // control; owner of subsequent FILE_LOADED events
    private var pendingSubtitle: SubtitleChoice?
    private var fontRequest: (headers: [String: String], cookies: [HTTPCookie], host: String?) = ([:], [], nil)   // control
    private var fontsKey: String?                                                                              // control
    #if DEBUG
    private var debugLogFile: FileHandle?
    #endif
    // Render-path counters (render queue), shown by the no-picture diagnostic and player.status.
    private var rendered = 0
    private var skippedNoBuffer = 0
    private var renderSum = 0.0
    private var renderMax = 0.0
    private var lastAlpha = -1
    private let pictureLock = NSLock()
    private var pictureOff = false                   // any queue; see setPictureSuspended

    /// T-475 步 5: with a layer, mpv draws on the GPU itself (vo=gpu-next → MoltenVK → this CAMetalLayer). nil = the old
    /// software path (frames copied into pixel buffers, `onFrame`).
    private let gpuLayer: CAMetalLayer?
    var isGPU: Bool { gpuLayer != nil }
    /// GPU path: the picture's display size (dwidth/dheight), main queue.
    var onPictureSize: ((CGSize) -> Void)?

    init(layer: CAMetalLayer? = nil) {
        gpuLayer = layer
        events = DispatchSource.makeUserDataAddSource(queue: control)
        frames = DispatchSource.makeUserDataAddSource(queue: render)
        events.setEventHandler { [weak self] in self?.drainEvents() }
        frames.setEventHandler { [weak self] in self?.draw() }
        events.resume()
        frames.resume()
    }

    /// NP2: FFmpeg's TLS (GnuTLS in MPVKit) has no CA store on iOS, so every https open failed with
    /// "tls: Peer certificate failed verification" (seen on the iPad mini, 11-19). Let iOS check the server
    /// first (normal system trust, handshake only, no HTTP request is sent), then hand mpv the CA
    /// certificates of that verified chain as its trust list. tls-verify stays on.
    func open(url: URL, headers: [String: String], cookies: [HTTPCookie], startAt: Double?,
              autoplay: Bool, volume: Float, muted: Bool, subtitle: SubtitleChoice? = nil) {
        state.paused = !autoplay
        state.volume = volume
        state.muted = muted
        openingCore = true
        replacement += 1
        let sequence = replacement
        control.async {
            self.pendingSubtitle = subtitle
            self.fontRequest = (headers, cookies, url.host)
        }
        let begin: (String?) -> Void = { [weak self] caFile in
            guard let self, !self.closed, self.replacement == sequence else { return }
            self.openingCore = false
            self.openCore(url: url, headers: headers, cookies: cookies, startAt: startAt, autoplay: autoplay,
                          volume: volume, muted: muted, caFile: caFile)
        }
        guard url.scheme == "https", let host = url.host else { return begin(nil) }
        TrustAnchors.file(host: host, port: url.port ?? 443, done: begin)
    }

    private func openCore(url: URL, headers: [String: String], cookies: [HTTPCookie], startAt: Double?,
                          autoplay: Bool, volume: Float, muted: Bool, caFile: String?) {
        let initial = state
        let subtitlePosition = subtitlePosition
        control.async {
            self.observed = initial
            do {
                guard let handle = mpv_create() else { throw Failure("mpv_create failed") }
                self.handle = handle
                #if targetEnvironment(simulator)
                var decoder = "no"
                #else
                var decoder = "videotoolbox-copy"
                #endif
                #if DEBUG
                if let forced = ShellConfig.launchArgument("NWEBMpvHwdec") { decoder = forced }   // simulator experiments only
                #endif
                var voOptions = [("vo", "libmpv"), ("hwdec", decoder)]
                if self.gpuLayer != nil {
                    // T-475 step 5: hardware decode straight to the GPU (no copy back), libplacebo scales / converts / tone-maps.
                    // `hwdec=videotoolbox` (not -copy) keeps frames as IOSurface-backed CVPixelBuffers; the simulator has no VideoToolbox decode.
                    voOptions = [("vo", "gpu-next"), ("gpu-api", "vulkan"), ("gpu-context", "moltenvk"),
                                 ("hwdec", decoder == "videotoolbox-copy" ? "videotoolbox" : decoder), ("video-rotate", "no")]
                }
                var options = voOptions + [
                    ("config", "no"), ("terminal", "no"),
                    ("ao", "audiounit"),
                    // T-332: mpv's audiounit output sets the app's AVAudioSession itself when it opens, adding
                    // mixWithOthers unless audio-exclusive is on — follow the sound mode or it undoes 独占 (seen on the simulator).
                    ("audio-exclusive", AudioSessionExperiment.shared.mode == .exclusive ? "yes" : "no"),
                    ("tls-verify", "yes"), ("autoload-files", "no"),
                    ("sub-ass-override", subtitlePosition < 100 ? "yes" : "no"), ("sub-pos", String(subtitlePosition)),
                    ("embeddedfonts", "yes"), ("subs-fallback", "yes"), ("subs-with-matching-audio", "yes"),
                    ("keep-open", "yes"), ("pause", autoplay ? "no" : "yes"),
                    ("volume", String(Double(volume) * 100)), ("mute", muted ? "yes" : "no"),
                    // Memory bounds (PV1, measured on the simulator: a 4K HEVC 10-bit file used
                    // ~720 MiB over idle with mpv's defaults, mostly 16 software-decoder threads
                    // each holding 4K frames). Fewer decoder threads and a smaller demux cache.
                    ("vd-lavc-threads", "4"), ("demuxer-max-bytes", "64MiB"), ("demuxer-max-back-bytes", "16MiB"),
                    // NP1 (2nd round): the software render API scales every decoded frame (e.g. 3840x2160 p010)
                    // down to the <=1920x1080 BGR surface with libswscale. mpv's default scaler is bicubic/lanczos
                    // in plain C for p010; bilinear + sws-fast cuts that per-frame CPU cost (docs: --sws-scaler, --sws-fast).
                    ("sws-scaler", "bilinear"), ("sws-fast", "yes")
                ]
                // HLS demuxers can return the following keyframe even for a backward seek.
                // Decode from before the target; mpv's exact seek still discards up to startAt.
                if Self.followsReferences(url) { options.append(("hr-seek-demuxer-offset", "5")) }
                if let startAt, startAt > 0 { options.append(("start", String(startAt))) }
                if let caFile { options.append(("tls-ca-file", caFile)) }
                #if DEBUG
                if let sws = ShellConfig.launchArgument("NWEBMpvSws") { options += [("sws-scaler", sws), ("sws-fast", "no")] }   // A/B measurement only
                #endif
                let lines = try Self.headerLines(url: url, headers: headers, cookies: cookies)
                if !lines.isEmpty {
                    options += [("stream-lavf-o", "max_redirects=0"), ("access-references", Self.followsReferences(url) ? "yes" : "no")]
                    try Self.setHeaders(lines, handle: handle)
                }
                for (name, value) in options {
                    try Self.check(mpv_set_option_string(handle, name, value), name)
                }
                if let layer = self.gpuLayer {
                    // mpv takes the layer's address as `wid` (MPVKit demo passes the reference itself the same way).
                    var wid = Int64(Int(bitPattern: Unmanaged.passUnretained(layer).toOpaque()))
                    try Self.check(mpv_set_option(handle, "wid", MPV_FORMAT_INT64, &wid), "wid")
                }
                try Self.check(mpv_initialize(handle), "mpv_initialize")
                let userdata = Unmanaged.passUnretained(self).toOpaque()
                mpv_set_wakeup_callback(handle, { ptr in
                    if let ptr { Unmanaged<MpvEngine>.fromOpaque(ptr).takeUnretainedValue().events.add(data: 1) }
                }, userdata)
                #if DEBUG
                let logURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("mpv.log")
                if (try? Data().write(to: logURL, options: .atomic)) != nil {
                    self.debugLogFile = try? FileHandle(forWritingTo: logURL)
                }
                #endif
                let properties: [(String, mpv_format)] = [
                    ("time-pos", MPV_FORMAT_DOUBLE), ("duration", MPV_FORMAT_DOUBLE), ("pause", MPV_FORMAT_FLAG),
                    ("paused-for-cache", MPV_FORMAT_FLAG), ("seeking", MPV_FORMAT_FLAG), ("speed", MPV_FORMAT_DOUBLE),
                    ("volume", MPV_FORMAT_DOUBLE), ("mute", MPV_FORMAT_FLAG), ("eof-reached", MPV_FORMAT_FLAG),
                    ("hwdec-current", MPV_FORMAT_STRING), ("frame-drop-count", MPV_FORMAT_INT64),
                    ("decoder-frame-drop-count", MPV_FORMAT_INT64), ("vo-delayed-frame-count", MPV_FORMAT_INT64)
                ]
                for (key, format) in properties {
                    try Self.check(mpv_observe_property(handle, 0, key, format), key)
                }
                if self.gpuLayer == nil { try self.render.sync {
                    try MPV_RENDER_API_TYPE_SW.withCString { api in
                        var params = [mpv_render_param(type: MPV_RENDER_PARAM_API_TYPE, data: .init(mutating: api)), mpv_render_param()]
                        try Self.check(mpv_render_context_create(&self.context, handle, &params), "software render context")
                    }
                    mpv_render_context_set_update_callback(self.context, { ptr in
                        if let ptr { Unmanaged<MpvEngine>.fromOpaque(ptr).takeUnretainedValue().frames.add(data: 1) }
                    }, userdata)
                } }
                try self.loadFile(handle, url: url)
            } catch {
                self.failed(error.localizedDescription)
            }
        }
    }

    /// A credentialed load does not follow playlist references, except an HLS playlist: its segments are the stream
    /// itself (the server writes same-origin segment URLs; redirects stay off). Without this mpv refuses to open
    /// master.m3u8 at all ("unrecognized file format") and the quality switch closes the player.
    private static func followsReferences(_ url: URL) -> Bool { url.pathExtension.lowercased() == "m3u8" }

    /// FFmpeg custom headers persist across redirects. For a credentialed
    /// load, limit them to this direct resource (including Range requests).
    private static func headerLines(url: URL, headers: [String: String], cookies: [HTTPCookie]) throws -> [String] {
        var fields = headers
        let path = url.path.isEmpty ? "/" : url.path
        let scoped = cookies.filter { c in
            // The WK selection already matched domain and scheme. Match
            // the path boundary as the Cookie header now has no metadata.
            (c.expiresDate.map { $0 > Date() } ?? true) &&
                (path == c.path || path.hasPrefix(c.path.hasSuffix("/") ? c.path : c.path + "/"))
        }
        if let cookie = HTTPCookie.requestHeaderFields(with: scoped)["Cookie"], !cookie.isEmpty {
            let key = fields.keys.first { $0.caseInsensitiveCompare("Cookie") == .orderedSame } ?? "Cookie"
            fields[key] = [fields[key], cookie].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "; ")
        }
        let token = CharacterSet(charactersIn: "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
        var lines = [String]()
        for (name, value) in fields {
            guard !name.isEmpty, name.unicodeScalars.allSatisfy(token.contains),
                  !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) && $0.value != 9 })
            else { throw Failure("invalid HTTP header") }
            lines.append("\(name): \(value)")
        }
        return lines
    }

    /// NP3 (`player.replace`): load the next item into this same core. The render context, the audio output and
    /// therefore the sample-buffer layer and its picture-in-picture controller stay as they are; volume and mute
    /// are core properties and carry over. Per-file settings (headers, start position, pause, TLS trust list,
    /// subtitle choice) are reset for the new file before `loadfile … replace`.
    func load(url: URL, headers: [String: String], cookies: [HTTPCookie], startAt: Double?,
              autoplay: Bool, subtitle: SubtitleChoice?) {
        if openingCore {
            return open(url: url, headers: headers, cookies: cookies, startAt: startAt, autoplay: autoplay,
                        volume: state.volume, muted: state.muted, subtitle: subtitle)
        }
        control.async {
            self.waitingForLoad = true
            self.pendingSubtitle = subtitle
            self.fontRequest = (headers, cookies, url.host)
            self.observed.loaded = false
        }
        replacement += 1
        let sequence = replacement
        let go: (String?) -> Void = { [weak self] caFile in
            guard let self, !self.closed, self.replacement == sequence else { return }
            self.control.async {
                guard let h = self.handle else { return }
                let now = ProcessInfo.processInfo.systemUptime
                self.waitingForLoad = false
                self.finishSeeks()
                self.observed.loaded = false
                self.observed.ended = false
                self.observed.error = nil
                self.observed.seeking = false
                self.observed.buffering = false
                self.observed.duration = 0
                self.observed.mediaTime = max(0, startAt ?? 0)
                self.observed.anchor = now
                self.observed.paused = !autoplay
                do {
                    let lines = try Self.headerLines(url: url, headers: headers, cookies: cookies)
                    try Self.setHeaders(lines, handle: h, runtime: true)
                    try Self.check(mpv_set_property_string(h, "stream-lavf-o", lines.isEmpty ? "" : "max_redirects=0"), "stream-lavf-o")
                    try Self.check(mpv_set_property_string(h, "access-references", lines.isEmpty || Self.followsReferences(url) ? "yes" : "no"), "access-references")
                    if let caFile { try Self.check(mpv_set_property_string(h, "tls-ca-file", caFile), "tls-ca-file") }
                    try Self.check(mpv_set_property_string(h, "hr-seek-demuxer-offset", Self.followsReferences(url) ? "5" : "0"), "hr-seek-demuxer-offset")
                    try Self.check(mpv_set_property_string(h, "start", startAt.map { $0 > 0 ? String($0) : "none" } ?? "none"), "start")
                    try Self.check(mpv_set_property_string(h, "pause", autoplay ? "no" : "yes"), "pause")
                    try self.loadFile(h, url: url)
                } catch {
                    self.failed(error.localizedDescription)
                    return
                }
                self.publish()
            }
        }
        guard url.scheme == "https", let host = url.host else { return go(nil) }
        TrustAnchors.file(host: host, port: url.port ?? 443, done: go)
    }

    /// Unregister callbacks, free the VO context, then destroy the core (and its
    /// audio output). Keep self alive through teardown without blocking the UI.
    func stop(completion: @escaping () -> Void) {
        closed = true
        control.async {
            if let handle = self.handle {
                mpv_set_wakeup_callback(handle, nil, nil)
                self.render.sync {
                    if let ctx = self.context {
                        mpv_render_context_set_update_callback(ctx, nil, nil)
                        mpv_render_context_free(ctx)
                        self.context = nil
                    }
                    self.pool = nil
                }
                mpv_terminate_destroy(handle)
                self.handle = nil
            }
            #if DEBUG
            try? self.debugLogFile?.close()
            self.debugLogFile = nil
            #endif
            self.frames.cancel()
            self.events.cancel()
            self.finishSeeks()
            DispatchQueue.main.async(execute: completion)
        }
    }

    /// T-475: the app is in the background (or the picture is otherwise not on any screen): stop decoding and drawing
    /// video, keep the sound. mpv `vid=no` drops the video track from the playback chain; `vid=auto` brings it back and
    /// mpv re-seeks to the current position. Without this the software draw path kept running (28 % of a core for
    /// 1080p60, 72 % for 4K HEVC) while another app was in front.
    func setPictureSuspended(_ value: Bool) {
        pictureLock.lock()
        let changed = pictureOff != value
        pictureOff = value
        pictureLock.unlock()
        guard changed else { return }
        set("vid", value ? "no" : "auto")
        if !value { render.asyncAfter(deadline: .now() + 0.4) { self.draw(redraw: true) } }
    }
    private var isPictureOff: Bool { pictureLock.lock(); defer { pictureLock.unlock() }; return pictureOff }

    /// GPU path: mpv panscan 1 = crop to fill (mini window), 0 = whole picture.
    func setFill(_ value: Bool) { set("panscan", value ? "1" : "0") }
    func setPaused(_ value: Bool) { set("pause", value ? "yes" : "no") }
    func setRate(_ value: Double) { set("speed", String(value)) }
    func setVolume(_ value: Float) { set("volume", String(Double(value) * 100)) }
    func setMuted(_ value: Bool) { set("mute", value ? "yes" : "no") }
    /// T-332: sound mode switched while playing — mpv reopens its audio output with the matching session options.
    func setAudioExclusive(_ value: Bool) { set("audio-exclusive", value ? "yes" : "no") }

    private func set(_ key: String, _ value: String) {
        control.async {
            guard let h = self.handle else { return }
            let rc = mpv_set_property_string(h, key, value)
            if rc < 0 { self.failed("\(key): \(String(cString: mpv_error_string(rc)))") }
        }
    }

    func seek(to time: Double, precise: Bool, completion: (() -> Void)? = nil) {
        control.async {
            guard let h = self.handle, self.observed.loaded, self.observed.error == nil else {
                if let completion { DispatchQueue.main.async(execute: completion) }
                return
            }
            let rc = Self.command(h, ["seek", String(time), precise ? "absolute+exact" : "absolute+keyframes"])
            guard rc >= 0 else {
                if let completion { DispatchQueue.main.async(execute: completion) }
                return
            }
            if let completion { self.seekReplies.append(completion) }
            self.observed.ended = false
            self.reanchor()
            self.observed.seeking = true
            self.publish()
        }
    }

    private func finishSeeks() {
        for reply in seekReplies { DispatchQueue.main.async(execute: reply) }
        seekReplies.removeAll()
    }

    func tracks(_ done: @escaping ([Track]) -> Void) {
        control.async {
            let tracks = self.readTracks()
            DispatchQueue.main.async { done(tracks) }
        }
    }

    func select(subtitle: Bool, index: Int, done: @escaping (Bool) -> Void) {
        control.async {
            let off = subtitle && index == -1
            let kind = subtitle ? "sub" : "audio"
            guard let handle = self.handle, self.observed.loaded,
                  off || self.readTracks().contains(where: { $0.kind == kind && $0.id == index }) else {
                DispatchQueue.main.async { done(false) }
                return
            }
            let ok = mpv_set_property_string(handle, subtitle ? "sid" : "aid", off ? "no" : String(index)) >= 0
            DispatchQueue.main.async { done(ok) }
        }
    }

    /// Select the subtitle the page asked for (see SubtitleChoice). Before the file is loaded the
    /// choice is remembered and applied on load. Embedded tracks are matched by `ff-index`; anything
    /// else is added from the server URL (same HTTP headers as the video).
    func select(choice: SubtitleChoice, done: @escaping (Bool) -> Void = { _ in }) {
        control.async {
            guard self.handle != nil, self.observed.loaded else {
                self.pendingSubtitle = choice
                DispatchQueue.main.async { done(true) }
                return
            }
            let ok = self.apply(choice)
            DispatchQueue.main.async { done(ok) }
        }
    }

    @discardableResult
    private func apply(_ choice: SubtitleChoice) -> Bool {
        guard let h = handle else { return false }
        switch choice {
        case .off:
            return mpv_set_property_string(h, "sid", "no") >= 0
        case let .stream(index, url, fonts):
            if let t = readTracks().first(where: { $0.kind == "sub" && !$0.external && $0.ffIndex == index }) {
                return mpv_set_property_string(h, "sid", String(t.id)) >= 0
            }
            guard let url else { return false }
            // A track that is not inside the file (HLS / chosen quality or audio): hand libass the server's fonts first.
            let key = fonts.map(\.absoluteString).joined(separator: "\n")
            if !fonts.isEmpty, fontsKey != key {
                let request = fontRequest
                SubtitleFonts.directory(for: fonts, headers: request.headers, cookies: request.cookies, videoHost: request.host) { [weak self] dir in
                    self?.control.async {
                        guard let self, let h = self.handle else { return }
                        if let dir, mpv_set_property_string(h, "sub-fonts-dir", dir.path) >= 0 { self.fontsKey = key }
                        _ = Self.command(h, ["sub-add", url.absoluteString, "select"])
                    }
                }
                return true
            }
            return Self.command(h, ["sub-add", url.absoluteString, "select"]) >= 0
        }
    }

    /// One line for the "no picture" diagnostic: what mpv decoded, how, and what the render path did.
    func diagnostics(_ done: @escaping ([String: Any]) -> Void) {
        control.async {
            var o: [String: Any] = [:]
            if let h = self.handle {
                for key in ["video-codec", "video-params/pixelformat", "video-params/hw-pixelformat", "hwdec-current", "current-vo",
                            "video-params/w", "video-params/h", "vo-configured", "frame-drop-count", "decoder-frame-drop-count",
                            "vo-delayed-frame-count", "estimated-frame-number"] {
                    if let c = mpv_get_property_string(h, key) { o[key] = String(cString: c); mpv_free(c) }
                }
            }
            self.render.async {
                o["rendered"] = self.rendered
                o["skippedNoBuffer"] = self.skippedNoBuffer
                o["renderMsMean"] = self.rendered > 0 ? (self.renderSum / Double(self.rendered) * 10000).rounded() / 10 : 0
                o["renderMsMax"] = (self.renderMax * 10000).rounded() / 10
                o["surface"] = "\(Int(self.targetSize.width))x\(Int(self.targetSize.height))"
                o["alpha"] = self.lastAlpha
                DispatchQueue.main.async { done(o) }
            }
        }
    }

    private func readTracks() -> [Track] {
        var root = mpv_node()
        guard let h = handle, mpv_get_property(h, "track-list", MPV_FORMAT_NODE, &root) >= 0 else { return [] }
        defer { mpv_free_node_contents(&root) }
        guard root.format == MPV_FORMAT_NODE_ARRAY, let list = root.u.list?.pointee else { return [] }
        var tracks = [Track]()
        for i in 0..<Int(list.num) {
            let entry = list.values[i]
            guard entry.format == MPV_FORMAT_NODE_MAP, let map = entry.u.list?.pointee else { continue }
            var id: Int?, kind = "", lang = "", title = "", selected = false, ff: Int?, external = false
            for j in 0..<Int(map.num) {
                guard let key = map.keys[j] else { continue }
                let v = map.values[j]
                switch (String(cString: key), v.format) {
                case ("id", MPV_FORMAT_INT64): id = Int(exactly: v.u.int64)
                case ("type", MPV_FORMAT_STRING): kind = String(cString: v.u.string)
                case ("title", MPV_FORMAT_STRING): title = String(cString: v.u.string)
                case ("lang", MPV_FORMAT_STRING): lang = String(cString: v.u.string)
                case ("selected", MPV_FORMAT_FLAG): selected = v.u.flag != 0
                case ("ff-index", MPV_FORMAT_INT64): ff = Int(exactly: v.u.int64)
                case ("external", MPV_FORMAT_FLAG): external = v.u.flag != 0
                default: break
                }
            }
            if let id, kind == "audio" || kind == "sub" {
                tracks.append(Track(id: id, kind: kind, title: title, lang: lang, selected: selected, ffIndex: ff, external: external))
            }
        }
        return tracks
    }

    private func drainEvents() {
        guard let h = handle else { return }
        while let event = mpv_wait_event(h, 0), event.pointee.event_id != MPV_EVENT_NONE {
            #if DEBUG
            // libmpv and FFmpeg can split HTTP dumps over multiple messages. Only
            // serialize library-defined event names and numeric errors, never their raw text.
            let id = event.pointee.event_id
            if id != MPV_EVENT_PROPERTY_CHANGE, let name = mpv_event_name(id) {
                var line = String(cString: name)
                if id == MPV_EVENT_END_FILE, let data = event.pointee.data {
                    line += " error=\(data.assumingMemoryBound(to: mpv_event_end_file.self).pointee.error)"
                }
                try? debugLogFile?.write(contentsOf: Data((line + "\n").utf8))
            }
            #endif
            switch event.pointee.event_id {
            case MPV_EVENT_PROPERTY_CHANGE:
                if let p = event.pointee.data?.assumingMemoryBound(to: mpv_event_property.self) { propertyChanged(p.pointee) }
            case MPV_EVENT_START_FILE:
                startedEntry = event.pointee.data?.assumingMemoryBound(to: mpv_event_start_file.self).pointee.playlist_entry_id
            case MPV_EVENT_FILE_LOADED:
                guard !waitingForLoad, expectedEntry == nil || expectedEntry == startedEntry else { break }
                observed.loaded = true
                updateSize(h)
                if let choice = pendingSubtitle {
                    pendingSubtitle = nil
                    apply(choice)
                }
            case MPV_EVENT_VIDEO_RECONFIG:
                updateSize(h)
            case MPV_EVENT_SEEK:
                reanchor()
                observed.seeking = true
            case MPV_EVENT_PLAYBACK_RESTART:
                reanchor()
                observed.seeking = false
                finishSeeks()
            case MPV_EVENT_END_FILE:
                guard let end = event.pointee.data?.assumingMemoryBound(to: mpv_event_end_file.self).pointee else { break }
                if waitingForLoad { break }
                if let expectedEntry, expectedEntry != end.playlist_entry_id { break }
                if end.reason == MPV_END_FILE_REASON_ERROR {
                    observed.error = String(cString: mpv_error_string(end.error))
                } else if end.reason == MPV_END_FILE_REASON_EOF { observed.ended = true }
                finishSeeks()
            default: break
            }
        }
        publish()
    }

    private func reanchor() {
        let now = ProcessInfo.processInfo.systemUptime
        observed.mediaTime = observed.position(at: now)
        observed.anchor = now
    }

    private func propertyChanged(_ p: mpv_event_property) {
        guard let data = p.data else { return }
        reanchor()
        let key = String(cString: p.name)
        switch p.format {
        case MPV_FORMAT_DOUBLE:
            let n = data.load(as: Double.self)
            guard n.isFinite else { return }
            switch key {
            case "time-pos": observed.mediaTime = n
            case "duration": observed.duration = max(0, n)
            case "speed": observed.speed = n
            case "volume": observed.volume = Float(n / 100)
            default: break
            }
        case MPV_FORMAT_FLAG:
            let value = data.load(as: Int32.self) != 0
            switch key {
            case "pause": observed.paused = value
            case "paused-for-cache": observed.buffering = value
            case "seeking": observed.seeking = value
            case "eof-reached": observed.ended = value
            default: break
            }
        case MPV_FORMAT_INT64:
            let n = Int(truncatingIfNeeded: data.load(as: Int64.self))
            switch key {
            case "frame-drop-count": observed.voDrops = n
            case "decoder-frame-drop-count": observed.decoderDrops = n
            case "vo-delayed-frame-count": observed.delayedFrames = n
            default: break
            }
        case MPV_FORMAT_STRING:
            if key == "hwdec-current", let str = data.load(as: UnsafePointer<CChar>?.self) {
                observed.hwdec = String(cString: str)
            }
        default: break
        }
    }

    private func failed(_ reason: String) {
        guard observed.error == nil else { return }
        observed.error = reason
        if let handle { _ = Self.command(handle, ["stop"]) }
        finishSeeks()
        publish()
    }

    private func publish() {
        let next = observed
        DispatchQueue.main.async {
            guard !self.closed else { return }
            let previous = self.state
            self.state = next
            self.onState?(previous, next)
        }
    }

    private func updateSize(_ handle: OpaquePointer) {
        var width: Int64 = 0, height: Int64 = 0
        guard mpv_get_property(handle, "dwidth", MPV_FORMAT_INT64, &width) >= 0,
              mpv_get_property(handle, "dheight", MPV_FORMAT_INT64, &height) >= 0,
              width > 0, height > 0 else { return }
        if gpuLayer != nil {
            let size = CGSize(width: Double(width), height: Double(height))
            DispatchQueue.main.async { if !self.closed { self.onPictureSize?(size) } }
            return
        }
        // Display dimensions include pixel aspect and rotation. Bound CPU work
        // and pool memory to a 1080p landscape or portrait surface.
        let w = Double(width), h = Double(height)
        let k = min(1, 1920 / max(w, h), 1080 / min(w, h))
        let size = CGSize(width: max(1, (w * k).rounded()), height: max(1, (h * k).rounded()))
        render.async {
            guard self.targetSize != size else { return }
            self.targetSize = size
            self.pool = nil
            self.draw(redraw: true)
        }
    }

    private func draw(redraw: Bool = false) {
        guard let ctx = context, let h = handle else { return }
        let flags = mpv_render_context_update(ctx)
        guard redraw || flags & UInt64(MPV_RENDER_UPDATE_FRAME.rawValue) != 0 else { return }
        if isPictureOff { return }   // T-475: background, no picture wanted
        guard let buffer = nextBuffer() else {
            skippedNoBuffer += 1
            var skip: Int32 = 1
            withUnsafeMutablePointer(to: &skip) {
                var params = [mpv_render_param(type: MPV_RENDER_PARAM_SKIP_RENDERING, data: .init($0)), mpv_render_param()]
                _ = mpv_render_context_render(ctx, &params)
            }
            return
        }
        var info = mpv_render_frame_info()
        _ = withUnsafeMutablePointer(to: &info) {
            mpv_render_context_get_info(ctx, mpv_render_param(type: MPV_RENDER_PARAM_NEXT_FRAME_INFO, data: .init($0)))
        }
        let now = ProcessInfo.processInfo.systemUptime
        let target = info.target_time > 0 ? now + Self.secondsUntil(info.target_time, handle: h) : nil
        guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else {
            control.async { self.failed("Unable to lock mpv pixel buffer") }
            return
        }
        let t0 = ProcessInfo.processInfo.systemUptime
        let rc = renderPixels(buffer, context: ctx)
        let dt = ProcessInfo.processInfo.systemUptime - t0
        if rc >= 0, let base = CVPixelBufferGetBaseAddress(buffer) {
            // padding byte of the centre pixel: the layer treats BGRA byte 3 as alpha (0 would be transparent)
            let row = CVPixelBufferGetBytesPerRow(buffer)
            let x = CVPixelBufferGetWidth(buffer) / 2, y = CVPixelBufferGetHeight(buffer) / 2
            lastAlpha = Int(base.load(fromByteOffset: y * row + x * 4 + 3, as: UInt8.self))
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        rendered += 1
        renderSum += dt
        renderMax = max(renderMax, dt)
        guard rc >= 0 else {
            control.async { self.failed("mpv software render: \(String(cString: mpv_error_string(rc)))") }
            return
        }
        DispatchQueue.main.async {
            guard !self.closed else { return }
            self.onFrame?(buffer, target)
        }
    }

    private func renderPixels(_ buffer: CVPixelBuffer, context: OpaquePointer) -> Int32 {
        var size = [Int32(CVPixelBufferGetWidth(buffer)), Int32(CVPixelBufferGetHeight(buffer))]
        var stride = CVPixelBufferGetBytesPerRow(buffer)
        var block: Int32 = 0 // the sample-buffer layer schedules at mpv's deadline
        return "bgr0".withCString { format in // "bgra" makes osd_draw_on_image fail ("Failed rendering OSD") in mpv 0.41
            size.withUnsafeMutableBufferPointer { dims in
                withUnsafeMutablePointer(to: &stride) { row in
                    withUnsafeMutablePointer(to: &block) { timing in
                        var params = [
                            mpv_render_param(type: MPV_RENDER_PARAM_SW_SIZE, data: .init(dims.baseAddress!)),
                            mpv_render_param(type: MPV_RENDER_PARAM_SW_FORMAT, data: .init(mutating: format)),
                            mpv_render_param(type: MPV_RENDER_PARAM_SW_STRIDE, data: .init(row)),
                            mpv_render_param(type: MPV_RENDER_PARAM_SW_POINTER, data: CVPixelBufferGetBaseAddress(buffer)),
                            mpv_render_param(type: MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, data: .init(timing)),
                            mpv_render_param()
                        ]
                        return mpv_render_context_render(context, &params)
                    }
                }
            }
        }
    }

    private func nextBuffer() -> CVPixelBuffer? {
        guard targetSize.width > 0 else { return nil }
        if pool == nil {
            let attrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: Int(targetSize.width),
                kCVPixelBufferHeightKey as String: Int(targetSize.height),
                kCVPixelBufferBytesPerRowAlignmentKey as String: 64,
                kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]
            ]
            let rc = CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &pool)
            guard rc == kCVReturnSuccess else {
                control.async { self.failed("Unable to create mpv pixel buffer pool (\(rc))") }
                return nil
            }
        }
        guard let pool else { return nil }
        let limit = [kCVPixelBufferPoolAllocationThresholdKey as String: 5] as CFDictionary
        var buffer: CVPixelBuffer?
        let rc = CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil, pool, limit, &buffer)
        if rc != kCVReturnSuccess && rc != kCVReturnWouldExceedAllocationThreshold {
            control.async { self.failed("Unable to allocate mpv pixel buffer (\(rc))") }
        }
        return buffer
    }

    // Set one typed string per header. Commas and backslashes in a header
    // value must never be parsed as mpv option-list separators.
    private static func setHeaders(_ lines: [String], handle: OpaquePointer, runtime: Bool = false) throws {
        let strings = lines.map { strdup($0) }
        defer { strings.forEach { free($0) } }
        var nodes = strings.map { str -> mpv_node in
            var node = mpv_node()
            node.format = MPV_FORMAT_STRING
            node.u.string = str
            return node
        }
        try nodes.withUnsafeMutableBufferPointer { buf in
            var list = mpv_node_list(num: Int32(buf.count), values: buf.baseAddress, keys: nil)
            try withUnsafeMutablePointer(to: &list) { listPtr in
                var array = mpv_node()
                array.format = MPV_FORMAT_NODE_ARRAY
                array.u.list = listPtr
                try check(runtime ? mpv_set_property(handle, "http-header-fields", MPV_FORMAT_NODE, &array)
                                  : mpv_set_option(handle, "http-header-fields", MPV_FORMAT_NODE, &array), "http-header-fields")
            }
        }
    }

    /// Stream IDs belong to one file. Start from mpv's defaults, then apply the
    /// new episode's explicit subtitle when its FILE_LOADED event arrives.
    private func loadFile(_ handle: OpaquePointer, url: URL) throws {
        try Self.check(Self.command(handle, ["loadfile", url.absoluteString, "replace", "-1", "aid=auto,sid=auto"]), "loadfile")
        var entry: Int64 = 0
        expectedEntry = mpv_get_property(handle, "playlist/0/id", MPV_FORMAT_INT64, &entry) >= 0 ? entry : nil
    }

    /// render.h documents target_time in mpv_get_time_us() units, but mpv 0.41's
    /// vo_libmpv.c copies vo_frame.pts, which is in mp_time_ns() units. Accept
    /// either, and fall back to "show now" if neither gives a sane deadline.
    private static func secondsUntil(_ target: Int64, handle: OpaquePointer) -> Double {
        let ns = Double(target &- mpv_get_time_ns(handle)) / 1_000_000_000
        if abs(ns) < 5 { return ns }
        let us = Double(target &- mpv_get_time_us(handle)) / 1_000_000
        if abs(us) < 5 { return us }
        return 0
    }

    private static func command(_ h: OpaquePointer, _ parts: [String]) -> Int32 {
        let storage = parts.map { strdup($0) }
        defer { storage.forEach { free($0) } }
        var argv: [UnsafePointer<CChar>?] = storage.map { UnsafePointer($0) }
        argv.append(nil)
        return mpv_command(h, &argv)
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    private static func check(_ rc: Int32, _ operation: String) throws {
        if rc < 0 { throw Failure("\(operation): \(String(cString: mpv_error_string(rc)))") }
    }
}

/// NP2: the CA certificates of a TLS chain that iOS itself verified, as a PEM file for mpv's `tls-ca-file`.
/// Only the TLS handshake happens (the challenge is cancelled right after evaluation, so no HTTP request is sent).
/// One file per host in tmp/, rewritten on every successful check; the last good file is reused if a check fails.
/// Callbacks arrive on the main queue; nil = no verified chain (mpv will then refuse the https URL as before).
final class TrustAnchors: NSObject, URLSessionDelegate {
    private static var cache: [String: String] = [:]          // main
    private var done: ((String?) -> Void)?
    private let host: String
    private var session: URLSession?

    private init(host: String, done: @escaping (String?) -> Void) {
        self.host = host
        self.done = done
    }

    static func file(host: String, port: Int, done: @escaping (String?) -> Void) {
        let key = "\(host):\(port)"
        let probe = TrustAnchors(host: host) { path in
            if let path { cache[key] = path }
            done(path ?? cache[key])
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 6
        config.timeoutIntervalForResource = 6
        let session = URLSession(configuration: config, delegate: probe, delegateQueue: nil)
        probe.session = session
        var c = URLComponents()
        c.scheme = "https"
        c.host = host
        c.port = port == 443 ? nil : port
        c.path = "/"
        guard let url = c.url else { return probe.finish(nil) }
        var req = URLRequest(url: url)
        req.httpMethod = "HEAD"
        session.dataTask(with: req) { _, _, _ in probe.finish(nil) }.resume()
    }

    private func finish(_ path: String?) {
        session?.invalidateAndCancel()
        session = nil
        DispatchQueue.main.async {
            guard let d = self.done else { return }
            self.done = nil
            d(path)
        }
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            return completionHandler(.performDefaultHandling, nil)
        }
        var path: String?
        if SecTrustEvaluateWithError(trust, nil), let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], chain.count > 1 {
            // everything above the leaf: intermediates and the anchor
            let pem = chain.dropFirst().map { cert -> String in
                let b64 = (SecCertificateCopyData(cert) as Data).base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed])
                return "-----BEGIN CERTIFICATE-----\n\(b64)\n-----END CERTIFICATE-----\n"
            }.joined()
            let safe = host.filter { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }
            let file = NSTemporaryDirectory() + "mpv-ca-\(safe).pem"
            if (try? Data(pem.utf8).write(to: URL(fileURLWithPath: file), options: .atomic)) != nil { path = file }
        }
        completionHandler(.cancelAuthenticationChallenge, nil)
        finish(path)
    }
}

/// Downloads the server's subtitle fonts for one media into a cache folder that libass reads (`sub-fonts-dir`).
/// Same headers and cookies as the video request, only for the video's own host. A font that fails is skipped.
enum SubtitleFonts {
    static func directory(for urls: [URL], headers: [String: String], cookies: [HTTPCookie], videoHost: String?,
                          done: @escaping (URL?) -> Void) {
        var hash = SHA256()
        for u in urls { hash.update(data: Data(u.absoluteString.utf8)) }
        let name = hash.finalize().prefix(8).map { String(format: "%02x", $0) }.joined()
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("nweb-subfonts/\(name)")
        if let have = try? FileManager.default.contentsOfDirectory(atPath: dir.path), have.count == urls.count { return done(dir) }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let group = DispatchGroup()
        for (i, u) in urls.prefix(64).enumerated() {
            var r = URLRequest(url: u)
            if u.host == videoHost {
                for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
                for (k, v) in HTTPCookie.requestHeaderFields(with: cookies.filter { u.path.hasPrefix($0.path) }) { r.setValue(v, forHTTPHeaderField: k) }
            }
            group.enter()
            URLSession.shared.downloadTask(with: r) { tmp, resp, _ in
                defer { group.leave() }
                guard let tmp, (resp as? HTTPURLResponse)?.statusCode == 200,
                      ((try? tmp.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) < 60_000_000 else { return }
                try? FileManager.default.moveItem(at: tmp, to: dir.appendingPathComponent("f\(i).ttf"))
            }.resume()
        }
        group.notify(queue: .global()) {
            let count = (try? FileManager.default.contentsOfDirectory(atPath: dir.path).count) ?? 0
            done(count > 0 ? dir : nil)
        }
    }
}
