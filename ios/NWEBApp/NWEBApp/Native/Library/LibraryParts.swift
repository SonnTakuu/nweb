import DigitaqNativeKit
import SwiftUI
import UIKit

// 资料库各子页共用的小件（T-432）：带会话取图、错误文案、读后端的加载状态。

/// 取图：走 NativeAPI（同一个登录会话），缓存在内存。路径带查询串也行（只认 /api/ 开头）。
/// 第三个页面要用时并进共用的带会话图片（NativeImage／NativeRemoteImage 在别的页卡分支里），这里先自带一份最小的。
@MainActor
enum LibImageCache {
    static let cache = NSCache<NSString, UIImage>()
    static func image(_ path: String) async -> UIImage? {
        if let c = cache.object(forKey: path as NSString) { return c }
        let parts = path.split(separator: "?", maxSplits: 1).map(String.init)
        var q: [String: String] = [:]
        if parts.count > 1 {
            for kv in parts[1].split(separator: "&") {
                let p = kv.split(separator: "=", maxSplits: 1).map(String.init)
                if p.count == 2 { q[p[0]] = p[1].removingPercentEncoding ?? p[1] }
            }
        }
        guard let data = try? await NWEBNative.api.data("GET", parts[0], query: q, body: nil),
              let img = UIImage(data: data) else { return nil }
        cache.setObject(img, forKey: path as NSString)
        return img
    }
}

struct LibThumb: View {
    let path: String?
    @State private var image: UIImage?
    var body: some View {
        ZStack {
            Rectangle().fill(.quaternary)
            if let image { Image(uiImage: image).resizable().scaledToFill() }
        }
        .clipped()
        .task(id: path) {
            guard let path else { return }
            image = await LibImageCache.image(path)
        }
    }
}

/// 读后端的状态。
enum LibLoad<T> {
    case loading, ready(T), failed(PageAPIError)
    var value: T? { if case .ready(let v) = self { return v } else { return nil } }
}

extension PageAPIError {
    /// 后端 error 字段 → 给人看的词（缺的用通用提示）。
    func message(_ t: LText) -> String {
        if isNotSignedIn { return t("signin") }
        if self == .network { return t("offline") }
        if self == .decode { return t("failed") }
        switch apiCode {
        case "locked_pin_required": return t("lkNeedPin")
        case "locked_pin_invalid", "locked_reauth_failed": return t("lkWrong")
        case "locked_reauth_required": return t("lkReauth")
        default: return t("failed")
        }
    }
}

/// 读失败 / 没登录时的整页提示，带重试和「去网页登录」。
struct LibProblem: View {
    let error: PageAPIError
    let t: LText
    let retry: () -> Void
    @Environment(\.nativeShell) private var shell
    var body: some View {
        ContentUnavailableView {
            Label(error.message(t), systemImage: error.isNotSignedIn ? "person.crop.circle.badge.exclamationmark" : "exclamationmark.triangle")
        } actions: {
            if error.isNotSignedIn { KitCapsule(t("signin"), icon: "globe") { shell.close() } }
            else { KitCapsule(t("retry"), icon: "arrow.clockwise", action: retry) }
        }
    }
}
