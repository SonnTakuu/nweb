// 智能缓存装箱（SmartPlanner）的单元测试：在 Mac 上直接编译运行（scripts/video-offline-planner-test.sh）。
import Foundation
enum VideoStore { static func safeID(_ s: String) -> Bool { !s.isEmpty } }
typealias E = SmartPlanner.Entry
let MB: Int64 = 1024 * 1024
var fails = 0
func check(_ name: String, _ got: [String], _ want: [String], _ extra: String = "") {
    if got == want { print("ok   \(name)") } else { fails += 1; print("FAIL \(name): got \(got) want \(want) \(extra)") }
}
// 1. 预算内按 p 从高到低；放不下的跳过，后面更小的还能放
do {
    let es = [E(id: "a", sizeBytes: 300 * MB, p: 0.9, rank: 0), E(id: "b", sizeBytes: 400 * MB, p: 0.8, rank: 1), E(id: "c", sizeBytes: 150 * MB, p: 0.5, rank: 2)]
    let r = SmartPlanner.plan(entries: es, budget: 500 * MB, have: [:], manual: [], watched: [], keep: [])
    check("greedy by value, skip what doesn't fit", r.want, ["a", "c"], "\(r.skipped)")
    check("skipped reason", [r.skipped["b"] ?? ""], ["budget"])
}
// 2. 剧集打包：第 2 集放不下 → 第 3 集也不要（即使放得下）
do {
    let es = [E(id: "e1", sizeBytes: 200 * MB, p: 0.9, bundle: "s", bundleIndex: 0, rank: 0),
              E(id: "e2", sizeBytes: 400 * MB, p: 0.77, bundle: "s", bundleIndex: 1, rank: 1),
              E(id: "e3", sizeBytes: 100 * MB, p: 0.65, bundle: "s", bundleIndex: 2, rank: 2),
              E(id: "m", sizeBytes: 100 * MB, p: 0.3, rank: 3)]
    let r = SmartPlanner.plan(entries: es, budget: 500 * MB, have: [:], manual: [], watched: [], keep: [])
    check("bundle gap rule", r.want, ["e1", "m"], "\(r.skipped)")
}
// 3. 手动的、看过的不要也不占预算；估计大小多算 10%
do {
    let es = [E(id: "a", sizeBytes: 450 * MB, estimated: true, p: 0.9, rank: 0), E(id: "b", sizeBytes: 450 * MB, p: 0.8, rank: 1),
              E(id: "c", sizeBytes: 450 * MB, p: 0.7, rank: 2), E(id: "d", sizeBytes: 50 * MB, p: 0.1, rank: 3)]
    let r = SmartPlanner.plan(entries: es, budget: 500 * MB, have: [:], manual: ["b"], watched: ["c"], keep: [])
    check("estimate +10% (495MB fits), manual/watched skipped", r.want, ["a"], "\(r.skipped) used=\(r.used / MB)")
}
// 4. 已经下好的用实际大小
do {
    let es = [E(id: "a", sizeBytes: 900 * MB, estimated: true, p: 0.9, rank: 0), E(id: "b", sizeBytes: 300 * MB, p: 0.8, rank: 1)]
    let r = SmartPlanner.plan(entries: es, budget: 500 * MB, have: ["a": 120 * MB], manual: [], watched: [], keep: [])
    check("real size on disk wins over estimate", r.want, ["a", "b"])
}
// 5. 正在看的先留（即使片单里排得低或者不在片单里）
do {
    let es = [E(id: "a", sizeBytes: 400 * MB, p: 0.9, rank: 0)]
    let r = SmartPlanner.plan(entries: es, budget: 500 * MB, have: ["w": 300 * MB], manual: [], watched: [], keep: ["w"])
    check("keep in-progress first", r.want, ["w"], "\(r.skipped)")
}
// 6. 预算调小：同一份片单重排，后面的掉出去
do {
    let es = (0..<10).map { E(id: "v\($0)", sizeBytes: 100 * MB, p: 1 - Double($0) / 10, rank: $0) }
    let big = SmartPlanner.plan(entries: es, budget: 1000 * MB, have: [:], manual: [], watched: [], keep: [])
    let small = SmartPlanner.plan(entries: es, budget: 500 * MB, have: [:], manual: [], watched: [], keep: [])
    check("budget 1000 → 10 items", [String(big.want.count)], ["10"])
    check("budget 500 → top 5", small.want, ["v0", "v1", "v2", "v3", "v4"])
}
// 7. 片单 JSON 解析（后端 16 设计稿的形状）
do {
    let j: [String: Any] = ["id": "x1", "kind": "episode", "title": "E1", "seriesId": "s1", "season": 1, "episode": 2, "durationSec": 1500,
                            "sizeBytes": 734003200, "sizeEstimated": false, "p": 0.61, "reasons": [["code": "next_up"]], "source": "next_up", "bundle": ["id": "s1", "index": 1]]
    let e = E(json: j, rank: 4)
    check("parse entry", [e?.id ?? "", e?.bundle ?? "", String(e?.bundleIndex ?? -1), String(e?.sizeBytes ?? 0), e?.reasons.first ?? ""], ["x1", "s1", "1", "734003200", "next_up"])
}
print(fails == 0 ? "ALL OK" : "\(fails) FAILED")
exit(fails == 0 ? 0 : 1)
