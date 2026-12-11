import AVFoundation
import AVKit
import UIKit
import WebKit
import VideoToolbox

/// 页面内播放器（T-037 第一步的原型；L3，2026-11-19）。
///
/// 一个播放器、三种形态：页面内（网页留出的矩形里）→ 迷你窗（离开播放页）→ 系统画中画（离开 App，或点画中画按钮）。
/// 原生画面层盖在 WKWebView 上面；按钮是原生的，直接画在画面上（PlayerSurfaceView）。
/// 不再弹出系统的全屏播放器（AVPlayerViewController）；「全屏」是用户自己点的，铺满的是 App 自己的窗口。
///
/// 默认关：`ShellConfig.inlinePlayer`（`-NWEBInlinePlayer 1`，或调试菜单里的开关）。关着时本文件不起任何作用。
///
/// 依据的苹果文档（2026-11-19 逐页读过；下面是转述，不是原文）：
///  1. 自定义播放器的画中画：用 `AVPictureInPictureController(playerLayer:)`，先问 `isPictureInPictureSupported()`；按钮用系统给的图，
///     按 `isPictureInPicturePossible` 决定按钮可不可点；只能由用户操作开始画中画，不能由代码自己开始（否则审核不过）；
///     画中画期间原来的图层不再出画面，主界面要收起按钮、显示「正在画中画」；从画中画回来时由代理方法恢复界面。
///     https://developer.apple.com/documentation/avkit/adopting-picture-in-picture-in-a-custom-player
///  2. 离开 App 时自动变画中画：`canStartPictureInPictureAutomaticallyFromInline = true`（只用于用户正在看的主内容）。
///     https://developer.apple.com/documentation/avkit/avpictureinpicturecontroller/canstartpictureinpictureautomaticallyfrominline
///  3. 画中画 / 切到别的 App 后继续出声的前提：音频会话类别 `.playback`，加上后台模式「Audio, AirPlay, and Picture in Picture」
///     （Info.plist 的 UIBackgroundModes 里已有 audio，这次没改）。
///     https://developer.apple.com/documentation/avfoundation/configuring-your-app-for-media-playback
///  4. 和别的 App 的声音混在一起：`.mixWithOthers`——设了就和后台 App 的声音混合；不设，激活我们的会话会打断别人。
///     （App 启动时 AudioSessionExperiment 已这样设，这次没改。文档没写「别的 App 开播时我们会不会被打断」，只有真机能确认。）
///     https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/mixwithothers
///  5. 我们自己的音量：`AVPlayer.volume`（0…1，相对系统音量，只影响这个播放器）；静音：`AVPlayer.isMuted`。
///     https://developer.apple.com/documentation/avfoundation/avplayer/volume
///  6. 不投屏：`allowsExternalPlayback = false`（默认是 true）。https://developer.apple.com/documentation/avfoundation/avplayer/allowsexternalplayback
///  7. 流量下的码率上限：`preferredPeakBitRateForExpensiveNetworks`，0 = 不限。
///     https://developer.apple.com/documentation/avfoundation/avplayeritem/preferredpeakbitrateforexpensivenetworks
///
/// 桥消息（网页 → 原生）：
///   player.open   {id, url, title?, startAt?, headers?, rect?:{x,y,w,h}, mode?:"inline"|"mini"|"full", radius?, autoplay?, muted?}
///                 可选引擎提示见 MPV-INTEGRATION.md。→ {id, url, mode, engine, pipSupported}
///   player.rect   {x,y,w,h, radius?, hidden?}   网页视口坐标（CSS px）；滚动、改尺寸时发。{gone:true} = 页面上已经没有这个位置了
///   player.mode   {mode}                         网页要求换形态
///   player.cmd    {op:"play"|"pause"|"toggle"|"seek"|"seekBy"|"volume"|"mute"|"rate"|"pip", value?}
///   player.subtitle.set {index: 轨道序号、-1 或 "off"}
///   player.close  {}
///   player.replace {id, url, title?, startAt?, headers?, subtitle?, autoplay?, …同 player.open}   NP3：在同一个播放面上换成另一集。
///                 形态（页面内 / 迷你窗 / 全屏）、画中画、后台播放、音量、静音都不变；mpv 播放面一直用 mpv（它也能放 AVPlayer 能放的），
///                 只有 AVPlayer 播放面遇到必须用 mpv 的文件时才不得不重建（回执 surface:"rebuilt"）。→ {id, url, mode, engine, surface:"kept"|"rebuilt"}
///                 旧的一集先报 video.state replaced（已报过 ended 的不再报）。
///   player.subtitles {id, tracks:[{index,title}], selected:序号或 -1}  字幕按钮：页面告诉外壳这一集有哪些字幕（页面内播放器的「字幕」按钮被原生画面盖住了，所以原生控制条自己放一个）。
///                 点选后发 player.intent {id, action:"subtitle", value:序号或 -1, by:"user"}，由网页换字幕（再发 video.subtitle），选中项以网页下一次 player.subtitles 为准。
///   player.episodes {id, canSelect, canPlayNext}  NP3：这一集有没有选集 / 下一集；全屏控制条据此显示「选集」「下一集」，
///                 点了发 player.intent {id, action:"episodes"|"next", by:"user"}，换哪一集由网页决定（再发 player.replace）。
///   player.status {}                             → 当前状态快照
///   player.tracks {}                             → {engine, audio:[{index,title,lang,selected}], subtitles:[…], subtitle:选中的序号或 -1}
///                 选轨：player.cmd {op:"subtitle", value:序号或 -1} / {op:"audio", value:序号}。换引擎后这两个消息的形状不变。
///   player.clock  {hz?}                          → 现在的播放时钟（见下）。带 hz（1…60）= 订阅：外壳按这个频率推 player.clock 事件，0 = 退订
/// 事件（原生 → 网页，经 `nwebnative`）：
///   video.state   和原来一样 {id, url, state, position, duration, pip}，另加 {inline:true, mode, volume, muted}
///   player.mode   {id, mode, from, by:"user"|"web"|"system"}   形态变了；by=user 时网页应跟着切页面（缩小 → 离开播放页，放大 → 回播放页）
///   player.clock  {id, t, host, rate, paused, waiting, seeking, duration, mode, pip, frame:{x,y,w,h}, video:{x,y,w,h}}
///                 播放时钟，给「画在画面上、跟着播放走」的字幕层用。t = 媒体时间（秒），host = 取 t 的那一刻的墙上时间（毫秒，和网页的 Date.now() 同一个钟），
///                 rate = 实际速度（缓冲、暂停时是 0）。网页外推「此刻的媒体时间」= t + rate × (Date.now() − host) / 1000，不受消息在桥上走多久的影响。
///                 除了按订阅的频率推，播放 / 暂停 / 开始拖动 / 拖动落定 / 换形态 / 迷你窗被拖动时立刻各推一次。
///                 frame = 播放器在网页视口里的位置，video = 画面本身（不含黑边）的位置。
///   player.intent {id, action:"expand"}   用户点了迷你窗的「放大」而外壳手里没有页面位置：请网页回到播放页（报位置＋player.mode inline）
/// 旧消息 `video.play` 在开关打开时也走这里（网页没给矩形 → 直接用全屏形态），所以网页没更新也能试。
final class InlinePlayer: NSObject, AVPictureInPictureControllerDelegate {
    enum Mode: String { case inline, mini, full }
    enum OpenError: String, Error { case bad_url, not_allowed, disabled, not_active }

    /// Metadata describes the delivered stream, including extensionless server URLs.
    /// A page with device/profile-specific knowledge may pass avPlayerCompatible=false.
    static func engine(for url: URL, payload: [String: Any]) -> String {
        #if DEBUG
        if let forced = ShellConfig.launchArgument("NWEBPlayerEngine"), ["mpv", "avplayer"].contains(forced) { return forced }
        #endif
        if let forced = payload["engine"] as? String, ["mpv", "avplayer"].contains(forced) { return forced }
        func hint(_ key: String) -> String {
            (payload[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        // NP1: the page's subtitle choice (b111 shape {index,styled,assUrl,…}); styled ASS needs mpv to draw it into the picture
        let styledChoice = Self.subtitleNeedsMpv(payload["subtitle"])
        if payload["avPlayerCompatible"] as? Bool == false || payload["styledSubtitles"] as? Bool == true || styledChoice ||
            ["ass", "ssa", "s_text/ass", "s_text/ssa"].contains(hint("subtitleCodec")) { return "mpv" }

        // Codec strings may include an RFC 6381 profile suffix (e.g. avc1.640028).
        let video = hint("videoCodec").components(separatedBy: ".")[0]
        let audio = hint("audioCodec").components(separatedBy: ".")[0]
        if !video.isEmpty && !["h264", "avc", "avc1", "avc3", "hevc", "h265", "hvc1", "hev1", "dvh1", "dvhe",
                               "av1", "av01", "mpeg4", "mp4v"].contains(video) { return "mpv" }
        if !audio.isEmpty && !["aac", "mp4a", "ac3", "ac-3", "eac3", "ec-3", "mp3", "alac", "flac",
                               "pcm", "opus"].contains(audio) { return "mpv" }
        if ["av1", "av01"].contains(video), !VTIsHardwareDecodeSupported(kCMVideoCodecType_AV1) { return "mpv" }
        let profiles = [hint("videoCodec"), hint("audioCodec")].filter { $0.contains(".") }
        if !profiles.isEmpty {
            let mime = "video/mp4; codecs=\"\(profiles.joined(separator: ","))\""
            if !AVURLAsset.isPlayableExtendedMIMEType(mime) { return "mpv" }
        }
        let container = hint("container")
        let avContainers = ["m3u8", "mp4", "m4v", "mov", "mp3", "m4a", "hls", "video/mp4",
                            "video/quicktime", "application/vnd.apple.mpegurl", "application/x-mpegurl", ""]
        return avContainers.contains(container.isEmpty ? url.pathExtension.lowercased() : container) ? "avplayer" : "mpv"
    }

    /// C-032 四个问题里和第一步代码有关的默认值（Owner 还没回，按卡上的推荐；要翻转时改这里）
    enum Defaults {
        /// 问题 4「用手机流量时不设画质上限」＝是 → 0（不限）。否 → 约 1080p 的码率，例如 8_000_000。
        static let cellularPeakBitRate: Double = 0
        /// 原「十条原则之一：永远混音」已由 T-332 改为可选：默认同时播放（混音），可切独占（AudioSessionExperiment.mode）
        /// 十条原则之一：不做 AirPlay
        static let allowsExternalPlayback = false
    }

    static var capability: Any { ShellConfig.inlinePlayer ? ["inline": true, "v": 1, "engines": ["avplayer", "mpv"], "replace": true, "episodeControls": true, "subtitleControls": true] as [String: Any] : false }

    var onState: (([String: Any]) -> Void)?
    var onEvent: ((String, [String: Any]) -> Void)?

    private weak var host: WebViewController?
    private var surface: PlayerSurfaceView?
    private var player: AVPlayer?
    private var mpv: MpvEngine?
    // AudioUnit deactivates the shared audio session during teardown.
    private var closingMpv: DispatchGroup?
    private var pip: AVPictureInPictureController?
    private var observers: [NSKeyValueObservation] = []
    private var timeObserver: Any?
    private var uiObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var itemObservers: [NSKeyValueObservation] = []   // NP3: per AVPlayerItem (renewed by player.replace)
    private var replaceSeq = 0
    /// NP3: what the page said about the item now playing (player.episodes {id, canSelect, canPlayNext})
    private var episodeInfo: (id: String, next: Bool, select: Bool)?
    /// player.subtitles {id, tracks, selected}: the page's subtitle list for the item now playing
    private var subtitleInfo: (id: String, tracks: [(index: Int, title: String)], selected: Int)?
    private var nextWaitTask: UIBackgroundTaskIdentifier = .invalid
    private var generation = 0
    private var currentID: Any = NSNull()
    private var currentURL = ""
    private(set) var mode: Mode = .inline
    private var lastNonFull: Mode = .inline
    private var rect: CGRect?
    private var rectHidden = false
    private var radius: CGFloat = 0
    private var miniCorner = 3                      // 0 左上 1 右上 2 左下 3 右下
    private var miniDragging = false
    private var legacyOpen = false                  // 由旧的 video.play 打开（网页不认识页面内播放器）
    private var pendingExpand = 0
    private var clockHz: Double = 0                 // 网页订阅的时钟频率；0 = 没订阅
    private var clockTimer: Timer?
    private var seeksInFlight = 0
    /// 追赶式跳转（Apple QA1820）：同一时间只放一个跳转在飞，拖动中新的目标只记最新一个，上一个落定后再跳过去。
    private var chasePending: (time: Double, precise: Bool)?
    private var chaseBusy = false
    private var chaseGen = 0
    private var chaseIssued = 0, chaseRequested = 0     // 诊断：要求了几次、真正发出几次
    private var chaseLast: Double?                  // 最近一次要去的位置；连点前进/后退以它为基准，不被「还没跳到」的当前位置拖后
    private var lastMpvUI = 0.0
    private var lastMpvReport = 0.0
    // NP1 second round: "sound but no picture" watchdog (mpv only)
    private var noVideoAnchor: Double?
    private var noVideoChecked = false
    private var lastPictureCheck = 0.0
    private var lastEnqueued = -1
    private var diagLabel: UILabel?
    private var mpvPictureSize = CGSize.zero
    // NP2: what the page asked for, kept so an AVPlayer open whose video track cannot be decoded
    // (e.g. HEVC tagged 'hev1' in MP4: sound plays, picture stays black) can be reopened on mpv in place.
    private var openPayload: [String: Any]?
    private var avStart: Double?
    private var avFallbackTried = false
    private var videoAspect: CGFloat?
    private var pipActive = false
    private var ended = false
    private var failure: String?
    private var lastReported = ""
    private var log: AudioSessionExperiment { AudioSessionExperiment.shared }

    var isActive: Bool { player != nil || mpv != nil }
    /// 字幕渲染层的挂载点（见 PlayerSurfaceView.overlayHost）；没在播放时是 nil。
    var overlayHost: UIView? { surface?.overlayHost }

    deinit {
        mpv?.stop {}
        lifecycleObservers.forEach { NotificationCenter.default.removeObserver($0) }
    }

    // MARK: T-475 后台不出画面（mpv）
    // AVPlayer 的画面解码系统自己在后台停（量到 1.4 % 一核）；mpv 是自己逐帧画的，不管就一直画（28 %～72 %）。
    // 规则：App 进了后台，且没有画中画、画面也没移到外接显示器 → 关掉 mpv 的视频轨只留声音；回前台（或画中画起来）再开。
    private var lifecycleObservers: [NSObjectProtocol] = []
    private var appInBackground = false
    private(set) var pictureSuspended = false
    private var pausedForBackground = false

    private func observeLifecycle() {
        guard lifecycleObservers.isEmpty else { return }
        let nc = NotificationCenter.default
        appInBackground = UIApplication.shared.applicationState == .background
        lifecycleObservers = [
            nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.appInBackground = true
                // 自动画中画在进后台后才起来（will start 回调稍晚）；先等 1 秒再定，免得先停画面再恢复闪一下
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.updatePictureGate() }
            },
            nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                self?.appInBackground = false
                self?.updatePictureGate()
            },
        ]
    }

    // 播放面被藏起来（inline 网页报 hidden／还没报位置；面板盖着）超过 1 秒也关视频轨；滚动时一闪不算。
    private var hiddenSince: Double?

    private func updatePictureGate() {
        let external = surface?.pictureDetached == true
        let now = ProcessInfo.processInfo.systemUptime
        let hiddenNow = mpv != nil && surface?.isHidden == true && !pipActive && !external
        if hiddenNow {
            if hiddenSince == nil {
                hiddenSince = now
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.05) { [weak self] in self?.updatePictureGate() }
            }
        } else { hiddenSince = nil }
        let hiddenLong = hiddenNow && hiddenSince.map { now - $0 >= 1 } == true
        // T-475 返修1：改前 mpv 进后台就整个停住（真机读数 0、27 MB）；步 1 的 vid=no 让它在后台继续出声，真机后台还占 6.4 %／143 MB。
        // 照改前：没画中画／外接屏时进后台就暂停，回前台接着播（只恢复我们自己停的）。-NWEBMpvBgSound 1 = 后台继续出声（步 1 原样）。
        let backgroundIdle = mpv != nil && appInBackground && !pipActive && !external
        if backgroundIdle, !pausedForBackground, !paused, !ShellConfig.mpvBackgroundSound {
            pausedForBackground = true
            setPlaying(false)
            log.log("inline player paused in background (no pip / external display)")
        } else if !backgroundIdle, pausedForBackground {
            pausedForBackground = false
            if mpv != nil, paused { setPlaying(true); log.log("inline player resumed from background pause") }
        }
        let want = mpv != nil && ((appInBackground && !pipActive && !external) || hiddenLong)
        guard want != pictureSuspended else { return }
        pictureSuspended = want
        mpv?.setPictureSuspended(want)
        lastEnqueued = -1
        noVideoAnchor = nil
        log.log("inline player picture \(want ? "suspended (\(hiddenLong && !appInBackground ? "surface hidden" : "background"), sound only)" : "resumed")")
    }

    // MARK: 桥

    /// `player.*`。返回 true = 已处理。
    func handleBridge(type: String, payload: [String: Any], host: WebViewController, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        guard type.hasPrefix("player.") else { return false }
        guard ShellConfig.inlinePlayer else { fail(OpenError.disabled.rawValue); return true }
        switch type {
        case "player.open":
            do { reply(try open(payload: payload, baseURL: host.webView.url, host: host)) }
            catch let e as OpenError { fail(e.rawValue) } catch { fail("play_failed") }
        case "player.replace":
            do { reply(try replace(payload: payload, baseURL: host.webView.url, host: host)) }
            catch let e as OpenError { fail(e.rawValue) } catch { fail("play_failed") }
        case "player.episodes":
            let id = payload["id"].map { "\($0)" } ?? "\(currentID)"
            episodeInfo = (id, payload["canPlayNext"] as? Bool ?? false, payload["canSelect"] as? Bool ?? false)
            refreshUI()
            reply([:] as [String: Any])
        case "player.subtitles":
            applySubtitleList(payload, tracksKey: "tracks", selectedKey: "selected")
            refreshUI()
            reply([:] as [String: Any])
        case "player.rect":
            setRect(payload)
            reply([:] as [String: Any])
        case "player.mode":
            guard let m = (payload["mode"] as? String).flatMap(Mode.init(rawValue:)) else { fail("bad_mode"); return true }
            setMode(m, by: "web")
            reply(["mode": mode.rawValue])
        case "player.cmd":
            command(payload)
            reply(snapshot())
        case "player.close":
            stop(reason: "closed")
            reply([:] as [String: Any])
        case "player.status":
            reply(snapshot())
        case "player.tracks":
            tracks { reply($0) }
        case "player.subtitle.set":
            let value = payload["index"]
            let index = (value as? String) == "off" ? -1 : Self.number(value).flatMap(Int.init(exactly:))
            guard let index, index >= -1 else { fail("bad_track"); return true }
            select(.legible, index: index) { ok in
                if ok { reply(["index": index]) } else { fail("track_unavailable") }
            }
        case "player.clock":
            if let hz = Self.number(payload["hz"]) {
                clockHz = hz <= 0 ? 0 : min(60, max(1, hz))
                restartClock()
            }
            reply(clockPayload())
        case "player.debug":
            #if DEBUG && targetEnvironment(simulator)
            debug(payload)
            reply(snapshot())
            #else
            fail("unknown_type")
            #endif
        default:
            fail("unknown_type")
        }
        return true
    }

    static func urlAllowed(_ url: URL) -> Bool {
        if url.scheme == "https" { return true }
        // 只在模拟器的 Debug 构建里：本机测试后端（ShellConfig.devOrigin，其它情况下恒为 nil）
        if let d = ShellConfig.devOrigin, url.scheme == "http", url.host == d.host, url.port == d.port { return true }
        return false
    }

    /// `legacy`：旧的 `video.play`（网页不知道有页面内播放器、没给矩形）→ 直接全屏形态。
    func open(payload: [String: Any], baseURL: URL?, host: WebViewController, legacy: Bool = false) throws -> [String: Any] {
        guard let raw = payload["url"] as? String, !raw.isEmpty,
              let url0 = URL(string: raw, relativeTo: baseURL)?.absoluteURL else { throw OpenError.bad_url }
        guard Self.urlAllowed(url0) else { throw OpenError.not_allowed }
        var payload = payload
        if let r = QualitySwitch.resume(active: isActive, ended: ended, currentID: currentID, payloadID: payload["id"],
                                        position: position, paused: paused, autoplay: payload["autoplay"]) {
            payload["startAt"] = r.startAt
            payload["autoplay"] = r.autoplay
        }
        let engine = Self.engine(for: url0, payload: payload)
        let url = Self.mpvSource(engine: engine, url: url0, payload: payload, baseURL: baseURL)
        stop(reason: "replaced")
        let gen = generation
        self.host = host
        rect = Self.rect(payload["rect"] as? [String: Any])
        rectHidden = false
        radius = Self.number(payload["radius"]).map { CGFloat($0) } ?? 0
        let asked = (payload["mode"] as? String).flatMap(Mode.init(rawValue:))
        legacyOpen = legacy
        openPayload = payload
        avStart = nil
        avFallbackTried = payload["engine"] as? String == "mpv"
        mode = legacy ? .full : (asked ?? (rect != nil ? .inline : .full))
        lastNonFull = rect != nil ? .inline : .mini
        let begin: ([HTTPCookie]) -> Void = { [weak self, weak host] cookies in
            guard let self else { return }
            let start = { [weak self, weak host] in
                guard let self, let host, self.generation == gen else { return }
                self.start(url: url, payload: payload, host: host, cookies: cookies, engine: engine)
            }
            if let closing = self.closingMpv { closing.notify(queue: .main, execute: start) }
            else { start() }
        }
        // 登录态：和系统播放器那条路一样，只对通道域名从 WKWebView 的 Cookie 库里选出匹配的交给播放器；值不写日志
        if ShellConfig.allowedHosts.contains(url.host ?? "") {
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] all in
                let picked = NativePlayer.cookies(all, matching: url)
                self?.log.log("inline player cookies: \(picked.count) for \(url.host ?? "") names=\(picked.map { $0.name }.sorted())")
                begin(picked)
            }
        } else {
            begin([])
        }
        return ["id": payload["id"] ?? NSNull(), "url": url.absoluteString, "mode": mode.rawValue, "engine": engine,
                "pipSupported": AVPictureInPictureController.isPictureInPictureSupported()]
    }

    // MARK: NP3 换集（player.replace）

    /// Same surface, next item. See the bridge notes at the top for the contract.
    func replace(payload: [String: Any], baseURL: URL?, host: WebViewController) throws -> [String: Any] {
        guard isActive, surface != nil else { throw OpenError.not_active }
        guard let raw = payload["url"] as? String, !raw.isEmpty,
              let url0 = URL(string: raw, relativeTo: baseURL)?.absoluteURL else { throw OpenError.bad_url }
        guard Self.urlAllowed(url0) else { throw OpenError.not_allowed }
        // An mpv surface stays on mpv: it plays everything AVPlayer would, and switching engines would mean a new
        // display layer (and a new picture-in-picture controller). AVPlayer → AVPlayer swaps the item.
        let wanted = Self.engine(for: url0, payload: payload)
        let engine = mpv != nil ? "mpv" : wanted
        let url = Self.mpvSource(engine: engine, url: url0, payload: payload, baseURL: baseURL)
        var p = payload
        p["mode"] = mode.rawValue
        if let r = Self.rect(payload["rect"] as? [String: Any]) {
            rect = r
            if let x = Self.number(payload["radius"]) { radius = CGFloat(x) }
        }
        if let r = rect { p["rect"] = ["x": r.minX, "y": r.minY, "w": r.width, "h": r.height] } else { p.removeValue(forKey: "rect") }
        p["radius"] = radius
        if engine == "mpv" { p["engine"] = "mpv" }
        let old = currentID
        let wasEnded = ended
        endNextWait()
        if engine == "mpv" && mpv == nil {
            // AVPlayer surface, file that needs mpv: the only case that rebuilds the surface
            log.log("inline player replace REBUILD avplayer → mpv id=\(old) → \(payload["id"] ?? "?")")
            let keep = episodeInfo, keepSubs = subtitleInfo
            var r = try open(payload: p, baseURL: baseURL, host: host, legacy: legacyOpen)
            episodeInfo = keep
            if subtitleInfo == nil { subtitleInfo = keepSubs }
            r["surface"] = "rebuilt"
            return r
        }
        if !wasEnded { report("replaced", force: true) }
        replaceSeq += 1
        let seq = replaceSeq, gen = generation
        openPayload = p
        surface?.setPreview(nil)
        let swap: ([HTTPCookie]) -> Void = { [weak self] cookies in
            guard let self, self.generation == gen, self.replaceSeq == seq, self.isActive else { return }
            self.swapSource(url: url, payload: p, cookies: cookies)
        }
        if ShellConfig.allowedHosts.contains(url.host ?? "") {
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in swap(NativePlayer.cookies(all, matching: url)) }
        } else {
            swap([])
        }
        return ["id": payload["id"] ?? NSNull(), "url": url.absoluteString, "mode": mode.rawValue, "engine": engine, "surface": "kept",
                "pipSupported": AVPictureInPictureController.isPictureInPictureSupported()]
    }

    private func swapSource(url: URL, payload: [String: Any], cookies: [HTTPCookie]) {
        let from = currentID
        configurePreview(payload: payload, mediaURL: url)
        currentID = payload["id"] ?? NSNull()
        applySubtitleList(payload)
        currentURL = url.absoluteString
        ended = false
        failure = nil
        lastReported = ""
        avStart = nil
        avFallbackTried = mpv != nil
        noVideoAnchor = nil
        noVideoChecked = false
        lastPictureCheck = 0
        lastEnqueued = -1
        diagLabel?.removeFromSuperview()
        diagLabel = nil
        let autoplay = payload["autoplay"] as? Bool ?? true
        let startAt = Self.number(payload["startAt"])
        if let mpv {
            lastMpvUI = 0
            lastMpvReport = 0
            // frames still queued for the old item's timeline would block the layer; the last picture stays up
            (surface?.renderer as? SampleBufferRenderer)?.flushMpvFrames()
            mpv.load(url: url, headers: payload["headers"] as? [String: String] ?? [:], cookies: cookies, startAt: startAt,
                     autoplay: autoplay, subtitle: payload.keys.contains("subtitle") ? Self.subtitleChoice(payload["subtitle"], base: url) : nil)
        } else if let p = player {
            let item = Self.makeItem(url: url, payload: payload, cookies: cookies)
            seeksInFlight = 0
            resetChase()
            p.replaceCurrentItem(with: item)
            surface?.renderer.replaceItem(item)
            observeItem(item)
            if let at = startAt, at > 0 { p.seek(to: CMTime(seconds: at, preferredTimescale: 600)) }
            if autoplay { p.play() } else { p.pause() }
        }
        pip?.invalidatePlaybackState()
        log.log("inline player replace IN PLACE engine=\(mpv == nil ? "avplayer" : "mpv") id=\(from) → \(currentID) mode=\(mode.rawValue) pip=\(pipActive) app=\(UIApplication.shared.applicationState.rawValue) volume=\(volume) muted=\(muted)")
        refreshUI()
        emitClock()
    }

    /// The page decides what comes next. When an item ends while the app is in the background or in picture in
    /// picture, keep the process running for a short while (the page's countdown is skipped when it is hidden:
    /// b114 advances at once) so its player.replace can arrive and start the next item.
    private func beginNextWait() {
        guard nextWaitTask == .invalid else { return }
        let state = UIApplication.shared.applicationState
        guard state != .active || pipActive else { return }
        nextWaitTask = UIApplication.shared.beginBackgroundTask(withName: "nweb.player.next") { [weak self] in self?.endNextWait() }
        log.log("inline player ended in background (app=\(state.rawValue) pip=\(pipActive)) → waiting for the page's next item")
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in self?.endNextWait() }
    }

    private func endNextWait() {
        guard nextWaitTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(nextWaitTask)
        nextWaitTask = .invalid
    }

    private func configurePreview(payload: [String: Any], mediaURL: URL) {
        guard let surface, let webView = host?.webView else { return }
        let source = TrickplayPreview(payload: payload, pageURL: webView.url, mediaURL: mediaURL)
        surface.setPreview(source)
        source?.prepare(cookies: webView.configuration.websiteDataStore.httpCookieStore) { [weak surface] in
            surface?.refreshPreview()
        }
    }

    private func start(url: URL, payload: [String: Any], host: WebViewController, cookies: [HTTPCookie], engine: String) {
        currentID = payload["id"] ?? NSNull()
        applySubtitleList(payload)
        currentURL = url.absoluteString
        ended = false
        failure = nil
        videoAspect = nil
        mpvPictureSize = .zero
        lastReported = ""

        let saved = UserDefaults.standard.object(forKey: "NWEBPlayerVolume") as? Float
        let volume = min(1, max(0, saved ?? 1))
        let muted = payload["muted"] as? Bool ?? false
        let autoplay = payload["autoplay"] as? Bool ?? true
        let renderer: PlayerRenderer
        if engine == "mpv" {
            if ShellConfig.mpvGPU {
                let metal = MetalRenderer()
                renderer = metal
                startMpv(url: url, payload: payload, cookies: cookies, renderer: metal, volume: volume, muted: muted, autoplay: autoplay)
            } else {
                let sample = SampleBufferRenderer()
                renderer = sample
                startMpv(url: url, payload: payload, cookies: cookies, renderer: sample, volume: volume, muted: muted, autoplay: autoplay)
            }
        } else {
            renderer = startAVPlayer(url: url, payload: payload, cookies: cookies, volume: volume, muted: muted)
        }
        let s = PlayerSurfaceView(renderer: renderer)
        s.onAction = { [weak self] a in self?.handle(a) }
        s.onSubtitlePosition = { [weak self] position in self?.mpv?.setSubtitlePosition(position) }
        s.isHidden = true
        host.view.insertSubview(s, aboveSubview: host.webView)
        surface = s
        configurePreview(payload: payload, mediaURL: url)

        if let c = renderer.makePiP() {
            c.delegate = self
            c.canStartPictureInPictureAutomaticallyFromInline = true
            pip = c
            observers.append(c.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.refreshUI() }
            })
        }

        // 会话在 App 启动时已按声音模式设好（同时播放＝.mixWithOthers；独占＝不混音，启动时不激活）；这里激活——独占时这一下让别的 App 停下
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(true)
        let mix = session.categoryOptions.contains(.mixWithOthers)
        log.log("inline player start renderer=\(renderer.kind) mode=\(mode.rawValue) audioMode=\(log.mode.rawValue) mixOK=\(mix == (log.mode == .mix)) \(log.describe()) pipSupported=\(AVPictureInPictureController.isPictureInPictureSupported())")

        layout(animated: false)
        refreshUI()
        restartClock()
        ExternalDisplayCenter.shared.onChange = { [weak self] in self?.syncExternal() }
        syncExternal()
        if autoplay { player?.play() }
        emitMode(from: nil, by: "web")
        #if DEBUG
        debugTimer?.invalidate()
        if ShellConfig.launchArgument("NWEBPlayerTrace") == "1" { debugTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.debugTrace() } }
        #endif
    }

    #if DEBUG
    private var debugTimer: Timer?
    /// Debug builds with `-NWEBPlayerTrace 1`: every 2 s one line in Documents/nweb-audio.log with what the picture path is doing (device diagnosis).
    private func debugTrace() {
        guard isActive, let s = surface else { debugTimer?.invalidate(); debugTimer = nil; return }
        let win = s.window.map { s.convert(s.bounds, to: $0) } ?? .null
        let v = s.videoView
        let vwin = v.window.map { v.convert(v.bounds, to: $0) } ?? .null
        let size = player?.currentItem?.presentationSize ?? mpvPictureSize
        var line = "trace engine=\(mpv == nil ? "avplayer" : "mpv") pos=\(String(format: "%.1f", position)) state=\(currentState)"
            + " video=\(Int(size.width))x\(Int(size.height)) surf=\(win.integral) hidden=\(s.isHidden) alpha=\(s.alpha) win=\(s.window != nil)"
            + " vview=\(vwin.integral) vhidden=\(v.isHidden) vsuper=\(v.superview === s) mode=\(mode.rawValue) rect=\(rect.map { "\($0.integral)" } ?? "nil")"
            + " pip=\(pip?.isPictureInPicturePossible ?? false) stats=\(s.renderer.stats)"
        if let mpv { line += " hwdec=\(mpv.state.hwdec) drops=\(mpv.state.voDrops)/\(mpv.state.decoderDrops)" }
        if let item = player?.currentItem {
            let tracks = item.tracks.map { t in "\(t.assetTrack?.mediaType.rawValue ?? "?"):en=\(t.isEnabled):fps=\(t.currentVideoFrameRate)" }
            line += " tracks=\(tracks) err=\(item.error?.localizedDescription ?? "-")"
        }
        log.log(line)
        mpv?.diagnostics { [weak self] d in self?.log.log("trace mpv \(d)") }
    }
    #endif

    private func startMpv(url: URL, payload: [String: Any], cookies: [HTTPCookie], renderer: PlayerRenderer,
                          volume: Float, muted: Bool, autoplay: Bool) {
        let metal = renderer as? MetalRenderer
        let sample = renderer as? SampleBufferRenderer
        let engine = MpvEngine(layer: metal?.layer)
        mpv = engine
        pictureSuspended = false
        observeLifecycle()
        sample?.attach(mpvPlayer: self)
        if let metal {
            metal.onFill = { [weak engine] fill in engine?.setFill(fill) }
            if metal.fill { engine.setFill(true) }
            engine.onPictureSize = { [weak self, weak engine, weak metal] size in
                guard let self, let engine, self.mpv === engine, size.width > 0, size.height > 0 else { return }
                metal?.pictureSize = size
                if self.mpvPictureSize != size {
                    self.mpvPictureSize = size
                    self.videoAspect = size.width / size.height
                    if self.mode == .mini { self.layout(animated: true) }
                    self.surface?.setNeedsLayout()
                    ExternalDisplayCenter.shared.controller?.view.setNeedsLayout()
                    self.emitClock()
                }
            }
        }
        lastMpvUI = 0
        lastMpvReport = 0
        noVideoAnchor = nil
        noVideoChecked = false
        lastPictureCheck = 0
        lastEnqueued = -1
        diagLabel?.removeFromSuperview()
        diagLabel = nil
        engine.onState = { [weak self, weak engine, weak renderer = sample] previous, next in
            guard let self, let engine, self.mpv === engine else { return }
            let transition = next.loaded != previous.loaded || next.effectiveRate != previous.effectiveRate ||
                next.paused != previous.paused || next.seeking != previous.seeking || next.buffering != previous.buffering ||
                next.ended != previous.ended || next.error != previous.error || next.duration != previous.duration
            self.ended = next.ended
            self.failure = next.error
            let now = ProcessInfo.processInfo.systemUptime
            if next.loaded && !previous.loaded { self.report("ready", force: true) }
            if let error = next.error, previous.error != error {
                self.report("failed", extra: ["error": error])
                self.closeAfterFailure()
            } else if next.error == nil, next.loaded,
                      transition || (self.currentState == "playing" && now - self.lastMpvReport >= 5) {
                self.report(self.currentState)
                self.lastMpvReport = now
            }
            if next.seeking && !previous.seeking { renderer?.flushMpvFrames() }
            self.checkNoVideo(next, at: now)
            renderer?.syncMpvClock(position: next.position(at: now), rate: next.effectiveRate)
            if transition {
                self.pip?.invalidatePlaybackState()
                self.emitClock()
            }
            if transition || now - self.lastMpvUI >= 0.25 || previous.volume != next.volume || previous.muted != next.muted {
                self.refreshUI()
                self.lastMpvUI = now
            }
        }
        if metal == nil { engine.onFrame = { [weak self, weak engine, weak renderer = sample] pb, hostDeadline in
            guard let self, let engine, self.mpv === engine, self.failure == nil else { return }
            #if DEBUG
            // exercises the no-picture diagnostic: "1" = never show a frame, "stall" = stop after 150 frames
            switch ShellConfig.launchArgument("NWEBMpvDropFrames") {
            case "1": return
            case "stall" where ((renderer?.stats["framesEnqueued"] as? Int) ?? 0) >= 150: return
            default: break
            }
            #endif
            let size = CGSize(width: CVPixelBufferGetWidth(pb), height: CVPixelBufferGetHeight(pb))
            if self.mpvPictureSize != size {
                self.mpvPictureSize = size
                self.videoAspect = size.width / size.height
                if self.mode == .mini { self.layout(animated: true) }
                self.surface?.setNeedsLayout()
                ExternalDisplayCenter.shared.controller?.view.setNeedsLayout()
                self.emitClock()
            }
            let state = engine.state
            renderer?.displayMpvFrame(pb, deadline: hostDeadline, position: state.position(), rate: state.effectiveRate)
        } }
        engine.open(url: url, headers: payload["headers"] as? [String: String] ?? [:], cookies: cookies,
                    startAt: Self.number(payload["startAt"]), autoplay: autoplay, volume: volume, muted: muted,
                    subtitle: payload.keys.contains("subtitle") ? Self.subtitleChoice(payload["subtitle"], base: url) : nil)
        updatePictureGate()                       // 后台里开播的新片（自动接下一集）、或开播时播放面是藏着的：马上按现状定
    }

    /// 开播后媒体时间走了 5 秒（声音在走）而屏幕上实际没有画面 → 在画面上显示一行诊断，并经事件通道告诉网页（player.diag）。
    /// NP2：不再只看「显示层收帧数为 0」——也看收帧停住、显示层报错、帧是透明的、播放面不在窗口里 / 在屏幕外 / 太小 / 被藏起来
    /// （页面自己要求藏起来、画中画、外接显示器时不算）。每 2 秒复查；画面恢复后诊断行自动收起，同一次播放只报一次。
    private func checkNoVideo(_ st: MpvEngine.State, at now: Double) {
        // GPU path: mpv presents by itself, there is no per-frame count to watch (the checks below read the sample layer's counters).
        guard st.loaded, !st.paused, !st.seeking, !st.buffering, st.error == nil, !pictureSuspended, let mpv, !mpv.isGPU else {
            lastEnqueued = -1
            if pictureSuspended { noVideoAnchor = nil }                                // a pause between two checks is not a stall
            return
        }
        let pos = st.position(at: now)
        guard let anchor = noVideoAnchor else { noVideoAnchor = pos; return }
        guard pos - anchor >= 5, now - lastPictureCheck >= 2 else { return }
        lastPictureCheck = now
        let stats = surface?.renderer.stats ?? [:]
        let enqueued = stats["framesEnqueued"] as? Int ?? 0
        let stalled = enqueued == lastEnqueued
        lastEnqueued = enqueued
        mpv.diagnostics { [weak self] d in
            guard let self, self.mpv === mpv else { return }
            guard let problem = self.pictureProblem(stats: stats, enqueued: enqueued, stalled: stalled, alpha: d["alpha"] as? Int ?? -1) else {
                self.diagLabel?.removeFromSuperview()
                self.diagLabel = nil
                return
            }
            guard !self.noVideoChecked else { return }
            self.noVideoChecked = true
            func v(_ k: String) -> String { (d[k] as? String) ?? "\(d[k] ?? "-")" }
            let text = "无画面（\(problem)） · \(v("video-codec")) \(v("video-params/w"))x\(v("video-params/h")) \(v("video-params/pixelformat"))"
                + " · hwdec=\(v("hwdec-current")) vo=\(v("current-vo")) cfg=\(v("vo-configured"))"
                + " · 解码帧≈\(v("estimated-frame-number")) 丢\(v("frame-drop-count"))/\(v("decoder-frame-drop-count"))"
                + " · 渲染\(v("rendered"))帧 \(v("renderMsMean"))/\(v("renderMsMax"))ms 无缓冲\(v("skippedNoBuffer")) 面\(v("surface")) a=\(v("alpha"))"
                + " · 层 入\(enqueued) 态\(stats["layerStatus"] ?? "-") 拒\(stats["enqueueFailures"] ?? "-")/\(stats["backpressureDrops"] ?? "-")"
                + " · 位置 \(self.surfaceInWindow.map { "\($0.integral)" } ?? "不在窗口")"
            self.log.log("inline player NO VIDEO: \(text)")
            self.showDiag(text)
            var info = d
            info["layer"] = stats
            info["problem"] = problem
            self.onEvent?("player.diag", ["id": self.currentID, "kind": "no_video", "text": text, "info": info])
        }
    }

    private var surfaceInWindow: CGRect? {
        guard let s = surface, let w = s.window else { return nil }
        return s.convert(s.bounds, to: w)
    }

    /// nil = 屏幕上应该看得到画面
    private func pictureProblem(stats: [String: Any], enqueued: Int, stalled: Bool, alpha: Int) -> String? {
        if (stats["layerStatus"] as? Int) == AVQueuedSampleBufferRenderingStatus.failed.rawValue { return "显示层报错" }
        if enqueued == 0 { return "显示层没收到帧" }
        if stalled { return "显示层收帧停住" }
        if alpha == 0 { return "帧是透明的" }
        guard let s = surface, !pipActive, !s.pictureDetached else { return nil }
        if rectHidden && mode == .inline { return nil }               // 页面要求先藏起来（有面板盖着）
        guard let w = s.window, let r = surfaceInWindow else { return "播放面不在窗口里" }
        if s.isHidden || s.alpha < 0.05 { return "播放面被隐藏" }
        if r.width < 40 || r.height < 40 { return "播放面太小" }
        let visible = r.intersection(w.bounds)
        if visible.isNull || visible.width * visible.height < r.width * r.height * 0.5 { return "播放面在屏幕外" }
        return nil
    }

    /// NP2: on a failure the page closes its own playing view (b109 → wstop) and stops reporting where the picture
    /// belongs; a native surface left open then hangs at the last reported position (seen on the iPad mini: half over
    /// the library, then slid off to the right with the slide-out animation). Close with the page. The legacy
    /// `video.play` path has no page view to follow, so it keeps showing the failure note.
    private func closeAfterFailure() {
        guard !legacyOpen else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.failure != nil, self.isActive else { return }
            self.stop(reason: "failed")
        }
    }

    private func showDiag(_ text: String) {
        guard let s = surface else { return }
        let l = diagLabel ?? UILabel()
        l.text = text
        l.numberOfLines = 0
        l.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        l.textColor = .white
        l.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        l.isUserInteractionEnabled = false
        l.frame = s.bounds.insetBy(dx: 8, dy: 0)
        l.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        l.textAlignment = .center
        if l.superview !== s { s.insertSubview(l, aboveSubview: s.videoView) }
        diagLabel = l
    }

    /// NP1: the page's subtitle object (b111 `asbNat`: {index, styled, assUrl, vttUrl, …}; null = off) → mpv choice.
    static func subtitleChoice(_ value: Any?, base: URL?) -> MpvEngine.SubtitleChoice? {
        if value == nil || value is NSNull { return .off }
        guard let d = value as? [String: Any], let i = number(d["index"]).flatMap(Int.init(exactly:)) else { return nil }
        let raw = (d["assUrl"] as? String) ?? (d["vttUrl"] as? String)
        let url = raw.flatMap { URL(string: $0, relativeTo: base)?.absoluteURL }.flatMap { urlAllowed($0) ? $0 : nil }
        let fonts = (d["fonts"] as? [[String: Any]] ?? []).compactMap { ($0["url"] as? String).flatMap { URL(string: $0, relativeTo: base)?.absoluteURL } }.filter(urlAllowed)
        return .stream(i, url: url, fonts: fonts)
    }

    /// T-387: mpv always reads the original file (Range) when the page sent `directUrl`; Emby's mid-file fMP4 HLS restarts ffmpeg per segment with timestamps at 0.
    static func mpvSource(engine: String, url: URL, payload: [String: Any], baseURL: URL?) -> URL {
        guard engine == "mpv", let d = payload["directUrl"] as? String, !d.isEmpty,
              let u = URL(string: d, relativeTo: baseURL)?.absoluteURL, urlAllowed(u) else { return url }
        return u
    }

    /// T-387: AVPlayer only shows subtitles that are inside the HLS/MP4. A track the page serves by URL (external SRT → vttUrl, ASS → assUrl) is drawn by mpv only,
    /// so picking one — at open or mid-play — moves the item to mpv. Before, an external SRT on an AVPlayer item showed nothing.
    static func subtitleNeedsMpv(_ value: Any?) -> Bool {
        guard let d = value as? [String: Any] else { return false }
        if d["styled"] as? Bool == true { return true }
        // T-475: a plain-text track the server already put into the HLS (WebVTT rendition) is drawn by the system player; the page sends embedded=true and no vttUrl.
        if d["embedded"] as? Bool == true { return false }
        return [d["assUrl"], d["vttUrl"]].contains { ($0 as? String)?.isEmpty == false }
    }

    /// `video.subtitle {id, subtitle}`（b111：网页里换了字幕）→ 正在放的页面内播放器。AVPlayer 那条路没有这种轨道，答 false。
    func setWebSubtitle(_ payload: [String: Any], done: @escaping (Bool) -> Void) {
        if let id = payload["id"], String(describing: id) != String(describing: currentID) { return done(false) }
        guard let choice = Self.subtitleChoice(payload["subtitle"], base: URL(string: currentURL)) else { return done(false) }
        if let mpv { return mpv.select(choice: choice, done: done) }
        // AVPlayer cannot draw styled ASS: the page picked one mid-play (external ASS on an mp4), so move this item to mpv at the same spot.
        guard Self.subtitleNeedsMpv(payload["subtitle"]), let sub = payload["subtitle"] as? [String: Any] else { return done(false) }
        done(fallbackToMpv(reason: "page-drawn subtitle picked during playback", subtitle: sub))
    }

    /// NP2: AVFoundation plays the sound of a video track it cannot decode and shows nothing (iPad mini, 11-19:
    /// 奔跑吧 S13E08 is HEVC tagged 'hev1' in MP4 → presentationSize 0x0, never readyForDisplay). Such a file goes to mpv.
    private func checkVideoTrack(_ item: AVPlayerItem) {
        let asset = item.asset
        Task { @MainActor [weak self] in
            guard let track = try? await asset.loadTracks(withMediaType: .video).first else { return }
            let formats = (try? await track.load(.formatDescriptions)) ?? []
            let decodable = (try? await track.load(.isDecodable)) ?? true
            let tag = formats.first.map { Self.fourCC(CMFormatDescriptionGetMediaSubType($0)) } ?? "?"
            guard let self, self.player?.currentItem === item else { return }
            self.log.log("inline player avplayer video track \(tag) decodable=\(decodable)")
            if tag == "hev1" || !decodable { self.fallbackToMpv(reason: "video track \(tag) decodable=\(decodable)") }
        }
    }

    /// Safety net for anything checkVideoTrack does not know: 4 s of playback, a video track, and still no picture size.
    private func checkAVPicture() {
        guard let p = player, let item = p.currentItem, !avFallbackTried, p.timeControlStatus == .playing else { return }
        let pos = p.currentTime().seconds
        guard pos.isFinite else { return }
        guard let start = avStart else { avStart = pos; return }
        guard pos - start >= 4, item.presentationSize == .zero,
              item.tracks.contains(where: { $0.isEnabled && $0.assetTrack?.mediaType == .video }) else { return }
        fallbackToMpv(reason: "no picture after 4 s")
    }

    @discardableResult
    private func fallbackToMpv(reason: String, subtitle: [String: Any]? = nil) -> Bool {
        guard subtitle != nil || !avFallbackTried, mpv == nil, player != nil, let host, var p = openPayload else { return false }
        avFallbackTried = true
        log.log("inline player avplayer → mpv: \(reason)")
        p["engine"] = "mpv"
        // T-387: Emby's fMP4 HLS (video copy) restarts ffmpeg on every segment after a mid-file start and every segment's
        // timestamps begin at 0, so mpv stalls or jumps after a seek. mpv reads the original file by byte range instead.
        if let direct = p["directUrl"] as? String, !direct.isEmpty { p["url"] = direct }
        if let subtitle { p["subtitle"] = subtitle }
        let pos = position
        if pos.isFinite, pos > 0 { p["startAt"] = pos }
        p["mode"] = mode.rawValue
        p["autoplay"] = !paused
        if let r = rect { p["rect"] = ["x": r.minX, "y": r.minY, "w": r.width, "h": r.height] } else { p.removeValue(forKey: "rect") }
        p["radius"] = radius
        let keep = episodeInfo, keepSubs = subtitleInfo
        do { _ = try open(payload: p, baseURL: host.webView.url, host: host, legacy: legacyOpen); episodeInfo = keep; if subtitleInfo == nil { subtitleInfo = keepSubs }; return true }
        catch { log.log("inline player mpv fallback failed: \(error)"); return false }
    }

    private static func fourCC(_ code: FourCharCode) -> String {
        String([24, 16, 8, 0].compactMap { UnicodeScalar(UInt8((code >> $0) & 0xff)) }.map(Character.init))
    }

    private static func makeItem(url: URL, payload: [String: Any], cookies: [HTTPCookie]) -> AVPlayerItem {
        var options: [String: Any] = [:]
        if let headers = payload["headers"] as? [String: String], !headers.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = headers }
        if !cookies.isEmpty { options[AVURLAssetHTTPCookiesKey] = cookies }
        let item = AVPlayerItem(asset: AVURLAsset(url: url, options: options))
        if let subtitle = payload["subtitle"] {
            // The web index is an FFmpeg stream index, not an AVMediaSelectionGroup offset.
            // A fresh item keeps its automatic choice if its tracks do not match the page.
            Task { @MainActor in
                guard let group = try? await item.asset.loadMediaSelectionGroup(for: .legible) else { return }
                if subtitle is NSNull {
                    if group.allowsEmptySelection { item.select(nil, in: group) }
                } else if let choice = subtitle as? [String: Any] {
                    let name = choice["name"] as? String
                    let lang = choice["lang"] as? String
                    let match = group.options.first { $0.displayName == name }
                        ?? group.options.first { lang?.isEmpty == false && $0.extendedLanguageTag?.lowercased() == lang?.lowercased() }
                    // T-475: the only subtitle in an HLS the server built for this choice is the choice itself.
                    let only = choice["embedded"] as? Bool == true ? group.options.first : nil
                    if let match = match ?? only { item.select(match, in: group) }
                }
            }
        }
        item.preferredPeakBitRateForExpensiveNetworks = Defaults.cellularPeakBitRate
        if let title = payload["title"] as? String, !title.isEmpty {
            let m = AVMutableMetadataItem()
            m.identifier = .commonIdentifierTitle
            m.value = title as NSString
            m.extendedLanguageTag = "und"
            item.externalMetadata = [m]
        }
        return item
    }

    private func startAVPlayer(url: URL, payload: [String: Any], cookies: [HTTPCookie], volume: Float, muted: Bool) -> PlayerRenderer {
        let item = Self.makeItem(url: url, payload: payload, cookies: cookies)
        let p = AVPlayer(playerItem: item)
        p.allowsExternalPlayback = Defaults.allowsExternalPlayback
        p.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        p.volume = volume
        p.isMuted = muted
        player = p

        let renderer: PlayerRenderer = ShellConfig.playerRenderer == "sample" ? SampleBufferRenderer() : PlayerLayerRenderer()
        renderer.attach(player: p, item: item)
        if let at = Self.number(payload["startAt"]), at > 0 { p.seek(to: CMTime(seconds: at, preferredTimescale: 600)) }
        observeItem(item)
        observers.append(p.observe(\.timeControlStatus) { [weak self] p, _ in
            DispatchQueue.main.async {
                guard let self, self.player === p else { return }
                switch p.timeControlStatus {
                case .playing:
                    // 播到结尾的那一刻系统还会再报一次「在播」：已经报过 ended 就不算，免得网页把「看完」又记回「在看」
                    if self.ended, self.duration > 0, p.currentTime().seconds >= self.duration - 0.5 { break }
                    self.ended = false
                    self.report("playing")
                case .paused: if !self.ended { self.report("paused") }
                default: break
                }
                self.refreshUI()
                self.emitClock()
            }
        })
        timeObserver = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 5, preferredTimescale: 1), queue: .main) { [weak self] _ in
            guard let self, !self.ended, self.player?.timeControlStatus == .playing else { return }
            self.report("playing")
        }
        uiObserver = p.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 4), queue: .main) { [weak self] _ in
            self?.refreshUI()
            self?.checkAVPicture()
        }
        return renderer
    }

    /// Observers that belong to one AVPlayerItem (status, picture size, played to end). player.replace renews them.
    private func observeItem(_ item: AVPlayerItem) {
        itemObservers.forEach { $0.invalidate() }
        itemObservers = []
        if let e = endObserver { NotificationCenter.default.removeObserver(e) }
        itemObservers.append(item.observe(\.status) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self, self.player?.currentItem === item else { return }
                if item.status == .failed {
                    // NP2: a file AVFoundation cannot open at all (container / codec) gets one try on mpv first
                    if !self.avFallbackTried, self.openPayload != nil {
                        self.fallbackToMpv(reason: "AVPlayer failed: \(item.error?.localizedDescription ?? "unknown")")
                        return
                    }
                    self.failure = item.error?.localizedDescription ?? "unknown"
                    self.report("failed", extra: ["error": self.failure ?? ""])
                    self.closeAfterFailure()
                }
                if item.status == .readyToPlay {
                    self.report("ready")
                    self.checkVideoTrack(item)
                }
                self.refreshUI()
            }
        })
        itemObservers.append(item.observe(\.presentationSize) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self, self.player?.currentItem === item, item.presentationSize.width > 0, item.presentationSize.height > 0 else { return }
                self.videoAspect = item.presentationSize.width / item.presentationSize.height
                if self.mode == .mini { self.layout(animated: true) }
                self.surface?.setNeedsLayout()               // 画面范围变了：字幕层跟着变
                self.emitClock()
            }
        })
        endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            self?.ended = true
            self?.report("ended")
            self?.refreshUI()
        }
    }

    func stop(reason: String) {
        generation += 1  // Also cancel an open that is still waiting for the WK cookie store.
        guard isActive else { return }
        report(reason)
        if let t = timeObserver { player?.removeTimeObserver(t) }
        if let t = uiObserver { player?.removeTimeObserver(t) }
        timeObserver = nil
        uiObserver = nil
        observers.forEach { $0.invalidate() }
        observers = []
        itemObservers.forEach { $0.invalidate() }
        itemObservers = []
        episodeInfo = nil
        subtitleInfo = nil
        endNextWait()
        if let e = endObserver { NotificationCenter.default.removeObserver(e) }
        endObserver = nil
        clockTimer?.invalidate()
        clockTimer = nil
        seeksInFlight = 0
        resetChase()
        if surface?.pictureDetached == true { surface?.reclaimPicture() }
        ExternalDisplayCenter.shared.setWanted(false, host: host)
        if pip?.isPictureInPictureActive == true { pip?.stopPictureInPicture() }
        pip?.delegate = nil
        pip = nil
        if let mpv {
            let closing = DispatchGroup()
            closing.enter()
            closingMpv = closing
            mpv.stop { [weak self] in
                closing.leave()
                self?.closingMpv = nil
            }
        }
        mpv = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        surface?.renderer.detach()
        surface?.removeFromSuperview()
        surface = nil
        pipActive = false
        rect = nil
        NowPlaying.shared.clear()
        log.log("inline player stop reason=\(reason)")
    }

    // MARK: 形态与位置

    private func setRect(_ payload: [String: Any]) {
        if payload["gone"] as? Bool == true {
            rect = nil
            // 页面上没有这个位置了（离开了播放页）：还在放就缩成迷你窗
            if mode == .inline, isActive { setMode(.mini, by: "system") }
            return
        }
        guard let r = Self.rect(payload) else { return }
        rect = r
        rectHidden = payload["hidden"] as? Bool ?? false
        if let x = Self.number(payload["radius"]) { radius = CGFloat(x) }
        if mode == .inline { layout(animated: false) }
    }

    func setMode(_ m: Mode, by: String) {
        guard isActive, m != mode else { return }
        pendingExpand += 1                           // 形态已经变了：作废还在等网页回应的「放大」
        let from = mode
        if from != .full { lastNonFull = from }
        mode = m
        layout(animated: true)
        refreshUI()
        log.log("inline player mode \(from.rawValue) → \(m.rawValue) by=\(by)")
        emitMode(from: from, by: by)
        emitClock()
        report(currentState, force: true)
    }

    private func emitMode(from: Mode?, by: String) {
        onEvent?("player.mode", ["id": currentID, "mode": mode.rawValue, "from": from?.rawValue ?? NSNull(), "by": by])
    }

    /// 网页整页跳转 / 重新加载：原来的矩形作废，播放器缩成迷你窗接着放。
    func pageWillNavigate() {
        clockHz = 0                                  // 新页面要用时钟得自己再订阅
        clockTimer?.invalidate()
        clockTimer = nil
        guard isActive else { return }
        rect = nil
        if mode == .inline { setMode(.mini, by: "system") }
    }

    /// 旋转、折叠、安全区变化：按新的窗口重排。
    func hostLayoutChanged() {
        guard isActive, !miniDragging else { return }
        layout(animated: false)
    }

    private var column: (side: String, width: CGFloat)? {
        #if DEBUG && targetEnvironment(simulator)
        // 只用于在普通 iPhone 模拟器上看 Duo 的按钮摆法：`-NWEBPlayerFakeColumn 84`
        if let s = ShellConfig.launchArgument("NWEBPlayerFakeColumn"), let w = Double(s), w >= 40 { return ("right", CGFloat(w)) }
        #endif
        return host?.systemColumn
    }

    /// Duo 控件列顶部的系统段（摄像头＋状态栏）高度。网页那边是 --colTop:160px（模拟器量的估值）。
    private static let columnSystemHeight: CGFloat = 160

    private func layout(animated: Bool) {
        guard let host, let s = surface else { return }
        let bounds = host.view.bounds
        let safe = host.view.window?.safeAreaInsets ?? host.view.safeAreaInsets
        var frame = CGRect.zero
        var corner: CGFloat = 0
        var hidden = false
        var chrome = PlayerSurfaceView.Chrome(mode: mode)
        switch mode {
        case .full:
            frame = bounds
            chrome.insets = UIEdgeInsets(top: safe.top, left: safe.left, bottom: max(safe.bottom, 8), right: safe.right)
        case .mini:
            frame = miniFrame(bounds: bounds, safe: safe)
            corner = 14
        case .inline:
            if let r = rect, r.width >= 40, r.height >= 40 {
                frame = host.webView.convert(r, to: host.view)
                corner = radius
                hidden = rectHidden
            } else {
                hidden = true                        // 网页还没报位置：先不显示（声音照常），报了再出现
            }
        }
        if mode != .mini, let c = column, c.side == "right" {
            let overlap = frame.maxX - (bounds.width - c.width)
            if overlap > 0 {
                chrome.columnWidth = min(overlap, c.width)
                chrome.columnTop = max(0, Self.columnSystemHeight - frame.minY)
                chrome.insets.right = 0
            }
        }
        s.setChrome(chrome)
        let apply = {
            s.frame = frame
            s.layer.cornerRadius = corner
            if corner > 0 { s.clipsToBounds = true }
            s.layoutIfNeeded()
        }
        // 全屏（圆角 0）不裁切：系统才可能把视频层走不合成的显示路径。动画结束后再放开裁切。
        let settle: (Bool) -> Void = { _ in s.clipsToBounds = s.layer.cornerRadius > 0 }
        let wasHidden = s.isHidden
        s.isHidden = hidden
        updatePictureGate()
        if animated, !wasHidden, !hidden {
            UIView.animate(withDuration: 0.36, delay: 0, usingSpringWithDamping: 0.9, initialSpringVelocity: 0,
                           options: [.beginFromCurrentState, .allowUserInteraction], animations: apply, completion: settle)
        } else {
            apply()
            settle(true)
        }
    }

    private func miniSize(in bounds: CGSize) -> CGSize {
        let ar = videoAspect ?? 16.0 / 9.0
        if ar >= 1 {
            let w = min(240, max(160, bounds.width * 0.5))
            return CGSize(width: w, height: (w / ar).rounded())
        }
        let h = min(260, bounds.height * 0.3)
        return CGSize(width: max(96, (h * ar).rounded()), height: h)
    }

    private func miniArea(bounds: CGRect, safe: UIEdgeInsets) -> CGRect {
        // 右侧有控件列时整个让开；底部让开标签栏的高度
        let right = (column?.side == "right" ? column?.width ?? 0 : safe.right) + 12
        return bounds.inset(by: UIEdgeInsets(top: safe.top + 8, left: safe.left + 12, bottom: safe.bottom + 76, right: right))
    }

    private func miniFrame(bounds: CGRect, safe: UIEdgeInsets) -> CGRect {
        let a = miniArea(bounds: bounds, safe: safe), size = miniSize(in: bounds.size)
        let x = miniCorner % 2 == 0 ? a.minX : a.maxX - size.width
        let y = miniCorner < 2 ? a.minY : a.maxY - size.height
        return CGRect(origin: CGPoint(x: x, y: y), size: size)
    }

    // MARK: 按钮与命令

    private func handle(_ a: PlayerSurfaceView.Action) {
        guard isActive else { return }
        switch a {
        case .togglePlay:
            setPlaying(ended || paused)
        case .seekBy(let d): seek(to: seekBase + d, precise: true)
        case .scrubChanged(let f): seek(to: Double(f) * duration, precise: false)
        case .scrubEnded(let f): seek(to: Double(f) * duration, precise: true)
        case .pip: togglePiP()
        case .fullToggle: setMode(mode == .full ? (lastNonFull == .inline && rect == nil ? .mini : lastNonFull) : .full, by: "user")
        case .minimize: setMode(.mini, by: "user")
        case .expand:
            if rect != nil { setMode(.inline, by: "user") }
            else if legacyOpen { setMode(.full, by: "user") }
            else {
                // 手里没有页面位置（网页已离开播放页）：请网页回到播放页，它会报位置并要求 inline；
                // 0.45 秒内没有回应就先用全屏，不让这次点击落空
                pendingExpand += 1
                let n = pendingExpand
                onEvent?("player.intent", ["id": currentID, "action": "expand"])
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                    guard let self, self.pendingExpand == n, self.isActive, self.mode == .mini else { return }
                    self.setMode(.full, by: "user")
                }
            }
        case .close: stop(reason: "closed")
        case .muteToggle: setMuted(!muted)
        case .volume(let v): setVolume(v)
        case .miniDragged(let c):
            miniDragging = true
            surface?.center = c
        case .miniDropped:
            miniDragging = false
            snapMini()
            emitClock()
        case .nextEpisode:
            onEvent?("player.intent", ["id": currentID, "action": "next", "by": "user"])
        case .subtitle(let index):
            onEvent?("player.intent", ["id": currentID, "action": "subtitle", "value": index, "by": "user"])
        case .audioMode(let m):
            applyAudioMode(m)
        case .episodes:
            // The page's episode panel lives in the page: leave full screen so it can be seen (the page hides
            // the picture while its panel covers the player box), then hand the tap to the page.
            if mode == .full { setMode(rect != nil ? .inline : lastNonFull, by: "user") }
            onEvent?("player.intent", ["id": currentID, "action": "episodes", "by": "user"])
        }
        refreshUI()
    }

    /// player.subtitles {id, tracks, selected}; player.open / player.replace carry the same list as `subtitles` + `subtitleSelected`.
    private func applySubtitleList(_ payload: [String: Any], tracksKey: String = "subtitles", selectedKey: String = "subtitleSelected") {
        guard let list = payload[tracksKey] as? [[String: Any]] else { return }
        let id = payload["id"].map { "\($0)" } ?? "\(currentID)"
        let rows = list.compactMap { r -> (index: Int, title: String)? in
            guard let i = Self.number(r["index"]).flatMap({ Int(exactly: $0) }) else { return nil }
            return (i, r["title"] as? String ?? "#\(i)")
        }
        subtitleInfo = (id, rows, Self.number(payload[selectedKey]).flatMap { Int(exactly: $0) } ?? -1)
    }

    private func command(_ payload: [String: Any]) {
        guard isActive, let op = payload["op"] as? String else { return }
        let v = Self.number(payload["value"])
        switch op {
        case "play": setPlaying(true)
        case "pause": setPlaying(false)
        case "toggle": handle(.togglePlay)
        case "seek": if let v { seek(to: v, precise: true) }
        case "seekBy": if let v { seek(to: seekBase + v, precise: true) }
        case "volume": if let v { setVolume(Float(v)) }
        case "mute": setMuted(payload["value"] as? Bool ?? !muted)
        case "rate":
            if let v, (0.25...4).contains(v) {
                if let mpv { mpv.setRate(v) }
                else if let player {
                    player.defaultRate = Float(v)
                    if !paused { player.rate = Float(v) }
                }
            }
        case "pip": togglePiP()
        case "subtitle": if let i = v.flatMap(Int.init(exactly:)), i >= -1 { select(.legible, index: i) }
        case "audio": if let i = v.flatMap(Int.init(exactly:)), i >= 0 { select(.audible, index: i) }
        default: break
        }
        refreshUI()
    }

    // MARK: 音轨与字幕轨

    private func tracks(_ done: @escaping ([String: Any]) -> Void) {
        if let mpv {
            mpv.tracks { rows in
                let subs = rows.filter { $0.kind == "sub" }
                done(["engine": "mpv", "audio": rows.filter { $0.kind == "audio" }.map(\.row), "subtitles": subs.map(\.row),
                      "subtitle": subs.first(where: { $0.selected })?.id ?? -1])
            }
            return
        }
        guard let item = player?.currentItem else { return done(["engine": "avplayer", "audio": [], "subtitles": [], "subtitle": -1]) }
        Task { @MainActor in
            func list(_ c: AVMediaCharacteristic) async -> ([[String: Any]], Int) {
                guard let g = try? await item.asset.loadMediaSelectionGroup(for: c) else { return ([], -1) }
                let sel = item.currentMediaSelection.selectedMediaOption(in: g)
                var picked = -1
                let rows = g.options.enumerated().map { i, o -> [String: Any] in
                    if o == sel { picked = i }
                    return ["index": i, "title": o.displayName, "lang": o.extendedLanguageTag ?? "", "selected": o == sel]
                }
                return (rows, picked)
            }
            let a = await list(.audible), s = await list(.legible)
            done(["engine": "avplayer", "audio": a.0, "subtitles": s.0, "subtitle": s.1])
        }
    }

    private func select(_ c: AVMediaCharacteristic, index: Int, done: @escaping (Bool) -> Void = { _ in }) {
        if let mpv {
            mpv.select(subtitle: c == .legible, index: index, done: done)
            return
        }
        guard let item = player?.currentItem else { return done(false) }
        Task { @MainActor in
            guard let group = try? await item.asset.loadMediaSelectionGroup(for: c), player?.currentItem === item else { return done(false) }
            if index == -1 && c == .legible && group.allowsEmptySelection {
                item.select(nil, in: group)
            } else if group.options.indices.contains(index) {
                item.select(group.options[index], in: group)
            } else { return done(false) }
            done(true)
        }
    }

    // MARK: 有线外接显示器（见 ExternalDisplay.swift；只做到能编译，没在任何设备上跑过）

    private func syncExternal() {
        let center = ExternalDisplayCenter.shared
        let want = ShellConfig.externalDisplay && isActive
        center.setWanted(want, host: host)
        guard let s = surface else { return }
        if want, let c = center.controller {
            guard !s.pictureDetached else { return }
            c.mount(picture: s.videoView, overlay: s.overlayHost, renderer: s.renderer)
            s.detachPicture()
            // 画面不在手机上了：离开 App 时不自动变画中画（两者怎么共存要等真机看了再定）
            pip?.canStartPictureInPictureAutomaticallyFromInline = false
            log.log("inline player: picture moved to the external display")
        } else if s.pictureDetached {
            s.reclaimPicture()
            pip?.canStartPictureInPictureAutomaticallyFromInline = true
            log.log("inline player: picture back on the phone")
        }
        updatePictureGate()
    }

    private var currentState: String {
        if failure != nil { return "failed" }
        if ended { return "ended" }
        if waiting { return "waiting" }
        return paused ? "paused" : "playing"
    }

    func setPlaying(_ play: Bool) {
        if play && ended { seek(to: 0, precise: true) }
        if let mpv { mpv.setPaused(!play) }
        else if play { player?.play() }
        else { player?.pause() }
    }

    private func setMuted(_ mute: Bool) {
        player?.isMuted = mute
        mpv?.setMuted(mute)
    }

    func skip(by interval: Double, completion: @escaping () -> Void) {
        guard let mpv, interval.isFinite, duration > 0 else { return completion() }
        mpv.seek(to: min(duration, max(0, position + interval)), precise: true, completion: completion)
    }

    private var position: Double { mpv?.state.position() ?? player?.currentTime().seconds ?? 0 }
    var paused: Bool { mpv.map { $0.state.paused || $0.state.ended } ?? (player?.timeControlStatus == .paused) }
    private var waiting: Bool {
        if let s = mpv?.state { return s.error == nil && !s.ended && (!s.loaded || s.buffering) }
        return player?.timeControlStatus == .waitingToPlayAtSpecifiedRate
    }
    private var seeking: Bool { mpv?.state.seeking ?? (seeksInFlight > 0) }
    private var muted: Bool { mpv?.state.muted ?? player?.isMuted ?? false }
    private var volume: Float { mpv?.state.volume ?? player?.volume ?? 1 }
    private var effectiveRate: Double {
        if let s = mpv?.state { return s.effectiveRate }
        if let base = player?.currentItem?.timebase { return CMTimebaseGetRate(base) }
        return Double(player?.rate ?? 0)
    }

    var duration: Double {
        if let s = mpv?.state { return s.duration }
        let d = player?.currentItem?.duration.seconds ?? .nan
        return d.isFinite ? d : 0
    }

    private func seek(to seconds: Double, precise: Bool) {
        guard seconds.isFinite else { return }
        let target = max(0, duration > 0 ? min(seconds, duration) : seconds)
        ended = false
        chaseLast = target
        chasePending = (target, precise)
        chaseRequested += 1
        runChase()
    }

    private func resetChase() {
        chasePending = nil
        chaseBusy = false
        chaseLast = nil
        chaseGen += 1
    }

    /// 取出最新的待跳目标发出去；上一个还没落定就只更新目标，落定后自己再来一轮。
    private func runChase() {
        guard !chaseBusy, let next = chasePending else { return }
        chasePending = nil
        chaseBusy = true
        chaseGen += 1
        let gen = chaseGen
        chaseIssued += 1
        log.log("seek issued #\(chaseIssued) -> \(next.time) precise=\(next.precise) requested=\(chaseRequested)")
        let finish: () -> Void = { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.chaseGen == gen else { return }
                self.chaseBusy = false
                if self.chasePending != nil { self.runChase() } else { self.chaseLast = nil }
            }
        }
        // 保险：落定回调万一没来，3 秒后放行，不让后面的跳转永远排着
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, self.chaseGen == gen, self.chaseBusy else { return }
            self.chaseBusy = false
            if self.chasePending != nil { self.runChase() } else { self.chaseLast = nil }
        }
        if let mpv {
            mpv.seek(to: next.time, precise: next.precise, completion: finish)
            return
        }
        guard let p = player else { chaseBusy = false; return }
        let t = CMTime(seconds: next.time, preferredTimescale: 600)
        // 拖动 / 跳转期间时钟带 seeking=true（字幕层这时不该外推），落定后立刻再推一次新的锚点
        seeksInFlight += 1
        emitClock()
        let done: (Bool) -> Void = { [weak self, weak p] _ in
            DispatchQueue.main.async {
                guard let self, let p, self.player === p else { return }
                self.seeksInFlight = max(0, self.seeksInFlight - 1)
                self.emitClock()
            }
            finish()
        }
        if next.precise { p.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: done) } else { p.seek(to: t, completionHandler: done) }
    }

    /// 相对跳转的起点：有还没落定的目标就从目标起算。
    private var seekBase: Double { chaseLast ?? position }

    // MARK: 播放时钟

    private func restartClock() {
        clockTimer?.invalidate()
        clockTimer = nil
        guard clockHz > 0, isActive else { return }
        let t = Timer(timeInterval: 1 / clockHz, repeats: true) { [weak self] _ in self?.emitClock() }
        t.tolerance = 0
        RunLoop.main.add(t, forMode: .common)        // 滚动、拖动期间也照常推
        clockTimer = t
        emitClock()
    }

    private func emitClock() {
        guard clockHz > 0, isActive else { return }
        onEvent?("player.clock", clockPayload())
    }

    /// 媒体时间和墙上时间在同一刻取（相邻两行）。rate 取播放项时间基准的实际速度：缓冲时是 0，不是「想要的速度」。
    private func clockPayload() -> [String: Any] {
        guard isActive, let s = surface, let host else { return ["active": false] }
        let t = position
        let wall = Date().timeIntervalSince1970 * 1000
        func r(_ x: CGRect) -> [String: Any] {
            func q(_ v: CGFloat) -> Double { (Double(v) * 2).rounded() / 2 }
            return ["x": q(x.minX), "y": q(x.minY), "w": q(x.width), "h": q(x.height)]
        }
        let frame = host.view.convert(s.frame, to: host.webView)
        let video = s.convert(s.pictureRect, to: host.webView)
        return [
            "active": true,
            "id": currentID,
            "t": t.isFinite ? (t * 10000).rounded() / 10000 : 0,
            "host": (wall * 100).rounded() / 100,
            "rate": effectiveRate,
            "paused": paused,
            "waiting": waiting,
            "seeking": seeking,
            "duration": duration,
            "mode": mode.rawValue,
            "pip": pipActive,
            "hidden": s.isHidden,
            "frame": r(frame),
            "video": r(video),
        ]
    }

    private func setVolume(_ v: Float) {
        let level = min(1, max(0, v))
        player?.volume = level
        mpv?.setVolume(level)
        if level > 0, muted { setMuted(false) }
        UserDefaults.standard.set(level, forKey: "NWEBPlayerVolume")
    }

    private func togglePiP() {
        guard let c = pip else { return log.log("inline player pip: not supported on this device") }
        if c.isPictureInPictureActive { c.stopPictureInPicture() }
        else if c.isPictureInPicturePossible { c.startPictureInPicture() }
        else { log.log("inline player pip: not possible now") }
    }

    private func snapMini() {
        guard let host, let s = surface else { return }
        let b = host.view.bounds
        let c = s.center
        miniCorner = (c.x < b.midX ? 0 : 1) + (c.y < b.midY ? 0 : 2)
        layout(animated: true)
    }

    // MARK: 状态

    #if DEBUG
    /// Debug builds with `-NWEBPlayerSeekToEnd <seconds>`: the first item this app run plays jumps to that many seconds
    /// before its end once its length is known (device tests of "an episode ends → the next one starts").
    private static var seekToEndUsed = false
    private func debugSeekToEnd() {
        guard !Self.seekToEndUsed, let n = ShellConfig.launchArgument("NWEBPlayerSeekToEnd").flatMap(Double.init),
              duration > 60, !waiting, position >= 2 else { return }   // ≥ 2 s: after a possible AVPlayer → mpv switch
        Self.seekToEndUsed = true
        log.log("debug seek to end-\(n) of \(duration)")
        seek(to: duration - n, precise: true)
    }
    #endif

    private func refreshUI() {
        guard isActive, let s = surface else { return }
        #if DEBUG
        debugSeekToEnd()
        #endif
        var st = PlayerSurfaceView.State()
        st.playing = currentState == "playing"
        st.buffering = waiting
        st.ended = ended
        st.failed = failure
        let pos = position
        st.position = pos.isFinite ? pos : 0
        st.duration = duration
        st.muted = muted
        st.volume = volume
        st.pipPossible = pip?.isPictureInPicturePossible ?? false
        st.pipActive = pipActive
        if let e = episodeInfo, e.id == "\(currentID)" {
            st.canPlayNext = e.next
            st.canSelect = e.select
        }
        if let e = subtitleInfo, e.id == "\(currentID)" {
            st.subtitles = e.tracks
            st.subtitleSelected = e.selected
        }
        s.update(st)
    }

    private func report(_ state: String, extra: [String: Any] = [:], force: Bool = false) {
        guard isActive else { return }
        let pos = position
        let key = "\(state)@\(pos.rounded(.down))"
        if key == lastReported, !force { return }
        lastReported = key
        var payload: [String: Any] = [
            "id": currentID,
            "url": currentURL,
            "state": state,
            "position": pos.isFinite ? (pos * 10).rounded() / 10 : 0,
            "duration": duration > 0 ? (duration * 10).rounded() / 10 : NSNull(),
            "pip": pipActive,
            "inline": true,
            "mode": mode.rawValue,
            "volume": (Double(volume) * 100).rounded() / 100,
            "muted": muted,
        ]
        extra.forEach { payload[$0.key] = $0.value }
        if state == "ended" { DispatchQueue.main.async { [weak self] in self?.beginNextWait() } }
        log.log("video.state \(state) pos=\(payload["position"] ?? 0) mode=\(mode.rawValue) pip=\(pipActive)" + (extra["error"].map { " error=\($0)" } ?? ""))
        onState?(payload)
        syncNowPlaying()
    }

    // MARK: 声音模式与锁屏（T-332）

    /// 播放器「更多」菜单或网页设置切了声音模式：重设会话；正在放的接着放（重设时可能短暂停一下），并更新锁屏信息。
    func applyAudioMode(_ m: AudioMode) {
        let wasPlaying = isActive && !paused && !ended
        AudioSessionExperiment.shared.setMode(m, playing: wasPlaying)
        mpv?.setAudioExclusive(m == .exclusive)   // mpv 自己也设会话（见 MpvEngine 的 audio-exclusive），跟着切
        if wasPlaying { setPlaying(true) }
        syncNowPlaying()
        refreshUI()
    }

    /// 独占：把片名、海报、进度交给锁屏／控制中心，远程控制按钮落到这个播放器；同时播放：清掉（系统本来也不显示混音的 App）。
    private func syncNowPlaying() {
        guard isActive, AudioSessionExperiment.shared.mode == .exclusive else { NowPlaying.shared.clear(); return }
        let p = openPayload ?? [:]
        let pos = position
        NowPlaying.shared.update(
            title: p["title"] as? String ?? "",
            poster: p["poster"] as? String ?? "",
            position: pos.isFinite ? pos : 0,
            duration: duration,
            rate: paused || ended ? 0 : 1,
            handlers: .init(
                play: { [weak self] in self?.setPlaying(true) },
                pause: { [weak self] in self?.setPlaying(false) },
                toggle: { [weak self] in guard let self else { return }; self.setPlaying(self.ended || self.paused) },
                skip: { [weak self] d in guard let self else { return }; self.seek(to: self.seekBase + d, precise: true) },
                seek: { [weak self] t in self?.seek(to: t, precise: true) }))
    }

    /// 诊断用：当前状态（`player.status`、「写出诊断数据」）。
    func snapshot() -> [String: Any] {
        guard isActive, let s = surface else {
            return ["active": false, "enabled": ShellConfig.inlinePlayer, "pipSupported": AVPictureInPictureController.isPictureInPictureSupported()]
        }
        let pos = position
        let size = player?.currentItem?.presentationSize ?? mpvPictureSize
        func r(_ x: CGRect) -> [String: Any] { ["x": x.minX.rounded(), "y": x.minY.rounded(), "w": x.width.rounded(), "h": x.height.rounded()] }
        return [
            "active": true,
            "id": currentID,
            "mode": mode.rawValue,
            "frame": r(s.frame),
            "hidden": s.isHidden,
            "rect": rect.map(r) ?? NSNull(),
            "timeControl": waiting ? "waiting" : (paused ? "paused" : "playing"),
            "itemStatus": player?.currentItem?.status.rawValue ?? -1,
            "error": failure ?? NSNull(),
            "position": pos.isFinite ? (pos * 10).rounded() / 10 : 0,
            "duration": duration,
            "videoSize": ["w": size.width, "h": size.height],
            "volume": volume,
            "muted": muted,
            "externalPlayback": player?.allowsExternalPlayback ?? false,
            "pipSupported": AVPictureInPictureController.isPictureInPictureSupported(),
            "pipPossible": pip?.isPictureInPicturePossible ?? false,
            "pipActive": pip?.isPictureInPictureActive ?? false,
            "pipAuto": pip?.canStartPictureInPictureAutomaticallyFromInline ?? false,
            "engine": mpv == nil ? "avplayer" : "mpv",
            "hwdec": mpv?.state.hwdec ?? "",
            "mpvFrames": mpv.map { ["voDrops": $0.state.voDrops, "decoderDrops": $0.state.decoderDrops, "delayed": $0.state.delayedFrames] } ?? NSNull(),
            "external": ExternalDisplayCenter.shared.snapshot,
            "pictureDetached": s.pictureDetached,
            "renderer": s.renderer.kind,
            "rendererStats": s.renderer.stats,
            "osdVisible": s.osdVisible,
            "columnActive": s.columnActive,
            "volumePanel": s.volumePanelOpen,
            "audio": log.snapshot(),
            "cellularPeakBitRate": player?.currentItem?.preferredPeakBitRateForExpensiveNetworks ?? -1,
        ]
    }

    #if DEBUG && targetEnvironment(simulator)
    /// 只在模拟器的 Debug 构建里：没有图形界面工具时，代替手指去点画面上的按钮（走的是按钮同一段代码）。
    private func debug(_ payload: [String: Any]) {
        if let osd = payload["osd"] as? String {
            surface?.pinned = osd == "pin"
            if osd != "pin" { surface?.setOSD(osd == "show", animated: false) }
        }
        if payload["volumePanel"] as? Bool == true, surface?.volumePanelOpen == false { surface?.toggleVolumePanel() }
        if let c = Self.number(payload["corner"]) { miniCorner = Int(c) % 4; layout(animated: true) }
        // 逐帧渲染时：把测试字幕画进帧里（以后画中画小窗里能看到的就是这种）
        if payload["burn"] as? Bool == true, let r = surface?.renderer as? SampleBufferRenderer { r.compose = SampleBufferRenderer.testSubtitle }
        if payload["overlay"] as? Bool == true, let host = surface?.overlayHost, host.subviews.isEmpty {
            // 字幕层的位置验证：给画面范围描一圈黄线，底部放一行字（真正的字幕渲染由 SB1 那条线接到 overlayHost 上）
            host.layer.borderColor = UIColor.systemYellow.cgColor
            host.layer.borderWidth = 2
            let l = UILabel()
            l.text = "字幕层（测试）"
            l.font = .systemFont(ofSize: 15, weight: .bold)
            l.textColor = .systemYellow
            l.textAlignment = .center
            l.adjustsFontSizeToFitWidth = true
            l.minimumScaleFactor = 0.4
            l.frame = CGRect(x: 0, y: host.bounds.height * 0.72, width: host.bounds.width, height: host.bounds.height * 0.2)
            l.autoresizingMask = [.flexibleWidth, .flexibleHeight, .flexibleTopMargin]
            host.addSubview(l)
        }
        guard let tap = payload["tap"] as? String else { return }
        let map: [String: PlayerSurfaceView.Action] = [
            "pp": .togglePlay, "pip": .pip, "full": .fullToggle, "mini": .minimize, "expand": .expand, "close": .close,
            "mute": .muteToggle, "back": .seekBy(-10), "fwd": .seekBy(15),
        ]
        if let a = map[tap] { handle(a) }
    }
    #endif

    // MARK: 画中画

    func pictureInPictureControllerWillStartPictureInPicture(_ c: AVPictureInPictureController) {
        pipActive = true
        updatePictureGate()
        log.log("inline pip will start")
        refreshUI()
        report(currentState, force: true)
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ c: AVPictureInPictureController) {
        log.log("inline pip did start")
    }

    func pictureInPictureController(_ c: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        pipActive = false
        updatePictureGate()
        log.log("inline pip failed to start: \(error.localizedDescription)")
        refreshUI()
    }

    func pictureInPictureControllerWillStopPictureInPicture(_ c: AVPictureInPictureController) {
        log.log("inline pip will stop")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ c: AVPictureInPictureController) {
        pipActive = false
        updatePictureGate()
        log.log("inline pip did stop")
        refreshUI()
        report(currentState, force: true)
    }

    func pictureInPictureController(_ c: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        // 画面一直留在页面里（页面内 / 迷你窗 / 全屏），不需要重新搭界面；播放器已被关掉时告诉系统没有可回的地方
        let ok = surface?.superview != nil
        log.log("inline pip restore ui ok=\(ok)")
        completionHandler(ok)
    }

    // MARK: 小工具

    private static func number(_ v: Any?) -> Double? {
        let n = (v as? NSNumber)?.doubleValue ?? (v as? String).flatMap(Double.init)
        return n.flatMap { $0.isFinite ? $0 : nil }
    }

    private static func rect(_ d: [String: Any]?) -> CGRect? {
        guard let d, let x = number(d["x"]), let y = number(d["y"]), let w = number(d["w"]), let h = number(d["h"]),
              [x, y, w, h].allSatisfy({ $0.isFinite }), w > 0, h > 0 else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }
}
