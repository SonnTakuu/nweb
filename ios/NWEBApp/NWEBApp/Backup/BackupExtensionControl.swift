import Foundation
import Photos
import UIKit

/// 苹果的「照片后台上传扩展」（PhotoKit Background Resource Upload，iOS 26.1 起；我们只用 iOS 27 的新协议）在 App 这一侧的开关。
/// 扩展本身在 NWEBBackupUpload 目标里。说明见 ios/BACKUP.md；服务器要求见 nweb-backend/docs/17-照片后台上传-服务端要求.md。
///
/// 扩展拿不到网页的 Cookie，所以 App 先向 NWEB 后端换一把**设备备份令牌**（只能调 /api/photos/backup/*），
/// 和扩展需要的一点设置一起放进 App 与扩展**共享的钥匙串分组**（Info.plist 的 NWEBSharedKeychainGroup）。
/// 没有共享分组（模拟器的未签名构建、或签名不支持）时启用会失败并说清原因，不影响驱动 A。
enum BackupExtensionControl {
    static let service = "nweb.backup.device"

    /// 这个安装包里有没有扩展、系统版本够不够（iOS 27）。
    static var available: Bool {
        guard #available(iOS 27.0, *) else { return false }
        return bundledExtensionURL != nil
    }

    static var bundledExtensionURL: URL? {
        let fm = FileManager.default
        for dir in ["Extensions", "PlugIns"] {
            let u = Bundle.main.bundleURL.appendingPathComponent(dir)
            if let items = try? fm.contentsOfDirectory(at: u, includingPropertiesForKeys: nil),
               let ext = items.first(where: { $0.lastPathComponent.hasPrefix("NWEBBackupUpload") }) { return ext }
        }
        return nil
    }

    /// 扩展已启用：驱动 A 只在前台排上传（13 §5.4）。
    static var isActive: Bool {
        guard #available(iOS 27.0, *), available else { return false }
        return PHPhotoLibrary.shared().uploadJobExtensionEnabled
    }

    /// 扩展打包时写死的上传根地址（扩展 Info.plist 的 BackgroundUploadURLBase）。
    static var uploadBase: String? {
        guard let u = bundledExtensionURL, let b = Bundle(url: u) else { return nil }
        return b.object(forInfoDictionaryKey: "BackgroundUploadURLBase") as? String
    }

    static func statusInfo() -> [String: Any] {
        var d: [String: Any] = ["available": available, "enabled": isActive, "uploadBase": uploadBase ?? NSNull(),
                                "requires": "full_library_access", "keychainGroup": SharedKeychain.group != nil]
        d["lastResult"] = UserDefaults.standard.string(forKey: "NWEBBackupExtensionLast") ?? NSNull()
        return d
    }

    /// Whether the extension has reported a real PhotoKit success on the
    /// current local calendar day.  The value lives beside the shared token so
    /// it survives the extension running in a separate process.
    static func uploadedToday(localDate: String) -> Bool {
        guard let base = uploadBase, let raw = SharedKeychain.get(account: base),
              let value = OfflineStore.jsonObject(raw),
              let date = value["lastUploadLocalDate"] as? String else { return false }
        return date == localDate
    }

    private static func remember(_ s: String) { UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date()) + " " + s, forKey: "NWEBBackupExtensionLast") }

    /// 打开扩展：完整相册权限 → 向后端换设备令牌 → 写共享钥匙串 → 系统开关。回调里给出结果码。
    static func enable(origin: String, done: @escaping ([String: Any]) -> Void) {
        guard #available(iOS 27.0, *) else { remember("os_too_old"); return done(["ok": false, "error": "os_too_old"]) }
        guard available, let base = uploadBase else { remember("not_bundled"); return done(["ok": false, "error": "not_bundled"]) }
        guard OfflineStore.originString(URL(string: base) ?? URL(fileURLWithPath: "/")) == origin else {
            // 扩展只能传到打包时写死的那个通道；网页当前通道不一致时不启用，免得照片传到别的通道
            remember("channel_mismatch"); return done(["ok": false, "error": "channel_mismatch", "uploadBase": base])
        }
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { st in
            guard st == .authorized else { remember("needs_full_access"); return done(["ok": false, "error": "needs_full_access"]) }
            guard SharedKeychain.group != nil else { remember("no_keychain_group"); return done(["ok": false, "error": "no_keychain_group"]) }
            guard let o = URL(string: origin) else { return done(["ok": false, "error": "bad_origin"]) }
            BackupAuth.cookieHeader(for: o) { cookie in
                guard let cookie else { remember("not_logged_in"); return done(["ok": false, "error": "not_logged_in"]) }
                BackupEngine.shared.q.async {
                    var body: [String: Any] = ["deviceName": UIDeviceName.value, "purpose": "photo-background-upload"]
                    // 跟随手机相册（docs/34 §7）：开关打开时备份设备令牌要关联 P 登记的设备与 epoch；扩展照此发协议 2 的头
                    let phone = PhoneSyncEngine.shared.protocol2 ? PhoneSyncEngine.shared.uploadDevice() : nil
                    if let phone { body["phoneDeviceId"] = phone.id; body["phoneEpoch"] = phone.epoch }
                    let (code, res, _) = BackupAuth.request("POST", o, "/api/photos/backup/devices", cookie: cookie, json: body)
                    guard code == 200 || code == 201, let obj = res as? [String: Any], let token = obj["token"] as? String else {
                        remember("token_\(code)"); return done(["ok": false, "error": "token_failed", "status": code])
                    }
                    let settings = BackupEngine.shared.extensionSettingsJSON()
                    var payload: [String: Any] = ["token": token, "deviceId": OfflineStore.string(obj["id"]) ?? "", "settings": settings,
                                                  "accountId": OfflineStore.string(obj["accountId"]) ?? ""]
                    if let phone { payload["protocol"] = 2; payload["phoneDevice"] = phone.id; payload["phoneEpoch"] = phone.epoch }
                    guard SharedKeychain.set(OfflineStore.jsonString(payload), account: base) else {
                        remember("keychain_write_failed"); return done(["ok": false, "error": "keychain_write_failed"])
                    }
                    do {
                        let opt = PHAssetResourceUploadJobOptions()
                        opt.preventsExpensiveNetworkAccess = (settings["wifiOnly"] as? Bool) ?? true
                        try PHPhotoLibrary.shared().enableUploadJobExtension(with: opt)
                        remember("enabled")
                        BackupEngine.shared.log("upload extension enabled (base \(base))")
                        done(["ok": true, "extension": statusInfo()])
                    } catch {
                        remember("enable_failed \((error as NSError).code)")
                        done(["ok": false, "error": "enable_failed", "code": (error as NSError).code])
                    }
                }
            }
        }
    }

    /// 关掉扩展、删掉本机的设备令牌，并请后端吊销（尽力而为）。
    static func disable(done: @escaping ([String: Any]) -> Void) {
        guard #available(iOS 27.0, *) else { return done(["ok": true]) }
        do { try PHPhotoLibrary.shared().disableUploadJobExtension() } catch { remember("disable_failed \((error as NSError).code)") }
        if let base = uploadBase {
            if let s = SharedKeychain.get(account: base), let o = OfflineStore.jsonObject(s), let id = o["deviceId"] as? String, !id.isEmpty, let u = URL(string: base) {
                BackupAuth.cookieHeader(for: u) { cookie in
                    if let cookie { BackupEngine.shared.q.async { _ = BackupAuth.request("DELETE", u, "/api/photos/backup/devices/\(id)", cookie: cookie) } }
                }
            }
            SharedKeychain.remove(account: base)
        }
        remember("disabled")
        done(["ok": true, "extension": statusInfo()])
    }

    /// Keep the extension's shared settings in step after the user changes
    /// delay, network, or album scope.  The token and phone-sync binding stay
    /// untouched.  Jobs already registered with PhotoKit keep their original
    /// request headers; the refreshed payload governs the next collection.
    static func refreshSharedSettings() {
        guard #available(iOS 27.0, *), isActive, let base = uploadBase,
              let raw = SharedKeychain.get(account: base),
              var payload = OfflineStore.jsonObject(raw) else { return }
        payload["settings"] = BackupEngine.shared.extensionSettingsJSON()
        _ = SharedKeychain.set(OfflineStore.jsonString(payload), account: base)
    }
}

enum UIDeviceName {
    static var value: String {
        var s = ""
        let read = { s = UIDevice.current.name + " · " + UIDevice.current.systemName + " " + UIDevice.current.systemVersion }
        if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
        return s
    }
}

extension BackupEngine {
    /// 交给扩展的设置（相册选择、网络）。扩展读不到 App 的账本，只读钥匙串里的这一份。
    func extensionSettingsJSON() -> [String: Any] {
        ["include": settings.include, "exclude": settings.exclude, "wifiOnly": settings.wifiOnly,
         "enabled": settings.enabled, "delaySeconds": settings.delaySeconds,
         "albumSync": ["enabled": settings.albumSync.enabled, "include": settings.albumSync.include]]
    }
}

/// App 与扩展共享的钥匙串分组。分组名由构建写进 Info.plist（`$(AppIdentifierPrefix)` 开头）；
/// 没签名的模拟器构建里前缀是空的，写入会失败（-34018），此时视为「没有共享分组」。
enum SharedKeychain {
    static var group: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "NWEBSharedKeychainGroup") as? String, !g.isEmpty, !g.hasPrefix(".") else { return nil }
        return g
    }

    private static func base(_ account: String) -> [String: Any]? {
        guard let g = group else { return nil }
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: BackupExtensionControl.service,
                kSecAttrAccount as String: account, kSecAttrAccessGroup as String: g]
    }

    @discardableResult
    static func set(_ value: String, account: String) -> Bool {
        guard var q = base(account) else { return false }
        SecItemDelete(q as CFDictionary)
        q[kSecValueData as String] = Data(value.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    static func get(account: String) -> String? {
        guard var q = base(account) else { return nil }
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    static func remove(account: String) {
        if let q = base(account) { SecItemDelete(q as CFDictionary) }
    }
}
