import SwiftUI

/// 阅读工具共用连续纸面和原生滚动边缘。
struct ReaderPanelPage<Content: View>: View {
    private let prefersSoftTopEdgeOnIPad: Bool
    private let content: Content

    init(prefersSoftTopEdgeOnIPad: Bool = false, @ViewBuilder content: () -> Content) {
        self.prefersSoftTopEdgeOnIPad = prefersSoftTopEdgeOnIPad
        self.content = content()
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) { content }
                .padding(.horizontal, 22)
                .padding(.top, 20)
                .padding(.bottom, 32)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
        }
        .background(ReadingSpace.profilePaper)
        .readingSpaceNavigation(prefersSoftTopEdgeOnIPad: prefersSoftTopEdgeOnIPad)
    }
}

struct ReaderPanelBarTitle: View {
    let title: String

    init(_ title: String) { self.title = title }

    var body: some View {
        Text(title)
            .font(serifFont(.title3, .medium))
            .foregroundStyle(ReadingSpace.ink)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .accessibilityAddTraits(.isHeader)
    }
}

struct ReaderPanelCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("关闭", systemImage: "xmark")
                .labelStyle(.iconOnly)
                .foregroundStyle(.primary)
                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                .contentShape(Rectangle())
        }
    }
}

/// 自定义安全区工具栏的标题与关闭按钮共用一行。
struct ReaderPanelBar: View {
    let title: String?
    let closeIdentifier: String
    let onClose: () -> Void

    var body: some View {
        ZStack(alignment: .trailing) {
            if let title {
                ReaderPanelBarTitle(title)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, AppLayout.minimumTouchTarget + 8)
            }
            ReaderPanelCloseButton(action: onClose)
                .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass))
                .accessibilityIdentifier(closeIdentifier)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

extension View {
    func readerPanelToolbar(
        title: String?, closeIdentifier: String, onClose: @escaping () -> Void
    ) -> some View {
        toolbar {
            if let title {
                ToolbarItem(placement: .principal) {
                    ReaderPanelBarTitle(title)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                ReaderPanelCloseButton(action: onClose)
                    .accessibilityIdentifier(closeIdentifier)
            }
        }
    }
}

struct ReaderPanelHeading: View {
    let title: String
    var detail: String = ""

    init(_ title: String, detail: String = "") {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(serifFont(.title, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            if !detail.isEmpty { ReaderPanelNote(detail) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ReaderPanelSection<Content: View>: View {
    let title: String
    private let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(title)
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ReaderPanelNote: View {
    let text: String
    var color: Color = ReadingSpace.profileMuted

    init(_ text: String, color: Color = ReadingSpace.profileMuted) {
        self.text = text
        self.color = color
    }

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(color)
            .lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
    }
}

/// 较大字阶下上下排列，长值不挤压标签。
struct ReaderPanelFact: View {
    let title: String
    let value: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
        layout {
            Text(title).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            if dynamicTypeSize < .xxxLarge { Spacer(minLength: 0) }
            Text(value).font(.body.monospacedDigit()).foregroundStyle(ReadingSpace.ink)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// 保留原操作与角色，由系统绘制按钮配色及交互状态。
struct ReaderPanelButtonStyle: PrimitiveButtonStyle {
    var prominent = false

    func makeBody(configuration: Configuration) -> some View {
        Group {
            if prominent {
                nativeButton(configuration).buttonStyle(.borderedProminent)
            } else {
                nativeButton(configuration).buttonStyle(.bordered)
            }
        }
        .controlSize(.large)
    }

    private func nativeButton(_ configuration: Configuration) -> some View {
        Button(role: configuration.role, action: configuration.trigger) {
            configuration.label
                .font(.subheadline.weight(.medium))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 24)
        }
    }
}
