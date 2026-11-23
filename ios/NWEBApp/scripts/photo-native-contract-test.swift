import Foundation

@main
struct PhotoNativeContractTests {
    static func main() throws {
        let image = try PhotoNativeContract.asset([
            "url": "https://nweb.example.test/api/photos/p1/image?size=original",
            "kind": "image",
            "mime": "image/jpeg",
            "filename": "../IMG_0001.JPG",
        ])
        precondition(image.url.scheme == "https")
        precondition(image.filename == "IMG_0001.JPG")

        let video = try PhotoNativeContract.asset([
            "url": "https://nweb.example.test/api/photos/v1/stream?mode=direct",
            "kind": "video",
            "mime": "video/mp4",
        ])
        precondition(video.filename == "video.mp4")
        let page = URL(string: "https://nweb.example.test/photos")
        precondition(PhotoNativeContract.isViewerOriginal(image, page: page))
        precondition(PhotoNativeContract.isViewerOriginal(video, page: page))
        for url in ["https://other.test/api/photos/p1/image?size=original",
                    "https://nweb.example.test/api/photos/x%2Fy/image?size=original",
                    "https://nweb.example.test/api/photos/p1/image?size=thumb"] {
            let wrong = try PhotoNativeContract.asset(["url":url, "kind":"image"])
            precondition(!PhotoNativeContract.isViewerOriginal(wrong, page: page))
        }

        do {
            _ = try PhotoNativeContract.asset(["url": "https://nweb.example.test/a", "kind": "audio"])
            preconditionFailure("bad kind accepted")
        } catch PhotoNativeContract.ContractError.badKind {}

        let place = try PhotoNativeContract.placeSearch([
            "q": "大阪 駅", "lat": 34.7025, "lng": 135.4959, "radius": 480, "lang": "ja",
        ], nearby: false)
        precondition(place.text == "大阪 駅")
        precondition(place.latitude == 34.7025 && place.longitude == 135.4959)
        precondition(place.radius == 480 && place.language == "ja")

        do {
            _ = try PhotoNativeContract.placeSearch(["q": "x", "lat": 91, "lng": 0], nearby: false)
            preconditionFailure("bad coordinate accepted")
        } catch PhotoNativeContract.ContractError.badCoordinate {}

        let firstID = PhotoNativeContract.stablePlaceID(name: "喫茶店", latitude: 34.7, longitude: 135.4)
        let secondID = PhotoNativeContract.stablePlaceID(name: "喫茶店", latitude: 34.7, longitude: 135.4)
        precondition(firstID == secondID && firstID.hasPrefix("apple:"))
        let item = PhotoNativeContract.placeItem(id: firstID, name: "喫茶店", address: "大阪市北区",
                                                 category: "cafe", latitude: 34.7, longitude: 135.4, distance: 42)
        let envelope = PhotoNativeContract.placeEnvelope(items: [item])
        precondition(envelope["provider"] as? String == "apple")
        let returned = (envelope["items"] as? [[String: Any]])?.first
        precondition(returned?["source"] as? String == "manual")
        precondition(returned?["sourceId"] == nil)
        precondition((returned?["address"] as? String) == "大阪市北区")
        print("PASS photo native contract: same-origin-shaped assets, coordinates, stable Apple place rows")
    }
}
