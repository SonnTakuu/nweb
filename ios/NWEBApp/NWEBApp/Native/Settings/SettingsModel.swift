import DigitaqNativeKit
import Foundation
import Observation

// NWEB 登录、设置与通知抽屉（T-432）的数据层。接口与网页同一份：
// GET/PUT /api/settings、GET/PATCH /api/auth/profile、POST /api/auth/password、GET/DELETE /api/auth/sessions、
// POST /api/auth/sessions/revoke-others、GET /api/push/devices、GET /api/admin/users、
// GET /api/inbox、GET /api/inbox/unread、PUT /api/inbox/:id、POST /api/inbox/read-all、DELETE /api/inbox/:id。

/// 设置值：布尔／字符串（其余类型这页不用）。
enum STValue: Decodable, Equatable {
    case bool(Bool), string(String), other
    init(from d: Decoder) throws {
        let c = try d.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else { self = .other }
    }
}

struct STProfile: Decodable, Equatable {
    var id: Int
    var username: String?
    var displayName: String?
    var email: String?
    var description: String?
}
struct STProfileCan: Decodable, Equatable { var changeUsername: Bool; var changeDisplayName: Bool }

struct STSession: Decodable, Identifiable, Equatable {
    struct Device: Decodable, Equatable { let browser: String?; let os: String?; let type: String? }
    let id: String
    let current: Bool
    let lastSeenAt: String?
    let device: Device?
    let addrPrefix: String?
}

struct STPushDevice: Decodable, Identifiable, Equatable {
    let id: String
    let device: String?
    let transport: String?
    let lastOkAt: String?
    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        if let s = try? c.decode(String.self, forKey: .id) { id = s } else { id = String((try? c.decode(Int.self, forKey: .id)) ?? 0) }
        device = try? c.decode(String.self, forKey: .device)
        transport = try? c.decode(String.self, forKey: .transport)
        lastOkAt = try? c.decode(String.self, forKey: .lastOkAt)
    }
    enum K: String, CodingKey { case id, device, transport, lastOkAt }
}

struct STAdminUser: Decodable, Identifiable, Equatable {
    let id: Int
    let username: String?
    let displayName: String?
    let role: String?
    let disabled: Bool?
}

struct STNotification: Decodable, Identifiable, Equatable {
    struct Sender: Decodable, Equatable { let id: Int?; let displayName: String? }
    struct Sys: Decodable, Equatable { let kind: String?; let title: String? }
    let id: Int
    let type: String            // comment / mention / coedit / system
    var read: Bool
    let createdAt: String
    let sender: Sender?
    let snippet: String?
    let available: Bool?
    let postId: String?
    let system: Sys?
}

struct STPublicConfig: Decodable {
    struct Idp: Decodable, Identifiable { let id: String; let title: String; init(from d: Decoder) throws { let c = try d.container(keyedBy: K.self); title = try c.decode(String.self, forKey: .title); id = (try? c.decode(String.self, forKey: .id)) ?? String((try? c.decode(Int.self, forKey: .id)) ?? 0) }; enum K: String, CodingKey { case id, title } }
    struct Auth: Decodable { let idps: [Idp]?; let passwordAuthForUsers: Bool? }
    let needsSetup: Bool?
    let auth: Auth?
    let langs: [String]?
    let defaultLang: String?
}

private struct STSettingsResp: Decodable { let settings: [String: STValue] }
private struct STProfileResp: Decodable { let profile: STProfile; let can: STProfileCan }
private struct STItems<T: Decodable>: Decodable { let items: [T] }
private struct STInboxPage: Decodable { let items: [STNotification]; let nextCursor: String? }
private struct STPW: Encodable { let oldPassword: String; let newPassword: String }
private struct STReadBody: Encodable { let read: Bool }
private struct STNote: Decodable { let notification: STNotification }
private struct STUnread: Decodable { let count: Int; let more: Bool }

@MainActor @Observable
final class SettingsStore {
    var settings: [String: STValue] = [:]
    var profile: STProfile?
    var can = STProfileCan(changeUsername: true, changeDisplayName: true)
    var sessions: [STSession] = []
    var devices: [STPushDevice] = []
    var adminUsers: [STAdminUser] = []
    var publicConfig: STPublicConfig?
    var message: String?                      // 失败提示（页面用 alert 显示）

    // 通知抽屉
    var notes: [STNotification] = []
    var noteNext: String?
    var noteLoading = false
    var noteFailed = false
    var unread = 0

    private var api: PageAPI { NWEBNative.api }

    func bool(_ k: String, _ def: Bool = true) -> Bool { if case .bool(let b)? = settings[k] { return b } else { return def } }
    func string(_ k: String, _ def: String) -> String { if case .string(let s)? = settings[k] { return s } else { return def } }

    func loadPublic() async { publicConfig = try? await api.get("/api/config") }

    func loadAll(admin: Bool) async {
        await loadPublic()
        await loadPublic()
        if let r: STSettingsResp = try? await api.get("/api/settings") { settings = r.settings }
        if let r: STProfileResp = try? await api.get("/api/auth/profile") { profile = r.profile; can = r.can }
        if let r: STItems<STSession> = try? await api.get("/api/auth/sessions") { sessions = r.items }
        if let r: STItems<STPushDevice> = try? await api.get("/api/push/devices") { devices = r.items }
        if admin, let r: STItems<STAdminUser> = try? await api.get("/api/admin/users") { adminUsers = r.items }
        await loadUnread()
    }

    /// 改一项设置：先改界面再写后端，失败还原并提示。
    func set(_ key: String, _ value: Any) async {
        let old = settings[key]
        if let b = value as? Bool { settings[key] = .bool(b) } else if let s = value as? String { settings[key] = .string(s) }
        do {
            let raw = try JSONSerialization.data(withJSONObject: [key: value])
            let data = try await api.data("PUT", "/api/settings", body: raw)
            if let r: STSettingsResp = try? NWEBNative.decode(data) { settings = r.settings }
        } catch {
            settings[key] = old
            message = Self.text(error)
        }
    }

    func saveProfile(displayName: String?, email: String?, description: String?) async -> Bool {
        var body: [String: String] = [:]
        if let displayName { body["displayName"] = displayName }
        if let email { body["email"] = email }
        if let description { body["description"] = description }
        do {
            let data = try await api.data("PATCH", "/api/auth/profile", body: try JSONSerialization.data(withJSONObject: body))
            if let r: STProfileResp = try? NWEBNative.decode(data) { profile = r.profile; can = r.can }
            return true
        } catch { message = Self.text(error); return false }
    }

    func changePassword(old: String, new: String) async -> String? {
        do { try await api.send("POST", "/api/auth/password", body: STPW(oldPassword: old, newPassword: new), as: EmptyReply.self); return nil }
        catch let pe as PageAPIError { let code = pe.apiCode; return code ?? "error" }
        catch { return "network" }
    }

    func endSession(_ s: STSession) async {
        do { try await api.send("DELETE", "/api/auth/sessions/" + s.id, as: EmptyReply.self); sessions.removeAll { $0.id == s.id } }
        catch { message = Self.text(error) }
    }

    func endOthers() async {
        do { try await api.send("POST", "/api/auth/sessions/revoke-others", body: [String: String](), as: EmptyReply.self); sessions.removeAll { !$0.current } }
        catch { message = Self.text(error) }
    }

    // MARK: 通知抽屉（结构树 §四 inbox）

    func loadUnread() async { if let r: STUnread = try? await api.get("/api/inbox/unread") { unread = r.count } }

    func loadNotes(more: Bool = false) async {
        if noteLoading || (more && noteNext == nil) { return }
        noteLoading = true; noteFailed = false
        defer { noteLoading = false }
        do {
            let r: STInboxPage = try await api.get("/api/inbox", query: more ? ["cursor": noteNext ?? ""] : [:])
            notes = more ? notes + r.items : r.items
            noteNext = r.nextCursor
        } catch { noteFailed = true }
    }

    func setRead(_ n: STNotification, _ v: Bool) async {
        guard let i = notes.firstIndex(of: n), notes[i].read != v else { return }
        notes[i].read = v
        do { try await api.send("PUT", "/api/inbox/\(n.id)", body: STReadBody(read: v), as: EmptyReply.self) }
        catch { if let j = notes.firstIndex(where: { $0.id == n.id }) { notes[j].read = !v }; message = Self.text(error) }
        await loadUnread()
    }

    func readAll() async {
        let was = notes
        for i in notes.indices { notes[i].read = true }
        do { try await api.send("POST", "/api/inbox/read-all", body: [String: String](), as: EmptyReply.self) }
        catch { notes = was; message = Self.text(error) }
        await loadUnread()
    }

    func remove(_ n: STNotification) async {
        guard let i = notes.firstIndex(of: n) else { return }
        notes.remove(at: i)
        do { try await api.send("DELETE", "/api/inbox/\(n.id)", as: EmptyReply.self) }
        catch { notes.insert(n, at: min(i, notes.count)); message = Self.text(error) }
        await loadUnread()
    }

    static func text(_ e: Error) -> String {
        guard let pe = e as? PageAPIError else { return "error" }
        if let c = pe.apiCode { return c }
        if pe == .network { return "network" }
        return pe.isNotSignedIn ? "401" : "error"
    }
}
