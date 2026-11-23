// 照片智能（I7）规则单测＋ Mac 上的体检速度。不要模拟器。
// 跑法：scripts/photoai-rules-test.sh（会先用 mkmedia 生成测试照片）
import Foundation
setvbuf(stdout, nil, _IONBF, 0)

var fails = 0, passes = 0
func check(_ ok: Bool, _ msg: String) { if ok { passes += 1; print("  ok  ", msg) } else { fails += 1; print("  FAIL", msg) } }
let dir = URL(fileURLWithPath: CommandLine.arguments[1])
let manifest = try! JSONSerialization.jsonObject(with: Data(contentsOf: dir.appendingPathComponent("manifest.json"))) as! [[String: Any]]
let iso = ISO8601DateFormatter()

// ---- 1. 真图体检（Mac 的 Vision；和手机同一份 PhotoExam.swift） ----
print("1. 体检（Mac，同一份代码）")
let ex = PhotoExaminer()
var photos: [PAPhoto] = []
var times: [Double] = []
for m in manifest {
  let f = m["file"] as! String
  let img = PhotoExaminer.loadImage(url: dir.appendingPathComponent(f))!
  let e = ex.examine(img)
  times.append(e.ms["total"] ?? 0)
  photos.append(PAPhoto(id: f, t: iso.date(from: m["t"] as! String)!, exam: e, feature: e.feature, cameraKey: "TestCam"))
}
let warm = Array(times.dropFirst()).sorted()
print(String(format: "  每张（5 项请求＋关键点＋CI）：中位 %.1f ms，最慢 %.1f ms（不含首张预热 %.1f ms），设备 %@", warm[warm.count / 2], warm.last!, times[0], photos[1].exam!.dev))
check(photos.allSatisfy { $0.exam?.aes != nil && $0.exam?.fpDim == 768 }, "每张都有美学分和 768 维特征")
check(photos.allSatisfy { $0.exam?.rev == ["aes": 1, "fp": 2, "faceq": 3, "human": 2, "cls": 2] }, "修订号固定为 aes1 fp2 faceq3 human2 cls2")
let receipt = photos.first { $0.id.hasPrefix("U0") }!
print("  收据图：aes \(receipt.exam!.aes!) utility \(receipt.exam!.utility!) labels \(receipt.exam!.labels.map(\.id))")

// 编码往返
let enc = photos[0].exam!.jsonString()
check(PhotoExam.from(json: enc)?.jsonString() == enc, "体检 JSON 往返一致")
print("  A 组清晰度 \(photos.filter { $0.id.hasPrefix("A") }.map { "\($0.id.prefix(2)) \($0.exam!.sharp!)" })；B 组哈希距离 B0–B3 \(PhotoExaminer.hamming(photos.first { $0.id.hasPrefix("B0") }!.exam!.ph, photos.first { $0.id.hasPrefix("B3") }!.exam!.ph)!)")
let v = photos[0].feature!, v2 = PhotoFeature.decode(PhotoFeature.encode(v))
check(PhotoFeature.distance(v, v2) < 0.01, "半精度存储误差 < 0.01（实际 \(String(format: "%.4f", PhotoFeature.distance(v, v2)))）")

// ---- 2. 分组 ----
print("2. 分组")
let gs = PhotoGrouping.groups(photos)
for g in gs { print("  组 \(g.kind) \(g.members.map { String($0.prefix(2)) }) 留 \(g.picks.map { String($0.prefix(2)) }) 理由 \(g.reasons.mapValues { $0 }.sorted { $0.key < $1.key }.map { "\($0.key.prefix(2)):\($0.value.joined(separator: "+"))" })") }
func group(_ p: String) -> PAGroup? { gs.first { $0.members.contains { $0.hasPrefix(p) } } }
for name in ["A", "B", "C"] {
  let expected = Set(manifest.filter { ($0["group"] as? String) == name }.map { $0["file"] as! String })
  let g = group(name + "0")
  check(g != nil && Set(g!.members) == expected, "组 \(name) 的成员正好是 \(expected.count) 张")
  let bad = Set(manifest.filter { ($0["group"] as? String) == name && ($0["bad"] as? Bool) == true }.map { $0["file"] as! String })
  check(g.map { Set($0.picks).isDisjoint(with: bad) } ?? false, "组 \(name) 没有选中糊 / 暗的那张")
}
check(group("A0")?.kind == "burst", "A（0.4 秒间隔）是连拍")
check(group("B0")?.kind == "similar", "B（8 秒间隔）是相似")
check(group("S0") == nil && group("T0") == nil && group("D0") == nil, "单张、隔 20 分钟的同内容、第二天的单张都不成组")
check(gs.count == 3, "一共 3 组（实际 \(gs.count)）")
check(group("B0")!.reasons.first { $0.key.hasPrefix("B2") }!.value != ["near_duplicate"], "B 组裁掉 30% 的那张不算「几乎一样」（构图不同；分数差 > 0.10 所以没当第 2 张）")
check(group("B3")!.reasons.first { $0.key.hasPrefix("B3") }!.value.contains("blurry_or_dark"), "B 组糊的那张（Vision 美学分仍有 0.47）按相对清晰度判成 blurry_or_dark")
check(group("A3")!.reasons.first { $0.key.hasPrefix("A3") }!.value.contains("blurry_or_dark"), "A 组糊的那张理由是 blurry_or_dark")
check(PhotoGrouping.groups(photos) == gs, "重复跑结果一样（组 id 稳定）")

// ---- 3. 人脸规则（合成的体检数据：没有真人照片可用，Vision 人脸准确度要在真机 / 真库上校准） ----
print("3. 人脸规则（合成数据）")
func face(_ x: Double, q: Double, ear: [Double] = [0.3, 0.3], smile: Bool = false, size: Double = 0.2) -> PhotoExam.Face {
  PhotoExam.Face(x: x, y: 0.3, w: size, h: size, q: q, ear: ear, ciClosed: [false, false], smile: smile)
}
func fake(_ id: String, _ t: Double, aes: Double, faces: [PhotoExam.Face], fpShift: Float = 0, fav: Bool = false, pick: String? = nil) -> PAPhoto {
  var e = PhotoExam(); e.aes = aes; e.faces = faces; e.faceCount = faces.count
  var f = [Float](repeating: 0.03, count: 768); f[0] += fpShift
  return PAPhoto(id: id, t: Date(timeIntervalSince1970: 1_800_000_000 + t), exam: e, feature: f, burstPick: pick, favorite: fav)
}
let fam = [
  fake("open-smile", 0.0, aes: 0.5, faces: [face(0.1, q: 0.7, smile: true), face(0.5, q: 0.6, smile: true)]),
  fake("closed",     0.3, aes: 0.7, faces: [face(0.1, q: 0.8, ear: [0.05, 0.06]), face(0.5, q: 0.7)]),
  fake("one-left",   0.6, aes: 0.6, faces: [face(0.1, q: 0.7)]),
  fake("low-q",      0.9, aes: 0.5, faces: [face(0.1, q: 0.3), face(0.5, q: 0.3)]),
  fake("fav",        1.2, aes: 0.1, faces: [face(0.1, q: 0.2), face(0.5, q: 0.2)], fav: true),
  fake("passerby",   1.5, aes: 0.5, faces: [face(0.1, q: 0.7, smile: true), face(0.5, q: 0.6, smile: true), face(0.8, q: 0.1, size: 0.03)]),
]
let fg = PhotoGrouping.groups(fam)
check(fg.count == 1 && fg[0].members.count == 6, "6 张合成连拍成一组")
let g = fg[0]
print("  分数 \(g.scores.sorted { $0.value > $1.value }.map { "\($0.key) \($0.value)" })")
check(!g.picks.contains("closed"), "闭眼的不选（尽管它美学分最高）")
check(g.reasons["closed"]?.first == "eyes_closed", "闭眼那张的理由是 eyes_closed")
check(g.reasons["one-left"]?.contains("missing_person") == true, "少一个人的理由是 missing_person")
check(g.keep.contains("fav") && g.reasons["fav"] == ["favorite"], "收藏的永远建议保留")
check(g.picks.first == "open-smile" || g.picks.first == "passerby", "第一张是睁眼、笑、两个人都在的（路人小脸不算主要人脸）")
var withUser = fam; withUser[3].burstPick = "user"
check(PhotoGrouping.groups(withUser)[0].picks.first == "low-q", "用户在「照片」里自己选过的排第一")
let ciOnly = fake("ci", 0, aes: 0.8, faces: [PhotoExam.Face(x: 0.1, y: 0.1, w: 0.2, h: 0.2, q: 0.8, ear: [0.3, 0.3], ciClosed: [true, true], smile: false)])
check(PhotoGrouping.eyesClosed(ciOnly.exam!.faces[0], .defaults), "Core Image 说两眼都闭 → 算闭眼")
var noCI = PhotoAIRules.defaults; noCI.useCIBlink = false
check(!PhotoGrouping.eyesClosed(ciOnly.exam!.faces[0], noCI), "关掉 useCIBlink 后只看关键点")

// 第 2 张：分数接近、构图不同 → 两张都留
var f2 = [Float](repeating: 0.03, count: 768); f2[1] = 0.6
var other = fake("wide", 0.4, aes: 0.48, faces: [face(0.1, q: 0.68, smile: true), face(0.5, q: 0.6, smile: true)]); other.feature = f2
let g2 = PhotoGrouping.groups([fam[0], other, fam[1]], rules: { var r = PhotoAIRules.defaults; r.burstMaxDist = 2; return r }())
check(g2.first?.picks == ["open-smile", "wide"], "分数差 ≤ 0.10 且构图不同（距离 ≥ 0.35）→ 留 2 张（实际 \(g2.first?.picks ?? [])）")

// ---- 4. 规则可调 ----
print("4. 规则可调")
let r2 = PhotoAIRules.defaults.merged(with: ["similarDist": 0.1, "nope": 1])
check(r2.similarDist == 0.1 && r2.burstGap == 2.0, "merged 只改给了的键、忽略未知键")
check(PhotoGrouping.groups(photos, rules: r2).first { $0.members.contains("B0-orig.jpg") }?.members.count ?? 0 < 4, "相似距离调小后 B 组变小")

// ---- 5. 适合发动态 ----
print("5. 适合发动态")
let tz = TimeZone(identifier: "Asia/Tokyo")!
let ms = PhotoGrouping.moments(photos, groups: gs, tz: tz)
for m in ms { print("  \(m.day) \(m.count) 张 → 推荐 \(m.picks.map { String($0.prefix(2)) }) 封面 \(m.cover?.prefix(2) ?? "-") worthy \(m.worthy) \(m.why) @\(m.lat ?? 0),\(m.lng ?? 0)") }
check(ms.count == 2, "两天切成 2 段（11-15 上午间隔都 < 45 分钟是一件事；11-16 大阪另一件）—— 实际 \(ms.count)")
check(ms.allSatisfy { !$0.picks.contains("U0-receipt.jpg") }, "收据不进推荐")
check(ms.allSatisfy { m in Set(m.picks).isDisjoint(with: ["A3-blur.jpg", "A5-dark.jpg", "B3-blur.jpg", "C2-blur.jpg"]) }, "糊 / 暗的不进推荐")
check(ms.allSatisfy { m in m.picks.filter { $0.hasPrefix("A") }.count <= 1 && m.picks.filter { $0.hasPrefix("C") }.count <= 1 }, "每个连拍组最多出一张")
let byDay = PhotoGrouping.moments(photos, groups: gs, by: "day", tz: tz)
check(byDay.count == 2 && byDay.map(\.day) == ["2026-11-15", "2026-11-16"], "按天：两条")
let range = PhotoGrouping.moments(photos, groups: gs, by: "range", tz: tz)
check(range.count == 1 && range[0].picks.count <= 9, "整个范围（如一段旅行）一条、最多 9 张")

print("\n\(passes) 过 / \(fails) 不过")
exit(fails == 0 ? 0 : 1)
