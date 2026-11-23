import AppIntents
import Foundation
import UIKit
import UniformTypeIdentifiers

/// 快捷指令传进来的文件：先拷到 App 自己的缓存目录，再交给网页（经桥分块读）或直接上传。
struct StagedMedia {
    let id: String
    let url: URL
    let name: String
    let mime: String
    let size: Int64

    var ref: [String: Any] { ["id": id, "name": name, "mime": mime, "size": size, "kind": mime.hasPrefix("video/") ? "video" : (mime.hasPrefix("image/") ? "image" : "file")] }
}

enum IntentMediaStore {
    static var root: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("nweb-intent-media", isDirectory: true)
    }

    /// 把快捷指令给的文件落到缓存目录。超过一天没被取走的旧文件顺手清掉。
    static func stage(_ files: [IntentFile]) throws -> [StagedMedia] {
        purge(olderThan: 24 * 3600)
        return try files.map { try stage($0) }
    }

    static func stage(_ file: IntentFile) throws -> StagedMedia {
        let fm = FileManager.default
        let id = UUID().uuidString.lowercased()
        let dir = root.appendingPathComponent(id, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let type = file.type ?? UTType(filenameExtension: (file.filename as NSString).pathExtension) ?? .data
        var name = file.filename.isEmpty ? "file" : file.filename
        if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension { name += "." + ext }
        let dest = dir.appendingPathComponent("data")
        if let src = file.fileURL {
            let scoped = src.startAccessingSecurityScopedResource()
            defer { if scoped { src.stopAccessingSecurityScopedResource() } }
            try fm.copyItem(at: src, to: dest)
        } else {
            try file.data.write(to: dest)
        }
        let size = (try? fm.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.int64Value ?? 0
        return StagedMedia(id: id, url: dest, name: name, mime: type.preferredMIMEType ?? "application/octet-stream", size: size)
    }

    static func remove(_ ids: [String]) {
        for id in ids where !id.contains("/") && !id.contains("..") {
            try? FileManager.default.removeItem(at: root.appendingPathComponent(id, isDirectory: true))
        }
    }

    static func purge(olderThan seconds: TimeInterval) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for u in items {
            let d = (try? u.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if Date().timeIntervalSince(d) > seconds { try? fm.removeItem(at: u) }
        }
    }
}

/// 快捷指令 → 网页 的「信箱」。
///
/// 为什么是信箱而不是直接发事件：动作可能在 App 还没启动、网页还没加载、或者正在重新加载时到来。
/// 所以原生先把请求放进信箱，再发一个事件提醒；网页在「启动完成并已登录」时、以及每次收到提醒时来取。
///
/// 网页侧（由前端那条线实现，本文件不改网页）：
///   - 事件：`nwebnative`，detail = {type:'intent.pending', payload:{count}}
///   - 取：  `NWEB_NATIVE_CALL('intent.take')` → {items:[{id, type, payload, createdAt}]}（取走即从信箱删除）
///   - 读文件：`NWEB_NATIVE_CALL('intent.media.read', {id, offset, length})` → {base64, offset, length, size, eof}
///   - 用完：`NWEB_NATIVE_CALL('intent.media.release', {ids:[…]})`
///   - 回执（可选）：`NWEB_NATIVE_CALL('intent.done', {id, ok, error})`
/// 完整契约见 ios/SHORTCUTS.md「网页侧要接的东西」。
@MainActor
final class IntentInbox {
    static let shared = IntentInbox()

    private init() {}

    struct Item {
        let id: String
        let type: String
        let payload: [String: Any]
        let createdAt: Date
        let fallbackPath: String?
        var fallbackDone = false
    }

    private(set) var items: [Item] = []
    private(set) var media: [String: StagedMedia] = [:]
    private(set) var lastDone: [String: Any] = [:]
    private weak var shareReader: WebViewController?
    private var sharedHandoffs: [String: IntentInboxDiskItem] = [:]
    /// 网页没在这段时间内来取、且这件事有「退路地址」时，外壳自己导航过去（网页还没接信箱时也能用的那部分）。
    static let fallbackDelay: TimeInterval = 3

    @discardableResult
    func post(type: String, payload: [String: Any], media staged: [StagedMedia] = [], fallbackPath: String? = nil) -> String {
        items.removeAll { Date().timeIntervalSince($0.createdAt) > 600 }       // 十分钟没人取就作废
        let id = "i" + UUID().uuidString.lowercased().prefix(12)
        for m in staged { media[m.id] = m }
        items.append(Item(id: id, type: type, payload: payload, createdAt: Date(), fallbackPath: fallbackPath))
        NSLog("[NWEB intents] inbox + %@ (%ld pending, %ld media)", type, items.count, staged.count)
        notify()
        if fallbackPath != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.fallbackDelay) { [weak self] in self?.runFallback(id) }
        }
        return id
    }

    private func notify() {
        guard let host = NWEBHost.controller() else { return }
        host.emit("intent.pending", ["count": items.count])
        // The current web build predates the generic intent.take consumer.
        // Install a narrow Share-in consumer when a host page is available;
        // it only drains `source: share-in` items and leaves Shortcuts items
        // for the existing contract.
        installWebConsumer(on: host)
    }

    private func runFallback(_ id: String) {
        guard let i = items.firstIndex(where: { $0.id == id }), !items[i].fallbackDone, let path = items[i].fallbackPath else { return }
        items[i].fallbackDone = true
        guard let host = NWEBHost.controller() else { return }
        NSLog("[NWEB intents] inbox item %@ not taken; navigating to fallback path", id)
        // 目标和当前页只差井号后面那段时，WebKit 不会重新加载，而前端只在启动时读地址：所以补一次重新加载。
        let before = host.webView.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        host.loadServer(channel: ShellConfig.channel, path: path)
        let target = URLComponents(url: ShellConfig.url(for: ShellConfig.channel, path: path), resolvingAgainstBaseURL: false)
        if let before, let target, before.host == target.host, before.path == target.path, before.query == target.query, target.fragment != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { host.webView.reload() }
        }
    }

    func take() -> [[String: Any]] {
        let out = items.map { ["id": $0.id, "type": $0.type, "payload": $0.payload, "createdAt": ISO8601DateFormatter().string(from: $0.createdAt)] as [String: Any] }
        items.removeAll()
        return out
    }

    // A share stays visible across takes and document reloads until its draft receipt arrives.
    private func takeShare(on host: WebViewController?) -> [[String: Any]] {
        guard let host, shareReader == nil || shareReader === host,
              let group = Bundle.main.object(forInfoDictionaryKey: "NWEBShareInAppGroup") as? String,
              let container = IntentInboxDisk.groupContainer(identifier: group) else { return [] }
        // Two iPad windows can receive the same foreground notification.
        let pending = IntentInboxDisk.pending(in: container)
        if !pending.isEmpty { shareReader = host }
        return pending.map { item in
            let hostID = "i" + item.id
            sharedHandoffs[hostID] = item
            var payload = item.payload
            payload["source"] = "share-in"
            payload["media"] = item.media.map { part in
                let staged = StagedMedia(id: part.id, url: item.fileURL(for: part), name: part.name,
                                         mime: part.mime, size: part.size)
                media[part.id] = staged
                return staged.ref
            }
            return ["id": hostID, "type": item.type, "payload": payload,
                    "createdAt": ISO8601DateFormatter().string(from: item.createdAt)]
        }
    }

    private func releaseShare(_ id: String) {
        guard let item = sharedHandoffs.removeValue(forKey: id) else { return }
        for part in item.media { media[part.id] = nil }
        if sharedHandoffs.isEmpty { shareReader = nil }
    }

    // A replaced page cannot finish its outstanding reads. Keep their disk entries for retry.
    func sharePageDidNavigate(on host: WebViewController) {
        guard shareReader === host else { return }
        for id in Array(sharedHandoffs.keys) { releaseShare(id) }
    }

    /// Called by the host after a web document finishes loading, and again
    /// opportunistically when the inbox emits an event.  The injected code
    /// opens the existing post composer, appends shared text to its current
    /// draft, streams media through this bridge, and leaves the user at the
    /// publish button.  It never calls the publish action itself.
    func installWebConsumer(on host: WebViewController? = nil) {
        guard let host = host ?? NWEBHost.controller() else { return }
        guard let group = Bundle.main.object(forInfoDictionaryKey: "NWEBShareInAppGroup") as? String,
              IntentInboxDisk.groupContainer(identifier: group) != nil,
              let url = host.webView.url,
              let scheme = url.scheme, let hostname = url.host,
              ShellConfig.isAppOrigin(scheme: scheme, host: hostname, port: url.port) else { return }
        host.webView.evaluateJavaScript(Self.shareConsumerScript, completionHandler: nil)
    }

    private static let shareConsumerScript = #"""
    (function () {
      if (window.__nwebShareConsumerDrain) {
        window.__nwebShareConsumerDrain();
        return;
      }

      const call = (type, payload = {}) => window.NWEB_NATIVE_CALL(type, payload);
      const fileIDs = new WeakMap();
      const textReceipts = new WeakMap();
      let running;
      function signedInUser() {
        const classes = document.documentElement.classList;
        const api = window.API;
        if (classes.contains('booting') || classes.contains('signedout') || classes.contains('guest') ||
            !api || !api.live || api.offline || typeof api.me !== 'function') return null;
        return api.me()?.id || null;
      }

      function ready(owner) {
        return owner && signedInUser() === owner && typeof window.compose === 'function' &&
          typeof window.plsFiles === 'function' && !window.CP?.edit && !window.CP?.busy;
      }

      async function readFile(part, owner) {
        const chunks = [];
        let offset = 0;
        do {
          if (!ready(owner)) throw new Error('share_session_changed');
          const r = await call('intent.media.read', {id: part.id, offset, length: 4194304});
          const chunk = Uint8Array.from(atob(r.base64), ch => ch.charCodeAt(0));
          if (r.offset !== offset || r.size !== part.size || r.length !== chunk.length ||
              (!chunk.length && !r.eof)) throw new Error('share_incomplete_read');
          chunks.push(chunk);
          offset += chunk.length;
          if (offset > part.size || r.eof !== (offset === part.size)) throw new Error('share_size_mismatch');
        } while (offset < part.size);
        const file = new File(chunks, part.name, {type: part.mime});
        fileIDs.set(file, part.id);
        return file;
      }

      function appendText(draft, itemID, text) {
        if (!text || textReceipts.get(draft)?.has(itemID)) return;
        const view = draft.ed?.view;
        if (view) {
          const doc = view.state.doc;
          const addition = (doc.textContent ? '\n' : '') + text;
          view.dispatch(view.state.tr.insertText(addition, doc.content.size));
          if (view.state.doc === doc || !view.state.doc.textContent.endsWith(text)) throw new Error('share_text_missing');
        } else {
          const input = document.getElementById('cpt');
          if (!input) throw new Error('share_editor_missing');
          const next = (input.value ? input.value + '\n' : '') + text;
          input.value = next;
          draft.text = next;
          input.dispatchEvent(new Event('input', {bubbles: true}));
          if (input.value !== next) throw new Error('share_text_missing');
        }
        if (!textReceipts.has(draft)) textReceipts.set(draft, new Set());
        textReceipts.get(draft).add(itemID);
      }

      function draftMediaIDs(draft) {
        return new Set(draft.atts.map(att => fileIDs.get(att.file)));
      }

      async function deliver(item, owner) {
        const {media, text} = item.payload;
        const previous = window.CP;
        const present = previous ? draftMediaIDs(previous) : new Set();
        const missing = media.filter(part => !present.has(part.id));
        const files = await Promise.all(missing.map(part => readFile(part, owner)));
        if (!ready(owner) || window.CP !== previous) return false;
        if (files.length) window.plsFiles(files);
        else if (!previous) window.compose();
        const draft = window.CP;
        if (!draft || (previous && draft !== previous) || !ready(owner)) return false;
        appendText(draft, item.id, text);
        const attached = draftMediaIDs(draft);
        const receivedMediaIDs = media.map(part => part.id).filter(id => attached.has(id));
        if (receivedMediaIDs.length === media.length && window.CP === draft && ready(owner)) {
          await call('intent.done', {id: item.id, ok: true, receivedMediaIDs});
          return true;
        }
        return false;
      }

      async function consume(owner) {
        const {items} = await call('intent.share.take');
        for (const item of items) {
          try {
            if (ready(owner) && await deliver(item, owner)) continue;
          } catch (_) { /* A failed receipt leaves the share on disk. */ }
          await call('intent.done', {id: item.id, ok: false}).catch(() => {});
        }
      }

      function drain() {
        const owner = signedInUser();
        if (!running && ready(owner) && typeof window.NWEB_NATIVE_CALL === 'function') {
          running = consume(owner).catch(() => {}).finally(() => { running = null; });
        }
        return running;
      }

      // NWEB's gate toggles guest/signedout on <html> after in-page login.
      // The booting class is removed after session initialization has finished.
      let lastOwner = signedInUser();
      new MutationObserver(() => {
        const owner = signedInUser();
        if (owner === lastOwner) return;
        lastOwner = owner;
        if (owner) Promise.resolve(running).then(drain);
      }).observe(document.documentElement, {attributes: true, attributeFilter: ['class']});
      addEventListener('nwebnative', event => {
        if (event.detail?.type === 'intent.pending') drain();
      });
      window.__nwebShareConsumerDrain = drain;
      drain();
    })();
    """#

    // MARK: 桥（由 NativeBridge 的 default 分支转过来）

    /// 认识这个消息就处理并返回 true；不认识返回 false（NativeBridge 继续回 unknown_type）。
    func handleBridge(type: String, payload: [String: Any], host: WebViewController? = nil, reply: @escaping (Any) -> Void, fail: @escaping (String) -> Void) -> Bool {
        switch type {
        case "intent.take":
            reply(["items": take()])
        case "intent.share.take":
            reply(["items": takeShare(on: host)])
        case "intent.media.read":
            guard let id = payload["id"] as? String, let m = media[id] else { fail("no_such_media"); return true }
            let offset = max(0, (payload["offset"] as? NSNumber)?.int64Value ?? 0)
            let length = min(max(1, (payload["length"] as? NSNumber)?.intValue ?? (1 << 20)), 4 << 20)   // 一次最多 4 MB
            let url = m.url, size = m.size
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let handle = try FileHandle(forReadingFrom: url)
                    defer { try? handle.close() }
                    try handle.seek(toOffset: UInt64(offset))
                    let data = try handle.read(upToCount: length) ?? Data()
                    let base64 = data.base64EncodedString()
                    DispatchQueue.main.async {
                        reply(["base64": base64, "offset": offset, "length": data.count, "size": size, "eof": offset + Int64(data.count) >= size])
                    }
                } catch {
                    DispatchQueue.main.async { fail("media_read_failed") }
                }
            }
        case "intent.media.release":
            let ids = payload["ids"] as? [String] ?? []
            ids.forEach { media[$0] = nil }
            IntentMediaStore.remove(ids)
            reply(["released": ids.count])
        case "intent.done":
            lastDone = payload
            if let id = payload["id"] as? String, let item = sharedHandoffs[id] {
                guard let host, shareReader === host else { fail("share_reader_changed"); return true }
                if payload["ok"] as? Bool == true {
                    do {
                        try item.acknowledge(receivedMediaIDs: payload["receivedMediaIDs"] as? [String])
                    } catch {
                        fail("share_receipt_failed")
                        return true
                    }
                }
                releaseShare(id)
            }
            reply([:] as [String: Any])
        case "intent.debug":
            #if DEBUG
            Task { reply(await IntentDebug.run(payload)) }
            #else
            fail("unknown_type")
            #endif
        default:
            return false
        }
        return true
    }
}
