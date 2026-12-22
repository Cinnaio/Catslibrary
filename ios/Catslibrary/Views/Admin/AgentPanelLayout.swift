import SwiftUI
import UIKit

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

struct ConversationBubble: View {
    let text: String

    var body: some View {
        HStack {
            Spacer(minLength: 28)
            Text(verbatim: text).textSelection(.enabled)
                .foregroundStyle(ReadingSpace.ink).lineSpacing(4)
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(ReadingSpace.userMessage, in: UnevenRoundedRectangle(
                    topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20))
        }
    }
}

struct ConversationActionIcon: View {
    let stopping: Bool
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Image(systemName: stopping ? "stop.circle.fill" : "arrow.up.circle.fill")
            .font(.title)
            .foregroundStyle(enabled ? AppTheme.primary : ReadingSpace.profileMuted)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }
}

struct ConversationInputBar<Field: View, Action: View>: View {
    let openTools: () -> Void
    @ViewBuilder let field: () -> Field
    @ViewBuilder let action: () -> Action

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            Button(action: openTools) {
                Image(systemName: "plus").font(.body.weight(.medium))
                    .frame(width: 44, height: 44)
            }
            .buttonStyle(AppGlassButtonStyle(glass: .regular, fallback: ReadingSpace.paper))
            .accessibilityLabel("创作工具")
            .accessibilityIdentifier("agent.tools")
            HStack(alignment: .bottom, spacing: 4) {
                field().padding(.leading, 16)
                action()
            }
            .appGlassEffect(.regular, fallback: ReadingSpace.paper,
                            in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
        .tint(AppTheme.primary)
    }
}

// Wait for the tools sheet to close before presenting the selected destination.
struct ConversationTools<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @ViewBuilder let content: () -> Content

    var body: some View {
        NavigationStack {
            List {
                content().listRowBackground(ReadingSpace.paper)
            }
            .scrollContentBackground(.hidden)
            .background(ReadingSpace.profilePaper)
            .navigationTitle("创作工具")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .tint(AppTheme.primary)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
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

/// Keep both transcripts on the same typography and action layout. The parent
/// owns the sheets so scrolling a lazy row off screen cannot discard an edit.
struct ConversationQuestion: View {
    let text: String
    let origin: String?
    @Binding var capture: Inspiration?

    var body: some View {
        if let origin {
            ConversationBubble(text: text)
                .contextMenu {
                    Button("复制提问", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                    Button("收藏灵感", systemImage: "bookmark") { collect(origin) }
                }
                .accessibilityAction(named: "收藏灵感") { collect(origin) }
        } else {
            ConversationBubble(text: text)
        }
    }

    private func collect(_ origin: String) {
        capture = Inspiration(text, origin: origin)
    }
}

struct ConversationReply: View {
    let text: String
    let origin: String?
    @Binding var capture: Inspiration?
    let canReference: Bool
    let useReference: () -> Void
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            AgentMarkdownView(content: text)
                .foregroundStyle(ReadingSpace.ink)
            if !text.isEmpty {
                HStack(spacing: 0) {
                    Button {
                        UIPasteboard.general.string = text
                        copied = true
                        UIAccessibility.post(notification: .announcement, argument: "已复制")
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(copied ? "已复制" : "复制回复")
                    .task(id: copied) {
                        guard copied else { return }
                        do { try await Task.sleep(for: .seconds(2)) } catch { return }
                        copied = false
                    }
                    if let origin {
                        InspirationButton(text: text, origin: origin, draft: $capture)
                            .labelStyle(.iconOnly)
                    }
                    if canReference {
                        Spacer(minLength: 4)
                        Button(action: useReference) {
                            Label("用作写作参考", systemImage: "books.vertical")
                                .foregroundStyle(AppTheme.primary)
                                .frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("agent.reply.reference")
                    }
                }
                .buttonStyle(.plain)
                .font(.footnote)
                .foregroundStyle(ReadingSpace.profileMuted)
            }
        }
    }
}

struct ConversationTranscript<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 18) { content() }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
    }
}
