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

/// 仅给首次读取的未知内容占位。整个区域共享一个呼吸周期，不逐行启动计时器。
struct AppSkeleton: View {
    enum Layout { case books, covers, rows, chapters, settings, followup, stats, text, conversation }
    let layout: Layout
    let tint: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @ScaledMetric(relativeTo: .body) private var line: CGFloat = 12

    private var strength: Double { contrast == .increased ? 0.29 : 0.17 }

    var body: some View {
        Group {
            if reduceMotion {
                content.foregroundStyle(tint.opacity(strength))
            } else {
                content.phaseAnimator([false, true]) { view, bright in
                    view.foregroundStyle(tint.opacity(strength * (bright ? 1 : 0.62)))
                } animation: { _ in .easeInOut(duration: 0.9) }
            }
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    private func bar(_ fraction: CGFloat, height: CGFloat? = nil) -> some View {
        GeometryReader { space in
            RoundedRectangle(cornerRadius: 5, style: .continuous)
                .frame(width: space.size.width * fraction)
        }
        .frame(height: height ?? line)
    }

    private func row(_ index: Int) -> some View {
        HStack(spacing: 14) {
            if layout == .books {
                RoundedRectangle(cornerRadius: 7).frame(width: 40, height: 56)
            } else if layout == .chapters {
                RoundedRectangle(cornerRadius: 4).frame(width: 28, height: line)
            }
            VStack(alignment: .leading, spacing: 10) {
                bar([0.74, 0.56, 0.85, 0.63][index % 4])
                if layout != .chapters { bar(index.isMultiple(of: 2) ? 0.38 : 0.49, height: line * 0.75) }
            }
        }
        .frame(minHeight: AppLayout.minimumTouchTarget)
    }

    @ViewBuilder private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            switch layout {
            case .conversation:
                ForEach(0..<2, id: \.self) { turn in
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .frame(width: min(line * (turn == 0 ? 14 : 9), 176), height: min(line * 3, 48))
                    }
                    VStack(alignment: .leading, spacing: 10) {
                        bar(0.88)
                        bar(turn == 0 ? 0.72 : 0.54)
                        if turn == 0 { bar(0.38) }
                    }
                }
            case .covers:
                HStack(alignment: .top, spacing: 14) {
                    ForEach(0..<3, id: \.self) { index in
                        VStack(alignment: .leading, spacing: 10) {
                            RoundedRectangle(cornerRadius: 10).aspectRatio(0.71, contentMode: .fit)
                            bar(index == 1 ? 0.9 : 0.72)
                            bar(0.48, height: line * 0.75)
                        }
                    }
                }.frame(maxWidth: 560)
            case .followup:
                // 固定字段直接使用系统文字，不显示未确认的开关值。
                ForEach(["自动追更", "检查频率", "上次检查", "下次检查"], id: \.self) { label in
                    HStack {
                        Text(label).foregroundStyle(ReadingSpace.ink)
                        Spacer()
                        RoundedRectangle(cornerRadius: label == "自动追更" ? 16 : 5)
                            .frame(width: label == "自动追更" ? 50 : 82, height: label == "自动追更" ? 30 : line)
                    }
                    .frame(minHeight: AppLayout.minimumTouchTarget)
                }
            case .settings:
                ForEach(0..<4, id: \.self) { index in
                    HStack(spacing: 12) {
                        bar(index == 1 ? 0.64 : 0.46)
                        Spacer(minLength: 10)
                        RoundedRectangle(cornerRadius: index == 0 ? 16 : 5)
                            .frame(width: index == 0 ? 50 : 82, height: index == 0 ? 30 : line)
                    }.frame(minHeight: AppLayout.minimumTouchTarget)
                }
            case .stats:
                RoundedRectangle(cornerRadius: 16).frame(height: 116)
                ForEach(0..<2, id: \.self) { row($0) }
            case .text:
                bar(0.48, height: line * 1.4).padding(.bottom, 10)
                ForEach(0..<8, id: \.self) { i in bar(i == 3 || i == 7 ? 0.56 : 0.96) }
            case .books, .rows, .chapters:
                ForEach(0..<(layout == .chapters ? 6 : 4), id: \.self) { row($0) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The surrounding label supplies the action and progress to VoiceOver.
struct AppActivityIndicator: View {
    var tint: Color = AppTheme.textSecondary
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if reduceMotion {
                Image(systemName: "hourglass").font(.footnote).foregroundStyle(tint)
            } else {
                ProgressView().controlSize(.small).tint(tint)
            }
        }
        .accessibilityHidden(true)
    }
}

/// 延时只影响视觉反馈，数据就绪即可移除，不给保存、下载等操作增加等待。
struct AppLoadingState: View {
    enum Placement { case page, inline }

    @ScaledMetric(relativeTo: .footnote) private var indicatorSize: CGFloat = 20
    @State private var visible = false
    @State private var slow = false
    private let title: String
    private let placement: Placement
    private let tint: Color?
    private let skeleton: AppSkeleton.Layout?

    init(_ title: String, placement: Placement = .page, tint: Color? = nil, skeleton: AppSkeleton.Layout? = nil) {
        self.title = title
        self.placement = placement
        self.tint = tint
        self.skeleton = skeleton
    }

    var body: some View {
        VStack(spacing: 12) {
            if placement == .inline {
                statusRow
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            } else if visible {
                if let skeleton {
                    AppSkeleton(layout: skeleton, tint: tint ?? AppTheme.textSecondary)
                } else {
                    statusRow.padding(.horizontal, 16)
                }
                if slow {
                    Text("加载时间较长，请稍候…").font(.footnote)
                        .foregroundStyle(tint ?? AppTheme.textSecondary)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: placement == .inline ? AppLayout.minimumTouchTarget : 80)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(slow && placement == .page ? title + " 加载时间较长，请稍候。" : title)
        .accessibilityHidden(placement == .page && !visible)
        .transition(.identity)
        .task(id: placement == .page) {
            guard placement == .page else { return }
            visible = false
            slow = false
            do {
                try await Task.sleep(for: .milliseconds(200))
                visible = true
                try await Task.sleep(for: .milliseconds(4800))
                slow = true
            } catch { return }
        }
    }

    private var statusRow: some View {
        HStack(spacing: 10) {
            AppActivityIndicator(tint: tint ?? AppTheme.textSecondary)
                .frame(width: indicatorSize, height: indicatorSize)
            Text(title)
                .font(.footnote)
                .foregroundStyle(tint ?? AppTheme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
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
                    AppActivityIndicator(tint: AppTheme.primary)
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
