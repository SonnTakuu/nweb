import UIKit
import UniformTypeIdentifiers

/// Share Extension entry point.  The extension does not try to log in or
/// call NWEB: it copies the provider's files to the App Group inbox and lets
/// the containing app's existing `intent.*` bridge finish the import.
final class ShareInViewController: UIViewController {
    private var started = false
    private let statusLabel = UILabel()

    private func message(_ zh: String, _ ja: String, _ en: String) -> String {
        let lang = Locale.preferredLanguages.first ?? "en"
        return lang.hasPrefix("zh") ? zh : lang.hasPrefix("ja") ? ja : en
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        statusLabel.text = message("正在准备动态草稿…", "投稿の下書きを準備しています…", "Preparing a post draft…")
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            statusLabel.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { @MainActor in await ingest() }
    }

    private struct CollectedShare {
        var text: [String] = []
        var files: [IntentInboxDiskFile] = []
    }

    private enum ShareError: Error {
        case noGroup
        case noContent
        case unsupportedItem
        case provider(Error)
    }

    private func ingest() async {
        do {
            guard let group = Bundle.main.object(forInfoDictionaryKey: "NWEBShareInAppGroup") as? String,
                  let container = IntentInboxDisk.groupContainer(identifier: group) else { throw ShareError.noGroup }
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: directory) }
            let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
            let collected = try await collect(inputItems, in: directory)
            guard !collected.text.isEmpty || !collected.files.isEmpty else { throw ShareError.noContent }

            let payload: [String: Any] = [
                "mode": "open",
                "text": collected.text.joined(separator: "\n"),
                "tags": [],
                "location": NSNull(),
                "usePhotoLocation": false,
                "visibility": NSNull(),
                "source": "share-in",
            ]
            _ = try IntentInboxDisk.stage(in: container, type: "intent.compose", payload: payload, files: collected.files)
            extensionContext?.completeRequest(returningItems: nil)
        } catch {
            statusLabel.text = message("无法导入分享内容", "共有項目を読み込めませんでした", "Could not import the shared item")
            let ns = NSError(domain: "NWEBShareIn", code: 1,
                             userInfo: [NSLocalizedDescriptionKey: String(describing: error)])
            extensionContext?.cancelRequest(withError: ns)
        }
    }

    private func collect(_ items: [NSExtensionItem], in directory: URL) async throws -> CollectedShare {
        var out = CollectedShare()
        for item in items {
            for provider in item.attachments ?? [] {
                guard let type = Self.preferredType(for: provider) else { throw ShareError.unsupportedItem }
                if UTType(type)?.conforms(to: .plainText) == true || type == UTType.text.identifier {
                    let value = try await Self.loadString(provider)
                    if !value.isEmpty { out.text.append(value) }
                    continue
                }
                if type == UTType.url.identifier {
                    let value = try await Self.loadURL(provider)
                    if let value { out.text.append(value.absoluteString) }
                    continue
                }

                let source = try await Self.copyRepresentation(provider, type: type, in: directory)
                let uti = UTType(filenameExtension: source.pathExtension) ?? UTType(type) ?? .data
                let mime = uti.preferredMIMEType ?? "application/octet-stream"
                let kind = uti.conforms(to: .image) ? "image" : (uti.conforms(to: .movie) ? "video" : "file")
                let name = provider.suggestedName ?? (uti.preferredFilenameExtension.map { "shared.\($0)" } ?? "shared-file")
                let id = "m" + UUID().uuidString.lowercased()
                out.files.append(IntentInboxDiskFile(id: id, name: name, mime: mime, kind: kind, sourceURL: source))
            }
        }
        return out
    }

    private static func preferredType(for provider: NSItemProvider) -> String? {
        let registered = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        for category: UTType in [.image, .movie, .fileURL, .url, .plainText, .text, .data] {
            if let type = registered.first(where: { $0.conforms(to: category) }) { return type.identifier }
        }
        return nil
    }

    private static func copyRepresentation(_ provider: NSItemProvider, type: String, in directory: URL) async throws -> URL {
        func copy(_ url: URL) throws -> URL {
            let local = directory.appendingPathComponent(UUID().uuidString).appendingPathExtension(url.pathExtension)
            try FileManager.default.copyItem(at: url, to: local)
            return local
        }
        if type == UTType.fileURL.identifier {
            guard let file = try await loadURL(provider), file.isFileURL else { throw ShareError.unsupportedItem }
            let scoped = file.startAccessingSecurityScopedResource()
            defer { if scoped { file.stopAccessingSecurityScopedResource() } }
            return try copy(file)
        }
        return try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                guard let url else {
                    continuation.resume(throwing: error ?? ShareError.unsupportedItem)
                    return
                }
                continuation.resume(with: Result { try copy(url) })
            }
        }
    }

    private static func loadString(_ provider: NSItemProvider) async throws -> String {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
            provider.loadObject(ofClass: NSString.self) { object, error in
                if let error { continuation.resume(throwing: ShareError.provider(error)) }
                else if let text = object as? NSString { continuation.resume(returning: text as String) }
                else { continuation.resume(throwing: ShareError.unsupportedItem) }
            }
        }
    }

    private static func loadURL(_ provider: NSItemProvider) async throws -> URL? {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL?, Error>) in
            provider.loadObject(ofClass: NSURL.self) { object, error in
                if let error { continuation.resume(throwing: ShareError.provider(error)) }
                else { continuation.resume(returning: (object as? NSURL) as URL?) }
            }
        }
    }
}
