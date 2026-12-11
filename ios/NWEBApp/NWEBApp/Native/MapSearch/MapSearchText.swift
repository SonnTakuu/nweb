import Foundation

/// 地图与搜索自己的几个词（页名、照片／视频叫法取实例设置，不在这里）。词条与网页字典 mz.*／phs.* 同义。
struct MSText {
    let lang: String
    private func t(_ en: String, _ zh: String, _ ja: String) -> String { lang == "zh" ? zh : (lang == "ja" ? ja : en) }
    var search: String { t("Search", "搜索", "検索") }
    var placeholder: String { t("Search your photos", "搜索你的照片", "写真を検索") }
    var hintTitle: String { t("Search photos", "搜索照片", "写真を検索") }
    func hint(smart: Bool) -> String {
        smart ? t("Describe what you’re after, e.g. “dog at the beach”, or use filters only.", "用一句话描述想找的照片，比如「海边的狗」，也可以只用筛选。", "探したい写真を文章で説明するか、絞り込みだけでも検索できます。")
              : t("Search by file name or description, or use filters only.", "按文件名或描述搜索，也可以只用筛选。", "ファイル名や説明で検索、または絞り込みだけでも。")
    }
    var smartOff: String { t("Smart search is off on this server; using file name and description.", "这台服务器没有开启智能搜索，改为按文件名和描述搜索。", "このサーバーではスマート検索が無効のため、ファイル名と説明で検索します。") }
    var mode: String { t("Search by", "搜索方式", "検索方法") }
    func modeName(_ m: MSMode) -> String {
        switch m {
        case .smart: return t("Smart", "智能", "スマート")
        case .filename: return t("File name", "文件名", "ファイル名")
        case .description: return t("Description", "描述", "説明")
        case .ocr: return t("Text in image", "图中文字", "画像内の文字")
        }
    }
    var recent: String { t("Recent searches", "最近搜索", "最近の検索") }
    var clear: String { t("Clear", "清除", "消去") }
    var filters: String { t("Filters", "筛选", "絞り込み") }
    var favOnly: String { t("Favorites only", "只看收藏", "お気に入りのみ") }
    var type: String { t("Type", "类型", "種類") }
    var any: String { t("Any", "不限", "指定なし") }
    var date: String { t("Date", "日期", "日付") }
    var from: String { t("From", "起", "開始") }
    var to: String { t("To", "止", "終了") }
    var useFrom: String { t("From date", "起始日期", "開始日を指定") }
    var useTo: String { t("To date", "截止日期", "終了日を指定") }
    var place: String { t("Place", "地点", "場所") }
    var country: String { t("Country", "国家", "国") }
    var city: String { t("City", "城市", "市区町村") }
    var camera: String { t("Camera make", "相机厂商", "カメラメーカー") }
    var last30: String { t("Last 30 days", "最近 30 天", "過去 30 日") }
    var thisYear: String { t("This year", "今年", "今年") }
    var clearFilters: String { t("Clear filters", "清除筛选", "絞り込みを解除") }
    var noResults: String { t("No results", "没有结果", "結果なし") }
    var noResultsSub: String { t("Try different words, or loosen the filters.", "换个说法试试，或者放宽筛选条件。", "言葉を変えるか、絞り込みを緩めてください。") }
    var failed: String { t("Couldn’t load", "没能加载", "読み込めませんでした") }
    var retry: String { t("Retry", "重试", "再試行") }
    var signIn: String { t("Sign in on the web first", "请先在网页里登录", "先にウェブでログインしてください") }
    var openWeb: String { t("Open web version", "打开网页版", "ウェブ版を開く") }
    var select: String { t("Select", "选择", "選択") }
    var cancel: String { t("Cancel", "取消", "キャンセル") }
    func selected(_ n: Int) -> String { t("\(n) selected", "已选 \(n) 项", "\(n) 件を選択") }
    var favorite: String { t("Favorite", "收藏", "お気に入り") }
    var unfavorite: String { t("Remove favorite", "取消收藏", "お気に入り解除") }
    var onlyMine: String { t("Only your own photos can be favorited.", "只能收藏你自己的照片。", "自分の写真だけお気に入りにできます。") }
    var map: String { t("Map", "地图", "マップ") }
    var apply: String { t("Apply", "应用", "適用") }
    var done: String { t("Done", "完成", "完了") }
    var withPartners: String { t("Include partners’ photos", "包含伙伴的照片", "パートナーの写真を含める") }
    var range: String { t("Time range", "时间范围", "期間") }
    func range(_ r: MMapQuery.Range) -> String {
        switch r {
        case .all: return t("All time", "全部时间", "すべての期間")
        case .d30: return last30
        case .y1: return t("Last year", "最近 1 年", "過去 1 年")
        case .y3: return t("Last 3 years", "最近 3 年", "過去 3 年")
        case .custom: return t("Pick dates", "自己选日期", "日付を指定")
        }
    }
    var mapOff: String { t("The map isn’t enabled on this server. An admin can turn it on in the location settings.", "这台服务器还没有开地图，管理员在位置设置里开启后才能用。", "このサーバーでは地図が有効になっていません。管理者が位置情報設定で有効にできます。") }
    var mapNone: String { t("No photos with a location yet", "还没有带位置的照片", "位置情報のある写真はまだありません") }
    var mapNoneF: String { t("No located photos match the filters", "没有符合筛选条件、带位置的照片", "条件に合う位置情報付きの写真はありません") }
    func mapCount(_ n: Int) -> String { t("\(n) on the map", "地图上 \(n) 张", "地図上に \(n) 枚") }
    var mapTrunc: String { t("Too many points; showing some. Narrow the time range.", "点太多，只显示了一部分，可以缩小时间范围", "点が多いため一部のみ表示。期間を絞ってください。") }
    var me: String { t("Me", "我", "自分") }
    func partner(_ n: Int) -> String { t("Partner \(n)", "伙伴 \(n)", "パートナー \(n)") }
    var zoomIn: String { t("Zoom in", "放大", "拡大") }
    var zoomOut: String { t("Zoom out", "缩小", "縮小") }
}
