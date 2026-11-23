import Contacts
import CoreLocation
import MapKit

/// Apple Maps search used only by the native App composer.  Browser/PWA pages
/// continue to use API.geo; the web shim selects this bridge only when the App
/// advertises the `places` capability.
final class ApplePlaceSearch: NSObject, CLLocationManagerDelegate {
    static let shared = ApplePlaceSearch()

    static let capability: [String: Any] = [
        "v": 1,
        "provider": "apple",
        "search": true,
        "nearby": true,
        "resultShape": "geo.v1",
        "locationBias": "current",
    ]

    private let locationManager = CLLocationManager()
    private var locationRequest: ((CLLocation?) -> Void)?
    private var locationRequestID = UUID()
    private var locationTimeout: DispatchWorkItem?
    private var activeSearch: MKLocalSearch?
    private var requestID = UUID()
    /// The bridge keeps one pending Promise per message.  Complete the old
    /// one before replacing it so fast composer typing cannot leak `pend` rows
    /// in the injected JS helper.
    private var activeFail: ((String) -> Void)?

    private override init() {
        super.init()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        locationManager.distanceFilter = kCLDistanceFilterNone
    }

    /// Returns true for `places.search` and `places.nearby`; the caller owns
    /// the bridge reply envelope and may use this method before other handlers.
    func handleBridge(type: String, payload: [String: Any], reply: @escaping (Any) -> Void,
                      fail: @escaping (String) -> Void) -> Bool {
        guard type == "places.search" || type == "places.nearby" else { return false }
        let nearby = type == "places.nearby"
        let query: PhotoNativeContract.PlaceQuery
        do {
            query = try PhotoNativeContract.placeSearch(payload, nearby: nearby)
        } catch let error as PhotoNativeContract.ContractError {
            fail(errorCode(error))
            return true
        } catch {
            fail("bad_request")
            return true
        }

        let incoming = UUID()
        activeFail?("cancelled")
        activeFail = nil
        requestID = incoming
        activeSearch?.cancel()
        activeSearch = nil
        activeFail = fail
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.withBias(query, request: incoming) { [weak self] center, locationReason in
                guard let self, self.requestID == incoming else { return }
                self.startSearch(query, nearby: nearby, center: center, locationReason: locationReason,
                                 request: incoming, reply: reply, fail: fail)
            }
        }
        return true
    }

    // MARK: Location bias

    private func withBias(_ query: PhotoNativeContract.PlaceQuery, request: UUID,
                          done: @escaping (CLLocation?, String?) -> Void) {
        if let lat = query.latitude, let lng = query.longitude {
            done(CLLocation(latitude: lat, longitude: lng), nil)
            return
        }
        currentLocation(request: request) { location, reason in
            done(location, reason)
        }
    }

    private func currentLocation(request: UUID, done: @escaping (CLLocation?, String?) -> Void) {
        guard CLLocationManager.locationServicesEnabled() else {
            done(nil, "location_unavailable")
            return
        }
        let status = locationManager.authorizationStatus
        switch status {
        case .authorizedAlways, .authorizedWhenInUse:
            requestLocation(request: request, done: done)
        case .notDetermined:
            locationRequest = { [weak self] location in
                guard let self, self.requestID == request else { return }
                done(location, location == nil ? "location_unavailable" : nil)
            }
            locationRequestID = request
            locationManager.requestWhenInUseAuthorization()
            armLocationTimeout(request: request)
        case .denied, .restricted:
            done(nil, "location_denied")
        @unknown default:
            done(nil, "location_unavailable")
        }
    }

    private func requestLocation(request: UUID, done: @escaping (CLLocation?, String?) -> Void) {
        locationRequest = { [weak self] location in
            guard let self, self.requestID == request else { return }
            done(location, location == nil ? "location_unavailable" : nil)
        }
        locationRequestID = request
        locationManager.requestLocation()
        armLocationTimeout(request: request)
    }

    private func armLocationTimeout(request: UUID) {
        locationTimeout?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.locationRequestID == request else { return }
            let callback = self.locationRequest
            self.locationRequest = nil
            callback?(nil)
        }
        locationTimeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard manager.authorizationStatus == .authorizedAlways || manager.authorizationStatus == .authorizedWhenInUse,
              let callback = locationRequest else { return }
        locationRequest = nil
        locationTimeout?.cancel()
        let id = locationRequestID
        locationRequest = { [weak self] location in
            guard let self, self.requestID == id else { return }
            callback(location)
        }
        manager.requestLocation()
        armLocationTimeout(request: id)
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        let callback = locationRequest
        locationRequest = nil
        locationTimeout?.cancel()
        callback?(location)
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        let callback = locationRequest
        locationRequest = nil
        locationTimeout?.cancel()
        callback?(nil)
    }

    // MARK: MapKit search

    private func startSearch(_ query: PhotoNativeContract.PlaceQuery, nearby: Bool, center: CLLocation?,
                             locationReason: String?, request: UUID, reply: @escaping (Any) -> Void,
                             fail: @escaping (String) -> Void) {
        guard requestID == request else { return }
        let search: MKLocalSearch
        if nearby, let center, #available(iOS 13.0, *) {
            let poi = MKLocalPointsOfInterestRequest(center: center.coordinate, radius: query.radius)
            search = MKLocalSearch(request: poi)
        } else {
            let plain = MKLocalSearch.Request()
            plain.naturalLanguageQuery = query.text
            if let center { plain.region = region(center: center, radius: query.radius) }
            if !nearby { plain.resultTypes = [.pointOfInterest, .address] }
            search = MKLocalSearch(request: plain)
        }
        activeSearch = search
        let completion: MKLocalSearch.CompletionHandler = { [weak self] response, error in
            guard let self, self.requestID == request else { return }
            self.activeSearch = nil
            if error != nil {
                self.activeFail = nil
                fail("search_failed")
                return
            }
            let centerCoordinate = center?.coordinate
            let items = (response?.mapItems ?? []).compactMap { self.item($0, center: centerCoordinate) }
            let ordered = self.dedupeAndOrder(items, query: query.text, center: centerCoordinate)
            let reason = locationReason
            self.activeFail = nil
            reply(PhotoNativeContract.placeEnvelope(items: ordered,
                                                    degraded: reason != nil,
                                                    reason: reason))
        }
        search.start(completionHandler: completion)
    }

    private func region(center: CLLocation, radius: Double) -> MKCoordinateRegion {
        MKCoordinateRegion(center: center.coordinate,
                           latitudinalMeters: max(100, min(2_000, radius * 2)),
                           longitudinalMeters: max(100, min(2_000, radius * 2)))
    }

    private func item(_ mapItem: MKMapItem, center: CLLocationCoordinate2D?) -> [String: Any]? {
        // MKLocalSearch has no per-request locale/language API. The `name`
        // supplied by MapKit is provider/system-localized; the App declaration
        // gives Foundation its supported bundle languages, but does not force
        // a per-search result language. Do not translate or rewrite the name.
        let name = mapItem.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let coordinate = mapItem.location.coordinate
        guard !name.isEmpty, CLLocationCoordinate2DIsValid(coordinate),
              abs(coordinate.latitude) <= 90, abs(coordinate.longitude) <= 180 else { return nil }
        let distance = center.map { Int(round(CLLocation(latitude: $0.latitude, longitude: $0.longitude)
            .distance(from: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)))) }
        return PhotoNativeContract.placeItem(
            id: PhotoNativeContract.stablePlaceID(name: name, latitude: coordinate.latitude, longitude: coordinate.longitude),
            name: name,
            address: address(mapItem),
            category: category(mapItem.pointOfInterestCategory?.rawValue),
            latitude: coordinate.latitude,
            longitude: coordinate.longitude,
            distance: distance
        )
    }

    private func dedupeAndOrder(_ items: [[String: Any]], query: String?, center: CLLocationCoordinate2D?) -> [[String: Any]] {
        var seen = Set<String>()
        let unique = items.filter { item in
            guard let id = item["id"] as? String else { return false }
            return seen.insert(id).inserted
        }
        let q = query?.folding(options: [.diacriticInsensitive, .widthInsensitive], locale: .current).lowercased()
        return unique.sorted { lhs, rhs in
            let ln = (lhs["name"] as? String)?.lowercased() ?? ""
            let rn = (rhs["name"] as? String)?.lowercased() ?? ""
            if let q, !q.isEmpty {
                let lp = ln.hasPrefix(q), rp = rn.hasPrefix(q)
                if lp != rp { return lp }
            }
            let ld = (lhs["distance"] as? NSNumber)?.doubleValue ?? .greatestFiniteMagnitude
            let rd = (rhs["distance"] as? NSNumber)?.doubleValue ?? .greatestFiniteMagnitude
            if ld != rd { return ld < rd }
            return ln.localizedStandardCompare(rn) == .orderedAscending
        }.prefix(query == nil ? 30 : 15).map { $0 }
    }

    private func address(_ mapItem: MKMapItem) -> String {
        if let full = mapItem.addressRepresentations?.fullAddress(includingRegion: false, singleLine: true), !full.isEmpty {
            return full
        }
        return mapItem.addressRepresentations?.cityWithContext ?? ""
    }

    private func category(_ raw: String?) -> String {
        let value = raw?.lowercased() ?? ""
        if value.contains("restaurant") || value.contains("bakery") || value.contains("food") { return "food" }
        if value.contains("cafe") || value.contains("coffee") { return "cafe" }
        if value.contains("bar") || value.contains("brewery") || value.contains("winery") { return "bar" }
        if value.contains("train") || value.contains("subway") || value.contains("bus") { return "station" }
        if value.contains("airport") || value.contains("transit") || value.contains("ferry") { return "transit" }
        if value.contains("hotel") || value.contains("lodging") || value.contains("campground") { return "lodging" }
        if value.contains("park") || value.contains("garden") || value.contains("beach") { return "park" }
        if value.contains("museum") || value.contains("theater") || value.contains("theatre") || value.contains("aquarium") || value.contains("zoo") || value.contains("stadium") { return "sight" }
        if value.contains("worship") || value.contains("church") || value.contains("temple") || value.contains("mosque") || value.contains("shrine") { return "worship" }
        if value.contains("school") || value.contains("university") || value.contains("hospital") || value.contains("police") || value.contains("library") || value.contains("postoffice") { return "public" }
        if value.contains("store") || value.contains("shop") || value.contains("market") || value.contains("pharmacy") { return "shop" }
        return "other"
    }

    private func errorCode(_ error: PhotoNativeContract.ContractError) -> String {
        switch error {
        case .badURL: return "bad_url"
        case .badKind: return "bad_kind"
        case .badName: return "bad_name"
        case .badQuery: return "bad_query"
        case .badCoordinate: return "bad_coordinate"
        }
    }
}
