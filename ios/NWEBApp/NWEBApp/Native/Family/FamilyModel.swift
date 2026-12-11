import DigitaqNativeKit
import Foundation
import Observation

// NWEB TYDD 家人页的数据（T-432）：和网页 family-profile.js / family-sharing.js 用同一批接口——
// /api/people-graph/{profile/:id, "", family-tree, unplaced, persons, edges}、/api/admin/users、/api/settings/family-sharing、/api/attachments。

struct FamilyText {
    let lang: String
    func callAsFunction(_ key: String, _ args: [String: String] = [:]) -> String {
        var s = FamilyDict.text(key, lang)
        for (k, v) in args { s = s.replacingOccurrences(of: "{\(k)}", with: v) }
        return s
    }
    func animal(_ a: String?) -> String { a.map { self("pf.an." + FamilyAnimal.key($0)) } ?? "" }
}

enum FamilyAnimal {
    static let zodiac = ["rat", "ox", "tiger", "rabbit", "dragon", "snake", "horse", "goat", "monkey", "rooster", "dog", "pig"]
    static let common = ["bear", "cat", "panda", "fox", "penguin", "deer", "whale", "koala"]
    static func key(_ a: String) -> String { a.hasPrefix("animal.") ? String(a.dropFirst(7)) : a }
    static func glyph(_ a: String?) -> String? {
        guard let a else { return nil }
        let m = ["rat": "🐭", "ox": "🐮", "tiger": "🐯", "rabbit": "🐰", "dragon": "🐲", "snake": "🐍", "horse": "🐴", "goat": "🐐", "monkey": "🐵",
                 "rooster": "🐔", "dog": "🐶", "pig": "🐷", "bear": "🐻", "cat": "🐱", "panda": "🐼", "fox": "🦊", "penguin": "🐧", "deer": "🦌",
                 "whale": "🐳", "koala": "🐨", "owl": "🦉", "hamster": "🐹", "duck": "🦆", "frog": "🐸"]
        return m[key(a)]
    }
}

struct FamilyAvatarRef: Codable, Equatable { let imageId: String }

struct FamilyProfile: Decodable, Equatable {
    let userId: Int
    let personId: Int?
    let name: String
    let birthDate: String?
    let animal: String?
    let avatar: FamilyAvatarRef?
    let canEdit: Bool
}
private struct ProfileEnvelope: Decodable { let profile: FamilyProfile }

struct FamilyFace: Decodable, Equatable { let immichPersonId: String; let thumbUrl: String }
struct FamilyNode: Decodable, Equatable { let id: Int; let name: String; let userId: Int?; let scope: String?; let faces: [FamilyFace]? }
struct FamilyEdge: Decodable, Equatable { let id: Int; let kind: String; let fromId: Int; let toId: Int; let role: String?; let ended: Bool? }
struct FamilyGraph: Decodable { let nodes: [FamilyNode]; let edges: [FamilyEdge] }

struct FamilyCell: Decodable, Equatable, Identifiable {
    let personId: Int; let userId: Int?; let name: String; let animal: String?; let avatar: FamilyAvatarRef?
    var id: Int { personId }
}
struct FamilyTree: Decodable {
    struct Side: Decodable {
        struct GP: Decodable { let grandfather: FamilyCell?; let grandmother: FamilyCell? }
        let father: FamilyCell?; let mother: FamilyCell?; let paternal: GP; let maternal: GP
    }
    struct Sides: Decodable { let mine: Side; let spouse: Side }
    let me: FamilyCell?; let spouse: FamilyCell?; let sides: Sides
    var hasAny: Bool {
        let m = sides.mine
        return [m.father, m.mother, m.paternal.grandfather, m.paternal.grandmother, m.maternal.grandfather, m.maternal.grandmother, spouse].contains { $0 != nil }
    }
}

struct FamilyUnplaced: Decodable {
    struct Account: Decodable { let userId: Int; let name: String }
    struct Person: Decodable { let immichPersonId: String; let name: String; let thumbUrl: String }
    let accounts: [Account]?; let people: [Person]?; let peopleStatus: String?
}

struct FamilyRelation: Identifiable, Equatable {
    enum Kind: String { case spouse, father, mother, parent, child }
    let edge: FamilyEdge; let node: FamilyNode; let kind: Kind
    var id: Int { edge.id }
}

struct FamilyMember: Identifiable, Equatable {
    let id: Int; let username: String; let displayName: String
    var animal: String?; var birthDate: String?; var avatar: FamilyAvatarRef?
    var todo: Bool { animal == nil || birthDate == nil }
}
private struct AdminUsers: Decodable {
    struct U: Decodable { let id: Int; let username: String?; let displayName: String?; let disabled: Bool? }
    let items: [U]
}

struct FamilyShareItem: Decodable, Identifiable, Equatable { let userId: Int; let displayName: String; var level: String; var id: Int { userId } }
private struct ShareList: Decodable { let items: [FamilyShareItem] }

/// 请求体里要能写 null（清空头像、生日）。
enum FJ: Encodable {
    case s(String), i(Int), null, o([String: FJ])
    func encode(to e: Encoder) throws {
        var c = e.singleValueContainer()
        switch self {
        case .s(let v): try c.encode(v)
        case .i(let v): try c.encode(v)
        case .null: try c.encodeNil()
        case .o(let v): try c.encode(v)
        }
    }
}

enum FamilyBirth {
    static func show(_ v: String?) -> String { guard let v else { return "" }; return v.hasPrefix("--") ? String(v.dropFirst(2)) : v }
    /// 与网页 pfBirthParse 同规则：空＝清空；年-月-日；月-日（或 月/日）。返回 nil＝写法不对。
    static func parse(_ raw: String) -> FJ? {
        let s = raw.trimmingCharacters(in: .whitespaces)
        if s.isEmpty { return FJ.null }
        func p2(_ x: String) -> String { x.count == 1 ? "0" + x : x }
        let full = s.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
        if full.count == 3, full[0].count == 4, full.allSatisfy({ Int($0) != nil }) { return .s("\(full[0])-\(p2(full[1]))-\(p2(full[2]))") }
        let md = s.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: "月", with: "-").replacingOccurrences(of: "日", with: "").split(separator: "-").map(String.init)
        if md.count == 2, md.allSatisfy({ Int($0) != nil && $0.count <= 2 }) { return .s("--\(p2(md[0]))-\(p2(md[1]))") }
        return nil
    }
}

@MainActor @Observable
final class FamilyStore {
    var profiles: [Int: FamilyProfile] = [:]
    var graph: FamilyGraph?
    var tree: FamilyTree?
    var members: [FamilyMember]?
    var sharing: [FamilyShareItem]?
    var error: PageAPIError?
    var message: String?
    var treeLoaded = false

    private var api: PageAPI { NWEBNative.api }

    func loadProfile(_ uid: Int) async {
        async let p: ProfileEnvelope? = try? api.get("/api/people-graph/profile/\(uid)")
        async let g: FamilyGraph? = try? api.get("/api/people-graph")
        let (pp, gg) = await (p, g)
        if let pp { profiles[uid] = pp.profile; error = nil } else { error = .network }
        if let gg { graph = gg }
    }

    @discardableResult
    func save(_ uid: Int, _ body: [String: FJ]) async -> Bool {
        do {
            let r: ProfileEnvelope = try await api.send("PATCH", "/api/people-graph/profile/\(uid)", body: body)
            profiles[uid] = r.profile
            tree = nil; treeLoaded = false; members = nil
            return true
        } catch { return false }
    }

    func loadTree() async {
        do { tree = try await api.get("/api/people-graph/family-tree"); error = nil } catch let e as PageAPIError { error = e } catch { self.error = .network }
        treeLoaded = true
    }

    func relations(of personId: Int?) -> [FamilyRelation] {
        guard let g = graph, let pid = personId else { return [] }
        let byId = Dictionary(uniqueKeysWithValues: g.nodes.map { ($0.id, $0) })
        var out: [FamilyRelation] = []
        for e in g.edges where e.ended != true {
            if e.kind == "partner", e.fromId == pid || e.toId == pid, let o = byId[e.fromId == pid ? e.toId : e.fromId] {
                out.append(.init(edge: e, node: o, kind: .spouse))
            } else if e.kind == "parent", e.toId == pid, let o = byId[e.fromId] {
                out.append(.init(edge: e, node: o, kind: e.role == "father" ? .father : e.role == "mother" ? .mother : .parent))
            } else if e.kind == "parent", e.fromId == pid, let o = byId[e.toId] {
                out.append(.init(edge: e, node: o, kind: .child))
            }
        }
        return out
    }

    func face(of p: FamilyProfile) -> FamilyFace? {
        guard let pid = p.personId else { return nil }
        return graph?.nodes.first { $0.id == pid }?.faces?.first
    }

    func removeEdge(_ id: Int, reloadFor uid: Int) async -> Bool {
        do {
            _ = try await api.send("DELETE", "/api/people-graph/edges/\(id)", as: EmptyReply.self)
            tree = nil; treeLoaded = false
            await loadProfile(uid); return true
        } catch { return false }
    }

    func unplaced() async -> FamilyUnplaced? { try? await api.get("/api/people-graph/unplaced") }

    /// 添加关系：anchor 是被连的人；kind 为 father／mother／partner。existingPid＝从已有的人里选；accountUid＋name＝从没入图的账号里选；否则 newName＝新加一个人。
    func addRelation(anchor: Int, kind: String, existingPid: Int? = nil, accountUid: Int? = nil, accountName: String? = nil, newName: String? = nil, reloadFor uid: Int) async -> Bool {
        let parent = kind == "father" || kind == "mother"
        func link(_ pid: Int) async throws {
            let b: [String: FJ] = parent ? ["kind": .s("parent"), "fromId": .i(pid), "toId": .i(anchor), "role": .s(kind)]
                                         : ["kind": .s("partner"), "fromId": .i(anchor), "toId": .i(pid)]
            _ = try await api.send("POST", "/api/people-graph/edges", body: b, as: EmptyReply.self)
        }
        do {
            if let newName {
                var edge: [String: FJ] = ["kind": .s(parent ? "parent" : "partner"), "personId": .i(anchor), "newNodeSide": .s(parent ? "from" : "to")]
                if parent { edge["role"] = .s(kind) }
                _ = try await api.send("POST", "/api/people-graph/persons", body: ["name": .s(newName), "scope": .s("family"), "edge": .o(edge)] as [String: FJ], as: EmptyReply.self)
            } else if let existingPid {
                try await link(existingPid)
            } else if let accountUid, let accountName {
                let r: ProfileEnvelope = try await api.send("PATCH", "/api/people-graph/profile/\(accountUid)", body: ["name": FJ.s(accountName)])
                guard let pid = r.profile.personId else { return false }
                try await link(pid)
            } else { return false }
            tree = nil; treeLoaded = false
            await loadProfile(uid)
            return true
        } catch { return false }
    }

    func bindFace(_ fid: String, to p: FamilyProfile) async -> PageAPIError? {
        do {
            if p.personId == nil {
                _ = try await api.send("POST", "/api/people-graph/persons", body: ["name": FJ.s(p.name), "scope": .s("family"), "userId": .i(p.userId), "immichPersonId": .s(fid)] as [String: FJ], as: EmptyReply.self)
            } else {
                if let old = face(of: p) {
                    _ = try await api.send("DELETE", "/api/people-graph/persons/\(p.personId!)/faces/\(old.immichPersonId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? old.immichPersonId)", as: EmptyReply.self)
                }
                _ = try await api.send("POST", "/api/people-graph/persons/\(p.personId!)/faces", body: ["immichPersonId": FJ.s(fid)] as [String: FJ], as: EmptyReply.self)
            }
            await loadProfile(p.userId); return nil
        } catch let e as PageAPIError { return e } catch { return .network }
    }

    func unbindFace(_ p: FamilyProfile) async -> Bool {
        guard let pid = p.personId, let f = face(of: p) else { return false }
        do {
            _ = try await api.send("DELETE", "/api/people-graph/persons/\(pid)/faces/\(f.immichPersonId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? f.immichPersonId)", as: EmptyReply.self)
            await loadProfile(p.userId); return true
        } catch { return false }
    }

    func uploadAvatar(_ data: Data, mime: String) async -> FamilyAvatarRef? {
        struct Att: Decodable { let id: FJID?; let uid: String? }
        struct R: Decodable { let attachment: Att }
        guard let r: R = try? await api.upload("/api/attachments", filename: "avatar.jpg", mime: mime, data: data) else { return nil }
        guard let id = r.attachment.id?.text ?? r.attachment.uid else { return nil }
        return FamilyAvatarRef(imageId: id)
    }

    func loadMembers() async {
        do {
            let r: AdminUsers = try await api.get("/api/admin/users")
            var out: [FamilyMember] = []
            for u in r.items where u.disabled != true {
                var m = FamilyMember(id: u.id, username: u.username ?? "", displayName: u.displayName ?? u.username ?? "#\(u.id)")
                if let p: ProfileEnvelope = try? await api.get("/api/people-graph/profile/\(u.id)") {
                    m.animal = p.profile.animal; m.birthDate = p.profile.birthDate; m.avatar = p.profile.avatar
                    profiles[u.id] = p.profile
                }
                out.append(m)
            }
            members = out; error = nil
        } catch let e as PageAPIError { error = e; members = [] } catch { self.error = .network; members = [] }
    }

    func loadSharing() async {
        do { sharing = try await (api.get("/api/settings/family-sharing") as ShareList).items; error = nil }
        catch let e as PageAPIError { error = e; sharing = [] } catch { self.error = .network; sharing = [] }
    }

    func setSharing(_ userId: Int, _ level: String) async {
        guard let i = sharing?.firstIndex(where: { $0.userId == userId }), sharing?[i].level != level else { return }
        do {
            _ = try await api.send("PUT", "/api/settings/family-sharing/\(userId)", body: ["level": FJ.s(level)] as [String: FJ], as: EmptyReply.self)
            sharing?[i].level = level
        } catch { message = "x" }
    }
}

/// 后端附件 id 可能是数字或字符串。
struct FJID: Decodable {
    let text: String
    init(from d: Decoder) throws {
        let c = try d.singleValueContainer()
        if let i = try? c.decode(Int.self) { text = String(i) } else { text = try c.decode(String.self) }
    }
}
