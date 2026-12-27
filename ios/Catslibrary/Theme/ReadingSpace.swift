import SwiftUI

/// 阅读与创作空间的纸面层次；系统表单和阅读器自选底色独立保留。
enum ReadingSpace {
    static let canvas = Color(light: "F6F3EC", dark: "211F1C")
    static let paper = Color(light: "FFFCF5", dark: "2C2925")
    static let line = Color(light: "E7E1D8", dark: "48443C")
    static let fill = Color(light: "F0ECE5", dark: "35322D")
    static let ink = Color(light: "302C26", dark: "EEE7DA")
    static let summary = Color(light: "292724", dark: "181917")
    static let onSummary = Color(hex: "F4EDE2")
    static let summarySecondary = Color(hex: "CCC1B0")
    // 个人书房、书架和创作首页共用连续纸面与深色重点区。
    static let profilePaper = Color(light: "FAF8F4", dark: "242320")
    static let profileMuted = Color(light: "756F65", dark: "B6AFA2")
    static let profileLine = Color(light: "E7E1D8", dark: "48443C")
    static let profileFill = Color(light: "F0ECE5", dark: "35322D")
    static let profileReadDay = Color(hex: "474139")
    static let profileToday = Color(hex: "D9C4A1")
    static let userMessage = Color(light: "EEDFD2", dark: "49372D")
    static let panelRadius: CGFloat = 24

    @MainActor static func usesSolidTopEdge(
        reduceTransparency: Bool,
        contrast: ColorSchemeContrast,
        prefersSoftTopEdgeOnIPad: Bool = false
    ) -> Bool {
        reduceTransparency || contrast == .increased ||
            (ReadingSpaceWindowLayout.usesIPadLayout && !prefersSoftTopEdgeOnIPad)
    }
}

/// 作为主要阅读内容的原句，与评论中的次级引文分开排版。
struct ReadingSpacePassage: View {
    let text: String

    var body: some View {
        Text(verbatim: text)
            .font(serifFont(.body, .medium))
            .foregroundStyle(ReadingSpace.ink)
            .lineSpacing(6)
            .appTextLineLimit(4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 14)
            .overlay(alignment: .leading) {
                Rectangle().fill(AppTheme.primary.opacity(0.65)).frame(width: 2)
            }
            .accessibilityLabel("原文，\(text)")
    }
}

/// 摘录沿纸面左缘标记，供想法列表和段评来源共用。
struct ReadingSpaceQuote: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.subheadline)
            .foregroundStyle(ReadingSpace.profileMuted)
            .lineSpacing(4)
            .appTextLineLimit(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 8)
            .padding(.leading, 14)
            .overlay(alignment: .leading) {
                Rectangle().fill(ReadingSpace.profileLine).frame(width: 2)
            }
    }
}

/// 原生 List 保留复用、侧滑和刷新，所有行落在同一张纸上。
struct ReadingSpaceRoomListStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .contentMargins(.top, 0, for: .scrollContent)
            .contentMargins(.horizontal, 0, for: .scrollContent)
            .environment(\.defaultMinListRowHeight, AppLayout.minimumTouchTarget)
            .background(ReadingSpace.profilePaper)
    }
}

extension View {
    /// 滚动页共用导航，阅读器可传入自己的标题与纸色。
    func readingSpaceNavigation(
        title: String = "",
        paper: Color = ReadingSpace.profilePaper,
        softTopEdge: Bool = true,
        prefersSoftTopEdgeOnIPad: Bool = false
    ) -> some View {
        modifier(ReadingSpaceNavigation(
            title: title, paper: paper, softTopEdge: softTopEdge, prefersSoftTopEdgeOnIPad: prefersSoftTopEdgeOnIPad
        ))
    }

    func readingSpaceEntrance(_ index: Int = 0, enabled: Bool = true) -> some View {
        modifier(ReadingSpaceEntrance(index: index, enabled: enabled))
            .environment(\.coverEntranceIndex, index)
    }

    /// 只在同书同章内过渡进度；更换阅读位置时直接呈现新值。
    func readingProgressMotion(for item: RecentItem) -> some View {
        modifier(ReadingProgressMotion(item: item))
    }
}

private struct ReadingProgressMotion: ViewModifier {
    let item: RecentItem
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        let progress = item.scrollPercent.isFinite ? min(1, max(0, item.scrollPercent)) : 0
        content
            .contentTransition(reduceMotion ? .identity : .numericText())
            .animation(reduceMotion ? nil : AppMotion.value, value: progress)
            .id([item.novelId, item.chapterId])
            .transition(.identity)
    }
}

private struct ReadingSpaceNavigation: ViewModifier {
    let title: String
    let paper: Color
    let softTopEdge: Bool
    let prefersSoftTopEdgeOnIPad: Bool
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        let usesPaperBackground = softTopEdge &&
            ReadingSpace.usesSolidTopEdge(
                reduceTransparency: reduceTransparency,
                contrast: contrast,
                prefersSoftTopEdgeOnIPad: prefersSoftTopEdgeOnIPad
            )
        content
            .toolbarBackground(softTopEdge ? paper : Color.clear, for: .navigationBar)
            .toolbarBackground(usesPaperBackground ? .visible : .hidden, for: .navigationBar)
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollEdgeEffectHidden(!softTopEdge || usesPaperBackground, for: .top)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
    }
}

/// 在滚动内容上方固定系统材质，并将下沿渐隐到正文。
struct ReadingSpaceTopBackdrop: View {
    let height: CGFloat
    let fadeHeight: CGFloat
    let style: AnyShapeStyle

    var body: some View {
        if height > 0 {
            let totalHeight = height + fadeHeight
            Rectangle()
                .fill(style)
                .frame(height: totalHeight)
                .mask {
                    LinearGradient(stops: [
                        .init(color: .black, location: 0),
                        .init(color: .black, location: height / totalHeight),
                        .init(color: .clear, location: 1)
                    ], startPoint: .top, endPoint: .bottom)
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// 没有系统导航栏的页面在滚动时保护状态栏，保留横竖屏原有安全区。
struct ReadingSpaceStatusBarBackdrop: View {
    let topInset: CGFloat
    let paper: Color
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        let usesPaper = ReadingSpace.usesSolidTopEdge(reduceTransparency: reduceTransparency, contrast: contrast)
        ReadingSpaceTopBackdrop(height: topInset, fadeHeight: 22,
                                style: usesPaper ? AnyShapeStyle(paper) : AnyShapeStyle(.regularMaterial))
    }
}

private struct ReadingSpaceEntrance: ViewModifier {
    let index: Int
    let enabled: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false

    func body(content: Content) -> some View {
        content
            .opacity(appeared || !enabled || reduceMotion ? 1 : 0)
            .offset(y: appeared || !enabled || reduceMotion ? 0 : 6)
            .onAppear {
                guard enabled else { appeared = true; return }
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.24).delay(min(Double(index) * 0.035, 0.21))) {
                    appeared = true
                }
            }
    }
}
