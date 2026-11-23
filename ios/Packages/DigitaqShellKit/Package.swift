// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "DigitaqShellKit",
    platforms: [.iOS("26.0")],
    products: [.library(name: "DigitaqShellKit", targets: ["DigitaqShellKit"])],
    targets: [.target(name: "DigitaqShellKit")]
)
