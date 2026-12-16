import SwiftUI

/// 创作面板共用连续纸面，标题在内容区，导航栏只承载操作。
struct AgentPanelPage<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 28) { content }
                .padding(.horizontal, 22)
                .padding(.top, 20)
                .padding(.bottom, 32)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .agentPanelSurface()
    }
}

struct AgentPanelHeading: View {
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
            if !detail.isEmpty {
                Text(detail).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                    .lineSpacing(4)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AgentPanelSection<Content: View>: View {
    let title: String
    let count: Int?
    private let content: Content

    init(_ title: String, count: Int? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.count = count
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(serifFont(.title3, .medium))
                if let count {
                    Text(count, format: .number).font(.subheadline.monospacedDigit())
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            .foregroundStyle(ReadingSpace.ink)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AgentPanelNotice: View {
    let text: String
    var isError = false

    init(_ text: String, isError: Bool = false) {
        self.text = text
        self.isError = isError
    }

    var body: some View {
        Label {
            Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: isError ? "exclamationmark.circle" : "info.circle").accessibilityHidden(true)
        }
        .font(.footnote)
        .foregroundStyle(isError ? AppTheme.danger : ReadingSpace.profileMuted)
        .lineSpacing(3)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AgentPanelFact: View {
    let title: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            Text(value).font(.body).foregroundStyle(ReadingSpace.ink).textSelection(.enabled)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct AgentMessageField: View {
    let placeholder: LocalizedStringKey
    @Binding var text: String
    var minimumLines = 1

    var body: some View {
        TextField(placeholder, text: $text, axis: .vertical)
            .textFieldStyle(.plain)
            .lineLimit(minimumLines...6)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .tint(AppTheme.primary)
    }
}

extension View {
    func agentComposerPanel(focused: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return self
            .padding(.horizontal, 14).padding(.vertical, 8)
            .appGlassEffect(.regular, fallback: ReadingSpace.paper, in: shape)
            .overlay {
                if focused {
                    shape.strokeBorder(AppTheme.primary, lineWidth: 1.5)
                        .allowsHitTesting(false)
                }
            }
    }
}

struct AgentPanelField<Content: View>: View {
    let title: String
    let isFocused: Bool
    let isEditor: Bool
    private let content: Content
    @Environment(\.colorSchemeContrast) private var contrast

    init(_ title: String, isFocused: Bool = false, isEditor: Bool = false, @ViewBuilder content: () -> Content) {
        self.title = title
        self.isEditor = isEditor
        self.isFocused = isFocused
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.subheadline.weight(.medium))
                .foregroundStyle(isFocused ? AppTheme.primary : ReadingSpace.ink)
            if isEditor {
                content
                    .font(.body).foregroundStyle(ReadingSpace.ink)
                    .textFieldStyle(.plain)
                    .padding(16)
                    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                    .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 16))
                    .overlay {
                        RoundedRectangle(cornerRadius: 16)
                            .strokeBorder(isFocused ? AppTheme.primary : contrast == .increased ? ReadingSpace.profileMuted : ReadingSpace.profileLine,
                                          lineWidth: isFocused || contrast == .increased ? 1.5 : 0.75)
                            .allowsHitTesting(false)
                    }
            } else {
                content
                    .font(.body)
                    .textFieldStyle(.roundedBorder)
                    .tint(AppTheme.primary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
        }
    }
}

typealias AgentPanelButtonStyle = AppPanelButtonStyle

private struct AgentPanelSurface: ViewModifier {
    func body(content: Content) -> some View {
        content
            .tint(AppTheme.primary)
            .background(ReadingSpace.profilePaper)
            .readingSpaceNavigation()
    }
}

extension View {
    func agentPanelSurface() -> some View { modifier(AgentPanelSurface()) }
}

/// 保留原生表单的字段、菜单和危险操作语义，只在内容区应用主题。
struct AgentPanelForm<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        Form {
            content
                .listRowBackground(ReadingSpace.paper)
                .listRowSeparatorTint(ReadingSpace.profileLine)
        }
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .tint(AppTheme.primary)
        .background(ReadingSpace.profilePaper)
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct AgentPanelEmptyState: View {
    let title: String
    let symbol: String
    var detail: String = ""

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.largeTitle)
                .foregroundStyle(AppTheme.primary)
                .accessibilityHidden(true)
            Text(title)
                .font(serifFont(.title2, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            if !detail.isEmpty {
                Text(detail).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            }
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 32)
        .frame(maxWidth: .infinity)
    }
}
