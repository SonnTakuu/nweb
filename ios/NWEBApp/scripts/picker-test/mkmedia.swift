import Foundation
import ImageIO
import CoreGraphics
import UniformTypeIdentifiers
func make(_ path: String, _ type: UTType, w: Int, h: Int, color: (CGFloat,CGFloat,CGFloat), lat: Double, lng: Double, date: String, orient: Int) {
  let cs = CGColorSpaceCreateDeviceRGB()
  let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  ctx.setFillColor(red: color.0, green: color.1, blue: color.2, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: w/3, height: h/3))
  let img = ctx.makeImage()!
  let d = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, type.identifier as CFString, 1, nil)!
  let props: [CFString: Any] = [
    kCGImagePropertyOrientation: orient,
    kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: abs(lat), kCGImagePropertyGPSLatitudeRef: lat < 0 ? "S" : "N", kCGImagePropertyGPSLongitude: abs(lng), kCGImagePropertyGPSLongitudeRef: lng < 0 ? "W" : "E"],
    kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: date, kCGImagePropertyExifOffsetTimeOriginal: "+09:00"],
  ]
  CGImageDestinationAddImage(d, img, props as CFDictionary)
  print(path, CGImageDestinationFinalize(d))
}
make("media/i6-tokyo.jpg", .jpeg, w: 1600, h: 1200, color: (0.9,0.2,0.2), lat: 35.6586, lng: 139.7454, date: "2026:11:01 10:20:30", orient: 1)
make("media/i6-osaka.heic", .heic, w: 1200, h: 1600, color: (0.2,0.4,0.9), lat: 34.6873, lng: 135.5262, date: "2026:10:15 08:00:00", orient: 6)
make("media/i6-sydney.jpg", .jpeg, w: 800, h: 800, color: (0.2,0.8,0.3), lat: -33.8568, lng: 151.2153, date: "2025:01:02 03:04:05", orient: 1)
