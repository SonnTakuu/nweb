#if os(iOS)
import ActivityKit
import AppIntents
#endif
import Foundation

// T-113 后台任务实时活动（素材库 ui.live-activity.job）。
//
// 离线下载、照片备份、视频发布共用一张面孔、只占一个活动：一个圆形记号（外圈＝完成比例，圈里＝哪种任务）＋一个数。
// 四种状态：执行中（有总量才写数、画圈和线）、还在清点（total 未知：不写数、不画比例圈或定量线）、
// 等待中（写原因和自动继续的条件）、需处理（写原因，只给一个按钮）。做完的结果写在卡上，不另发通知。
//
// 这个文件同时加入 App target 和活动扩展 target；扩展里不要再复制一份 Attributes，
// 否则 ActivityKit 会把两份类型视为不同的活动。规则部分只用 Foundation，
// 便于 scripts/job-activity-rules-test.swift 在 macOS 上直接编译测试。

/// 一件后台任务在活动里的一行。
struct JobRow: Codable, Hashable, Sendable {
    enum Kind: String, Codable, Hashable, Sendable, CaseIterable { case publish, download, backup }
    enum Phase: String, Codable, Hashable, Sendable { case run, wait, need, done }
    /// 那一句话说什么（文字由 JobCopy 按系统语言写）。
    enum Note: String, Codable, Hashable, Sendable {
        case downloading, backingUp, uploading, counting                 // 执行中／还在清点
        case wifi, power, network, lowData, paused                       // 等待中：会自己继续
        case space, limit, login, failedItems, networkLost, rejected     // 需处理
        case downloaded, backedUp, published, accepted                   // 已完成
    }
    enum Unit: String, Codable, Hashable, Sendable { case episode, item }
    enum Action: String, Codable, Hashable, Sendable { case retry, open }

    var kind: Kind
    var phase: Phase
    var note: Note
    /// 好了几件。
    var done: Int?
    /// 共几件；nil＝还在清点（总量没确定）：任何位置都不写数、不画比例圈或进度线。
    var total: Int?
    /// 只有一件时的百分比（0–100）。和 total 一样，nil 表示没有可靠的量。
    var percent: Int?
    var unit: Unit = .item
    /// 片名／剧名（≤ 40 字），没有就不写。
    var title: String?
    /// 正在下的第几集。
    var next: Int?
    /// 没传上的项数（照片备份）。
    var failed: Int?
    /// 需处理时那一个按钮；其余状态为 nil。
    var action: Action?
    /// 「重试」按钮唤醒的那一项（照片备份：账本里的不透明标识）。
    var retryId: String?
    /// 点卡面／点「去处理」进 App 的哪一页（站内路径）。
    var route: String
    /// 最后一次确认这个数的时间（秒）。
    var at: Double

    /// 有没有可靠的量（还在清点时为 false）。
    var counted: Bool { percent != nil || (total ?? 0) > 0 }

    /// 收起时右边那个数：多件写「好了/共」，一件写百分比；还在清点时没有。
    var value: String? {
        if let percent { return "\(max(0, min(100, percent)))%" }
        guard let total, total > 0 else { return nil }
        let d = max(0, min(total, done ?? 0))
        return total > 1 ? "\(d)/\(total)" : "\(d == total ? 100 : 0)%"
    }

    /// 外圈和进度线的比例；还在清点时没有。
    var fraction: Double? {
        if let percent { return Double(max(0, min(100, percent))) / 100 }
        guard let total, total > 0 else { return nil }
        return Double(max(0, min(total, done ?? 0))) / Double(total)
    }
}

enum JobRules {
    static let doneLinger: TimeInterval = 15 * 60
    static let maxRows = 3

    /// 同时几件：需处理的排最前，其次你刚发起的发布、下载，自动备份最后；做完的排在还在进行的后面。最多三行。
    static func ordered(_ rows: [JobRow]) -> [JobRow] {
        func rank(_ r: JobRow) -> Int {
            let k = JobRow.Kind.allCases.firstIndex(of: r.kind) ?? 0
            switch r.phase {
            case .need: return k
            case .run, .wait: return 10 + k
            case .done: return 20 + k
            }
        }
        return Array(rows.sorted { rank($0) < rank($1) }.prefix(maxRows))
    }

    /// 只在有事在进行（执行中或等待中）时才起一个新的活动；需处理、做完只更新已有的那一个，
    /// 这样夜里自动备份出错、或打开 App 时才发现做完了，都不会凭空弹出一张卡。
    static func mayStart(_ rows: [JobRow]) -> Bool { rows.contains { $0.phase == .run || $0.phase == .wait } }

    /// 哪几件是这次新变成「需处理」的：只有它们响一下（灵动岛展开、手表轻震）。
    static func newlyNeeding(old: [JobRow], new: [JobRow]) -> [JobRow] {
        new.filter { r in r.phase == .need && !old.contains { $0.kind == r.kind && $0.phase == .need && $0.note == r.note } }
    }

    // MARK: 通知（T-113：正常完成不通知，出错或需要你处理才提醒）

    /// 视频发布结束：结果已写在锁屏卡上就不再另发一条；没有活动可显示（系统里关了实时活动）才退回用通知。
    static func publishNotice(activityShown: Bool) -> Bool { !activityShown }

    /// 照片备份的提醒：只在有新的失败项时发；同一件事正显示在锁屏卡的「需处理」上时不重复发。
    /// 正常完成（failed == 0）永远不发。
    static func backupFailureNotice(failed: Int, alreadyNoticed: Int, activityShowsNeed: Bool) -> Bool {
        failed > 0 && failed > alreadyNoticed && !activityShowsNeed
    }

    // MARK: 照片备份 → 一行

    struct BackupInput: Equatable {
        var enabled = true, paused = false, granted = true
        var running = false
        var blockedBy: String?
        var disconnected = false
        /// 这一轮扫描、算哈希是否已结束（结束前总量会变：还在清点）。
        var counted = false
        /// 有正在传或已交给系统的项。
        var uploading = false
        var left = 0, roundDone = 0, failed = 0
        var retryId: String?
        var at: Double = 0
    }

    static let backupRoute = "/photos/grid?job=backup"

    static func backup(_ s: BackupInput) -> JobRow? {
        guard s.enabled, !s.paused, s.granted else { return nil }
        let reason = s.running ? nil : s.blockedBy
        let total = s.counted ? s.roundDone + s.left : nil
        // 本轮完成比例：已在服务器上的／（已在服务器上的＋还剩的）；四舍五入，但没传完不写 100%。
        let percent = total.flatMap { $0 > 0 ? percentOf(s.roundDone, $0) : nil }
        func row(_ p: JobRow.Phase, _ n: JobRow.Note, counted: Bool = true, action: JobRow.Action? = nil) -> JobRow {
            JobRow(kind: .backup, phase: p, note: n, done: counted ? s.roundDone : nil, total: counted ? total : nil,
                   percent: counted ? percent : nil, failed: s.failed > 0 ? s.failed : nil, action: action,
                   retryId: action == .retry ? s.retryId : nil, route: backupRoute, at: s.at)
        }
        if reason == "waiting_power" { return row(.wait, .power) }
        if reason == "network_unavailable" || (reason == "server_unavailable" && s.disconnected) || (reason == nil && s.disconnected && s.left > 0) {
            return row(.need, .networkLost, action: s.retryId == nil ? .open : .retry)
        }
        if reason == "not_logged_in" { return row(.need, .login, action: .open) }
        if reason == "no_space" { return row(.need, .space, action: .open) }
        if reason != nil { return nil }
        if s.running || s.uploading {
            return s.counted ? row(.run, .backingUp) : row(.run, .counting, counted: false)
        }
        if s.left == 0 && s.failed > 0 { return row(.need, .failedItems, action: .open) }
        if s.left == 0 && s.roundDone > 0 { return row(.done, .backedUp) }
        return nil
    }

    // MARK: 离线下载（视频）→ 一行

    struct DownloadItem: Equatable {
        var done: Bool
        var episode: Int?
        var title: String
        /// 0–1；nil＝服务器没给可靠总量。
        var progress: Double?
    }

    struct DownloadInput: Equatable {
        /// VideoStore 的 st：idle / run / paused / offline / full / auth / done …
        var st: String
        var why: String = ""
        /// 这一批（你手动点的那些）里的每一集／每一部。
        var batch: [DownloadItem]
        var series: String?
        var at: Double = 0
    }

    static let downloadRoute = "/videos/home?job=download"

    static func download(_ s: DownloadInput) -> JobRow? {
        guard !s.batch.isEmpty else { return nil }
        let total = s.batch.count
        let done = s.batch.filter(\.done).count
        let allEpisodes = s.batch.allSatisfy { $0.episode != nil }
        let current = s.batch.first { !$0.done }
        var r = JobRow(kind: .download, phase: .run, note: .downloading, done: done, total: total, percent: nil,
                       unit: allEpisodes ? .episode : .item, title: clip(total == 1 ? s.batch[0].title : (s.series ?? current?.title)),
                       next: allEpisodes ? current?.episode : nil, route: downloadRoute, at: s.at)
        if total == 1 {
            // 单部电影：百分比＝已收到的字节／服务器报的总字节；没有可靠总量时虚线、不写数。
            r.total = nil; r.done = nil
            if s.batch[0].done { r.percent = 100 } else { r.percent = s.batch[0].progress.map { min(99, Int($0 * 100)) } }
        }
        if done == total { r.phase = .done; r.note = .downloaded; r.title = clip(s.series ?? s.batch[0].title); return r }
        switch s.st {
        case "auth": r.phase = .need; r.note = .login; r.action = .open
        case "full": r.phase = .need; r.note = s.why == "limit" ? .limit : .space; r.action = .open
        case "offline": r.phase = .wait; r.note = .network
        case "paused": r.phase = .wait; r.note = s.why == "cell" ? .wifi : s.why == "save" ? .lowData : .paused
        default:
            if !r.counted { r.note = .counting }
        }
        return r
    }

    // MARK: 视频发布 → 一行

    static func publishRoute(_ id: String) -> String {
        let safe = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? ""
        return "/videos/home?job=publish&upload=" + safe
    }

    /// 0–100；没做完最多 99，做完才是 100。
    static func percentOf(_ done: Int, _ total: Int) -> Int {
        guard total > 0 else { return 0 }
        if done >= total { return 100 }
        return max(0, min(99, Int((Double(done) * 100 / Double(total)).rounded())))
    }

    static func clip(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t.count > 40 ? String(t.prefix(39)) + "…" : t
    }
}

/// 点灵动岛、锁屏卡或「去处理」时用的地址：nweb-job://open?path=<站内路径>。
/// App 收到后交给点通知的同一条入口（NWEBPushCenter.handleOpen），回到那件事所在的原页面。
enum JobLink {
    static let scheme = "nweb-job"

    static func url(_ route: String) -> URL {
        var c = URLComponents()
        c.scheme = scheme; c.host = "open"
        c.queryItems = [URLQueryItem(name: "path", value: route)]
        return c.url ?? URL(string: scheme + "://open")!
    }

    /// 只认站内路径（以单个 / 开头、无空白、不超过 500 字）。
    static func path(from url: URL) -> String? {
        guard url.scheme == scheme, url.host == "open",
              let p = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "path" })?.value,
              p.hasPrefix("/"), !p.hasPrefix("//"), p.count <= 500,
              p.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil, !p.contains("\\") else { return nil }
        return p
    }
}

/// 卡面上的字（中、日、英），按系统语言选。
struct JobCopy {
    enum Lang { case zh, ja, en }
    let lang: Lang

    /// 按系统首选语言选（不用 Locale.current：活动扩展没有中文、日文本地化，Locale.current 会退回英文）。
    static var system: JobCopy { JobCopy(Locale(identifier: Locale.preferredLanguages.first ?? "en")) }

    init(_ locale: Locale) {
        switch locale.language.languageCode?.identifier {
        case "zh": lang = .zh
        case "ja": lang = .ja
        default: lang = .en
        }
    }

    func kind(_ k: JobRow.Kind) -> String {
        switch (k, lang) {
        case (.download, .zh): "离线下载"
        case (.download, .ja): "オフライン保存"
        case (.download, .en): "Offline Downloads"
        case (.backup, .zh): "相册同步"
        case (.backup, .ja): "写真バックアップ"
        case (.backup, .en): "Photo Backup"
        case (.publish, .zh): "视频发布"
        case (.publish, .ja): "動画の公開"
        case (.publish, .en): "Video Publishing"
        }
    }

    func phase(_ r: JobRow) -> String {
        if r.phase == .run && !r.counted {
            return lang == .zh ? "还在清点" : lang == .ja ? "確認中" : "Counting"
        }
        switch (r.phase, lang) {
        case (.run, .zh): return "执行中"
        case (.run, .ja): return "実行中"
        case (.run, .en): return "In Progress"
        case (.wait, .zh): return "等待中"
        case (.wait, .ja): return "待機中"
        case (.wait, .en): return "Waiting"
        case (.need, .zh): return "需处理"
        case (.need, .ja): return "要対応"
        case (.need, .en): return "Action Needed"
        case (.done, .zh): return "已完成"
        case (.done, .ja): return "完了"
        case (.done, .en): return "Done"
        }
    }

    func title(_ r: JobRow) -> String { kind(r.kind) + " · " + phase(r) }

    /// 大字后面的单位（3/8 集）。
    func unit(_ r: JobRow) -> String {
        guard r.unit == .episode, r.percent == nil else { return "" }
        return lang == .zh ? " 集" : lang == .ja ? " 話" : ""
    }

    /// 下载做到一半时大字后面那句：已可离线看。
    func result(_ r: JobRow) -> String? {
        guard r.kind == .download, r.counted, r.percent == nil else { return nil }
        return lang == .zh ? "已可离线看" : lang == .ja ? "オフラインで視聴可" : "ready offline"
    }

    func button(_ a: JobRow.Action) -> String {
        switch (a, lang) {
        case (.retry, .zh): "重试"
        case (.retry, .ja): "再試行"
        case (.retry, .en): "Retry"
        case (.open, .zh): "去处理"
        case (.open, .ja): "対応する"
        case (.open, .en): "Fix"
        }
    }

    /// 那一句话。short＝手表和同时几件的行里用的短句。
    func note(_ r: JobRow, short: Bool = false) -> String {
        let d = r.done ?? 0, t = r.total ?? 0, left = max(0, t - d)
        let name = r.title.map { lang == .en ? "“\($0)”" : lang == .ja ? "「\($0)」" : "《\($0)》" } ?? ""
        // U+2060（不断行）：窄屏上「收下」不在两个字中间断开（原型定的两处之一）。
        let wj = "\u{2060}"
        switch lang {
        case .zh:
            switch r.note {
            case .downloading:
                if let n = r.next, t > 1 { return short ? "第 \(n) 集下载中" : "\(d) 集已可看，第 \(n) 集下载中" }
                return name.isEmpty ? "正在下载" : "正在下载\(name)"
            case .backingUp: return "还剩 \(left) 项，已传 \(d) 项"
            case .uploading: return name.isEmpty ? "正在上传视频" : "正在上传\(name)"
            case .counting: return r.kind == .backup ? (short ? "正在清点照片" : "正在清点照片，数完再显示进度") : "正在准备文件"
            case .wifi: return short ? "连上 Wi-Fi 自动继续" : "等 Wi-Fi，连上自动继续"
            case .power: return short ? "接上电源自动继续" : "等充电，接上电源自动继续"
            case .network: return short ? "联网后自动继续" : "网络断开，连上自动继续"
            case .lowData: return "低数据模式，关掉后自动继续"
            case .paused: return short ? "已暂停" : "已暂停，在 App 里继续"
            case .space: return left > 0 ? "手机空间不足，还差 \(left) \(r.unit == .episode ? "集" : "项")" : "手机空间不足"
            case .limit: return left > 0 ? "离线空间已满，还差 \(left) \(r.unit == .episode ? "集" : "项")" : "离线空间已满"
            case .login: return "需要重新登录，登录后继续"
            case .failedItems: return "\(r.failed ?? 0) 项没传上，其余已传完"
            case .networkLost: return "网络中断，同步未完成"
            case .rejected: return "服务器没有收\(wj)下，发布未完成"
            case .downloaded: return r.unit == .episode && t > 1 ? "\(t) 集已可离线看" : (name.isEmpty ? "已可离线看" : "\(name)已可离线看")
            case .backedUp: return short ? "\(t) 项都已同步" : "本轮 \(t) 项都已在服务器上"
            case .published: return short ? "已发布，家人可见" : "已发布，家人现在能看到"
            case .accepted: return "已上传，入库后家人可见"
            }
        case .ja:
            switch r.note {
            case .downloading:
                if let n = r.next, t > 1 { return short ? "第\(n)話を保存中" : "\(d)話視聴可・第\(n)話を保存中" }
                return name.isEmpty ? "保存しています" : "\(name)を保存中"
            case .backingUp: return "残り\(left)件・\(d)件送信済み"
            case .uploading: return name.isEmpty ? "動画をアップロード中" : "\(name)をアップロード中"
            case .counting: return r.kind == .backup ? "写真を確認しています" : "ファイルを準備中"
            case .wifi: return "Wi-Fi に接続すると自動で再開"
            case .power: return "電源に接続すると自動で再開"
            case .network: return "ネットワークに接続すると自動で再開"
            case .lowData: return "省データモードを切ると自動で再開"
            case .paused: return "一時停止中・App で再開"
            case .space: return left > 0 ? "空き容量不足・残り\(left)\(r.unit == .episode ? "話" : "件")" : "空き容量不足"
            case .limit: return "オフライン保存の上限に達しました"
            case .login: return "再ログインが必要です"
            case .failedItems: return "\(r.failed ?? 0)件を送れませんでした"
            case .networkLost: return "ネットワークが切断され、未完了です"
            case .rejected: return "サーバーが受け付けず、未公開です"
            case .downloaded: return r.unit == .episode && t > 1 ? "\(t)話をオフラインで視聴可" : "オフラインで視聴できます"
            case .backedUp: return "今回の\(t)件はすべてサーバーにあります"
            case .published: return "公開しました・家族が見られます"
            case .accepted: return "アップロード済み・登録後に公開"
            }
        case .en:
            switch r.note {
            case .downloading:
                if let n = r.next, t > 1 { return short ? "Episode \(n) downloading" : "\(d) ready, episode \(n) downloading" }
                return name.isEmpty ? "Downloading" : "Downloading \(name)"
            case .backingUp: return "\(left) left, \(d) uploaded"
            case .uploading: return name.isEmpty ? "Uploading video" : "Uploading \(name)"
            case .counting: return r.kind == .backup ? "Counting photos" : "Preparing files"
            case .wifi: return "Resumes on Wi-Fi"
            case .power: return "Resumes when connected to power"
            case .network: return "Resumes when back online"
            case .lowData: return "Resumes when Low Data Mode is off"
            case .paused: return "Paused. Resume in the app"
            case .space: return left > 0 ? "Not enough storage, \(left) left" : "Not enough storage"
            case .limit: return "Offline storage is full"
            case .login: return "Sign in again to continue"
            case .failedItems: return "\(r.failed ?? 0) not uploaded, the rest are done"
            case .networkLost: return "Network lost. Backup incomplete"
            case .rejected: return "Not accepted by the server"
            case .downloaded: return r.unit == .episode && t > 1 ? "\(t) episodes ready offline" : "Ready offline"
            case .backedUp: return "All \(t) items are on the server"
            case .published: return "Published. Family can watch"
            case .accepted: return "Uploaded. Visible once processed"
            }
        }
    }

    /// 卡面上显示的那一句：中文、日文只在「，」「、」「・」「。」后面折行，分句里面不拆开（不缩字号）。
    /// 例：「服务器没有收下，｜发布未完成」，不会断成「…发布未｜完成」。英文按词折行，不动。
    /// 只给卡面用；通知正文和测试比对用 note() 原样的字。
    func lineSafe(_ s: String) -> String {
        guard lang != .en else { return s }
        let breakAfter: Set<Character> = ["，", "、", "・", "。"]
        var out = ""
        let cs = Array(s)
        for (i, c) in cs.enumerated() {
            out.append(c == " " ? "\u{00A0}" : c)
            if i + 1 < cs.count, !breakAfter.contains(c), c != "\u{2060}", cs[i + 1] != "\u{2060}" { out.append("\u{2060}") }
        }
        return out
    }

    /// 需处理时灵动岛展开一下的那句提醒。
    func alertTitle(_ r: JobRow) -> String { title(r) }
}

#if os(iOS)
/// 整个 App 只占一个活动；同时几件写在 rows 里。
struct JobActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var rows: [JobRow]
        var at: Double
    }
    var scope: String = "jobs"
}

/// 锁屏卡上「重试」：唤醒那一项，不改备份策略、不重排全部失败项。
struct RetryPhotoBackupIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Retry Photo Backup"
    static let isDiscoverable = false

    @Parameter(title: "Backup ID") var id: String
    init() {}
    init(id: String) { self.id = id }

    func perform() async throws -> some IntentResult {
        // LiveActivityIntent runs in the app; the extension only presents the button.
        #if !NWEB_ACTIVITY_EXTENSION
        await BackupEngine.shared.retryPhotoActivity(id: id)
        #endif
        return .result()
    }
}
#endif
