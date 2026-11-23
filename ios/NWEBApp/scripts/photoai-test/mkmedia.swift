// 照片智能（I7）测试照片生成器：只用系统自带的图（/Library/User Pictures、桌面图片）做变体，不用任何真人照片。
// 用法：swiftc -O -o /tmp/mkmedia mkmedia.swift && /tmp/mkmedia <输出目录>
// 产出：带 EXIF 拍摄时间（+09:00）和 GPS 的 JPEG，文件名前缀说明用途；manifest.json 记每张的预期（哪组、哪张该被选）。
import AppKit
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "/tmp/photoai-media")
try? FileManager.default.removeItem(at: out)
try! FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
let ctx = CIContext()
func load(_ p: String) -> CIImage {
  let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: p) as CFURL, nil)!
  let opt: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 2048, kCGImageSourceCreateThumbnailWithTransform: true]
  return CIImage(cgImage: CGImageSourceCreateThumbnailAtIndex(src, 0, opt as CFDictionary)!)
}
let tz = TimeZone(identifier: "Asia/Tokyo")!
let base: Date = { var c = DateComponents(); c.year = 2026; c.month = 11; c.day = 15; c.hour = 10; c.minute = 0; c.timeZone = tz; return Calendar(identifier: .gregorian).date(from: c)! }()
var manifest: [[String: Any]] = []
func write(_ img: CIImage, _ name: String, _ t: Date, lat: Double?, lng: Double?, meta: [String: Any]) {
  let cg = ctx.createCGImage(img, from: img.extent)!
  let f = DateFormatter(); f.timeZone = tz; f.dateFormat = "yyyy:MM:dd HH:mm:ss"
  var exif: [CFString: Any] = [kCGImagePropertyExifDateTimeOriginal: f.string(from: t), kCGImagePropertyExifDateTimeDigitized: f.string(from: t),
                               kCGImagePropertyExifOffsetTimeOriginal: "+09:00", kCGImagePropertyExifOffsetTimeDigitized: "+09:00"]
  exif[kCGImagePropertyExifSubsecTimeOriginal] = String(format: "%02d", Int((t.timeIntervalSince1970.truncatingRemainder(dividingBy: 1)) * 100))
  var props: [CFString: Any] = [kCGImagePropertyExifDictionary: exif, kCGImageDestinationLossyCompressionQuality: 0.9,
                                kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "Apple", kCGImagePropertyTIFFModel: "TestCam", kCGImagePropertyTIFFDateTime: f.string(from: t)]]
  if let lat, let lng {
    props[kCGImagePropertyGPSDictionary] = [kCGImagePropertyGPSLatitude: abs(lat), kCGImagePropertyGPSLatitudeRef: lat >= 0 ? "N" : "S",
                                            kCGImagePropertyGPSLongitude: abs(lng), kCGImagePropertyGPSLongitudeRef: lng >= 0 ? "E" : "W"]
  }
  let u = out.appendingPathComponent(name + ".jpg")
  let d = CGImageDestinationCreateWithURL(u as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(d, cg, props as CFDictionary); CGImageDestinationFinalize(d)
  var m = meta; m["file"] = u.lastPathComponent; m["t"] = ISO8601DateFormatter().string(from: t); manifest.append(m)
}
func crop(_ i: CIImage, _ fx: CGFloat, _ dx: CGFloat = 0, _ dy: CGFloat = 0) -> CIImage {
  let e = i.extent; let w = e.width * (1 - fx), h = e.height * (1 - fx)
  let r = CGRect(x: e.minX + (e.width - w) / 2 + dx * e.width, y: e.minY + (e.height - h) / 2 + dy * e.height, width: w, height: h)
  return i.cropped(to: r).transformed(by: CGAffineTransform(translationX: -r.minX, y: -r.minY))
}
func blur(_ i: CIImage, _ r: Double) -> CIImage { i.clampedToExtent().applyingGaussianBlur(sigma: r).cropped(to: i.extent) }
func bright(_ i: CIImage, _ b: Double) -> CIImage { i.applyingFilter("CIColorControls", parameters: [kCIInputBrightnessKey: b]) }
func dark(_ i: CIImage) -> CIImage { i.applyingFilter("CIExposureAdjust", parameters: [kCIInputEVKey: -2.5]) }
let kyoto = (35.0116, 135.7681), arashiyama = (35.0094, 135.6668), osaka = (34.7025, 135.4959)

// 组 A：连拍 6 张、间隔 0.4 秒（鹰）。第 4 张糊、第 6 张很暗 → 不该被选
let eagle = load("/Library/User Pictures/Animals/Eagle.heic")
let aVar: [(CIImage, String)] = [(eagle, "orig"), (crop(eagle, 0.03, 0.01), "crop3"), (bright(eagle, 0.04), "bright"), (blur(eagle, 9), "blur"),
                                 (crop(eagle, 0.05, -0.01, 0.01), "crop5"), (dark(eagle), "dark")]
for (k, v) in aVar.enumerated() { write(v.0, "A\(k)-\(v.1)", base.addingTimeInterval(Double(k) * 0.4), lat: kyoto.0, lng: kyoto.1, meta: ["group": "A", "variant": v.1, "bad": v.1 == "blur" || v.1 == "dark"]) }
// 组 B：相似 4 张、间隔 8 秒（猫头鹰），构图有一张明显不同（裁掉 30%）
let owl = load("/Library/User Pictures/Animals/Owl.heic")
let bVar: [(CIImage, String)] = [(owl, "orig"), (crop(owl, 0.04), "crop4"), (crop(owl, 0.30, 0.1, 0.1), "tight30"), (blur(owl, 6), "blur")]
for (k, v) in bVar.enumerated() { write(v.0, "B\(k)-\(v.1)", base.addingTimeInterval(120 + Double(k) * 8), lat: kyoto.0, lng: kyoto.1, meta: ["group": "B", "variant": v.1, "bad": v.1 == "blur"]) }
// 单张：同一上午，几分钟一张，不同内容（不该成组）
let singles = ["/Library/User Pictures/Animals/Parrot.heic", "/Library/User Pictures/Animals/Penguin.heic", "/Library/User Pictures/Flowers/Dahlia.heic",
               "/System/Library/Desktop Pictures/.thumbnails/The Beach.heic", "/System/Library/Desktop Pictures/.thumbnails/The Cliffs.heic"]
for (k, p) in singles.enumerated() { write(load(p), "S\(k)-" + ((p as NSString).lastPathComponent as NSString).deletingPathExtension.replacingOccurrences(of: " ", with: ""), base.addingTimeInterval(600 + Double(k) * 400), lat: arashiyama.0, lng: arashiyama.1, meta: ["group": NSNull(), "single": true]) }
// 同一内容但隔了 20 分钟（不该成组：超出时间窗）
write(crop(load("/Library/User Pictures/Animals/Zebra.heic"), 0.02), "T0-zebra", base.addingTimeInterval(4000), lat: arashiyama.0, lng: arashiyama.1, meta: ["group": NSNull()])
write(load("/Library/User Pictures/Animals/Zebra.heic"), "T1-zebra", base.addingTimeInterval(5200), lat: arashiyama.0, lng: arashiyama.1, meta: ["group": NSNull()])
// 「文档」：白底黑字（应被标成实用类、不进推荐）
let doc = NSImage(size: NSSize(width: 1200, height: 1600), flipped: false) { r in
  NSColor.white.setFill(); r.fill()
  let s = (0..<40).map { "Receipt line \($0)   ¥\(100 + $0 * 37)   TAX 10%" }.joined(separator: "\n")
  s.draw(in: r.insetBy(dx: 60, dy: 60), withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 26, weight: .regular), .foregroundColor: NSColor.black]); return true }
write(CIImage(cgImage: doc.cgImage(forProposedRect: nil, context: nil, hints: nil)!), "U0-receipt", base.addingTimeInterval(6000), lat: kyoto.0, lng: kyoto.1, meta: ["utility": true])
// 第二天（大阪）：一组连拍 3 张 + 3 张单张 → 另一段「事」
let day2 = base.addingTimeInterval(26 * 3600)
let dahl = load("/Library/User Pictures/Flowers/Dandelion.heic")
for (k, v) in [(dahl, "orig"), (crop(dahl, 0.03), "crop3"), (blur(dahl, 8), "blur")].enumerated() { write(v.0, "C\(k)-\(v.1)", day2.addingTimeInterval(Double(k) * 0.5), lat: osaka.0, lng: osaka.1, meta: ["group": "C", "variant": v.1, "bad": v.1 == "blur"]) }
for (k, p) in ["/System/Library/Desktop Pictures/.thumbnails/The Desert.heic", "/System/Library/Desktop Pictures/.thumbnails/Tree.heic", "/System/Library/Desktop Pictures/.thumbnails/Catalina Coast.heic"].enumerated() {
  write(load(p), "D\(k)-" + ((p as NSString).lastPathComponent as NSString).deletingPathExtension.replacingOccurrences(of: " ", with: ""), day2.addingTimeInterval(1800 + Double(k) * 900), lat: osaka.0, lng: osaka.1, meta: ["single": true])
}
let j = try! JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
try! j.write(to: out.appendingPathComponent("manifest.json"))
print("wrote \(manifest.count) photos to \(out.path)")
