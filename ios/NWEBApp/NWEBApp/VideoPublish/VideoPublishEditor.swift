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
    var currentTime: Double = 0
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
        currentTime = 0
        trim = nil
        trimmedURL = nil
        coverURL = nil
        coverImage = nil
        form = VideoPublishMetaForm(title: Self.defaultTitle(for: displayFileName))
    }

    static func defaultTitle(for name: String) -> String {
        let base = (name as NSString).deletingPathExtension
        return String(base.prefix(200))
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

    func ensureCover() async throws -> URL {
        if let coverURL, FileManager.default.fileExists(atPath: coverURL.path) { return coverURL }
        guard let asset else { throw VideoPublishEditorCore.Error.cannotReadFrame }
        let seconds = min(max(0, currentTime), max(0, duration - 0.01))
        let data = try await VideoPublishEditorCore.frameJPEG(asset: asset, seconds: seconds)
        return try setCoverJPEG(data)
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

@MainActor
private final class VideoPublishTrimViewController: VideoPublishBaseViewController, PHPickerViewControllerDelegate {
    private let preview = UIImageView()
    private let startSlider = UISlider()
    private let endSlider = UISlider()
    private let frameSlider = UISlider()
    private let startLabel = UILabel()
    private let endLabel = UILabel()
    private let framePositionLabel = UILabel()
    private let rangeLabel = UILabel()
    private let coverStatus = UILabel()
    private let useFrameButton: UIButton
    private let pickCoverButton: UIButton
    private var playerViewController: AVPlayerViewController?
    private var frameTask: Task<Void, Never>?
    private var latestFrameData: Data?
    private var latestFrameTime: Double = 0
    private var generation = 0

    override init(flow: VideoPublishEditorFlow) {
        useFrameButton = UIButton(type: .system)
        pickCoverButton = UIButton(type: .system)
        super.init(flow: flow)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    deinit { frameTask?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "剪辑与封面"
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "下一步", style: .prominent, target: self, action: #selector(nextPressed))

        let (_, stack) = makeScrollStack()
        preview.contentMode = .scaleAspectFit
        preview.backgroundColor = .secondarySystemBackground
        preview.layer.cornerRadius = 14
        preview.clipsToBounds = true
        preview.heightAnchor.constraint(equalToConstant: 210).isActive = true
        stack.addArrangedSubview(preview)
        addPlayerIfPossible(to: stack)

        stack.addArrangedSubview(heading("剪头尾", secondary: false))
        let trimHint = heading("拖动两条时间轴。完整范围会直接使用原视频，不重新导出。", secondary: true)
        stack.addArrangedSubview(trimHint)
        configureSlider(startSlider, value: 0)
        configureSlider(endSlider, value: Float(flow.duration))
        startLabel.textColor = .secondaryLabel
        endLabel.textColor = .secondaryLabel
        let startRow = UIStackView(arrangedSubviews: [heading("开始", secondary: true), startSlider, startLabel])
        startRow.spacing = 10
        startRow.alignment = .center
        let endRow = UIStackView(arrangedSubviews: [heading("结束", secondary: true), endSlider, endLabel])
        endRow.spacing = 10
        endRow.alignment = .center
        stack.addArrangedSubview(startRow)
        stack.addArrangedSubview(endRow)
        rangeLabel.textColor = .secondaryLabel
        rangeLabel.numberOfLines = 0
        stack.addArrangedSubview(rangeLabel)

        stack.addArrangedSubview(heading("封面", secondary: false))
        coverStatus.text = "拖动独立的取帧滑块预览画面，再选择使用当前帧，或从系统相册选择图片。"
        coverStatus.textColor = .secondaryLabel
        coverStatus.numberOfLines = 0
        stack.addArrangedSubview(coverStatus)
        configureSlider(frameSlider, value: 0)
        framePositionLabel.textColor = .secondaryLabel
        let frameRow = UIStackView(arrangedSubviews: [heading("取帧位置", secondary: true), frameSlider, framePositionLabel])
        frameRow.spacing = 10
        frameRow.alignment = .center
        stack.addArrangedSubview(frameRow)
        var frameConfiguration = UIButton.Configuration.tinted()
        frameConfiguration.title = "使用当前帧"
        frameConfiguration.image = UIImage(systemName: "camera.metering.center.weighted")
        frameConfiguration.imagePadding = 8
        frameConfiguration.cornerStyle = .medium
        useFrameButton.configuration = frameConfiguration
        useFrameButton.addTarget(self, action: #selector(useCurrentFrame), for: .touchUpInside)
        stack.addArrangedSubview(useFrameButton)
        var coverConfiguration = UIButton.Configuration.tinted()
        coverConfiguration.title = "从系统相册选择图片"
        coverConfiguration.image = UIImage(systemName: "photo.on.rectangle")
        coverConfiguration.imagePadding = 8
        coverConfiguration.cornerStyle = .medium
        pickCoverButton.configuration = coverConfiguration
        pickCoverButton.addTarget(self, action: #selector(pickCover), for: .touchUpInside)
        stack.addArrangedSubview(pickCoverButton)

        startSlider.addTarget(self, action: #selector(sliderChanged), for: .valueChanged)
        endSlider.addTarget(self, action: #selector(sliderChanged), for: .valueChanged)
        frameSlider.addTarget(self, action: #selector(frameSliderChanged), for: .valueChanged)
        updateTrimUI()
        frameSliderChanged()
    }

    private func addPlayerIfPossible(to stack: UIStackView) {
        guard let sourceURL = flow.sourceURL else { return }
        let player = AVPlayer(url: sourceURL)
        player.isMuted = true
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = true
        controller.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(controller)
        stack.addArrangedSubview(controller.view)
        controller.view.heightAnchor.constraint(equalToConstant: 220).isActive = true
        controller.didMove(toParent: self)
        playerViewController = controller
    }

    private func configureSlider(_ slider: UISlider, value: Float) {
        slider.minimumValue = 0
        slider.maximumValue = max(1, Float(flow.duration))
        slider.value = min(slider.maximumValue, value)
        slider.minimumTrackTintColor = view.tintColor
    }

    @objc private func sliderChanged() {
        let minimumGap: Float = min(1, max(0.1, Float(flow.duration) / 10))
        if startSlider.value > endSlider.value - minimumGap {
            if startSlider.isTracking {
                startSlider.value = max(0, endSlider.value - minimumGap)
            } else {
                endSlider.value = min(endSlider.maximumValue, startSlider.value + minimumGap)
            }
        }
        let start = Double(startSlider.value)
        let end = Double(endSlider.value)
        // A changed trim can never reuse a previous passthrough output.  The
        // optional result is intentionally assigned even when the range is the
        // full movie (nil = no trim), rather than leaving an old trim behind.
        do {
            flow.trim = try VideoPublishEditorCore.trimRange(start: start, end: end, duration: flow.duration)
        } catch {
            flow.trim = nil
        }
        flow.trimmedURL = nil
        updateTrimUI()
    }

    @objc private func frameSliderChanged() {
        let seconds = Double(frameSlider.value)
        flow.currentTime = seconds
        framePositionLabel.text = Self.timeLabel(seconds)
        requestFrame(at: seconds)
    }

    private func updateTrimUI() {
        let start = Double(startSlider.value)
        let end = Double(endSlider.value)
        startLabel.text = Self.timeLabel(start)
        endLabel.text = Self.timeLabel(end)
        let kept = max(0, end - start)
        let noOp = start <= 0.001 && flow.duration - end <= 0.001
        rangeLabel.text = noOp ? "不剪辑 · 保留 \(Self.timeLabel(flow.duration))" : "保留 \(Self.timeLabel(kept))（\(Self.timeLabel(start)) – \(Self.timeLabel(end))）"
    }

    private static func timeLabel(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let seconds = total % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, seconds) : String(format: "%d:%02d", minutes, seconds)
    }

    private func requestFrame(at seconds: Double) {
        guard let asset = flow.asset else { return }
        generation += 1
        let token = generation
        frameTask?.cancel()
        // Do not let a tap during the next decode submit the previous frame.
        latestFrameData = nil
        useFrameButton.isEnabled = false
        frameTask = Task { @MainActor [weak self] in
            do {
                let data = try await VideoPublishEditorCore.frameJPEG(asset: asset, seconds: min(max(0, seconds), max(0, self?.flow.duration ?? 0)))
                guard let self, self.generation == token else { return }
                self.latestFrameData = data
                self.latestFrameTime = seconds
                self.preview.image = UIImage(data: data)
                self.useFrameButton.isEnabled = true
            } catch {
                // A single bad frame should not lose the selected video.  The
                // confirmation step will retry and report a fatal error only
                // if no cover can be produced at all.
            }
        }
    }

    @objc private func useCurrentFrame() {
        guard let data = latestFrameData else {
            requestFrame(at: flow.currentTime)
            return
        }
        do {
            _ = try flow.setCoverJPEG(data)
            flow.currentTime = latestFrameTime
            frameSlider.value = Float(latestFrameTime)
            framePositionLabel.text = Self.timeLabel(latestFrameTime)
            coverStatus.text = "已选择视频帧（\(Self.timeLabel(latestFrameTime))）作为封面。"
        } catch {
            flow.cleanup()
            flow.fatalError(error, from: self)
        }
    }

    @objc private func pickCover() {
        generation += 1
        frameTask?.cancel()
        latestFrameData = nil
        useFrameButton.isEnabled = false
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
                    self.coverStatus.text = "已从系统相册选择 JPEG 封面。"
                    self.preview.image = self.flow.coverImage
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
        let start = Double(startSlider.value)
        let end = Double(endSlider.value)
        flow.trimmedURL = nil
        do {
            flow.trim = try VideoPublishEditorCore.trimRange(start: start, end: end, duration: flow.duration)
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
        addField(.collection, label: "合集", placeholder: "可选", to: stack)

        let moreButton = makeSecondaryButton("更多元数据", action: #selector(toggleMore))
        moreButton.accessibilityIdentifier = "video-publish-more"
        stack.addArrangedSubview(moreButton)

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
        fields[.title]?.becomeFirstResponder()
    }

    private func addField(_ field: Field, label: String, placeholder: String, to stack: UIStackView) {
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

    @objc private func toggleMore(_ sender: UIButton) {
        guard let moreStack else { return }
        moreStack.isHidden.toggle()
        sender.configuration?.title = moreStack.isHidden ? "更多元数据" : "收起元数据"
    }

    @objc private func selectLibrary() {
        let sheet = UIAlertController(title: "选择视频库", message: nil, preferredStyle: .actionSheet)
        for library in flow.libraries {
            sheet.addAction(UIAlertAction(title: library.name, style: .default) { [weak self] _ in
                self?.flow.selectedLibraryID = library.id
                self?.libraryValue.text = library.name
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
        coverView.image = flow.coverImage
        coverView.backgroundColor = .secondarySystemBackground
        coverView.contentMode = .scaleAspectFit
        coverView.layer.cornerRadius = 14
        coverView.clipsToBounds = true
        coverView.heightAnchor.constraint(equalToConstant: 210).isActive = true
        stack.addArrangedSubview(coverView)
        if flow.coverImage == nil {
            Task { [weak self] in
                guard let self, (try? await self.flow.ensureCover()) != nil else { return }
                self.coverView.image = self.flow.coverImage
            }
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
        return "文件：\(flow.displayFileName)\n视频库：\(flow.libraryName(for: flow.selectedLibraryID))\n\(trimText)\n封面：JPEG"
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
