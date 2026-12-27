import SwiftUI
import UIKit

/// 仅缩放符号，保留原始布局尺寸和系统导航栏的点击范围。
struct AppNavigationIcon: View {
    static let symbolScale: CGFloat = 0.8

    private let title: String
    private let systemName: String

    init(_ title: String, systemName: String) {
        self.title = title
        self.systemName = systemName
    }

    var body: some View {
        Image(systemName: systemName)
            .scaleEffect(Self.symbolScale)
            .accessibilityLabel(Text(title))
    }

    // 系统返回按钮不使用 SwiftUI Label，保留原生返回手势和历史菜单。
    @MainActor static func installBackIndicator() {
        let configuration = UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
        guard let arrow = UIImage(systemName: "chevron.left", withConfiguration: configuration) else { return }
        let bounds = CGRect(origin: .zero, size: arrow.size)
        let image = UIGraphicsImageRenderer(size: bounds.size).image { _ in
            let inset = (1 - symbolScale) / 2
            arrow.draw(in: bounds.insetBy(dx: bounds.width * inset, dy: bounds.height * inset))
        }.withRenderingMode(.alwaysTemplate).imageFlippedForRightToLeftLayoutDirection()
        let bar = UINavigationBar.appearance()
        bar.backIndicatorImage = image
        bar.backIndicatorTransitionMaskImage = image
    }
}

extension Color {
    /// 从 "#RRGGBB" 十六进制字符串创建颜色
    init(hex: String) {
        self.init(uiColor: UIColor(hex: hex))
    }

    /// 从浅/深两个 hex 创建自适应颜色（跟随系统外观）
    init(light: String, dark: String) {
        self.init(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light)
        })
    }
}

extension UIColor {
    /// 从 "#RRGGBB" 十六进制字符串创建颜色
    convenience init(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        var value: UInt64 = 0
        for ch in s.prefix(8) {
            value <<= 4
            if let digit = ch.hexDigitValue { value |= UInt64(digit) }
        }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: 1)
    }
}

/// Cat’s Library设计系统：浏览、编辑与阅读纸面分别管理，语义色跟随系统外观。
/// 阅读器纸面由 ReaderSettingsStore 独立管理（可选中夜间/护眼等）。
enum AppTheme {
    // MARK: 应用强调色（与主应用 AccentColor 资源的浅色和深色值同步）
    static let primary = Color(light: "B45535", dark: "E09B80")
    static let primaryDeep = Color(light: "934329", dark: "E9B199")
    static let primaryLight = Color(light: "F3E4DC", dark: "3C2C26")
    static let brandAccent = Color(hex: "D97757")
    /// 实心品牌色上的前景色。深色外观的 primary 较亮，不能继续固定使用白色。
    static let onPrimary = Color(light: "FFFFFF", dark: "2B1B14")

    // MARK: Liquid Glass
    /// 浮动阅读控制使用未染色的系统 Liquid Glass。
    /// interactive() 让玻璃表面在按下、悬停和聚焦时产生原生反馈。
    static var glass: Glass {
        .regular
            .interactive()
    }

    static var glassClear: Glass {
        .clear
            .interactive()
    }

    static var glassProminent: Glass {
        .regular
            .interactive()
    }

    // MARK: 语义背景 / 分隔（跟随系统）
    static let canvas = Color(.systemBackground)
    /// 仅用于编辑表单；浏览列表使用 canvas，阅读正文使用用户纸面。
    static let background = Color(.systemGroupedBackground)
    static let surface = Color(light: "FFFFFF", dark: "30302E")
    static let surfaceSecondary = Color(light: "F0EEE6", dark: "35332F")
    static let controlFill = Color(light: "F0EEE6", dark: "35332F")
    static let border = Color(light: "D8D4C9", dark: "54514B")

    // MARK: 语义文字（暖墨色层级，辅助文字仍保持可读对比）
    static let textPrimary = Color(light: "262520", dark: "ECEAE2")
    static let textSecondary = Color(light: "6F6B63", dark: "B8B4AA")
    static let textMuted = Color(light: "6F6B63", dark: "ABA69B")

    // MARK: 封面与独立预览
    static let cardShadow = Color(light: "544033", dark: "000000").opacity(0.10)
    static let cardCornerRadius: CGFloat = 8
    static let controlCornerRadius: CGFloat = 8

    // 独立输入区与同组主操作使用更舒展的连续圆角，原生 Form 由系统绘制。
    static let fieldCornerRadius: CGFloat = 16

    // MARK: 状态色
    static let success = Color(light: "4E713F", dark: "A9BF97")
    static let warning = Color(light: "8A5B13", dark: "D9B06A")
    static let danger = Color(light: "A34438", dark: "E98F83")
    static let seal = Color(light: "B8453A", dark: "E8968D")
}

/// Shared motion vocabulary for state changes that should feel consistent across
/// browsing, reading, and admin workflows. All springs are critically damped by
/// default; use lower damping only when a real gesture carries momentum.
enum AppMotion {
    /// Press and focus feedback: immediate, subtle, and non-distracting.
    static let micro = Animation.easeOut(duration: 0.16)

    /// Content expansion and ordinary state replacement.
    static let state = Animation.easeInOut(duration: 0.22)

    /// Selection modes and workflow stages that need a small amount of physicality.
    static let structural = Animation.spring(response: 0.30, dampingFraction: 1)

    /// Panel-like surfaces that enter from a nearby control or edge.
    static let panel = Animation.spring(response: 0.32, dampingFraction: 1)

    /// Numeric values changing after a refresh.
    static let value = Animation.easeOut(duration: 0.20)

    /// Existing button press language retained as a shared token.
    static let press = Animation.spring(response: 0.28, dampingFraction: 1)
}

// MARK: - 字体

/// 中文衬线字体解析。
///
/// 优先使用已注册的 Noto Serif SC，未下载时使用系统 Songti SC；解析失败时
/// 回退到明确支持中文的系统字体，保证阅读正文不缺字。
enum SongtiFont {
    /// 按文本样式缩放（Dynamic Type）的衬线 Font，用于标题等系统样式字体。
    static func font(_ style: Font.TextStyle, weight: UIFont.Weight = .regular) -> Font {
        let textStyle = uiTextStyle(for: style)
        let baseSize = UIFont.preferredFont(
            forTextStyle: textStyle,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: .large)
        ).pointSize
        let metrics = UIFontMetrics(forTextStyle: textStyle)
        return Font(metrics.scaledFont(for: uiFont(size: baseSize, weight: weight)))
    }

    /// 固定点数的衬线 Font（调用方自行处理缩放，如阅读器字号档位）。
    static func font(size: CGFloat, weight: UIFont.Weight = .regular) -> Font {
        Font(uiFont(size: size, weight: weight))
    }

    static func uiFont(size: CGFloat, weight: UIFont.Weight = .regular) -> UIFont {
        if let font = songtiFont(size: size, weight: weight) {
            return font
        }

        // 通用 serif 可能只有拉丁字形；阅读正文需要一个明确支持中文的回退字体。
        let fallbackName = weight.rawValue >= 0.265
            ? "PingFangSC-Semibold"
            : "PingFangSC-Regular"
        if let fallback = UIFont(name: fallbackName, size: size) {
            return fallback
        }

        return UIFont.systemFont(ofSize: size, weight: weight)
    }

    /// 从字体目录动态查找 Noto Serif SC 或系统 Songti SC 的实际 face 名称。
    /// UIFont.Weight 的 rawValue 不是 0...1：regular=0、medium≈0.23、
    /// semibold≈0.3、bold≈0.4、heavy≈0.56、black≈0.62。
    private static func songtiFont(size: CGFloat, weight: UIFont.Weight) -> UIFont? {
        let style: String
        switch weight.rawValue {
        case ..<(-0.2): // ultraLight / thin / light
            style = "Light"
        case ..<0.265: // regular / medium
            style = "Regular"
        case ..<0.48: // semibold / bold
            style = "Bold"
        default: // heavy / black
            style = "Black"
        }

        // 远程 Noto 字体注册成功后优先使用；未下载时继续使用系统宋体。
        for familyHint in ["Noto Serif SC", "Songti SC"] {
            guard let family = UIFont.familyNames.first(where: {
                $0.compare(
                    familyHint,
                    options: [.caseInsensitive, .diacriticInsensitive]
                ) == .orderedSame
            }) else { continue }

            let names = UIFont.fontNames(forFamilyName: family)
            var candidates = names.filter {
                $0.localizedCaseInsensitiveContains(style)
            }
            candidates.append(contentsOf: names.filter {
                !candidates.contains($0)
            })

            for name in candidates {
                guard let font = UIFont(name: name, size: size) else { continue }
                guard font.familyName.compare(
                    family,
                    options: [.caseInsensitive, .diacriticInsensitive]
                ) == .orderedSame else { continue }
                return font
            }
        }

        return nil
    }

    private static func uiTextStyle(for style: Font.TextStyle) -> UIFont.TextStyle {
        switch style {
        case .largeTitle: return .largeTitle
        case .title: return .title1
        case .title2: return .title2
        case .title3: return .title3
        case .headline: return .headline
        case .subheadline: return .subheadline
        case .body: return .body
        case .callout: return .callout
        case .footnote: return .footnote
        case .caption: return .caption1
        case .caption2: return .caption2
        default: return .body
        }
    }
}

extension Font.Weight {
    /// SwiftUI 字重 → UIKit 字重（Songti 按字重选择系统 face）。
    var uiWeight: UIFont.Weight {
        switch self {
        case .ultraLight: return .ultraLight
        case .thin: return .thin
        case .light: return .light
        case .regular: return .regular
        case .medium: return .medium
        case .semibold: return .semibold
        case .bold: return .bold
        case .heavy: return .heavy
        case .black: return .black
        default: return .regular
        }
    }
}

/// 衬线标题：跟系统文本样式走，尊重 Dynamic Type，中文走宋体（Songti SC）。
func serifFont(_ style: Font.TextStyle, _ weight: Font.Weight = .regular) -> Font {
    SongtiFont.font(style, weight: weight.uiWeight)
}

// MARK: - 按压反馈

struct ScaleButtonStyle: ButtonStyle {
    var pressedScale: CGFloat = 0.97

    func makeBody(configuration: Configuration) -> some View {
        ScaleButtonStyleBody(configuration: configuration, pressedScale: pressedScale)
    }
}

private struct ScaleButtonStyleBody: View {
    let configuration: ButtonStyleConfiguration
    var pressedScale: CGFloat
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        configuration.label
            .scaleEffect((reduceMotion || !configuration.isPressed) ? 1 : pressedScale)
            .opacity(isEnabled ? (configuration.isPressed ? 0.86 : 1) : 0.55)
            .animation(
                reduceMotion ? nil : AppMotion.press,
                value: configuration.isPressed
            )
    }
}

/// Liquid Glass 按钮的统一降级版本：减少透明度时保留层级、边界和按压反馈。
struct AppGlassButtonStyle: ButtonStyle {
    let glass: Glass
    var fallback: Color = Color(uiColor: .secondarySystemBackground)

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        Group {
            if reduceTransparency || contrast == .increased {
                configuration.label
                    .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                    .background(fallback, in: Capsule())
                    .background(AppTheme.canvas, in: Capsule())
                    .overlay {
                        Capsule()
                            .strokeBorder(Color(uiColor: .separator), lineWidth: 0.8)
                    }
            } else {
                configuration.label
                    .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                    .glassEffect(glass, in: Capsule())
            }
        }
        .opacity(isEnabled ? (configuration.isPressed ? 0.86 : 1) : 0.45)
        .scaleEffect((reduceMotion || !configuration.isPressed) ? 1 : 0.97)
        .animation(
            reduceMotion ? nil : AppMotion.press,
            value: configuration.isPressed
        )
    }
}

// MARK: - View 扩展

extension View {
    func pageBackground(_ style: AppPageStyle) -> some View {
        self.background {
            style.background.ignoresSafeArea()
        }
    }

    func paperCard(cornerRadius: CGFloat = AppTheme.cardCornerRadius) -> some View {
        self
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(AppTheme.border.opacity(0.72), lineWidth: 0.8)
            )
    }

    /// 独立输入区沿用系统填充色，聚焦时保留清晰的描边。
    func appFieldSurface(isFocused: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius, style: .continuous)
        return self
            .background(Color(uiColor: .tertiarySystemFill), in: shape)
            .overlay {
                shape.strokeBorder(
                    isFocused ? AppTheme.primary : Color(uiColor: .separator),
                    lineWidth: isFocused ? 1.5 : 0.75
                )
                .allowsHitTesting(false)
            }
    }

    /// 透明度减少时退化为实色表面，避免材质层叠后文字与背景失去边界。
    func appMaterialBackground<S: Shape>(
        _ material: Material,
        fallback: Color = AppTheme.surface,
        in shape: S
    ) -> some View {
        modifier(AdaptiveMaterialBackgroundModifier(
            material: material,
            fallback: fallback,
            shape: shape
        ))
    }

    /// Liquid Glass 的透明度减少降级版本，保持按钮仍有明确的触控边界。
    func appGlassEffect<S: Shape>(
        _ glass: Glass,
        fallback: Color = AppTheme.controlFill,
        in shape: S
    ) -> some View {
        modifier(AdaptiveGlassEffectModifier(
            glass: glass,
            fallback: fallback,
            shape: shape
        ))
    }

    /// 浏览栈共用的详情 / 阅读器出口。
    func catslibraryDestinations() -> some View {
        self
            .navigationDestination(for: Novel.self) { NovelDetailView(novel: $0) }
            .navigationDestination(for: ReaderLaunch.self) { launch in
                ReaderView(
                    novel: launch.novel,
                    chapterOrder: launch.chapterOrder,
                    preloadedChapters: launch.preloadedChapters
                )
            }
    }
}

private struct AdaptiveMaterialBackgroundModifier<S: Shape>: ViewModifier {
    let material: Material
    let fallback: Color
    let shape: S

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        if reduceTransparency || contrast == .increased {
            content
                .background(fallback, in: shape)
                .background(AppTheme.canvas, in: shape)
        } else {
            content.background(material, in: shape)
        }
    }
}

private struct AdaptiveGlassEffectModifier<S: Shape>: ViewModifier {
    let glass: Glass
    let fallback: Color
    let shape: S

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        if reduceTransparency || contrast == .increased {
            content
                .background(fallback, in: shape)
                .background(AppTheme.canvas, in: shape)
                .overlay {
                    shape.stroke(AppTheme.border.opacity(0.55), lineWidth: 0.8)
                }
        } else {
            content.glassEffect(glass, in: shape)
        }
    }
}

enum AppCopy {
    static func friendlyError(_ error: Error) -> String {
        if case APIError.unauthorized = error {
            return "登录已过期，请重新登录"
        }
        let raw = error.localizedDescription
        let lowercased = raw.lowercased()
        if lowercased.contains("timed out") || lowercased.contains("timeout") {
            return "请求超时，请检查网络后重试。"
        }
        if lowercased.contains("not connected") || lowercased.contains("network") || lowercased.contains("internet") || lowercased.contains("connection") {
            return "网络连接失败，请检查网络后重试。"
        }
        if raw.contains("TLS") || raw.contains("安全连接") {
            #if DEBUG
            return "无法安全连接服务器。若使用自签名证书，请检查「我的 → 关于 Cat’s Library → 开发设置」。"
            #else
            return "无法安全连接服务器，请联系管理员检查服务器证书。"
            #endif
        }
        return raw.isEmpty ? "操作未完成，请稍后重试。" : raw
    }
}

/// 暖纸微光扫光效果，用于封面及列表骨架占位
struct PaperShimmerModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @State private var phase: CGFloat = -1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if reduceMotion {
            content.opacity(0.8)
        } else {
            content
                .overlay {
                    GeometryReader { geo in
                        LinearGradient(
                            colors: [
                                Color.clear,
                                AppTheme.primaryLight.opacity(colorScheme == .dark ? 0.32 : 0.55),
                                Color.clear
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .offset(x: phase * geo.size.width * 2)
                    }
                    .mask(content)
                }
                .onAppear {
                    withAnimation(.linear(duration: 1.8).repeatForever(autoreverses: false).delay(0.15)) {
                        phase = 1
                    }
                }
        }
    }
}

extension View {
    func paperShimmer() -> some View {
        modifier(PaperShimmerModifier())
    }
}
