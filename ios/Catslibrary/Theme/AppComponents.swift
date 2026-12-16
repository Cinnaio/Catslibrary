import SwiftUI

enum AppPageStyle {
    case browsing
    case readingSpace
    case settings

    var background: Color {
        switch self {
        case .browsing: return AppTheme.canvas
        case .readingSpace: return ReadingSpace.canvas
        case .settings: return AppTheme.background
        }
    }
}

enum AppLayout {
    static let minimumTouchTarget: CGFloat = 44
    static let pageInset: CGFloat = 16
    static let readableWidth: CGFloat = 600
    static let iconSlot: CGFloat = 24
    static let rowIconSpacing: CGFloat = 12
    static let fieldMinHeight: CGFloat = 52
    static let fieldHorizontalInset: CGFloat = 16
    static let fieldVerticalInset: CGFloat = 4
    static let textEditorInset: CGFloat = 8

    // MARK: 封面规格
    /// 列表行缩略图（小说管理、发现候选等）。
    static let coverListThumbnail = CGSize(width: 56, height: 72)
    /// 短窗口内与书目信息并排的详情页封面。
    static let coverDetail = CGSize(width: 112, height: 160)
    /// 发现页候选缩略图，比例同列表缩略图但更大。
    static let coverDiscoverThumbnail = CGSize(width: 60, height: 80)
    /// 封面生成页的历史记录缩略图。
    static let coverHistoryThumbnail = CGSize(width: 72, height: 108)
    /// 封面生成页的候选卡缩略图。
    static let coverCandidateThumbnail = CGSize(width: 96, height: 144)
    /// 封面生成页的当前封面预览。
    static let coverCurrentPreview = CGSize(width: 104, height: 156)

    static func readableInset(for width: CGFloat) -> CGFloat {
        max(pageInset, (width - readableWidth) / 2)
    }
}

/// 页面与局部结果共用轻量原生加载行，不为未知时长状态额外铺设装饰底色。
struct AppLoadingState: View {
    enum Placement { case page, inline }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .footnote) private var indicatorSize: CGFloat = 20
    private let title: String
    private let placement: Placement
    private let tint: Color?

    init(_ title: String, placement: Placement = .page, tint: Color? = nil) {
        self.title = title
        self.placement = placement
        self.tint = tint
    }

    var body: some View {
        Group {
            switch placement {
            case .page:
                statusRow
                    .padding(.horizontal, 16)
                    .padding(.vertical, 20)
                    .frame(maxWidth: .infinity, minHeight: 80)
            case .inline:
                statusRow
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
    }

    private var statusRow: some View {
        HStack(spacing: 10) {
            indicator.frame(width: indicatorSize, height: indicatorSize)
            Text(title)
                .font(.footnote)
                .foregroundStyle(tint ?? AppTheme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var indicator: some View {
        Group {
            if reduceMotion {
                Image(systemName: "hourglass")
                    .font(.footnote)
                    .foregroundStyle(tint ?? AppTheme.textSecondary)
            } else {
                ProgressView()
                    .progressViewStyle(.circular)
                    .controlSize(.small)
                    .tint(tint ?? AppTheme.textSecondary)
            }
        }
        .accessibilityHidden(true)
    }
}

/// 普通内容行的图标跟随第一行文字，宽度与加载占位共用同一列。
struct AppRowIcon: View {
    let systemImage: String
    let isWorking: Bool
    @ScaledMetric(relativeTo: .body) private var symbolSize: CGFloat = 18

    init(_ systemImage: String, isWorking: Bool = false) {
        self.systemImage = systemImage
        self.isWorking = isWorking
    }

    var body: some View {
        // 空白文字提供当前字号的基线，图标按比例绘制并居中于这一行。
        Text(verbatim: " ")
            .hidden()
            .frame(width: AppLayout.iconSlot)
            .frame(minHeight: AppLayout.iconSlot)
            .overlay {
                if isWorking {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: systemImage)
                        .resizable()
                        .scaledToFit()
                        .font(.body)
                        .symbolRenderingMode(.monochrome)
                        .frame(width: min(symbolSize, 22), height: min(symbolSize, 22))
                }
            }
            .accessibilityHidden(true)
    }
}

/// 元信息与同行操作在大字体时纵向排列，避免挤压主要内容。
struct AppAdaptiveRow<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let spacing: CGFloat
    private let content: Content

    init(spacing: CGFloat = 8, @ViewBuilder content: () -> Content) {
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: spacing))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: spacing))
        layout { content }
    }
}

/// 为原生开关的开启状态应用主题色，交互由当前系统样式处理。
struct AppThemedToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Toggle(configuration)
            .tint(AppTheme.primary)
    }
}

/// 沿用原生主按钮的布局与禁用反馈，启用时配对主题底色和前景色。
struct AppProminentButtonStyle: PrimitiveButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        Button(role: configuration.role, action: configuration.trigger) {
            if isEnabled && configuration.role == nil {
                configuration.label.foregroundStyle(AppTheme.onPrimary)
            } else {
                configuration.label
            }
        }
        .buttonStyle(.borderedProminent)
        .tint(configuration.role == nil ? AppTheme.primary : nil)
    }
}

/// 创作与阅读面板共用原生按钮。语义角色和禁用状态保留系统反馈。
struct AppPanelButtonStyle: PrimitiveButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    var prominent = false
    var usesThemeColor = true

    func makeBody(configuration: Configuration) -> some View {
        let themed = usesThemeColor && configuration.role == nil
        let button = Button(role: configuration.role, action: configuration.trigger) {
            Group {
                if themed && isEnabled {
                    configuration.label.foregroundStyle(prominent ? AppTheme.onPrimary : AppTheme.primaryDeep)
                } else {
                    configuration.label
                }
            }
            .font(.subheadline.weight(.medium))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: 24)
        }
        return Group {
            if prominent {
                button.buttonStyle(.borderedProminent)
            } else {
                button.buttonStyle(.bordered)
            }
        }
        .tint(themed ? AppTheme.primary : nil)
        .controlSize(.large)
    }
}

extension View {
    /// 浏览页与设置页共用同一入口；设置页在宽屏下独立收窄，不再拉到全宽。
    func appListStyle(
        _ style: AppPageStyle,
        maximumWidth: CGFloat? = 800,
        settingsMaximumWidth: CGFloat? = 700
    ) -> some View {
        modifier(AppListStyleModifier(
            style: style,
            maximumWidth: maximumWidth,
            settingsMaximumWidth: settingsMaximumWidth
        ))
    }

    func accessibleSegmentedPicker() -> some View {
        modifier(AccessibleSegmentedPickerModifier())
    }

    /// 内容行中的菜单选择器用主题色显示当前值。
    func themedMenuPicker() -> some View {
        pickerStyle(.menu)
            .tint(AppTheme.primary)
    }

    /// 保留常规列表密度；辅助功能字号允许完整换行。
    func appTextLineLimit(_ limit: Int) -> some View {
        modifier(AppTextLineLimitModifier(limit: limit))
    }

    func chapterTitleStyle() -> some View {
        font(.body)
            .appTextLineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AppListStyleModifier: ViewModifier {
    let style: AppPageStyle
    let maximumWidth: CGFloat?
    let settingsMaximumWidth: CGFloat?

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    func body(content: Content) -> some View {
        Group {
            switch style {
            case .browsing, .readingSpace:
                if let maximumWidth {
                    GeometryReader { geometry in
                        content
                            .listStyle(.plain)
                            .contentMargins(.horizontal, max(0, (geometry.size.width - maximumWidth) / 2), for: .scrollContent)
                    }
                } else {
                    content.listStyle(.plain)
                }
            case .settings:
                // insetGrouped 在 iPad 上会铺满宽度；用 scrollContent 边距收窄，
                // 避免用 GeometryReader 包裹导致列表失去自身布局尺寸。
                if let settingsMaximumWidth, horizontalSizeClass == .regular {
                    GeometryReader { geometry in
                        content
                            .listStyle(.insetGrouped)
                            .contentMargins(.horizontal, max(0, (geometry.size.width - settingsMaximumWidth) / 2), for: .scrollContent)
                    }
                } else {
                    content.listStyle(.insetGrouped)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, AppLayout.minimumTouchTarget)
        .pageBackground(style)
    }
}

private struct AccessibleSegmentedPickerModifier: ViewModifier {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        if dynamicTypeSize >= .xxxLarge {
            content.pickerStyle(.menu)
                .frame(minHeight: AppLayout.minimumTouchTarget)
        } else {
            content.pickerStyle(.segmented)
                .frame(minHeight: AppLayout.minimumTouchTarget)
        }
    }
}

private struct AppTextLineLimitModifier: ViewModifier {
    let limit: Int
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : limit)
            .fixedSize(horizontal: false, vertical: true)
    }
}
