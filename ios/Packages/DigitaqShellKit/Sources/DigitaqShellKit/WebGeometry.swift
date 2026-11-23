import UIKit

@MainActor
public enum WebGeometry {
    public struct WindowControls: Equatable {
        public init() {}
        public var w: CGFloat = 0, h: CGFloat = 0
        public var dict: [String: Any] { ["w": w, "h": h] }
    }

    public static func windowControls(in view: UIView) -> WindowControls {
        var r = WindowControls()
        for v in [view.window, view].compactMap({ $0 }) {
            let base = v.safeAreaInsets
            let hz = v.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal))
            let vt = v.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
            // 只认左上角：网页的页头左侧按钮在左上，右侧不处理
            if hz.left - base.left > 0.5 { r.w = max(r.w, (hz.left).rounded(.up)) }
            r.h = max(r.h, (vt.top - base.top > 0.5 ? vt.top : base.top).rounded(.up))
        }
        // 以左缘被推开为准：没有推开 = 没有按钮，整组报 0（网页据此完全不动）；h 给网页参考（竖向没推开时取普通安全区上缘）
        if r.w == 0 { return WindowControls() }
        return r
    }

}
