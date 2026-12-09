import AVFoundation
import AVKit
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Native iOS video publishing flow used by the video page's native bridge.
///
/// The editor only works on a private cache copy.  The selected Photos/Files
/// URL is never moved, edited, or handed to the upload queue directly.
@MainActor
enum VideoPublishEditor {
    static func present(
        from host: UIViewController,
        libraries: [VideoPublishLibrary],
        submit: @escaping (URL, String, URL, String, [String: Any]) async throws -> Void
    ) {
        guard !libraries.isEmpty else {
            let alert = UIAlertController(title: "无法上传", message: "当前没有可上传的视频库。", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "好", style: .default))
            host.present(alert, animated: true)
            return
        }
        guard host.presentedViewController == nil else { return }

        let flow = VideoPublishEditorFlow(libraries: libraries, submit: submit)
        let navigation = UINavigationController(rootViewController: VideoPublishPickViewController(flow: flow))
        navigation.modalPresentationStyle = .pageSheet
        navigation.presentationController?.delegate = flow
        if let sheet = navigation.sheetPresentationController {
            sheet.detents = [.large()]
            sheet.prefersGrabberVisible = true
            sheet.preferredCornerRadius = 24
        }
        flow.navigationController = navigation
        host.present(navigation, animated: true)
    }
}

@MainActor
private final class VideoPublishEditorFlow: NSObject, UIAdaptivePresentationControllerDelegate {
    let libraries: [VideoPublishLibrary]
    let submit: (URL, String, URL, String, [String: Any]) async throws -> Void

    weak var navigationController: UINavigationController?
    var workspace: URL?
    var sourceURL: URL?
    var displayFileName = "video.mov"
    var asset: AVURLAsset?
    var duration: Double = 0
    /// Frame (seconds) used as the cover unless an album image was chosen.
    var coverTime: Double = 0
    var coverFromAlbum = false
    var coverFrameTime: Double?
    var captureDate: Date?
    var titleEdited = false
    var trim: VideoPublishTrim?
    var coverURL: URL?
    var coverImage: UIImage?
    var form = VideoPublishMetaForm(title: "")
    var selectedLibraryID: String
    var trimmedURL: URL?
    var completed = false
    var workspaceError: Swift.Error?

    init(libraries: [VideoPublishLibrary], submit: @escaping (URL, String, URL, String, [String: Any]) async throws -> Void) {
        self.libraries = libraries
        self.submit = submit
        selectedLibraryID = libraries[0].id
        super.init()
        do {
            workspace = try VideoPublishEditorCore.makeWorkspace()
        } catch {
            workspaceError = error
        }
    }

    func prepareWorkspace() throws -> URL {
        if let workspace { return workspace }
        let created = try VideoPublishEditorCore.makeWorkspace()
        workspace = created
        workspaceError = nil
        return created
    }

    /// Adopt a file already copied out of a picker callback, then probe it
    /// without blocking the main thread.  PHPicker's temporary URL must be
    /// copied before its callback returns, hence the two-stage API.
    func adoptStagedVideo(_ url: URL, displayName: String) async throws {
        let probe = try await VideoPublishEditorCore.probeVideo(at: url)
        sourceURL = url
        displayFileName = VideoPublishEditorCore.displayFileName(displayName)
        asset = AVURLAsset(url: url)
        duration = probe.duration
        coverTime = 0
        coverFromAlbum = false
        coverFrameTime = nil
        trim = nil
        trimmedURL = nil
        coverURL = nil
        coverImage = nil
        titleEdited = false
        captureDate = await VideoPublishEditorCore.captureDate(of: asset!, fileURL: url)
        form = VideoPublishMetaForm(title: defaultTitle(for: selectedLibraryID))
    }

    func defaultTitle(for libraryID: String) -> String {
        VideoPublishEditorCore.defaultTitle(captureDate: captureDate, fileName: displayFileName, family: library(for: libraryID)?.isFamily ?? false)
    }

    func library(for id: String) -> VideoPublishLibrary? {
        libraries.first(where: { $0.id == id })
    }

    var keptRange: (start: Double, end: Double) {
        (trim?.start ?? 0, trim?.end ?? duration)
    }

    func libraryName(for id: String) -> String {
        libraries.first(where: { $0.id == id })?.name ?? id
    }

    func setCoverJPEG(_ data: Data) throws -> URL {
        let workspace = try prepareWorkspace()
        let url = workspace.appendingPathComponent("cover.jpg")
        try VideoPublishEditorCore.write(data, to: url)
        coverURL = url
        coverImage = UIImage(data: data)
        return url
    }

    /// The cover that will be uploaded: the album image if one was chosen,
    /// otherwise the frame at `coverTime` (cached per time).
    func ensureCover() async throws -> URL {
        if let coverURL, FileManager.default.fileExists(atPath: coverURL.path),
           coverFromAlbum || coverFrameTime == coverTime { return coverURL }
        guard let asset else { throw VideoPublishEditorCore.Error.cannotReadFrame }
        let seconds = min(max(0, coverTime), max(0, duration - 0.01))
        let data = try await VideoPublishEditorCore.frameJPEG(asset: asset, seconds: seconds)
        let url = try setCoverJPEG(data)
        coverFrameTime = coverTime
        return url
    }

    func prepareSubmitMovie() async throws -> (url: URL, name: String) {
        guard let sourceURL, let asset else { throw VideoPublishEditorCore.Error.invalidVideo }
        if let trim {
            if let trimmedURL, FileManager.default.fileExists(atPath: trimmedURL.path) {
                return (trimmedURL, VideoPublishEditorCore.displayFileName(displayFileName, outputExtension: trimmedURL.pathExtension))
            }
            let output = try await VideoPublishEditorCore.exportTrimmed(asset: asset, sourceURL: sourceURL, trim: trim, into: try prepareWorkspace())
            trimmedURL = output
            return (output, VideoPublishEditorCore.displayFileName(displayFileName, outputExtension: output.pathExtension))
        }
        return (sourceURL, displayFileName)
    }

    func metadata() throws -> [String: Any] {
        try VideoPublishEditorCore.metadata(from: form)
    }

    func cancel() {
        guard !completed else { return }
        completed = true
        cleanup()
        navigationController?.dismiss(animated: true)
    }

    func finish() {
        completed = true
        cleanup()
        navigationController?.dismiss(animated: true)
    }

    func cleanup() {
        VideoPublishEditorCore.cleanup(workspace)
        workspace = nil
        sourceURL = nil
        asset = nil
        coverURL = nil
        trimmedURL = nil
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard !completed else { return }
        completed = true
        cleanup()
    }

    func fatalError(_ error: Swift.Error, from viewController: UIViewController) {
        let alert = UIAlertController(title: "发布失败", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "关闭", style: .default) { [weak self] _ in
            self?.cancel()
        })
        viewController.present(alert, animated: true)
    }
}

private class VideoPublishBaseViewController: UIViewController {
    let flow: VideoPublishEditorFlow

    init(flow: VideoPublishEditorFlow) {
        self.flow = flow
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancelPressed))
    }

    @objc func cancelPressed() {
        let alert = UIAlertController(title: "取消发布？", message: "已选的视频和封面只保存在本机临时空间，取消后会清理。", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "继续编辑", style: .cancel))
        alert.addAction(UIAlertAction(title: "取消发布", style: .destructive) { [weak self] _ in
            self?.flow.cancel()
        })
        present(alert, animated: true)
    }

    func makePrimaryButton(_ title: String, action: Selector) -> UIButton {
        var configuration = UIButton.Configuration.filled()
        configuration.title = title
        configuration.cornerStyle = .medium
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 18, bottom: 12, trailing: 18)
        let button = UIButton(configuration: configuration)
        button.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        button.addTarget(self, action: action, for: .touchUpInside)
        return button
    }

    func makeSecondaryButton(_ title: String, action: Selector) -> UIButton {
        var configuration = UIButton.Configuration.tinted()
        configuration.title = title
        configuration.cornerStyle = .medium
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14)
        let button = UIButton(configuration: configuration)
        button.addTarget(self, action: action, for: .touchUpInside)
        return button
    }

    func makeScrollStack() -> (UIScrollView, UIStackView) {
        let scroll = UIScrollView()
        scroll.alwaysBounceVertical = true
        scroll.keyboardDismissMode = .interactive
        scroll.translatesAutoresizingMaskIntoConstraints = false
        let stack = UIStackView()
        stack.axis = .vertical
        stack.spacing = 16
        stack.alignment = .fill
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        view.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
            scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
        ])
        return (scroll, stack)
    }

    func heading(_ text: String, secondary: Bool = false) -> UILabel {
        let label = UILabel()
        label.text = text
        label.numberOfLines = 0
        label.font = secondary ? .preferredFont(forTextStyle: .subheadline) : .preferredFont(forTextStyle: .title3)
        label.textColor = secondary ? .secondaryLabel : .label
        return label
    }

    func labeledField(_ title: String, placeholder: String, value: String, tag: Int, action: Selector? = nil) -> (UILabel, UITextField) {
        let label = UILabel()
        label.text = title
        label.font = .preferredFont(forTextStyle: .subheadline)
        label.textColor = .secondaryLabel
        let field = UITextField()
        field.borderStyle = .roundedRect
        field.placeholder = placeholder
        field.text = value
        field.tag = tag
        field.clearButtonMode = .whileEditing
        field.autocorrectionType = .no
        if let action { field.addTarget(self, action: action, for: .editingChanged) }
        let container = UIStackView(arrangedSubviews: [label, field])
        container.axis = .vertical
        container.spacing = 6
        // Keep the label as a hidden layout carrier; callers add the returned
        // field and label separately when a custom order is needed.
        _ = container
        return (label, field)
    }
}

@MainActor
private final class VideoPublishPickViewController: VideoPublishBaseViewController, PHPickerViewControllerDelegate, UIDocumentPickerDelegate {
    private var offeredPicker = false
    private var busy = false
    private let statusLabel = UILabel()
    private let chooseButton: UIButton

    override init(flow: VideoPublishEditorFlow) {
        chooseButton = UIButton(type: .system)
        super.init(flow: flow)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "发布视频"
        let (_, stack) = makeScrollStack()
        stack.addArrangedSubview(heading("选择视频"))
        let note = heading("系统会复制一份临时副本，原视频不会被剪辑、移动或覆盖。", secondary: true)
        stack.addArrangedSubview(note)
        statusLabel.text = "尚未选择视频"
        statusLabel.textColor = .secondaryLabel
        statusLabel.numberOfLines = 0
        stack.addArrangedSubview(statusLabel)
        var configuration = UIButton.Configuration.filled()
        configuration.title = "选择视频"
        configuration.image = UIImage(systemName: "video.badge.plus")
        configuration.imagePadding = 8
        configuration.cornerStyle = .medium
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18)
        chooseButton.configuration = configuration
        chooseButton.addTarget(self, action: #selector(chooseVideo), for: .touchUpInside)
        stack.addArrangedSubview(chooseButton)
        stack.addArrangedSubview(UIView())
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !offeredPicker else { return }
        offeredPicker = true
        DispatchQueue.main.async { [weak self] in self?.presentVideoSourceChoice() }
    }

    @objc private func chooseVideo() {
        presentVideoSourceChoice()
    }

    private func presentVideoSourceChoice() {
        guard !busy else { return }
        let sheet = UIAlertController(title: "选择视频", message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "照片图库", style: .default) { [weak self] _ in self?.presentPhotoPicker() })
        sheet.addAction(UIAlertAction(title: "文件", style: .default) { [weak self] _ in self?.presentDocumentPicker() })
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = chooseButton
            popover.sourceRect = chooseButton.bounds
        }
        present(sheet, animated: true)
    }

    private func presentPhotoPicker() {
        var configuration = PHPickerConfiguration(photoLibrary: .shared())
        configuration.filter = .videos
        configuration.selectionLimit = 1
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        present(picker, animated: true)
    }

    private func presentDocumentPicker() {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.movie], asCopy: true)
        picker.allowsMultipleSelection = false
        picker.delegate = self
        present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let result = results.first else { return }
        guard let type = result.itemProvider.registeredTypeIdentifiers.compactMap(UTType.init).first(where: { $0.conforms(to: .movie) }) else {
            showPickerError(VideoPublishEditorCore.Error.invalidVideo)
            return
        }
        do {
            let workspace = try flow.prepareWorkspace()
            let suggestedName = result.itemProvider.suggestedName ?? "video.mov"
            busy = true
            chooseButton.isEnabled = false
            result.itemProvider.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] url, error in
                guard let self else { return }
                // PHPicker's representation URL is temporary and must be
                // copied before this callback returns.
                let staged: (url: URL, name: String)?
                if let url {
                    staged = try? VideoPublishEditorCore.stageVideo(from: url, into: workspace, suggestedName: suggestedName)
                } else {
                    staged = nil
                }
                DispatchQueue.main.async {
                    self.finishPickerStage(staged, error: error)
                }
            }
        } catch {
            showPickerError(error)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let source = urls.first else { return }
        let access = source.startAccessingSecurityScopedResource()
        do {
            let workspace = try flow.prepareWorkspace()
            let suggestedName = source.lastPathComponent
            busy = true
            chooseButton.isEnabled = false
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let staged = try? VideoPublishEditorCore.stageVideo(from: source, into: workspace, suggestedName: suggestedName)
                if access { source.stopAccessingSecurityScopedResource() }
                DispatchQueue.main.async {
                    self?.finishPickerStage(staged, error: staged == nil ? VideoPublishEditorCore.Error.cannotStageVideo : nil)
                }
            }
        } catch {
            if access { source.stopAccessingSecurityScopedResource() }
            showPickerError(error)
        }
    }

    private func finishPickerStage(_ staged: (url: URL, name: String)?, error: Swift.Error?) {
        guard !flow.completed else { return }
        guard let staged else {
            busy = false
            chooseButton.isEnabled = true
            showPickerError(error ?? VideoPublishEditorCore.Error.cannotStageVideo)
            return
        }
        statusLabel.text = "正在读取视频信息…"
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await flow.adoptStagedVideo(staged.url, displayName: staged.name)
                busy = false
                chooseButton.isEnabled = true
                navigationController?.pushViewController(VideoPublishTrimViewController(flow: flow), animated: true)
            } catch {
                busy = false
                chooseButton.isEnabled = true
                flow.cleanup()
                showPickerError(error)
            }
        }
    }

    private func showPickerError(_ error: Swift.Error) {
        let alert = UIAlertController(title: "无法选择视频", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default))
        present(alert, animated: true)
    }
}


// MARK: - frame strip (Photos-style trim bar)

private final class VideoPublishPlayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}

private enum VideoPublishStripEvent {
    case trim(VideoPublishTrimHandle, start: Double, end: Double, finished: Bool)
    case scrub(Double, finished: Bool)
    case cover(Double, finished: Bool)
}

/// One strip of video thumbnails.  In trim mode the two yellow end handles
/// cut the head and tail (outside is dimmed, like the Photos app); in cover
/// mode a white frame slides along the kept range to choose the cover.
private final class VideoPublishFrameStrip: UIView {
    enum Mode { case trim, cover }

    static let handleWidth: CGFloat = 16
    static let trackHeight: CGFloat = 56
    private static let frameThickness: CGFloat = 3

    var onEvent: ((VideoPublishStripEvent) -> Void)?
    var onWidthChange: (() -> Void)?
    private var lastTrackWidth: CGFloat = 0
    var duration: Double = 0 { didSet { setNeedsLayout() } }
    var start: Double = 0 { didSet { setNeedsLayout() } }
    var end: Double = 0 { didSet { setNeedsLayout() } }
    var coverTime: Double = 0 { didSet { setNeedsLayout() } }
    var playhead: Double? { didSet { setNeedsLayout() } }
    var showsCoverMarker = true { didSet { setNeedsLayout() } }
    var mode: Mode = .trim { didSet { setNeedsLayout() } }

    private let track = UIView()
    private let thumbs = UIStackView()
    private let dimLeft = UIView()
    private let dimRight = UIView()
    private let top = UIView()
    private let bottom = UIView()
    private let startHandle = UIView()
    private let endHandle = UIView()
    private let playheadView = UIView()
    private let coverMarker = UIView()

    private enum Drag { case none, handle(VideoPublishTrimHandle, grab: CGFloat), scrub, cover }
    private var drag = Drag.none

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = false
        track.clipsToBounds = true
        track.layer.cornerRadius = 4
        track.backgroundColor = .secondarySystemFill
        thumbs.axis = .horizontal
        thumbs.distribution = .fillEqually
        track.addSubview(thumbs)
        for dim in [dimLeft, dimRight] {
            dim.backgroundColor = UIColor.black.withAlphaComponent(0.55)
            dim.isUserInteractionEnabled = false
        }
        for bar in [top, bottom] { bar.backgroundColor = .systemYellow }
        for (handle, symbol, corners) in [
            (startHandle, "chevron.left", CACornerMask([.layerMinXMinYCorner, .layerMinXMaxYCorner])),
            (endHandle, "chevron.right", CACornerMask([.layerMaxXMinYCorner, .layerMaxXMaxYCorner])),
        ] {
            handle.backgroundColor = .systemYellow
            handle.layer.cornerRadius = 6
            handle.layer.maskedCorners = corners
            let icon = UIImageView(image: UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .heavy)))
            icon.tintColor = .black
            icon.contentMode = .center
            icon.translatesAutoresizingMaskIntoConstraints = false
            handle.addSubview(icon)
            NSLayoutConstraint.activate([
                icon.centerXAnchor.constraint(equalTo: handle.centerXAnchor),
                icon.centerYAnchor.constraint(equalTo: handle.centerYAnchor),
            ])
        }
        playheadView.backgroundColor = .white
        playheadView.layer.cornerRadius = 1
        playheadView.layer.shadowColor = UIColor.black.cgColor
        playheadView.layer.shadowOpacity = 0.4
        playheadView.layer.shadowRadius = 2
        playheadView.layer.shadowOffset = .zero
        coverMarker.layer.borderColor = UIColor.white.cgColor
        coverMarker.layer.borderWidth = 3
        coverMarker.layer.cornerRadius = 6
        coverMarker.layer.shadowColor = UIColor.black.cgColor
        coverMarker.layer.shadowOpacity = 0.35
        coverMarker.layer.shadowRadius = 3
        coverMarker.layer.shadowOffset = .zero
        for sub in [track, dimLeft, dimRight, top, bottom, startHandle, endHandle, playheadView, coverMarker] { addSubview(sub) }
        isAccessibilityElement = true
        accessibilityLabel = "画面条"
        accessibilityIdentifier = "video-publish-strip"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: Self.trackHeight + Self.frameThickness * 2)
    }

    var trackWidth: CGFloat { max(0, bounds.width - Self.handleWidth * 2) }

    private var trackFrame: CGRect {
        CGRect(x: Self.handleWidth, y: Self.frameThickness, width: trackWidth, height: Self.trackHeight)
    }

    private var timeline: VideoPublishTimeline { VideoPublishTimeline(duration: duration, width: Double(trackWidth)) }

    func prepareSlots(_ count: Int) {
        thumbs.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for _ in 0..<max(1, count) {
            let slot = UIImageView()
            slot.contentMode = .scaleAspectFill
            slot.clipsToBounds = true
            thumbs.addArrangedSubview(slot)
        }
    }

    func setThumbnail(_ image: UIImage, at index: Int) {
        guard thumbs.arrangedSubviews.indices.contains(index), let slot = thumbs.arrangedSubviews[index] as? UIImageView else { return }
        slot.image = image
    }

    private func x(_ seconds: Double) -> CGFloat { trackFrame.minX + CGFloat(timeline.x(for: seconds)) }

    override func layoutSubviews() {
        super.layoutSubviews()
        let t = trackFrame
        track.frame = t
        thumbs.frame = track.bounds
        let xs = x(start), xe = x(end)
        dimLeft.frame = CGRect(x: t.minX, y: t.minY, width: max(0, xs - t.minX), height: t.height)
        dimRight.frame = CGRect(x: xe, y: t.minY, width: max(0, t.maxX - xe), height: t.height)
        let trimming = mode == .trim
        let thick = Self.frameThickness
        top.frame = CGRect(x: xs, y: 0, width: max(0, xe - xs), height: thick)
        bottom.frame = CGRect(x: xs, y: t.maxY, width: max(0, xe - xs), height: thick)
        startHandle.frame = CGRect(x: xs - Self.handleWidth, y: 0, width: Self.handleWidth, height: t.height + thick * 2)
        endHandle.frame = CGRect(x: xe, y: 0, width: Self.handleWidth, height: t.height + thick * 2)
        for v in [top, bottom, startHandle, endHandle] { v.isHidden = !trimming }
        // Like Photos: a grey frame with white chevrons until something is cut, then yellow with black ones.
        let cut = start > 0.001 || duration - end > 0.001
        for v in [top, bottom, startHandle, endHandle] { v.backgroundColor = cut ? .systemYellow : .systemGray2 }
        for handle in [startHandle, endHandle] { handle.subviews.forEach { $0.tintColor = cut ? .black : .white } }
        if let playhead, trimming {
            playheadView.isHidden = false
            playheadView.frame = CGRect(x: x(playhead) - 1, y: 0, width: 2, height: t.height + thick * 2)
        } else {
            playheadView.isHidden = true
        }
        if mode == .cover, showsCoverMarker {
            coverMarker.isHidden = false
            let width: CGFloat = 40
            let center = min(max(x(coverTime), t.minX + width / 2), t.maxX - width / 2)
            coverMarker.frame = CGRect(x: center - width / 2, y: 0, width: width, height: t.height + thick * 2)
        } else {
            coverMarker.isHidden = true
        }
        accessibilityValue = mode == .trim
            ? "保留 \(VideoPublishEditorCore.timeLabel(start)) 到 \(VideoPublishEditorCore.timeLabel(end))"
            : "封面在 \(VideoPublishEditorCore.timeLabel(coverTime))"
        if abs(trackWidth - lastTrackWidth) > 1 {
            lastTrackWidth = trackWidth
            onWidthChange?()
        }
    }

    // MARK: touches

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let point = touches.first?.location(in: self), duration > 0 else { return }
        if mode == .cover {
            drag = .cover
            updateCover(at: point.x, finished: false)
            return
        }
        let xs = x(start), xe = x(end)
        let startCenter = xs - Self.handleWidth / 2, endCenter = xe + Self.handleWidth / 2
        let reach: CGFloat = 30
        let toStart = abs(point.x - startCenter), toEnd = abs(point.x - endCenter)
        if min(toStart, toEnd) <= reach {
            // On a tie (handles nearly touching) the side of the click decides.
            let useStart = toStart == toEnd ? point.x < (xs + xe) / 2 : toStart < toEnd
            drag = useStart ? .handle(.start, grab: point.x - xs) : .handle(.end, grab: point.x - xe)
            updateHandle(useStart ? .start : .end, grab: useStart ? point.x - xs : point.x - xe, at: point.x, finished: false)
        } else {
            drag = .scrub
            scrub(at: point.x, finished: false)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let point = touches.first?.location(in: self) else { return }
        apply(point.x, finished: false)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        let x = touches.first?.location(in: self).x
        if let x { apply(x, finished: true) }
        drag = .none
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        let x = touches.first?.location(in: self).x
        if let x { apply(x, finished: true) }
        drag = .none
    }

    private func apply(_ x: CGFloat, finished: Bool) {
        switch drag {
        case .none: break
        case let .handle(handle, grab): updateHandle(handle, grab: grab, at: x, finished: finished)
        case .scrub: scrub(at: x, finished: finished)
        case .cover: updateCover(at: x, finished: finished)
        }
    }

    private func seconds(atX x: CGFloat) -> Double { timeline.time(at: Double(x - trackFrame.minX)) }

    private func updateHandle(_ handle: VideoPublishTrimHandle, grab: CGFloat, at x: CGFloat, finished: Bool) {
        let target = seconds(atX: x - grab)
        let moved = VideoPublishEditorCore.movedRange(start: start, end: end, duration: duration, moving: handle, to: target)
        start = moved.start
        end = moved.end
        onEvent?(.trim(handle, start: start, end: end, finished: finished))
    }

    private func scrub(at x: CGFloat, finished: Bool) {
        let time = max(start, min(end, seconds(atX: x)))
        playhead = time
        onEvent?(.scrub(time, finished: finished))
    }

    private func updateCover(at x: CGFloat, finished: Bool) {
        let time = VideoPublishEditorCore.coverTime(seconds(atX: x), start: start, end: end, duration: duration)
        coverTime = time
        showsCoverMarker = true
        onEvent?(.cover(time, finished: finished))
    }
}

// MARK: - trim + cover page

@MainActor
private final class VideoPublishTrimViewController: VideoPublishBaseViewController, PHPickerViewControllerDelegate {
    private let playerView = VideoPublishPlayerView()
    private let coverImageView = UIImageView()
    private let playButton = UIButton(type: .system)
    private let strip = VideoPublishFrameStrip()
    private let infoLabel = UILabel()
    private let modeControl = UISegmentedControl(items: ["剪辑", "封面"])
    private let albumButton = UIButton(type: .system)
    private var player: AVPlayer?
    private var timeObserver: Any?
    private var coverTask: Task<Void, Never>?
    private var thumbTask: Task<Void, Never>?
    private var thumbWidth: CGFloat = 0
    private var generation = 0
    private var startTime: Double = 0
    private var endTime: Double = 0

    private var isCoverMode: Bool { modeControl.selectedSegmentIndex == 1 }
    private var isPlaying: Bool { (player?.timeControlStatus ?? .paused) != .paused }

    deinit {
        coverTask?.cancel()
        thumbTask?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "剪辑与封面"
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "下一步", style: .prominent, target: self, action: #selector(nextPressed))
        modeControl.selectedSegmentIndex = 0
        modeControl.addTarget(self, action: #selector(modeChanged), for: .valueChanged)
        modeControl.accessibilityIdentifier = "video-publish-mode"
        modeControl.widthAnchor.constraint(equalToConstant: 170).isActive = true
        navigationItem.titleView = modeControl

        (startTime, endTime) = flow.keptRange

        playerView.backgroundColor = .black
        playerView.layer.cornerRadius = 14
        playerView.clipsToBounds = true
        playerView.playerLayer.videoGravity = .resizeAspect
        playerView.translatesAutoresizingMaskIntoConstraints = false
        playerView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(togglePlayback)))
        playerView.accessibilityIdentifier = "video-publish-preview"
        if let url = flow.sourceURL {
            let item = AVPlayerItem(url: url)
            let player = AVPlayer(playerItem: item)
            playerView.playerLayer.player = player
            self.player = player
        }

        coverImageView.backgroundColor = .black
        coverImageView.contentMode = .scaleAspectFit
        coverImageView.isHidden = true
        coverImageView.isUserInteractionEnabled = false
        coverImageView.accessibilityIdentifier = "video-publish-cover"
        coverImageView.translatesAutoresizingMaskIntoConstraints = false
        // The full-size frame must not push the strip off a short (landscape) screen.
        for axis in [NSLayoutConstraint.Axis.horizontal, .vertical] {
            coverImageView.setContentCompressionResistancePriority(.fittingSizeLevel, for: axis)
            coverImageView.setContentHuggingPriority(.fittingSizeLevel, for: axis)
        }
        playerView.addSubview(coverImageView)

        var playConfiguration = UIButton.Configuration.plain()
        playConfiguration.image = UIImage(systemName: "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 28, weight: .semibold))
        playConfiguration.baseForegroundColor = .white
        playConfiguration.background.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        playConfiguration.cornerStyle = .capsule
        playConfiguration.contentInsets = NSDirectionalEdgeInsets(top: 20, leading: 22, bottom: 20, trailing: 20)
        playButton.configuration = playConfiguration
        playButton.isUserInteractionEnabled = false
        playButton.translatesAutoresizingMaskIntoConstraints = false
        playButton.accessibilityIdentifier = "video-publish-play"
        playerView.addSubview(playButton)

        infoLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
        infoLabel.textColor = .secondaryLabel
        infoLabel.textAlignment = .center
        infoLabel.numberOfLines = 2
        infoLabel.accessibilityIdentifier = "video-publish-info"

        strip.duration = flow.duration
        strip.start = startTime
        strip.end = endTime
        strip.coverTime = flow.coverTime
        strip.onEvent = { [weak self] event in self?.handle(event) }
        strip.onWidthChange = { [weak self] in self?.loadThumbnails() }

        var albumConfiguration = UIButton.Configuration.tinted()
        albumConfiguration.title = "从相册选一张"
        albumConfiguration.image = UIImage(systemName: "photo.on.rectangle")
        albumConfiguration.imagePadding = 8
        albumConfiguration.cornerStyle = .medium
        albumButton.configuration = albumConfiguration
        albumButton.addTarget(self, action: #selector(pickCover), for: .touchUpInside)
        albumButton.accessibilityIdentifier = "video-publish-album"
        albumButton.isHidden = true

        let controls = UIStackView(arrangedSubviews: [infoLabel, strip, albumButton])
        controls.axis = .vertical
        controls.spacing = 10
        controls.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(playerView)
        view.addSubview(controls)
        // Re-add the overlay views above the player layer.
        playerView.bringSubviewToFront(coverImageView)
        playerView.bringSubviewToFront(playButton)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            playerView.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8),
            playerView.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            playerView.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            playerView.bottomAnchor.constraint(equalTo: controls.topAnchor, constant: -12),
            coverImageView.topAnchor.constraint(equalTo: playerView.topAnchor),
            coverImageView.bottomAnchor.constraint(equalTo: playerView.bottomAnchor),
            coverImageView.leadingAnchor.constraint(equalTo: playerView.leadingAnchor),
            coverImageView.trailingAnchor.constraint(equalTo: playerView.trailingAnchor),
            playButton.centerXAnchor.constraint(equalTo: playerView.centerXAnchor),
            playButton.centerYAnchor.constraint(equalTo: playerView.centerYAnchor),
            controls.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            controls.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            controls.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -12),
        ])
        let preferred = playerView.heightAnchor.constraint(equalTo: playerView.widthAnchor, multiplier: 9.0 / 16.0)
        // Below the controls' hugging so the caption and strip never stretch; the preview takes the slack.
        preferred.priority = UILayoutPriority(UILayoutPriority.defaultLow.rawValue - 10)
        preferred.isActive = true
        playerView.heightAnchor.constraint(greaterThanOrEqualToConstant: 90).isActive = true

        seekPreview(to: startTime)
        updateInfo()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        pausePlayback()
    }

    // MARK: thumbnails

    private func loadThumbnails() {
        let width = strip.trackWidth
        guard let asset = flow.asset, width > 0, abs(width - thumbWidth) > 1 else { return }
        thumbWidth = width
        thumbTask?.cancel()
        let duration = flow.duration
        thumbTask = Task { @MainActor [weak self] in
            let height = VideoPublishFrameStrip.trackHeight
            let aspect = await Self.displayAspect(of: asset)
            let slotWidth = min(110, max(24, height * aspect))
            let count = max(1, Int((width / slotWidth).rounded(.up)))
            self?.strip.prepareSlots(count)
            let times = (0..<count).map { CMTime(seconds: (Double($0) + 0.5) / Double(count) * duration, preferredTimescale: 600) }
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: slotWidth * 3, height: height * 3)
            for await result in generator.images(for: times) {
                if Task.isCancelled { return }
                guard case let .success(requested, image, _) = result else { continue }
                let index = min(count - 1, max(0, Int(requested.seconds / duration * Double(count))))
                self?.strip.setThumbnail(UIImage(cgImage: image), at: index)
            }
        }
    }

    private static func displayAspect(of asset: AVAsset) async -> CGFloat {
        guard let track = try? await asset.loadTracks(withMediaType: .video).first,
              let size = try? await track.load(.naturalSize),
              let transform = try? await track.load(.preferredTransform) else { return 16.0 / 9.0 }
        let rect = CGRect(origin: .zero, size: size).applying(transform)
        guard rect.height > 0 else { return 16.0 / 9.0 }
        return abs(rect.width / rect.height)
    }

    // MARK: strip events

    private func handle(_ event: VideoPublishStripEvent) {
        switch event {
        case let .trim(handle, start, end, _):
            pausePlayback()
            startTime = start
            endTime = end
            flow.trim = try? VideoPublishEditorCore.trimRange(start: start, end: end, duration: flow.duration)
            flow.trimmedURL = nil
            if !flow.coverFromAlbum {
                flow.coverTime = VideoPublishEditorCore.coverTime(flow.coverTime, start: start, end: end, duration: flow.duration)
                strip.coverTime = flow.coverTime
            }
            seekPreview(to: handle == .start ? start : end)
            strip.playhead = handle == .start ? start : end
            updateInfo()
        case let .scrub(time, _):
            pausePlayback()
            seekPreview(to: time)
            updateInfo()
        case let .cover(time, _):
            flow.coverTime = time
            flow.coverFromAlbum = false
            showCoverFrame(at: time)
            updateInfo()
        }
    }

    // MARK: playback

    private func seekPreview(to seconds: Double) {
        player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600),
                     toleranceBefore: CMTime(seconds: 0.05, preferredTimescale: 600),
                     toleranceAfter: CMTime(seconds: 0.05, preferredTimescale: 600))
    }

    @objc private func togglePlayback() {
        guard !isCoverMode, let player else { return }
        if isPlaying { pausePlayback(); return }
        let current = player.currentTime().seconds
        if !(current >= startTime - 0.05 && current < endTime - 0.1) { seekPreview(to: startTime) }
        playButton.isHidden = true
        let interval = CMTime(seconds: 1.0 / 30.0, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            MainActor.assumeIsolated { self?.tick(time.seconds) }
        }
        player.play()
    }

    private func tick(_ seconds: Double) {
        strip.playhead = seconds
        if seconds >= endTime {
            pausePlayback()
            seekPreview(to: startTime)
            strip.playhead = startTime
        }
    }

    private func pausePlayback() {
        if let timeObserver { player?.removeTimeObserver(timeObserver) }
        timeObserver = nil
        player?.pause()
        playButton.isHidden = isCoverMode
    }

    // MARK: mode / cover

    @objc private func modeChanged() {
        pausePlayback()
        let cover = isCoverMode
        strip.mode = cover ? .cover : .trim
        coverImageView.isHidden = !cover
        albumButton.isHidden = !cover
        playButton.isHidden = cover
        strip.showsCoverMarker = !flow.coverFromAlbum
        if cover {
            if flow.coverFromAlbum { coverImageView.image = flow.coverImage } else {
                flow.coverTime = VideoPublishEditorCore.coverTime(flow.coverTime, start: startTime, end: endTime, duration: flow.duration)
                strip.coverTime = flow.coverTime
                showCoverFrame(at: flow.coverTime)
            }
        } else {
            strip.playhead = startTime
            seekPreview(to: startTime)
        }
        updateInfo()
    }

    /// Render the exact JPEG that will be uploaded for this frame.
    private func showCoverFrame(at seconds: Double) {
        guard let asset = flow.asset else { return }
        generation += 1
        let token = generation
        coverTask?.cancel()
        coverTask = Task { @MainActor [weak self] in
            let clamped = min(max(0, seconds), max(0, (self?.flow.duration ?? 0) - 0.01))
            guard let data = try? await VideoPublishEditorCore.frameJPEG(asset: asset, seconds: clamped),
                  let self, self.generation == token, !self.flow.coverFromAlbum else { return }
            if (try? self.flow.setCoverJPEG(data)) != nil { self.flow.coverFrameTime = seconds }
            self.coverImageView.image = UIImage(data: data)
        }
    }

    private func updateInfo() {
        if isCoverMode {
            infoLabel.text = flow.coverFromAlbum ? "封面：相册图片（点画面条可改选视频帧）" : "封面：视频 \(VideoPublishEditorCore.timeLabel(flow.coverTime)) 处的画面"
            return
        }
        let kept = endTime - startTime
        let noOp = startTime <= 0.001 && flow.duration - endTime <= 0.001
        infoLabel.text = noOp
            ? "不剪辑 · 保留完整 \(VideoPublishEditorCore.timeLabel(flow.duration))"
            : "保留 \(VideoPublishEditorCore.timeLabel(kept)) · \(VideoPublishEditorCore.timeLabel(startTime)) – \(VideoPublishEditorCore.timeLabel(endTime))"
    }

    @objc private func pickCover() {
        generation += 1
        coverTask?.cancel()
        var configuration = PHPickerConfiguration(photoLibrary: .shared())
        configuration.filter = .images
        configuration.selectionLimit = 1
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let result = results.first else { return }
        guard let type = result.itemProvider.registeredTypeIdentifiers.compactMap(UTType.init).first(where: { $0.conforms(to: .image) }) else {
            showCoverError(VideoPublishEditorCore.Error.cannotReadImage)
            return
        }
        do {
            let workspace = try flow.prepareWorkspace()
            result.itemProvider.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] url, error in
                guard let self else { return }
                let cover: (data: Data, url: URL)?
                if let url, let data = try? VideoPublishEditorCore.imageJPEG(from: url) {
                    let destination = workspace.appendingPathComponent("cover.jpg")
                    do {
                        try VideoPublishEditorCore.write(data, to: destination)
                        cover = (data, destination)
                    } catch {
                        cover = nil
                    }
                } else {
                    cover = nil
                }
                DispatchQueue.main.async {
                    guard let cover else {
                        self.showCoverError(error ?? VideoPublishEditorCore.Error.cannotReadImage)
                        return
                    }
                    self.flow.coverURL = cover.url
                    self.flow.coverImage = UIImage(data: cover.data)
                    self.flow.coverFromAlbum = true
                    self.strip.showsCoverMarker = false
                    self.coverImageView.image = self.flow.coverImage
                    self.updateInfo()
                }
            }
        } catch {
            showCoverError(error)
        }
    }

    private func showCoverError(_ error: Swift.Error) {
        let alert = UIAlertController(title: "无法设置封面", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default))
        present(alert, animated: true)
    }

    @objc private func nextPressed() {
        pausePlayback()
        flow.trimmedURL = nil
        do {
            flow.trim = try VideoPublishEditorCore.trimRange(start: startTime, end: endTime, duration: flow.duration)
            navigationController?.pushViewController(VideoPublishDetailsViewController(flow: flow), animated: true)
        } catch {
            flow.trim = nil
            let alert = UIAlertController(title: "无法继续", message: error.localizedDescription, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "好", style: .default))
            present(alert, animated: true)
        }
    }
}

@MainActor
private final class VideoPublishDetailsViewController: VideoPublishBaseViewController {
    private enum Field: Int {
        case title, collection, originalTitle, year, premiereDate, rating, genres, tags, studios, people, imdb, tmdb
    }

    private var fields: [Field: UITextField] = [:]
    private let overviewView = UITextView()
    private let libraryButton = UIButton(type: .system)
    private let libraryValue = UILabel()
    private var moreStack: UIStackView?
    private var moreButton: UIButton?
    private var collectionGroup: UIView?
    private var moreExpanded = false

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "详情"
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "下一步", style: .prominent, target: self, action: #selector(nextPressed))
        let (_, stack) = makeScrollStack()
        stack.addArrangedSubview(heading("填写视频详情"))
        stack.addArrangedSubview(heading("只有标题必填，其余都可以留空。", secondary: true))

        addField(.title, label: "标题", placeholder: "必填", to: stack)
        addTextView(label: "简介", placeholder: "可选", to: stack)
        addLibraryPicker(to: stack)
        collectionGroup = addField(.collection, label: "合集", placeholder: "可选", to: stack)

        let moreButton = makeSecondaryButton("更多元数据", action: #selector(toggleMore))
        moreButton.accessibilityIdentifier = "video-publish-more"
        stack.addArrangedSubview(moreButton)
        self.moreButton = moreButton

        let hidden = UIStackView()
        hidden.axis = .vertical
        hidden.spacing = 14
        hidden.isHidden = true
        moreStack = hidden
        stack.addArrangedSubview(hidden)
        addField(.originalTitle, label: "原题", placeholder: "可选", to: hidden)
        addField(.year, label: "年份", placeholder: "1800–2200", to: hidden)
        addField(.premiereDate, label: "首映日", placeholder: "YYYY-MM-DD", to: hidden)
        addField(.rating, label: "分级", placeholder: "可选", to: hidden)
        addField(.genres, label: "类型", placeholder: "逗号分隔", to: hidden)
        addField(.tags, label: "标签", placeholder: "逗号分隔", to: hidden)
        addField(.studios, label: "工作室", placeholder: "逗号分隔", to: hidden)
        addField(.people, label: "人物", placeholder: "逗号分隔（按 Actor）", to: hidden)
        addField(.imdb, label: "IMDb ID", placeholder: "tt0000000", to: hidden)
        addField(.tmdb, label: "TMDb ID", placeholder: "可选", to: hidden)
        applyLibraryKind()
        fields[.title]?.becomeFirstResponder()
    }

    /// Family video libraries (TYDD.VLOG etc.) only take a title and a summary;
    /// movie libraries keep the collection and the extra metadata fields.
    private func applyLibraryKind() {
        let family = flow.library(for: flow.selectedLibraryID)?.isFamily ?? false
        collectionGroup?.isHidden = family
        moreButton?.isHidden = family
        moreStack?.isHidden = family || !moreExpanded
    }

    @discardableResult
    private func addField(_ field: Field, label: String, placeholder: String, to stack: UIStackView) -> UIView {
        let value = valueFor(field)
        let labelView = UILabel()
        labelView.text = label
        labelView.font = .preferredFont(forTextStyle: .subheadline)
        labelView.textColor = .secondaryLabel
        let textField = UITextField()
        textField.borderStyle = .roundedRect
        textField.placeholder = placeholder
        textField.text = value
        textField.tag = field.rawValue
        textField.clearButtonMode = .whileEditing
        textField.autocorrectionType = .no
        textField.addTarget(self, action: #selector(fieldChanged(_:)), for: .editingChanged)
        if field == .year { textField.keyboardType = .numberPad }
        if field == .premiereDate { textField.keyboardType = .numbersAndPunctuation }
        let group = UIStackView(arrangedSubviews: [labelView, textField])
        group.axis = .vertical
        group.spacing = 6
        stack.addArrangedSubview(group)
        fields[field] = textField
        return group
    }

    private func addTextView(label: String, placeholder: String, to stack: UIStackView) {
        let labelView = UILabel()
        labelView.text = label
        labelView.font = .preferredFont(forTextStyle: .subheadline)
        labelView.textColor = .secondaryLabel
        overviewView.font = .preferredFont(forTextStyle: .body)
        overviewView.layer.cornerRadius = 10
        overviewView.layer.borderWidth = 0.5
        overviewView.layer.borderColor = UIColor.separator.cgColor
        overviewView.text = flow.form.overview
        overviewView.backgroundColor = .secondarySystemBackground
        overviewView.heightAnchor.constraint(greaterThanOrEqualToConstant: 100).isActive = true
        overviewView.delegate = self
        if overviewView.text.isEmpty { overviewView.text = placeholder; overviewView.textColor = .placeholderText }
        let group = UIStackView(arrangedSubviews: [labelView, overviewView])
        group.axis = .vertical
        group.spacing = 6
        stack.addArrangedSubview(group)
    }

    private func addLibraryPicker(to stack: UIStackView) {
        let labelView = UILabel()
        labelView.text = "视频库"
        labelView.font = .preferredFont(forTextStyle: .subheadline)
        labelView.textColor = .secondaryLabel
        libraryValue.text = flow.libraryName(for: flow.selectedLibraryID)
        libraryValue.textColor = .label
        libraryValue.numberOfLines = 1
        var configuration = UIButton.Configuration.tinted()
        configuration.title = "选择库"
        configuration.cornerStyle = .medium
        libraryButton.configuration = configuration
        libraryButton.addTarget(self, action: #selector(selectLibrary), for: .touchUpInside)
        let row = UIStackView(arrangedSubviews: [libraryValue, libraryButton])
        row.spacing = 12
        row.alignment = .center
        let group = UIStackView(arrangedSubviews: [labelView, row])
        group.axis = .vertical
        group.spacing = 6
        stack.addArrangedSubview(group)
    }

    private func valueFor(_ field: Field) -> String {
        switch field {
        case .title: return flow.form.title
        case .collection: return flow.form.collection
        case .originalTitle: return flow.form.originalTitle
        case .year: return flow.form.year
        case .premiereDate: return flow.form.premiereDate
        case .rating: return flow.form.rating
        case .genres: return flow.form.genres
        case .tags: return flow.form.tags
        case .studios: return flow.form.studios
        case .people: return flow.form.people
        case .imdb: return flow.form.imdb
        case .tmdb: return flow.form.tmdb
        }
    }

    @objc private func fieldChanged(_ sender: UITextField) {
        guard let field = Field(rawValue: sender.tag) else { return }
        let value = sender.text ?? ""
        switch field {
        case .title: flow.form.title = value; flow.titleEdited = true
        case .collection: flow.form.collection = value
        case .originalTitle: flow.form.originalTitle = value
        case .year: flow.form.year = value
        case .premiereDate: flow.form.premiereDate = value
        case .rating: flow.form.rating = value
        case .genres: flow.form.genres = value
        case .tags: flow.form.tags = value
        case .studios: flow.form.studios = value
        case .people: flow.form.people = value
        case .imdb: flow.form.imdb = value
        case .tmdb: flow.form.tmdb = value
        }
    }

    @objc private func toggleMore(_ sender: UIButton) {
        guard let moreStack else { return }
        moreExpanded.toggle()
        moreStack.isHidden = !moreExpanded
        sender.configuration?.title = moreExpanded ? "收起元数据" : "更多元数据"
    }

    @objc private func selectLibrary() {
        let sheet = UIAlertController(title: "选择视频库", message: nil, preferredStyle: .actionSheet)
        for library in flow.libraries {
            sheet.addAction(UIAlertAction(title: library.name, style: .default) { [weak self] _ in
                guard let self else { return }
                self.flow.selectedLibraryID = library.id
                self.libraryValue.text = library.name
                if !self.flow.titleEdited {
                    self.flow.form.title = self.flow.defaultTitle(for: library.id)
                    self.fields[.title]?.text = self.flow.form.title
                }
                self.applyLibraryKind()
            })
        }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = libraryButton
            popover.sourceRect = libraryButton.bounds
        }
        present(sheet, animated: true)
    }

    @objc private func nextPressed() {
        syncForm()
        if flow.library(for: flow.selectedLibraryID)?.isFamily ?? false {
            flow.form = flow.form.keepingTitleAndOverview()
        }
        do {
            _ = try flow.metadata()
            navigationController?.pushViewController(VideoPublishConfirmViewController(flow: flow), animated: true)
        } catch {
            let alert = UIAlertController(title: "请检查详情", message: error.localizedDescription, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "好", style: .default))
            present(alert, animated: true)
        }
    }

    private func syncForm() {
        for (field, textField) in fields {
            let value = textField.text ?? ""
            switch field {
            case .title: flow.form.title = value
            case .collection: flow.form.collection = value
            case .originalTitle: flow.form.originalTitle = value
            case .year: flow.form.year = value
            case .premiereDate: flow.form.premiereDate = value
            case .rating: flow.form.rating = value
            case .genres: flow.form.genres = value
            case .tags: flow.form.tags = value
            case .studios: flow.form.studios = value
            case .people: flow.form.people = value
            case .imdb: flow.form.imdb = value
            case .tmdb: flow.form.tmdb = value
            }
        }
        flow.form.overview = overviewView.text == "可选" ? "" : overviewView.text
    }
}

extension VideoPublishDetailsViewController: UITextViewDelegate {
    func textViewDidBeginEditing(_ textView: UITextView) {
        if textView.textColor == .placeholderText {
            textView.text = ""
            textView.textColor = .label
        }
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        if textView.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            textView.text = "可选"
            textView.textColor = .placeholderText
        }
    }
}

@MainActor
private final class VideoPublishConfirmViewController: VideoPublishBaseViewController {
    private let coverView = UIImageView()
    private let uploadButton: UIButton
    private let activity = UIActivityIndicatorView(style: .medium)
    private var uploading = false

    override init(flow: VideoPublishEditorFlow) {
        uploadButton = UIButton(type: .system)
        super.init(flow: flow)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "确认上传"
        let (_, stack) = makeScrollStack()
        stack.addArrangedSubview(heading("确认并上传"))
        stack.addArrangedSubview(heading("确认后会交给后台上传队列；本页临时副本在交接或错误后都会清理。", secondary: true))
        coverView.backgroundColor = .secondarySystemBackground
        coverView.contentMode = .scaleAspectFit
        coverView.layer.cornerRadius = 14
        coverView.clipsToBounds = true
        coverView.heightAnchor.constraint(equalToConstant: 210).isActive = true
        stack.addArrangedSubview(coverView)
        Task { [weak self] in
            guard let self, (try? await self.flow.ensureCover()) != nil else { return }
            self.coverView.image = self.flow.coverImage
        }

        let titleText = UILabel()
        titleText.text = flow.form.title
        titleText.font = .preferredFont(forTextStyle: .title2)
        titleText.numberOfLines = 0
        stack.addArrangedSubview(titleText)
        let detail = UILabel()
        detail.text = summaryText()
        detail.textColor = .secondaryLabel
        detail.numberOfLines = 0
        stack.addArrangedSubview(detail)

        var configuration = UIButton.Configuration.filled()
        configuration.title = "确认并上传"
        configuration.image = UIImage(systemName: "arrow.up.circle.fill")
        configuration.imagePadding = 8
        configuration.cornerStyle = .medium
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18)
        uploadButton.configuration = configuration
        uploadButton.addTarget(self, action: #selector(uploadPressed), for: .touchUpInside)
        stack.addArrangedSubview(uploadButton)
        activity.hidesWhenStopped = true
        stack.addArrangedSubview(activity)
    }

    private func summaryText() -> String {
        let trimText: String
        if let trim = flow.trim {
            trimText = "剪辑：保留 \(timeLabel(trim.start)) – \(timeLabel(trim.end))"
        } else {
            trimText = "剪辑：不剪辑，直接使用原视频副本"
        }
        return "文件：\(flow.displayFileName)\n视频库：\(flow.libraryName(for: flow.selectedLibraryID))\n\(trimText)\n封面：\(flow.coverFromAlbum ? "相册图片" : "视频 \(timeLabel(flow.coverTime)) 处的画面")"
    }

    private func timeLabel(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let seconds = total % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, seconds) : String(format: "%d:%02d", minutes, seconds)
    }

    @objc private func uploadPressed() {
        guard !uploading else { return }
        uploading = true
        uploadButton.isEnabled = false
        navigationItem.leftBarButtonItem?.isEnabled = false
        navigationController?.isModalInPresentation = true
        navigationController?.interactivePopGestureRecognizer?.isEnabled = false
        uploadButton.configuration?.title = "正在准备…"
        activity.startAnimating()
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let metadata = try flow.metadata()
                let movie = try await flow.prepareSubmitMovie()
                let cover = try await flow.ensureCover()
                try await flow.submit(movie.url, movie.name, cover, flow.selectedLibraryID, metadata)
                flow.finish()
            } catch {
                uploading = false
                uploadButton.isEnabled = true
                navigationItem.leftBarButtonItem?.isEnabled = true
                navigationController?.isModalInPresentation = false
                navigationController?.interactivePopGestureRecognizer?.isEnabled = true
                uploadButton.configuration?.title = "确认并上传"
                activity.stopAnimating()
                flow.fatalError(error, from: self)
            }
        }
    }
}
