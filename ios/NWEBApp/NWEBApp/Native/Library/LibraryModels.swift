import Foundation

// 资料库页用到的后端返回（T-432）。字段与 backend/src/routes（photos-library-organize / photos-albums / photos-social / immich-lock）一致，
// 缺字段一律可选，后端多给的字段忽略。

/// GET /api/media/config → photos.{source, features}：决定资料库里出哪几行（同网页 phxHas）。
struct LibraryAccess: Decodable {
    struct Flag: Decodable {
        let on: Bool
        init(from d: Decoder) throws { on = (try? d.singleValueContainer().decode(Bool.self)) ?? false }
    }
    struct Photos: Decodable { let source: String?; let features: [String: Flag]? }
    let photos: Photos?
    func has(_ key: String) -> Bool { photos?.features?[key]?.on ?? false }
    var isImmich: Bool { photos?.source == "immich" }
}

struct LibTag: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let value: String
    let parentId: String?
    let color: String?
}
struct LibTagList: Decodable { let items: [LibTag] }

struct LibDupAsset: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let kind: String
    let w: Int?
    let h: Int?
    let takenAt: String?
}
struct LibDupGroup: Decodable, Identifiable, Hashable {
    let duplicateId: String
    let assets: [LibDupAsset]
    let suggestedKeepAssetIds: [String]?
    var id: String { duplicateId }
}
struct LibDupList: Decodable { let items: [LibDupGroup] }
struct LibDupResolve: Encodable {
    struct G: Encodable { let duplicateId: String; let keepAssetIds: [String]; let trashAssetIds: [String] }
    let groups: [G]
}

struct LibPartner: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    let inTimeline: Bool?
}

struct LibAlbum: Decodable, Identifiable, Hashable {
    struct Member: Decodable, Hashable { let id: String; let name: String?; let role: String }
    struct Cover: Decodable, Hashable { let id: String; let thumb: String? }
    struct Owner: Decodable, Hashable { let id: String; let name: String? }
    let id: String
    let name: String
    let description: String?
    let count: Int
    let cover: Cover?
    let shared: Bool
    let role: String
    let owner: Owner?
    let members: [Member]?
}
struct LibAlbumList: Decodable { let items: [LibAlbum] }

struct LockStatus: Decodable {
    let pinConfigured: Bool?
    let needsPassword: Bool?
    let unlocked: Bool
    let expiresAt: String?
}
struct LockBuckets: Decodable {
    struct B: Decodable { let key: String?; let count: Int? }
    let buckets: [B]
    let total: Int?
}
struct LockItem: Decodable, Identifiable, Hashable {
    let id: String
    let kind: String
    let ratio: Double?
    let thumb: String?
}
struct LockMonth: Decodable { let key: String; let items: [LockItem] }
struct LockPinBody: Encodable { var pinCode: String?; var password: String? }
