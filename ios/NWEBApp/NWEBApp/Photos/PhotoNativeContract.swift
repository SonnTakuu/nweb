import Foundation

/// Pure request/response rules shared by the native photo actions and the
/// offline command-line test.  The actual UIKit/MapKit effects live in the
/// neighbouring files so this contract stays easy to audit without a device.
enum PhotoNativeContract {
    enum ContractError: Error, Equatable {
        case badURL
        case badKind
        case badName
        case badQuery
        case badCoordinate
    }

    struct AssetRequest: Equatable {
        let url: URL
        let kind: String
        let filename: String
        let mime: String?
    }

    struct PlaceQuery: Equatable {
        let text: String?
        let latitude: Double?
        let longitude: Double?
        let radius: CLLocationDistanceValue
        /// Retained for the web/native contract. `MKLocalSearch.Request` has
        /// no preferred-locale or language property. MapKit therefore returns
        /// provider/system-localized names rather than honoring this per-call
        /// value; the field stays for web/native contract compatibility.
        let language: String

        var hasCoordinate: Bool { latitude != nil && longitude != nil }
    }

    /// A small wrapper avoids importing CoreLocation into the Foundation-only
    /// contract file.  The native implementation converts it to CLLocationDistance.
    typealias CLLocationDistanceValue = Double

    static let maxPlaceQueryLength = 100
    static let maxFilenameLength = 180

    static func asset(_ payload: [String: Any]) throws -> AssetRequest {
        guard let rawURL = payload["url"] as? String,
              let url = URL(string: rawURL),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.host?.isEmpty == false else { throw ContractError.badURL }
        guard let kind = payload["kind"] as? String, kind == "image" || kind == "video" else {
            throw ContractError.badKind
        }
        let requestedName = payload["filename"] as? String
        let filename = safeFilename(requestedName, kind: kind, mime: payload["mime"] as? String)
        guard !filename.isEmpty else { throw ContractError.badName }
        return AssetRequest(url: url, kind: kind, filename: filename, mime: payload["mime"] as? String)
    }

    static func isViewerOriginal(_ asset: AssetRequest, page: URL?) -> Bool {
        guard let page, let url = URLComponents(url: asset.url, resolvingAgainstBaseURL: false),
              url.scheme == page.scheme, url.host == page.host, (url.port ?? (url.scheme == "https" ? 443 : 80)) == (page.port ?? (page.scheme == "https" ? 443 : 80)),
              url.user == nil, url.password == nil, url.fragment == nil else { return false }
        let parts = url.percentEncodedPath.components(separatedBy: "/")
        guard parts.count == 5, parts[0].isEmpty, parts[1] == "api", parts[2] == "photos",
              let id = parts[3].removingPercentEncoding, !id.isEmpty, id != ".", id != "..",
              !id.contains("/"), !id.contains("\\") else { return false }
        return asset.kind == "video" ? parts[4] == "stream" && url.query == "mode=direct"
            : parts[4] == "image" && url.query == "size=original"
    }

    static func placeSearch(_ payload: [String: Any], nearby: Bool) throws -> PlaceQuery {
        let text: String?
        if nearby {
            text = nil
        } else {
            guard let raw = payload["q"] as? String else { throw ContractError.badQuery }
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, value.count <= maxPlaceQueryLength,
                  !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
                throw ContractError.badQuery
            }
            text = value
        }

        let lat = number(payload["lat"])
        let lng = number(payload["lng"])
        guard (lat == nil) == (lng == nil) else { throw ContractError.badCoordinate }
        if let lat, let lng, !(-90...90).contains(lat) || !(-180...180).contains(lng) {
            throw ContractError.badCoordinate
        }
        let radius = max(50, min(1_000, number(payload["radius"]) ?? (nearby ? 300 : 1_000)))
        let language = (payload["lang"] as? String).flatMap { ["zh", "ja", "en"].contains($0) ? $0 : nil } ?? "ja"
        return PlaceQuery(text: text, latitude: lat, longitude: lng, radius: radius, language: language)
    }

    /// The backend accepts osm/geoapify/photo/device/manual as persisted sources.
    /// Apple-only rows therefore use the neutral `manual` source; `provider` in
    /// the envelope remains `apple` so the UI can still report where it came from.
    static func placeItem(id: String, name: String, address: String?, category: String,
                          latitude: Double, longitude: Double, distance: Int?) -> [String: Any] {
        var item: [String: Any] = [
            "id": id,
            "source": "manual",
            "name": name,
            "nameLocal": NSNull(),
            "names": [String: String](),
            "category": category,
            "address": String((address ?? "").prefix(200)),
            "lat": latitude,
            "lng": longitude,
        ]
        item["distance"] = distance.map { $0 as Any } ?? NSNull()
        return item
    }

    static func placeEnvelope(items: [[String: Any]], degraded: Bool = false, reason: String? = nil) -> [String: Any] {
        var result: [String: Any] = [
            "items": items,
            "degraded": degraded,
            "provider": "apple",
            "attribution": "Apple Maps",
        ]
        if let reason { result["reason"] = reason }
        return result
    }

    static func stablePlaceID(name: String, latitude: Double, longitude: Double) -> String {
        let raw = String(format: "%.6f|%.6f|%@", latitude, longitude, name)
        let encoded = Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "apple:" + encoded
    }

    static func safeFilename(_ value: String?, kind: String, mime: String?) -> String {
        let fallback = kind == "video" ? "video" : "photo"
        let source = (value ?? "").split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let cleaned = source.unicodeScalars.filter { scalar in
            scalar.value >= 0x20 && scalar.value != 0x7f
        }.map(String.init).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        let base = cleaned.isEmpty || cleaned == "." || cleaned == ".." ? fallback : String(cleaned.prefix(maxFilenameLength))
        if base.contains(".") { return base }
        return base + "." + (kind == "video" ? movieExtension(mime) : imageExtension(mime))
    }

    private static func number(_ value: Any?) -> Double? {
        if let n = value as? NSNumber { return n.doubleValue }
        if let s = value as? String { return Double(s) }
        return nil
    }

    private static func imageExtension(_ mime: String?) -> String {
        switch mime?.lowercased() {
        case "image/png": return "png"
        case "image/heic", "image/heif": return "heic"
        case "image/webp": return "webp"
        default: return "jpg"
        }
    }

    private static func movieExtension(_ mime: String?) -> String {
        switch mime?.lowercased() {
        case "video/mp4": return "mp4"
        case "video/m4v": return "m4v"
        default: return "mov"
        }
    }
}
