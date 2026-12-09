// 生成文件，不要手改。来源：素材库 tokens/shape.css、tokens/color.css、tokens/native.json、skins/*.json（颜色类变量）；生成：tools/kit_swift.py。
// 产品里由 kit_pin.py sync 按 frontend/kit/KIT_PIN 钉住的版本取入，升级＝改 KIT_PIN 后重跑 sync。
import UIKit

/// 容器圆角四档（设计规范第 0 节形状法则）。能点能输入的控件一律胶囊，不在这里。
public enum KitShape {
    public static let card: CGFloat = 22
    public static let menu: CGFloat = 24
    public static let sheet: CGFloat = 30
    public static let alert: CGFloat = 36
}

/// 语义色（token.color）：浅色、深色各一值，随系统明暗切换。
public enum KitColor {
    static func dynamic(_ l: (UInt32, CGFloat), _ d: (UInt32, CGFloat)) -> UIColor {
        func c(_ v: (UInt32, CGFloat)) -> UIColor { UIColor(red: CGFloat(v.0 >> 16 & 0xFF) / 255, green: CGFloat(v.0 >> 8 & 0xFF) / 255, blue: CGFloat(v.0 & 0xFF) / 255, alpha: v.1) }
        return UIColor { $0.userInterfaceStyle == .dark ? c(d) : c(l) }
    }
    public static let redInk = dynamic((0xB20900, 1), (0xFF6961, 1))
    public static let greenInk = dynamic((0x1A6630, 1), (0x30D158, 1))
    public static let orangeInk = dynamic((0x8F4200, 1), (0xFF9F0A, 1))
    public static let accentInk = dynamic((0x0055C4, 1), (0x3B9BFF, 1))
    public static let accentFill = dynamic((0x0055C4, 1), (0x0062CC, 1))
    public static let av1a = dynamic((0xC25400, 1), (0xC25400, 1))
    public static let av1b = dynamic((0x9C3F00, 1), (0x9C3F00, 1))
    public static let av2a = dynamic((0x0071A4, 1), (0x0071A4, 1))
    public static let av2b = dynamic((0x0058D0, 1), (0x0058D0, 1))
    public static let av3a = dynamic((0x1A7F37, 1), (0x1A7F37, 1))
    public static let av3b = dynamic((0x0F6B2C, 1), (0x0F6B2C, 1))
    public static let av4a = dynamic((0x8E44D0, 1), (0x8E44D0, 1))
    public static let av4b = dynamic((0x6A2FC0, 1), (0x6A2FC0, 1))
    public static let av5a = dynamic((0xC8003A, 1), (0xC8003A, 1))
    public static let av5b = dynamic((0xA00030, 1), (0xA00030, 1))
    public static let av6a = dynamic((0x5352D6, 1), (0x5352D6, 1))
    public static let av6b = dynamic((0x3A36C4, 1), (0x3A36C4, 1))
    public static let av7a = dynamic((0x8A6100, 1), (0x8A6100, 1))
    public static let av7b = dynamic((0x6E4D00, 1), (0x6E4D00, 1))
    public static let ink2Ink = dynamic((0x3C3C43, 0.8), (0xEBEBF5, 0.6))
}

/// 原生控件（圆钮、标签栏、竖排标签）的尺寸，点（pt）。数值出处：设计规范 8.8 第 9 条 Duo 实测。
public enum KitChrome {
    public static let buttonSize: CGFloat = 50
    public static let gapInGroup: CGFloat = 6
    public static let gapBetweenGroups: CGFloat = 10
    public static let margin: CGFloat = 16
    public static let tabBarHeight: CGFloat = 62
    public static let capsuleHeight: CGFloat = 44
    public static let capsuleTabPadding: CGFloat = 14
    public static let capsuleEndPadding: CGFloat = 3
    public static let tabLabelFontSize: CGFloat = 15
    public static let buttonSymbolSize: CGFloat = 19
    public static let stripSymbolSize: CGFloat = 18
    public static let stripCell: CGFloat = 44
    public static let stripPad: CGFloat = 3
    public static let stripBottomGap: CGFloat = 12
    public static let stripLensScale: CGFloat = 1.3
    public static let stripPillAlpha: CGFloat = 0.08
    public static let systemTabBarGlassInset: CGFloat = 21
    public static let tabBarBottomLift: CGFloat = 13
    public static let tabBarBottomMin: CGFloat = 8
    public static let insetBelowButtons: CGFloat = 8
    public static let wideThreshold: CGFloat = 644
}

/// 角标尺寸，点（pt）。
public enum KitBadge {
    public static let fontSize: CGFloat = 11
    public static let height: CGFloat = 18
    public static let dotSize: CGFloat = 10
    public static let minWidth: CGFloat = 18
    public static let horizontalPadding: CGFloat = 10
    public static let cornerOffsetX: CGFloat = 4
    public static let cornerOffsetY: CGFloat = 5
    public static let dotOffsetY: CGFloat = 6
    public static let stripCornerX: CGFloat = 13
    public static let stripCornerY: CGFloat = 10
}

/// 镜片与选中底块的弹簧动效（秒）。
public enum KitMotion {
    public static let lensSpringDuration: CGFloat = 0.3
    public static let lensSpringBounce: CGFloat = 0.3
    public static let pillSpringDuration: CGFloat = 0.35
    public static let pillSpringBounce: CGFloat = 0.25
}

/// 皮肤的颜色类变量（设计规范第 12 章 12.1：主题色与强调色、背景底色、描边与票面）。「原样」（default）没有：用 KitColor。
public struct KitSkinPalette {
    public let accentInk: UIColor, accentFill: UIColor, accent: UIColor
    public let pageStops: [UIColor]   // 页面底：背景渐变最底层的色标，自上而下
    public let outline: UIColor?, outlineWidth: CGFloat, ticketFace: UIColor?, ticketInk: UIColor?
}

public enum KitSkin {
    public static let ids: [String] = ["rabbit", "bear", "sora", "xmas"]
    /// App 换皮肤时设成当前编号（"default"＝原样）；下面的 accentInk 等跟着变
    nonisolated(unsafe) public static var current = "default"
    public static func palette(_ id: String) -> KitSkinPalette? {
        switch id {
        case "rabbit":
            return KitSkinPalette(accentInk: KitColor.dynamic((0x9C3157, 1), (0xFFA8C2, 1)), accentFill: KitColor.dynamic((0xC2416B, 1), (0xA8345C, 1)), accent: KitColor.dynamic((0xC2416B, 1), (0xFF9CB8, 1)),
                pageStops: [KitColor.dynamic((0xFFFFFF, 1), (0x000000, 1)), KitColor.dynamic((0xFFF6F8, 1), (0x120A0E, 1)), KitColor.dynamic((0xFFEEF3, 1), (0x1C0E15, 1))],
                outline: KitColor.dynamic((0xFF8FA3, 1), (0xC2577A, 1)), outlineWidth: 3, ticketFace: KitColor.dynamic((0xFFFDF8, 1), (0x241A1F, 1)), ticketInk: KitColor.dynamic((0x3A3046, 1), (0xFFFFFF, 1)))
        case "bear":
            return KitSkinPalette(accentInk: KitColor.dynamic((0x7A4A28, 1), (0xF3D7B6, 1)), accentFill: KitColor.dynamic((0x8A5530, 1), (0x8A5530, 1)), accent: KitColor.dynamic((0xA65A16, 1), (0xFFC061, 1)),
                pageStops: [KitColor.dynamic((0xFFFAF2, 1), (0x0E0A07, 1)), KitColor.dynamic((0xFFF3E3, 1), (0x17100B, 1)), KitColor.dynamic((0xFFEBD3, 1), (0x21160D, 1))],
                outline: KitColor.dynamic((0xB98352, 1), (0x9A6A40, 1)), outlineWidth: 3, ticketFace: KitColor.dynamic((0xFFFCF6, 1), (0x231A12, 1)), ticketInk: KitColor.dynamic((0x3A2A1E, 1), (0xFFFFFF, 1)))
        case "sora":
            return KitSkinPalette(accentInk: KitColor.dynamic((0x165A8F, 1), (0x7CC8F8, 1)), accentFill: KitColor.dynamic((0x1F6FB2, 1), (0x1A649F, 1)), accent: KitColor.dynamic((0xB8456A, 1), (0xFFB8A0, 1)),
                pageStops: [KitColor.dynamic((0xFFFDF8, 1), (0x0D0B08, 1)), KitColor.dynamic((0xFFF6EA, 1), (0x15110C, 1)), KitColor.dynamic((0xFFEEDD, 1), (0x1D150E, 1))],
                outline: KitColor.dynamic((0xF5A88C, 1), (0xC98468, 1)), outlineWidth: 3, ticketFace: KitColor.dynamic((0xFFFEFA, 1), (0x221B14, 1)), ticketInk: KitColor.dynamic((0x3A3046, 1), (0xFFFFFF, 1)))
        case "xmas":
            return KitSkinPalette(accentInk: KitColor.dynamic((0x17643F, 1), (0x6FD6A2, 1)), accentFill: KitColor.dynamic((0x1F7A4D, 1), (0x1B6E45, 1)), accent: KitColor.dynamic((0x8F6200, 1), (0xF2C94C, 1)),
                pageStops: [KitColor.dynamic((0xFBFDFB, 1), (0x000000, 1)), KitColor.dynamic((0xF1F8F3, 1), (0x07110B, 1)), KitColor.dynamic((0xE8F3EC, 1), (0x0B1C13, 1))],
                outline: KitColor.dynamic((0xD9534B, 1), (0xB8453E, 1)), outlineWidth: 3, ticketFace: KitColor.dynamic((0xFFFDF8, 1), (0x16201A, 1)), ticketInk: KitColor.dynamic((0x1F2A22, 1), (0xFFFFFF, 1)))
        default: return nil
        }
    }
    public static var accentInk: UIColor { palette(current)?.accentInk ?? KitColor.accentInk }
    public static var accentFill: UIColor { palette(current)?.accentFill ?? KitColor.accentFill }
    public static var accent: UIColor { palette(current)?.accent ?? KitColor.accentInk }
    public static var pageStops: [UIColor] { palette(current)?.pageStops ?? [] }
    public static var outline: UIColor? { palette(current)?.outline }
}
