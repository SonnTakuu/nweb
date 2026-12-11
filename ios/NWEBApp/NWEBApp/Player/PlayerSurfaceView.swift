import DigitaqChatKit
import AVFoundation
import AVKit
import UIKit
import DigitaqNativeKit

/// 页面内播放器的画面＋画在画面上的按钮（T-037 第一步原型）。
/// 同一个视图在三种形态里用：页面内（inline）、迷你窗（mini）、全屏（full）。
/// 按钮是 iOS 26 的透明玻璃按钮（HIG：盖在照片 / 视频上用 clear 玻璃，并在下面垫一层暗色）。
/// Duo：`chrome.columnWidth > 0` 且列里放得下时，图标按钮（画中画 / 全屏 / 音量）竖排进右侧控件列的应用段，
/// 进度条、时间、返回留在内容区，进度条右端止于内容区（design/duo/NWEB-DUO-LAYOUT-SPEC.md R2、R5、R12）。
final class PlayerSurfaceView: UIView, UIGestureRecognizerDelegate {
    enum Action {
        case togglePlay, seekBy(Double), scrubChanged(Float), scrubEnded(Float)
        case pip, fullToggle, minimize, expand, close, muteToggle, volume(Float)
        case miniDragged(CGPoint), miniDropped
        /// NP3: full-screen「下一集」「选集」. The page decides what they do (player.intent next / episodes).
        case nextEpisode, episodes
        /// 字幕按钮菜单里选了一项（序号；-1 = 关）。网页来换字幕。
        case subtitle(Int)
        /// T-332：「更多」菜单里切声音模式（同时播放／独占）
        case audioMode(AudioMode)
    }

    struct Chrome: Equatable {
        var mode: InlinePlayer.Mode = .inline
        /// 全屏时的安全区（页面内 / 迷你窗为 0）
        var insets: UIEdgeInsets = .zero
        /// 右侧控件列盖住画面的宽度（没有列 = 0），以及列里「应用段」在本视图坐标里从哪开始
        var columnWidth: CGFloat = 0
        var columnTop: CGFloat = 0
    }

    struct State {
        var playing = false
        var buffering = false
        var ended = false
        var failed: String?
        var position: Double = 0
        var duration: Double = 0
        var muted = false
        var volume: Float = 1
        var pipPossible = false
        var pipActive = false
        /// NP3: what the page said about this item (player.episodes); the two buttons only show in full screen
        var canPlayNext = false
        var canSelect = false
        /// 页面报的这一集的字幕（player.subtitles）；空 = 不显示字幕按钮
        var subtitles: [(index: Int, title: String)] = []
        var subtitleSelected = -1
    }

    /// 画面由可换的渲染层显示（PlayerRenderer.swift）：AVPlayerLayer，或逐帧送进 AVSampleBufferDisplayLayer
    let renderer: PlayerRenderer
    var videoView: UIView { renderer.view }
    /// 画面（和字幕层）被搬到外接显示器上了：本视图只留按钮和一行说明（见 ExternalDisplay.swift）
    private(set) var pictureDetached = false

    func detachPicture() { pictureDetached = true; update(state); setNeedsLayout() }

    func reclaimPicture() {
        insertSubview(videoView, at: 0)
        insertSubview(overlayHost, aboveSubview: videoView)
        pictureDetached = false
        renderer.fill = chrome.mode == .mini
        update(state)
        setNeedsLayout()
    }
    /// 画在画面上面、按钮下面的一层，大小始终等于「画面本身」（不含黑边）。给字幕渲染层用（产品决定：特效字幕必须完整显示）：
    /// 三种形态里它都跟着画面走，不需要网页再对位置。不接收触摸。系统画中画的小窗里看不到这一层（那边只显示视频帧）。
    let overlayHost = UIView()
    var onAction: ((Action) -> Void)?
    var onSubtitlePosition: ((Double) -> Void)?
    private(set) var chrome = Chrome()
    private(set) var state = State()
    private(set) var osdVisible = false
    /// 控件层（含玻璃）是否挂在画面上：收起的淡出结束后整层隐藏，玻璃不再每帧重新模糊。
    private var osdShown = false
    private(set) var columnActive = false
    private(set) var volumePanelOpen = false
    /// 测试用：按钮一直显示，不自动隐藏
    var pinned = false { didSet { if pinned { setOSD(true, animated: false) } } }

    private let osd = UIView()
    private let dim = UIView()
    private let spinner = UIActivityIndicatorView(style: .large)
    private let note = UILabel()                                   // 「正在画中画播放」「无法播放」
    private lazy var closeB = button("xmark", "关闭", .close)
    private lazy var miniB = button("chevron.down", "缩成小窗", .minimize)
    private lazy var expandB = button("arrow.up.left.and.arrow.down.right", "放大", .expand, size: 15)
    private lazy var pipB = button("pip.enter", "画中画", .pip)
    private lazy var fullB = button("arrow.up.left.and.arrow.down.right", "全屏", .fullToggle)
    private lazy var speakerB = button("speaker.wave.2.fill", "音量", nil)
    private lazy var backB = button("gobackward.10", "后退 10 秒", .seekBy(-10), size: 20)
    private lazy var playB = button("play.fill", "播放", .togglePlay, size: 28)
    private lazy var fwdB = button("goforward.15", "前进 15 秒", .seekBy(15), size: 20)
    private lazy var nextB = button("forward.end.fill", "下一集", .nextEpisode)
    private lazy var episodesB = button("list.bullet.rectangle", "选集", .episodes)
    private lazy var subsB = button("captions.bubble", "字幕", nil)
    /// T-332：「更多」——素材库 ui.menu（原生 UIMenu，单选两项）；和网页设置「视频 › 声音」读写同一个值
    private lazy var moreB = button("ellipsis", "更多", nil)
    private var lastAudioMode: AudioMode?
    private let bar = UIVisualEffectView(effect: UIGlassEffect(style: .clear))
    private let timeL = UILabel()
    private let durL = UILabel()
    private let scrub = UISlider()
    private let previewImage = UIImageView()
    private var preview: TrickplayPreview?
    private let volPanel = UIVisualEffectView(effect: UIGlassEffect(style: .clear))
    private lazy var muteB = plainButton("speaker.slash.fill", "静音", .muteToggle)
    private let volSlider = UISlider()
    private let miniProgress = UIProgressView(progressViewStyle: .bar)
    private var hideTimer: Timer?
    private var scrubbing = false
    private var dragStart = CGPoint.zero
    private var lastEpisodeButtons = (false, false)
    private var lastSubtitleKey = ""

    init(renderer: PlayerRenderer) {
        self.renderer = renderer
        super.init(frame: .zero)
        backgroundColor = .black
        clipsToBounds = true
        layer.cornerCurve = .continuous
        renderer.fill = false
        addSubview(videoView)
        overlayHost.isUserInteractionEnabled = false
        overlayHost.clipsToBounds = true
        addSubview(overlayHost)

        note.textColor = UIColor(white: 1, alpha: 0.85)
        note.font = .preferredFont(forTextStyle: .subheadline)
        note.adjustsFontForContentSizeCategory = true
        note.textAlignment = .center
        note.numberOfLines = 2
        note.isHidden = true
        addSubview(note)

        spinner.color = .white
        spinner.hidesWhenStopped = true
        addSubview(spinner)

        dim.backgroundColor = UIColor(white: 0, alpha: 0.28)
        dim.isUserInteractionEnabled = false
        osd.addSubview(dim)
        osd.alpha = 0
        addSubview(osd)

        for l in [timeL, durL] {
            l.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
            l.textColor = .white
            l.text = "0:00"
        }
        durL.textAlignment = .right
        previewImage.contentMode = .scaleAspectFit
        previewImage.isUserInteractionEnabled = false
        osd.addSubview(previewImage)
        scrub.minimumTrackTintColor = .white
        scrub.maximumTrackTintColor = UIColor(white: 1, alpha: 0.3)
        scrub.accessibilityLabel = "播放进度"
        scrub.addTarget(self, action: #selector(scrubDown), for: .touchDown)
        scrub.addTarget(self, action: #selector(scrubMove), for: .valueChanged)
        scrub.addTarget(self, action: #selector(scrubUp), for: [.touchUpInside, .touchUpOutside])
        scrub.addTarget(self, action: #selector(cancelScrub), for: .touchCancel)
        bar.layer.cornerCurve = .continuous
        bar.clipsToBounds = true
        [timeL, scrub, durL].forEach { bar.contentView.addSubview($0) }

        volSlider.minimumValue = 0
        volSlider.maximumValue = 1
        volSlider.minimumTrackTintColor = .white
        volSlider.maximumTrackTintColor = UIColor(white: 1, alpha: 0.3)
        volSlider.accessibilityLabel = "NWEB 的音量"
        volSlider.addTarget(self, action: #selector(volMove), for: .valueChanged)
        volPanel.layer.cornerCurve = .continuous
        volPanel.clipsToBounds = true
        volPanel.isHidden = true
        [muteB, volSlider].forEach { volPanel.contentView.addSubview($0) }

        speakerB.addAction(UIAction { [weak self] _ in self?.toggleVolumePanel() }, for: .primaryActionTriggered)
        miniProgress.progressTintColor = .white
        miniProgress.trackTintColor = UIColor(white: 1, alpha: 0.25)
        miniProgress.isUserInteractionEnabled = false
        addSubview(miniProgress)

        [closeB, miniB, expandB, pipB, fullB, nextB, episodesB, subsB, moreB, speakerB, backB, playB, fwdB, bar, volPanel].forEach { osd.addSubview($0) }

        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        let dbl = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        dbl.numberOfTapsRequired = 2
        tap.require(toFail: dbl)
        tap.delegate = self
        dbl.delegate = self
        let pan = UIPanGestureRecognizer(target: self, action: #selector(panned(_:)))
        pan.delegate = self
        [tap, dbl, pan].forEach(addGestureRecognizer)

        isAccessibilityElement = false
        accessibilityLabel = "视频播放器"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: 外部接口

    func setChrome(_ c: Chrome) {
        guard c != chrome else { return }
        let modeChanged = c.mode != chrome.mode
        chrome = c
        if modeChanged { cancelScrub(); closeVolumePanel() }
        if !pictureDetached { renderer.fill = c.mode == .mini }
        setNeedsLayout()
    }

    func update(_ s: State) {
        state = s
        let icon = s.ended ? "arrow.counterclockwise" : (s.playing ? "pause.fill" : "play.fill")
        setIcon(playB, icon, size: chrome.mode == .mini ? 20 : 28)
        playB.accessibilityLabel = s.ended ? "重新播放" : (s.playing ? "暂停" : "播放")
        if !scrubbing {
            scrub.value = s.duration > 0 ? Float(s.position / s.duration) : 0
            timeL.text = Self.clock(s.position)
        }
        durL.text = s.duration > 0 ? Self.clock(s.duration) : "--:--"
        miniProgress.progress = s.duration > 0 ? Float(s.position / s.duration) : 0
        let quiet = s.muted || s.volume <= 0.001
        setIcon(speakerB, quiet ? "speaker.slash.fill" : (s.volume < 0.5 ? "speaker.wave.1.fill" : "speaker.wave.2.fill"), size: 17)
        speakerB.accessibilityValue = quiet ? "静音" : "\(Int((s.volume * 100).rounded()))%"
        setPlainIcon(muteB, s.muted ? "speaker.slash.fill" : "speaker.fill")
        muteB.accessibilityLabel = s.muted ? "取消静音" : "静音"
        if !volSlider.isTracking { volSlider.value = s.volume }
        volSlider.alpha = s.muted ? 0.45 : 1
        pipB.isEnabled = s.pipPossible || s.pipActive
        // 画中画按钮用系统给的图（苹果的自定义播放器文档要求和系统播放器一致）
        let pipKey = s.pipActive ? "sys.pip.stop" : "sys.pip.start"
        if iconNames[ObjectIdentifier(pipB)] != pipKey {
            iconNames[ObjectIdentifier(pipB)] = pipKey
            let img = s.pipActive ? AVPictureInPictureController.pictureInPictureButtonStopImage : AVPictureInPictureController.pictureInPictureButtonStartImage
            pipB.configuration?.image = img.withRenderingMode(.alwaysTemplate)
        }
        pipB.accessibilityLabel = s.pipActive ? "退出画中画" : "画中画"
        let episodeButtons = (s.canPlayNext, s.canSelect)
        if episodeButtons != lastEpisodeButtons { lastEpisodeButtons = episodeButtons; setNeedsLayout() }
        let subtitleKey = "\(s.subtitleSelected)|" + s.subtitles.map { "\($0.index):\($0.title)" }.joined(separator: "|")
        if subtitleKey != lastSubtitleKey {
            lastSubtitleKey = subtitleKey
            let off = UIAction(title: "关闭字幕", state: s.subtitleSelected < 0 ? .on : .off) { [weak self] _ in self?.fire(.subtitle(-1)) }
            let rows = s.subtitles.map { t in
                UIAction(title: t.title, state: s.subtitleSelected == t.index ? .on : .off) { [weak self] _ in self?.fire(.subtitle(t.index)) }
            }
            subsB.menu = UIMenu(children: [off] + rows)
            subsB.showsMenuAsPrimaryAction = true
            setIcon(subsB, s.subtitleSelected < 0 ? "captions.bubble" : "captions.bubble.fill", size: 17)
            setNeedsLayout()
        }
        refreshMoreMenu()
        if s.buffering && s.failed == nil && !s.pipActive { spinner.startAnimating() } else { spinner.stopAnimating() }
        if let f = s.failed {
            note.text = "无法播放\n" + f
            note.isHidden = false
        } else if s.pipActive {
            note.text = "正在画中画播放"
            note.isHidden = false
        } else if pictureDetached {
            note.text = "正在外接显示器上播放"
            note.isHidden = false
        } else {
            note.isHidden = true
        }
        osd.isHidden = (s.pipActive && chrome.mode != .mini) || !osdShown
        if !s.playing { if !osdVisible { setOSD(true, animated: true) } } else if osdVisible && hideTimer == nil { scheduleHide() }
    }

    /// 「更多」菜单：一节「声音」，两项单选。值变了（这里切、或网页设置切）才重建。
    func refreshMoreMenu() {
        let cur = AudioSessionExperiment.shared.mode
        guard cur != lastAudioMode else { return }
        lastAudioMode = cur
        let rows = [AudioMode.mix, .exclusive].map { m in
            let a = UIAction(title: m.label, subtitle: m == .mix ? "和音乐等别的 App 一起响" : "别的 App 会停，锁屏上能控制",
                             state: m == cur ? .on : .off) { [weak self] _ in self?.fire(.audioMode(m)) }
            a.accessibilityIdentifier = "nweb.audioMode.\(m.rawValue)"
            return a
        }
        moreB.menu = UIMenu(children: [UIMenu(title: "声音", options: [.displayInline, .singleSelection], children: rows)])
        moreB.showsMenuAsPrimaryAction = true
        moreB.accessibilityValue = cur.label
    }

    /// 画面本身在本视图里的范围（没有画面时是整块）。
    var pictureRect: CGRect {
        let vr = renderer.pictureRect
        return vr.width > 1 && vr.height > 1 ? vr : bounds
    }

    func setOSD(_ on: Bool, animated: Bool) {
        hideTimer?.invalidate()
        hideTimer = nil
        if !on && pinned { return }
        osdVisible = on
        if on { osdShown = true; osd.isHidden = state.pipActive && chrome.mode != .mini }
        setNeedsLayout()
        if !on { closeVolumePanel() }
        let apply = { self.osd.alpha = on ? 1 : 0 }
        let settle: (Bool) -> Void = { [weak self] _ in
            guard let self, !self.osdVisible else { return }
            self.osdShown = false
            self.osd.isHidden = true
        }
        if animated { UIView.animate(withDuration: 0.2, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: apply, completion: settle) } else { apply(); settle(true) }
        if on { scheduleHide() }
    }

    func toggleVolumePanel() {
        volumePanelOpen.toggle()
        volPanel.isHidden = !volumePanelOpen
        setNeedsLayout()
        scheduleHide()
    }

    private func closeVolumePanel() {
        volumePanelOpen = false
        volPanel.isHidden = true
    }

    private func scheduleHide() {
        hideTimer?.invalidate()
        hideTimer = nil
        guard osdVisible, state.playing, !pinned, !scrubbing else { return }
        // 系统播放器约 3 秒后收起按钮；音量条开着时多留一会儿
        hideTimer = Timer.scheduledTimer(withTimeInterval: volumePanelOpen ? 5 : 3, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.hideTimer = nil
            if self.scrubbing || self.volSlider.isTracking { self.scheduleHide() } else { self.setOSD(false, animated: true) }
        }
    }

    // MARK: 排版

    override func layoutSubviews() {
        super.layoutSubviews()
        let b = bounds
        if !pictureDetached {
            videoView.frame = b
            // 画面本身的范围（等比缩放后；迷你窗是裁切铺满，范围会比视图大，超出的部分被裁掉）。还没出第一帧时先按整块算。
            overlayHost.frame = pictureRect
        }
        osd.frame = b
        dim.frame = b
        spinner.center = CGPoint(x: b.midX, y: b.midY)
        note.frame = b.insetBy(dx: 12, dy: 12)
        let mini = chrome.mode == .mini

        [miniB, pipB, fullB, speakerB, backB, fwdB, bar, moreB].forEach { $0.isHidden = mini }
        subsB.isHidden = mini || state.subtitles.isEmpty
        let full = chrome.mode == .full
        nextB.isHidden = !(full && state.canPlayNext)
        episodesB.isHidden = !(full && state.canSelect)
        expandB.isHidden = !mini
        miniProgress.isHidden = !mini
        columnActive = false

        if mini {
            onSubtitlePosition?(100)
            closeB.frame = CGRect(x: 6, y: 6, width: 32, height: 32)
            expandB.frame = CGRect(x: b.width - 38, y: 6, width: 32, height: 32)
            playB.bounds.size = CGSize(width: 44, height: 44)
            playB.center = CGPoint(x: b.midX, y: b.midY + 6)
            miniProgress.frame = CGRect(x: 0, y: b.height - 2, width: b.width, height: 2)
            setIcon(closeB, "xmark", size: 13)
            return
        }
        setIcon(closeB, "xmark", size: 17)
        setIcon(fullB, chrome.mode == .full ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right", size: 17)
        fullB.accessibilityLabel = chrome.mode == .full ? "退出全屏" : "全屏"

        // 内容区：安全区以内；右侧有控件列时，右边界是列的左缘
        var c = b.inset(by: chrome.insets)
        let side: CGFloat = 44, gap: CGFloat = 8, pad: CGFloat = 8
        let colW = chrome.columnWidth
        if colW > 0 {
            c.size.width = min(c.maxX, b.width - colW) - c.minX
            let top = max(chrome.columnTop, 0) + pad
            columnActive = b.height - top - max(chrome.insets.bottom, pad) >= 3 * side + 2 * gap
        }
        // 上排：左边 关闭、缩小；右边 画中画、全屏（列放得下时改进列里）
        closeB.frame = CGRect(x: c.minX + pad, y: c.minY + pad, width: side, height: side)
        miniB.frame = closeB.frame.offsetBy(dx: side + gap, dy: 0)
        let barH: CGFloat = 40
        let barY = c.maxY - pad - barH
        if columnActive {
            let cx = b.width - colW / 2 - side / 2
            var y = max(chrome.columnTop, 0) + pad
            for v in [pipB, fullB, speakerB] {
                v.frame = CGRect(x: cx, y: y, width: side, height: side)
                y += side + gap
            }
            bar.frame = CGRect(x: c.minX + pad, y: barY, width: c.width - 2 * pad, height: barH)
            volPanel.frame = CGRect(x: c.maxX - pad - 184, y: speakerB.frame.midY - 22, width: 184, height: 44)
        } else {
            fullB.frame = CGRect(x: c.maxX - pad - side, y: c.minY + pad, width: side, height: side)
            pipB.frame = fullB.frame.offsetBy(dx: -(side + gap), dy: 0)
            speakerB.frame = CGRect(x: c.maxX - pad - side, y: barY - 2, width: side, height: side)
            bar.frame = CGRect(x: c.minX + pad, y: barY, width: c.width - 3 * pad - side, height: barH)
            volPanel.frame = CGRect(x: c.maxX - pad - 184, y: barY - gap - 44, width: 184, height: 44)
        }
        // NP3: full screen only — 下一集、选集 sit in the top row, right-aligned, left of 画中画 / 全屏 (or at the content edge
        // when those two moved into the Duo control column)
        var x = columnActive ? c.maxX - pad : pipB.frame.minX - gap
        for v in [moreB, subsB, nextB, episodesB] where !v.isHidden {
            v.frame = CGRect(x: x - side, y: c.minY + pad, width: side, height: side)
            x -= side + gap
        }
        bar.layer.cornerRadius = barH / 2
        volPanel.layer.cornerRadius = KitShape.card
        let bw = bar.bounds.width
        let tw: CGFloat = state.duration >= 3600 ? 58 : 42
        timeL.frame = CGRect(x: 14, y: 0, width: tw, height: barH)
        durL.frame = CGRect(x: bw - 14 - tw, y: 0, width: tw, height: barH)
        scrub.frame = CGRect(x: timeL.frame.maxX + 6, y: 0, width: max(0, durL.frame.minX - timeL.frame.maxX - 12), height: barH)
        if previewImage.image != nil {
            let width = min(160, bar.bounds.width)
            let thumb = scrub.thumbRect(forBounds: scrub.bounds, trackRect: scrub.trackRect(forBounds: scrub.bounds), value: scrub.value)
            let center = scrub.convert(thumb, to: osd).midX
            let x = min(max(center - width / 2, bar.frame.minX), bar.frame.maxX - width)
            let height = min(width * 0.75, max(0, barY - c.minY - gap))
            previewImage.frame = CGRect(x: x, y: barY - gap - height, width: width, height: height)
        }
        muteB.frame = CGRect(x: 4, y: 0, width: 44, height: 44)
        volSlider.frame = CGRect(x: 48, y: 0, width: volPanel.bounds.width - 48 - 16, height: 44)

        // 中间：后退 10 秒、播放 / 暂停、前进 15 秒；太矮（小于 150）时只留播放
        let cy = (c.minY + barY) / 2 + 10
        playB.bounds.size = CGSize(width: 64, height: 64)
        playB.center = CGPoint(x: c.midX, y: cy)
        let small = b.height < 150 || c.width < 260
        backB.isHidden = small
        fwdB.isHidden = small
        backB.bounds.size = CGSize(width: 48, height: 48)
        fwdB.bounds.size = backB.bounds.size
        backB.center = CGPoint(x: c.midX - 84, y: cy)
        fwdB.center = CGPoint(x: c.midX + 84, y: cy)
        // Keep dialogue above the transport bar, using the picture's actual height.
        let inset = osdVisible && !pictureDetached ? max(0, pictureRect.maxY - bar.frame.minY + gap) : 0
        onSubtitlePosition?(Double(max(0, 100 * (1 - inset / max(1, pictureRect.height)))))
    }

    // MARK: 手势

    @objc private func tapped(_ g: UITapGestureRecognizer) {
        setOSD(!osdVisible, animated: true)
    }

    @objc private func doubleTapped(_ g: UITapGestureRecognizer) {
        if chrome.mode == .mini { return fire(.expand) }
        let x = g.location(in: self).x
        if x < bounds.width / 3 { fire(.seekBy(-10)) } else if x > bounds.width * 2 / 3 { fire(.seekBy(15)) } else { fire(.fullToggle) }
    }

    @objc private func panned(_ g: UIPanGestureRecognizer) {
        if chrome.mode == .mini {
            switch g.state {
            case .began: dragStart = center
            case .changed:
                let t = g.translation(in: superview)
                onAction?(.miniDragged(CGPoint(x: dragStart.x + t.x, y: dragStart.y + t.y)))
            case .ended, .cancelled, .failed: onAction?(.miniDropped)
            default: break
            }
        } else if chrome.mode == .full, g.state == .ended {
            // 全屏时向下轻扫：退出全屏
            let t = g.translation(in: self), v = g.velocity(in: self)
            if t.y > 80 || v.y > 900 { fire(.fullToggle) }
        }
    }

    override func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
        guard let pan = g as? UIPanGestureRecognizer else { return true }
        if chrome.mode == .mini { return true }
        guard chrome.mode == .full else { return false }
        let v = pan.velocity(in: self)
        return v.y > 0 && abs(v.y) > abs(v.x) * 1.5
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // 按钮、进度条、音量条自己处理触摸
        var v = touch.view
        while let x = v, x !== self {
            if x is UIControl || x === bar || x === volPanel { return false }
            v = x.superview
        }
        return true
    }

    func setPreview(_ source: TrickplayPreview?) {
        cancelScrub()
        preview = source
    }

    func refreshPreview() {
        guard scrubbing, chrome.mode == .full, state.duration > 0 else { return }
        preview?.show(at: Double(scrub.value) * state.duration) { [weak self] image in
            self?.previewImage.image = image
            self?.setNeedsLayout()
        }
        setNeedsLayout()
    }

    @objc private func cancelScrub() {
        scrubbing = false
        preview?.cancelFrame()
        previewImage.image = nil
        scheduleHide()
    }

    @objc private func scrubDown() {
        scrubbing = true
        hideTimer?.invalidate()
        hideTimer = nil
        refreshPreview()
    }

    @objc private func scrubMove() {
        timeL.text = Self.clock(Double(scrub.value) * state.duration)
        if scrubbing {
            if chrome.mode == .full { refreshPreview() }
            else { onAction?(.scrubChanged(scrub.value)) }
        } else if !scrub.isTracking {
            onAction?(.scrubEnded(scrub.value))  // VoiceOver adjustment without a touch sequence
        }
    }

    @objc private func scrubUp() {
        guard scrubbing else { return }
        cancelScrub()
        onAction?(.scrubEnded(scrub.value))
    }

    @objc private func volMove() {
        onAction?(.volume(volSlider.value))
        scheduleHide()
    }

    private func fire(_ a: Action) {
        onAction?(a)
        scheduleHide()
    }

    // MARK: 小工具

    private func button(_ symbol: String, _ label: String, _ action: Action?, size: CGFloat = 17) -> UIButton {
        var c = UIButton.Configuration.clearGlass()
        c.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .semibold))
        c.baseForegroundColor = .white
        c.cornerStyle = .capsule
        c.contentInsets = .zero
        let b = UIButton(configuration: c)
        b.accessibilityLabel = label
        b.accessibilityIdentifier = "nwpl." + symbol
        if let action { b.addAction(UIAction { [weak self] _ in self?.fire(action) }, for: .primaryActionTriggered) }
        return b
    }

    private func plainButton(_ symbol: String, _ label: String, _ action: Action) -> UIButton {
        var c = UIButton.Configuration.plain()
        c.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
        c.baseForegroundColor = .white
        c.contentInsets = .zero
        let b = UIButton(configuration: c)
        b.accessibilityLabel = label
        b.addAction(UIAction { [weak self] _ in self?.fire(action) }, for: .primaryActionTriggered)
        return b
    }

    private var iconNames: [ObjectIdentifier: String] = [:]

    private func setIcon(_ b: UIButton, _ symbol: String, size: CGFloat) {
        let key = symbol + "@\(size)"
        if iconNames[ObjectIdentifier(b)] == key { return }
        iconNames[ObjectIdentifier(b)] = key
        b.configuration?.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .semibold))
    }

    private func setPlainIcon(_ b: UIButton, _ symbol: String) { setIcon(b, symbol, size: 15) }

    static func clock(_ t: Double) -> String {
        guard t.isFinite, t >= 0 else { return "0:00" }
        let s = Int(t.rounded(.down))
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }
}
