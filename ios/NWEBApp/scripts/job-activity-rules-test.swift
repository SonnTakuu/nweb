// T-113 后台任务实时活动的规则测试（macOS 上直接编译产品源码里的规则部分，不起模拟器）。
// 跑法：scripts/job-activity-rules-test.sh
// 覆盖：还在清点不报数、有总量时数和实际一致、等待写原因、需处理落到能处理的那一页、
//       正常完成的夜间备份不通知、出错才通知、结果写在卡上就不另发通知、排序和最多三行。
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String, line: Int = #line) {
    if ok { print("ok   \(what)") } else { failures += 1; print("FAIL \(what) (line \(line))") }
}

let zh = JobCopy(Locale(identifier: "zh-Hans"))

// MARK: 照片备份

do {
    // 还在清点：本轮扫描还没结束 → 不写数、不画圈和线，只有文字状态。
    var s = JobRules.BackupInput(); s.running = true; s.counted = false; s.left = 40
    let r = JobRules.backup(s)!
    check(r.phase == .run && !r.counted && r.value == nil && r.fraction == nil, "备份还在清点：没有百分比、比例圈和进度线")
    check(zh.title(r) == "照片备份 · 还在清点", "备份还在清点：标题写「照片备份 · 还在清点」")
    check(!zh.note(r).contains("%"), "备份还在清点：句子里没有百分比")

    // 还在清点时等充电：只写原因和条件，不写数。
    var w = JobRules.BackupInput(); w.blockedBy = "waiting_power"; w.counted = false; w.left = 40
    let wr = JobRules.backup(w)!
    check(wr.phase == .wait && wr.value == nil && wr.action == nil, "备份清点中等充电：等待中、没有数、没有按钮")
    check(zh.note(wr) == "等充电，接上电源自动继续", "备份等充电：写出「等充电，接上电源自动继续」")

    // 有总量的执行中：数和实际一致（已传 116、还剩 12 → 91%，外圈比例同一个数）。
    var c = JobRules.BackupInput(); c.running = true; c.counted = true; c.roundDone = 116; c.left = 12
    let cr = JobRules.backup(c)!
    check(cr.value == "91%" && abs(cr.fraction! - 0.91) < 0.001, "备份执行中：116/(116+12) 写 91%，外圈 0.91")
    check(zh.note(cr) == "还剩 12 项，已传 116 项", "备份执行中：句子和账本一致")
    var almost = c; almost.roundDone = 999; almost.left = 1
    check(JobRules.backup(almost)!.value == "99%", "备份没传完不写 100%")

    // 断网：需处理，只有一个「重试」，唤醒的是那一项。
    var n = JobRules.BackupInput(); n.blockedBy = "network_unavailable"; n.counted = true; n.roundDone = 3; n.left = 2; n.retryId = "abc"
    let nr = JobRules.backup(n)!
    check(nr.phase == .need && nr.action == .retry && nr.retryId == "abc", "备份断网：需处理＋一个重试（同一项）")
    check(zh.note(nr) == "网络中断，备份未完成", "备份断网：写明原因")

    // 有项没传上：需处理，「去处理」落到备份页。
    var f = JobRules.BackupInput(); f.counted = true; f.roundDone = 126; f.left = 0; f.failed = 2
    let fr = JobRules.backup(f)!
    check(fr.phase == .need && fr.action == .open && fr.route == "/photos/grid?job=backup", "备份有失败项：去处理落到备份页")
    check(zh.note(fr) == "2 项没传上，其余已传完", "备份有失败项：句子")

    // 本轮传完：已完成，写结果。
    var d = JobRules.BackupInput(); d.counted = true; d.roundDone = 128; d.left = 0
    let dr = JobRules.backup(d)!
    check(dr.phase == .done && dr.value == "100%" && zh.note(dr) == "本轮 128 项都已在服务器上", "备份做完：写结果")

    // 关着、暂停、没权限：什么都不显示。
    var off = c; off.enabled = false
    check(JobRules.backup(off) == nil, "备份关着：不显示")
    var paused = c; paused.paused = true
    check(JobRules.backup(paused) == nil, "备份暂停：不显示")
}

// MARK: 通知：正常完成的夜间备份不弹，出错才弹

do {
    check(!JobRules.backupFailureNotice(failed: 0, alreadyNoticed: 0, activityShowsNeed: false), "夜间备份正常完成（0 失败）：不通知")
    check(JobRules.backupFailureNotice(failed: 2, alreadyNoticed: 0, activityShowsNeed: false), "夜间备份有 2 项失败：通知")
    check(!JobRules.backupFailureNotice(failed: 2, alreadyNoticed: 2, activityShowsNeed: false), "同样的失败已经提醒过：不再通知")
    check(!JobRules.backupFailureNotice(failed: 3, alreadyNoticed: 2, activityShowsNeed: true), "锁屏卡正写着需处理：不另发通知")
    check(!JobRules.publishNotice(activityShown: true), "视频发布结果已写在锁屏卡上：不另发「上传完成」")
    check(JobRules.publishNotice(activityShown: false), "实时活动被关掉：退回发一条通知")
    // 夜里自动备份不起活动：只有执行中或等待中才可能起一张新卡（需处理、做完只更新已有的）。
    let done = JobRules.backup({ var d = JobRules.BackupInput(); d.counted = true; d.roundDone = 5; return d }())!
    let need = JobRules.backup({ var d = JobRules.BackupInput(); d.counted = true; d.failed = 1; return d }())!
    check(!JobRules.mayStart([done]) && !JobRules.mayStart([need]), "做完、需处理都不会凭空起一张卡")
}

// MARK: 离线下载

do {
    func ep(_ n: Int, _ done: Bool, _ p: Double? = nil) -> JobRules.DownloadItem { .init(done: done, episode: n, title: "第\(n)集", progress: p) }
    let batch = (1...8).map { ep($0, $0 <= 3, $0 == 4 ? 0.4 : nil) }
    let r = JobRules.download(.init(st: "run", batch: batch, series: "小城故事"))!
    check(r.value == "3/8" && abs(r.fraction! - 0.375) < 0.001, "下载执行中：3/8，外圈 0.375")
    check(zh.note(r) == "3 集已可看，第 4 集下载中" && zh.unit(r) == " 集", "下载执行中：句子和单位")
    let wifi = JobRules.download(.init(st: "paused", why: "cell", batch: batch, series: "小城故事"))!
    check(wifi.phase == .wait && zh.note(wifi) == "等 Wi-Fi，连上自动继续", "下载等 Wi-Fi：写原因和条件")
    let full = JobRules.download(.init(st: "full", why: "device", batch: batch, series: "小城故事"))!
    check(full.phase == .need && full.action == .open && full.route == "/videos/home?job=download" && zh.note(full) == "手机空间不足，还差 5 集",
          "下载空间不足：需处理，去处理落到离线列表")
    let movie = JobRules.download(.init(st: "run", batch: [.init(done: false, episode: nil, title: "电影", progress: nil)]))!
    check(movie.value == nil && movie.fraction == nil && movie.note == .counting, "单部电影没有可靠总量：虚线、不写数")
    let movie2 = JobRules.download(.init(st: "run", batch: [.init(done: false, episode: nil, title: "电影", progress: 0.42)]))!
    check(movie2.value == "42%", "单部电影有总字节：写百分比")
    let all = JobRules.download(.init(st: "done", batch: (1...8).map { ep($0, true) }, series: "小城故事"))!
    check(all.phase == .done && zh.note(all) == "8 集已可离线看", "下载做完：写结果")
}

// MARK: 视频发布、排序、地址、窄屏不断行

do {
    let need = JobRow(kind: .publish, phase: .need, note: .rejected, percent: 72, action: .open, route: JobRules.publishRoute("up 1/x"), at: 0)
    check(need.route == "/videos/home?job=publish&upload=up%201%2Fx", "发布需处理：去处理落到那一次上传（标识转义）")
    check(zh.note(need).contains("收\u{2060}下"), "「收下」中间是不断行连接符，窄屏不会拆开")
    let dl = JobRow(kind: .download, phase: .run, note: .downloading, done: 3, total: 8, route: "/", at: 0)
    let bk = JobRow(kind: .backup, phase: .wait, note: .power, route: "/", at: 0)
    let pbDone = JobRow(kind: .publish, phase: .done, note: .published, percent: 100, route: "/", at: 0)
    check(JobRules.ordered([bk, dl, need]).map(\.kind) == [.publish, .download, .backup], "需处理排最前，其次下载，备份最后")
    check(JobRules.ordered([pbDone, bk, dl]).map(\.kind) == [.download, .backup, .publish], "做完的排在还在进行的后面")
    check(JobRules.newlyNeeding(old: [dl], new: [need, dl]).map(\.kind) == [.publish], "只有新变成需处理的那件才提醒")
    check(JobRules.newlyNeeding(old: [need], new: [need]).isEmpty, "已提醒过的需处理不再响")
    let u = JobLink.url("/videos/home?job=download")
    check(JobLink.path(from: u) == "/videos/home?job=download", "点卡面的地址能还原出站内路径")
    check(JobLink.path(from: URL(string: "nweb-job://open?path=//evil.example")!) == nil, "不认跨站地址")
    check(JobLink.path(from: URL(string: "https://open?path=/x")!) == nil, "不认别的协议")
    // 卡面副标题（PM 退回：Duo 外屏上「发布未｜完成」）：中日文只在标点后可折行。
    let wjs: Set<Character> = ["\u{2060}"]
    let safe = zh.lineSafe(zh.note(need))
    check(safe.split(separator: "，").map { String($0).filter { !wjs.contains($0) } } == ["服务器没有收下", "发布未完成"], "lineSafe 不改字，只在逗号处分句")
    check(!safe.contains("未完成") && safe.contains("未\u{2060}完\u{2060}成"), "「发布未完成」内部全粘连，不会断成「发布未｜完成」")
    check(!safe.contains("，\u{2060}"), "逗号后保留折行处")
    check(JobCopy(Locale(identifier: "en")).lineSafe("Not accepted by the server") == "Not accepted by the server", "英文不加连接符")
    var allNotes: [String] = []
    for lang in [zh, JobCopy(Locale(identifier: "ja"))] {
        for n in [JobRow.Note.downloading, .backingUp, .uploading, .counting, .wifi, .power, .network, .lowData, .paused, .space, .limit, .login, .failedItems, .networkLost, .rejected, .downloaded, .backedUp, .published, .accepted] {
            for short in [false, true] {
                let r = JobRow(kind: n == .backingUp || n == .counting ? .backup : n == .downloading ? .download : .publish, phase: .run, note: n, done: 3, total: 8, next: 4, route: "/", at: 0)
                let s = lang.lineSafe(lang.note(r, short: short)); allNotes.append(s)
                let cs = Array(s)
                var ok = !s.contains(" ")
                for i in 0..<(cs.count - 1) where !["，", "、", "・", "。", "\u{2060}"].contains(cs[i]) && cs[i + 1] != "\u{2060}" { ok = false }
                check(ok, "副标题只在标点后可折行：\(lang.note(r, short: short))")
            }
        }
    }
    let enc = try! JSONEncoder().encode([need, dl, bk])
    check(enc.count < 4096, "三行合起来不到 4 KB（\(enc.count) 字节）")
}

print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
