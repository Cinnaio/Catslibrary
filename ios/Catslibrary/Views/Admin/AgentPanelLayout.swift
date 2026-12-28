import SwiftUI
import CatslibraryCore
import UIKit

/// 长文使用连续纸面，页面标题交给系统导航栏，段落标题留在正文。
struct AgentPanelPage<Content: View>: View {
    private let content: Content
    private let title: String

    init(_ title: String = "", @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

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
        .tint(AppTheme.primary)
        .background(ReadingSpace.profilePaper)
        .readingSpaceNavigation(title: title)
    }
}

struct AgentDifferencePicker: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Binding var changesOnly: Bool
    var body: some View {
        if typeSize.isAccessibilitySize {
            picker.pickerStyle(.menu)
        } else {
            picker.pickerStyle(.segmented)
        }
    }

    private var picker: some View {
        Picker("对照范围", selection: $changesOnly) {
            Text("只看改动").tag(true)
            Text("完整正文").tag(false)
        }
    }
}

/// 与创作选书共用纸面和页首，搜索、导航和工具栏由各页面提供。
struct AgentSelectionList<Content: View>: View {
    let title: String
    let detail: String
    private let content: Content

    init(_ title: String, detail: String = "", @ViewBuilder content: () -> Content) {
        self.title = title
        self.detail = detail
        self.content = content()
    }

    var body: some View {
        AdminWorkspaceList(maximumWidth: 760) {
            AgentPanelHeading(title, detail: detail)
                .padding(.top, 12)
                .padding(.bottom, 8)
            content
        }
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
                .background(ReadingSpace.profileFill, in: UnevenRoundedRectangle(
                    topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 12, topTrailingRadius: 20))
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
    let showsAction: Bool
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
            .accessibilityLabel("添加资料")
            .accessibilityIdentifier("agent.tools")
            HStack(alignment: .bottom, spacing: 4) {
                field().padding(.leading, 16).padding(.trailing, showsAction ? 0 : 16)
                if showsAction { action() }
            }
            .appGlassEffect(.regular, fallback: ReadingSpace.paper,
                            in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
        .tint(AppTheme.primary)
    }
}

// 子页面由添加面板呈现。只有明确应用了资料，才在子页面退出后收起面板。
struct ConversationTools<Destination: Identifiable, Content: View, Page: View>: View {
    @Binding var destination: Destination?
    @State private var applied = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @ViewBuilder let content: () -> Content

    @ViewBuilder let page: (Destination, @escaping () -> Void) -> Page

    var body: some View {
        NavigationStack {
            AdminWorkspaceList(maximumWidth: 760) {
                AgentPanelHeading("添加到对话")
                    .padding(.top, 8)
                ConversationReasoningPicker()
                // AdminWorkspaceList adds 8 pt above and below each native row.
                Group(subviews: content()) { rows in
                    ForEach(rows) { row in
                        row.font(.body)
                            .tint(ReadingSpace.ink)
                            .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        AppNavigationIcon("关闭", systemName: "xmark")
                    }
                }
            }
        }
        .tint(AppTheme.primary)
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(typeSize >= .xxxLarge ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .sheet(item: $destination, onDismiss: {
            if applied {
                applied = false
                dismiss()
            }
        }) { value in
            page(value) { applied = true }
        }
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

struct AgentInputField<Content: View>: View {
    let title: String
    let isFocused: Bool
    private let content: Content
    @Environment(\.colorSchemeContrast) private var contrast

    init(_ title: String, isFocused: Bool = false, @ViewBuilder content: () -> Content) {
        self.title = title
        self.isFocused = isFocused
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.subheadline.weight(.medium))
                .foregroundStyle(isFocused ? AppTheme.primary : ReadingSpace.ink)
            content
                .font(.body)
                .foregroundStyle(ReadingSpace.ink)
                .textFieldStyle(.plain)
                .tint(AppTheme.primary)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 14))
                .overlay {
                    if contrast == .increased {
                        RoundedRectangle(cornerRadius: 14).strokeBorder(ReadingSpace.profileMuted)
                            .allowsHitTesting(false)
                    }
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

enum AgentReasoningPreference {
    static let key = "agent.conversation.reasoningMode"
    static let choices = ["inherit", "disabled", "low", "high"]
    static var current: String {
        guard let value = UserDefaults.standard.string(forKey: key), choices.contains(value) else { return "inherit" }
        return value
    }
    static func label(_ mode: String) -> String {
        switch mode {
        case "disabled": "关闭"
        case "low": "低"
        case "high": "高"
        default: "跟随模型"
        }
    }
}

private struct ConversationReasoningPicker: View {
    @AppStorage(AgentReasoningPreference.key) private var mode = "inherit"
    var body: some View {
        Menu {
            Picker("思考强度", selection: $mode) {
                ForEach(AgentReasoningPreference.choices, id: \.self) { value in
                    Text(AgentReasoningPreference.label(value)).tag(value)
                }
            }
            Text("从下一条消息生效。仅 DeepSeek 兼容模型支持调节。")
        } label: {
            HStack {
                Text("思考强度")
                Spacer()
                Text(AgentReasoningPreference.label(mode)).foregroundStyle(ReadingSpace.profileMuted)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("agent.reasoningMode")
    }
}

extension AgentExecution {
    var elapsedLabel: String {
        let seconds = durationMs / 1000
        if seconds == 0 { return "用时不足 1 秒" }
        if seconds < 60 { return "用时 \(seconds) 秒" }
        let minutes = "用时 \(seconds / 60) 分钟"
        return seconds % 60 == 0 ? minutes : minutes + " \(seconds % 60) 秒"
    }

    var requestNote: String? {
        guard !modes.isEmpty else { return nil }
        let changed = modes.contains { $0 != requested }
        guard changed || requested != "inherit" else { return nil }
        let setting = "思考强度 · " + AgentReasoningPreference.label(requested)
        guard changed else { return setting }
        let actual = modes.enumerated().compactMap { index, mode in
            index > 0 && mode == modes[index - 1] ? nil : AgentReasoningPreference.label(mode)
        }
        return setting + "（实际 " + actual.joined(separator: " → ") + "）"
    }

    var hasDetails: Bool { commentary?.isEmpty == false || contextSummary?.isEmpty == false || !steps.isEmpty || requestNote != nil }
}

struct ActivityDisclosure<Content: View>: View {
    let title: String
    var icon: String? = nil
    var onExpand: () -> Void = {}
    @ViewBuilder let content: () -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if !expanded { onExpand() }
                withAnimation(reduceMotion ? nil : AppMotion.state) { expanded.toggle() }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if let icon { Image(systemName: icon).accessibilityHidden(true) }
                    Text(verbatim: title).monospacedDigit()
                    Image(systemName: "chevron.forward")
                        .font(.caption2.weight(.semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(expanded ? "已展开" : "已折叠")
            if expanded {
                VStack(alignment: .leading, spacing: 6) { content() }
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                    .padding(.leading, 13)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(ReadingSpace.profileLine).frame(width: 1).accessibilityHidden(true)
                    }
                    .padding(.bottom, 8)
                    .transition(.opacity)
            }
        }
    }
}

struct ReplyActivity<Details: View>: View {
    let execution: AgentExecution
    var hasRecords = false
    let onExpand: () -> Void
    @ViewBuilder let details: () -> Details

    var body: some View {
        if execution.hasDetails || hasRecords {
            ActivityDisclosure(title: execution.elapsedLabel, onExpand: onExpand) {
                if execution.commentary?.isEmpty != false, let summary = execution.contextSummary, !summary.isEmpty {
                    Text(verbatim: summary).foregroundStyle(ReadingSpace.ink)
                }
                details()
                if let note = execution.requestNote {
                    Text(verbatim: note).font(.caption)
                }
            }
        } else {
            Text(execution.elapsedLabel).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                .padding(.vertical, 6)
        }
    }
}

/// Tint only the glyphs. Keep the underlying text legible throughout the sweep.
private struct ReplyTextSweep: ViewModifier {
    var enabled = true
    var repeating = false
    @State private var hasSwept = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.overlay {
            if enabled && !reduceMotion && contrast == .standard && scenePhase == .active && (repeating || !hasSwept) {
                ReplyLightBand(repeating: repeating)
                    .onDisappear { if !repeating { hasSwept = true } }
                    .mask(content)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }
}

private struct ReplyLightBand: View {
    let repeating: Bool
    @State private var position: CGFloat = -0.72

    var body: some View {
        GeometryReader { proxy in
            LinearGradient(
                colors: [.clear, AppTheme.primaryDeep.opacity(0.65),
                         repeating ? ReadingSpace.ink : AppTheme.primary,
                         AppTheme.primaryDeep.opacity(0.65), .clear],
                startPoint: .leading, endPoint: .trailing
            )
            .frame(width: proxy.size.width * 0.7)
            .offset(x: position * proxy.size.width)
        }
        .onAppear {
            let sweep = repeating
                ? Animation.linear(duration: 3.1).repeatForever(autoreverses: false)
                : Animation.easeInOut(duration: 1.55).delay(0.12)
            withAnimation(sweep) { position = repeating ? 1.55 : 1.02 }
        }
    }
}

struct ExecutionSteps: View {
    let steps: [String]
    let commentary: [AgentCommentary]?
    var live = false
    let onExpand: () -> Void

    // Keep milestones in place. Only adjacent tool calls share a disclosure.
    private enum Entry {
        case note(String)
        case commentary(String)
        case calls(Range<Int>)
    }

    private var entries: [Entry] {
        var result: [Entry] = []
        var start = 0
        for index in 0...steps.count {
            let updates = commentary?.filter { $0.afterStep == index } ?? []
            if !updates.isEmpty || (live && index == steps.count - 1) {
                if start < index { result.append(.calls(start..<index)) }
                for update in updates { result.append(.commentary(update.text)) }
                start = index
            }
            guard index < steps.count else { break }
            let step = steps[index]
            let note: String
            switch step {
            case "整理试写提纲": note = live ? "试写提纲已整理好。" : "先整理了试写提纲，再撰写正文。"
            case "检测到重复，重新回复": note = live ? "刚才的内容与上一版太相似。" : "第一版和上次的回复太相似，已重新生成。"
            case "重新请求回复": note = live ? "第一次没有收到正文。" : "第一次没有收到正文，已重新请求。"
            default: continue
            }
            if start < index { result.append(.calls(start..<index)) }
            result.append(.note(note))
            start = index + 1
        }
        if start < steps.count { result.append(.calls(start..<steps.count)) }
        return result
    }

    var body: some View {
        let rows = entries
        ForEach(rows.indices, id: \.self) { index in
            switch rows[index] {
            case .commentary(let text):
                Text(verbatim: text)
                    .font(.subheadline).lineSpacing(3)
                    .foregroundStyle(ReadingSpace.ink)
                    .modifier(ReplyTextSweep(enabled: live && index == rows.count - 1))
                    .readingSpaceEntrance(min(index, 2), enabled: live)
            case .note(let note):
                Text(verbatim: note).foregroundStyle(ReadingSpace.ink)
                    .readingSpaceEntrance(min(index, 2), enabled: live)
            case .calls(let range):
                if range.count == 1 {
                    Text(verbatim: steps[range.lowerBound])
                        .readingSpaceEntrance(min(index, 2), enabled: live)
                        .id(range.lowerBound)
                } else {
                    ActivityDisclosure(title: ConversationStepGroup.title(for: steps[range]), icon: "list.bullet", onExpand: onExpand) {
                        ForEach(range, id: \.self) { offset in
                            Text(verbatim: "\(offset - range.lowerBound + 1). " + steps[offset])
                        }
                    }
                    .readingSpaceEntrance(enabled: live)
                }
            }
        }
    }
}

/// During generation, show the latest actual step without requiring a tap.
struct LiveReplyActivity: View {
    let activity: AgentLiveActivity?
    let onExpand: () -> Void

    var body: some View {
        if let activity, activity.commentary?.isEmpty == false || activity.contextSummary?.isEmpty == false || !activity.steps.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                if let context = activity.contextSummary, !context.isEmpty {
                    Text(verbatim: context).foregroundStyle(ReadingSpace.profileMuted)
                        .readingSpaceEntrance()
                }
                ExecutionSteps(steps: activity.steps, commentary: activity.commentary, live: true, onExpand: onExpand)
            }
            .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            .padding(.leading, 13)
            .overlay(alignment: .leading) {
                Rectangle().fill(ReadingSpace.profileLine).frame(width: 1).accessibilityHidden(true)
            }
            .accessibilityIdentifier("agent.reply.activity")
        }
    }
}

struct ConversationProgress: View {
    let step: String?
    var reasoningCharacters = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dimmed = false
    @State private var visibleSince = Date()

    private var label: String {
        let value = (step ?? "").trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "….")))
        return (value.isEmpty ? "正在思考" : value) + "…"
    }

    var body: some View {
        HStack(spacing: 8) {
            NotebookCat(compact: true)
                .frame(width: 38, height: 28)
                .scaleEffect(x: 1, y: dimmed ? 0.92 : 1, anchor: .bottom)
                .opacity(dimmed ? 0.78 : 1)
                .animation(reduceMotion ? nil : .easeInOut(duration: 1.4).repeatForever(autoreverses: true), value: dimmed)
                .onChange(of: reduceMotion, initial: true) { _, reduced in dimmed = !reduced }
                .accessibilityHidden(true)
            Text(verbatim: label)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ReadingSpace.profileMuted)
                .modifier(ReplyTextSweep(repeating: true))
                .readingSpaceEntrance()
                .id(label)
                .accessibilityIdentifier("agent.reply.progress")
            if reasoningCharacters > 0 {
                Text("\(reasoningCharacters) 字符")
                    .font(.caption).monospacedDigit().foregroundStyle(ReadingSpace.profileMuted)
                    .accessibilityLabel("已收到 \(reasoningCharacters) 个思考字符")
            }
            Text(visibleSince, style: .timer)
                .monospacedDigit().font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                .fixedSize()
        }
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
    let quoted: Binding<AIAgentQuote?>?

    @State private var replacing = false

    var body: some View {
        ConversationBubble(text: text)
            .contextMenu {
                Button("复制提问", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                if quoted != nil { Button("引用提问", systemImage: "text.quote", action: quote) }
            }
            .accessibilityActions {
                if quoted != nil { Button("引用提问", action: quote) }
            }
            .confirmQuoteReplacement($replacing, target: quoted, label: "提问", text: text)
    }

    private func quote() {
        if quoted?.wrappedValue != nil { replacing = true }
        else { quoted?.wrappedValue = AIAgentQuote(label: "提问", text: text) }
    }
}

private extension View {
    func confirmQuoteReplacement(_ presented: Binding<Bool>, target: Binding<AIAgentQuote?>?,
                                 label: String, text: String) -> some View {
        confirmationDialog("替换输入框中的引用？", isPresented: presented, titleVisibility: .visible) {
            Button("替换引用", role: .destructive) {
                target?.wrappedValue = AIAgentQuote(label: label, text: text)
            }
            Button("保留原引用", role: .cancel) {}
        }
    }
}

struct ConversationReply: View {
    var citations: Set<Int> = []
    let text: String
    @Binding var material: ConversationMaterial?
    let quoted: Binding<AIAgentQuote?>?
    let canReference: Bool
    var saveDraft: (() -> Void)? = nil
    let useReference: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            AgentMarkdownView(content: text, citations: citations, quoteTarget: quoted)
                .foregroundStyle(ReadingSpace.ink)
            ConversationReplyActions(text: text, material: $material, quoted: quoted,
                                     canReference: canReference, saveDraft: saveDraft, useReference: useReference)
        }
    }
}

struct ConversationReplyActions: View {
    let text: String
    @Binding var material: ConversationMaterial?
    let quoted: Binding<AIAgentQuote?>?
    let canReference: Bool
    var saveDraft: (() -> Void)? = nil
    let useReference: () -> Void
    @State private var copied = false
    @State private var replacing = false

    var body: some View {
        if !text.isEmpty {
            HStack(spacing: 0) {
                Button {
                    UIPasteboard.general.string = text
                    copied = true
                    UIAccessibility.post(notification: .announcement, argument: "已复制")
                } label: {
                    icon(copied ? "checkmark" : "doc.on.doc")
                }
                .accessibilityLabel(copied ? "已复制" : "复制回复")
                .task(id: copied) {
                    guard copied else { return }
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    copied = false
                }
                if let quoted {
                    Button {
                        if quoted.wrappedValue != nil { replacing = true }
                        else { quoted.wrappedValue = AIAgentQuote(label: "回复", text: text) }
                    } label: { icon("text.quote") }
                    .accessibilityLabel("引用回复")
                    .confirmQuoteReplacement($replacing, target: quoted, label: "回复", text: text)
                }
                Menu {
                    Button("换一种写法", systemImage: "arrow.clockwise") {
                        material = ConversationMaterial(title: "请换一种写法", text: text)
                    }
                    if canReference {
                        if let saveDraft { Button("保存为草稿", action: saveDraft) }
                        Button("用作写作参考", systemImage: "books.vertical", action: useReference)
                            .accessibilityIdentifier("agent.reply.reference")
                    }
                } label: { icon("ellipsis") }
                .accessibilityLabel("更多回复操作")
            }
            .buttonStyle(.plain)
            .font(.footnote)
            .foregroundStyle(ReadingSpace.profileMuted)
        }
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name).frame(width: 44, height: 44).contentShape(Rectangle())
    }
}

enum ConversationMode {
    case library(title: String?)
    case book(title: String, pending: Int)

    var title: String? {
        switch self {
        case .library(let title): title
        case .book(let title, _): title
        }
    }

    var pending: Int {
        if case .book(_, let count) = self { return count }
        return 0
    }

    var latestIdentifier: String {
        switch self {
        case .library: "agent.library.scrollToLatest"
        case .book: "agent.scrollToLatest"
        }
    }
}

struct ConversationHistoryPage {
    let loading: Bool
    let disabled: Bool
    let load: () -> Void
}

/// 两种业务模式只提供内容、操作和会话状态。页面统一管理导航、滚动与底部安全区。
struct ConversationPage<MenuItems: View, Messages: View, Composer: View>: View {
    let mode: ConversationMode
    let menuDisabled: Bool
    let ready: Bool
    let error: String?
    let refreshing: Bool
    let retry: () -> Void
    let earlier: ConversationHistoryPage?
    let readingOverlay: Bool
    let scrollMarker: String
    let waitingForReply: Bool
    @Binding var followsBottom: Bool
    @ViewBuilder let menuItems: () -> MenuItems
    @ViewBuilder let messages: () -> Messages
    @ViewBuilder let composer: () -> Composer

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    @State private var titleWidth: CGFloat = 144
    @State private var latest = ConversationScroll()
    private var usesSolidBar: Bool { reduceTransparency || contrast == .increased }

    var body: some View {
        Group {
            if ready {
                conversation
            } else if let error {
                ContentUnavailableView {
                    Label("暂时无法读取对话", systemImage: "bubble.left.and.exclamationmark.bubble.right")
                        .foregroundStyle(ReadingSpace.ink)
                } description: { Text(error).foregroundStyle(ReadingSpace.profileMuted) } actions: {
                    Button("重试", action: retry).buttonStyle(AgentPanelButtonStyle()).disabled(refreshing)
                }
            } else {
                ScrollView {
                    AppLoadingState("正在读取对话…", tint: ReadingSpace.profileMuted, skeleton: .conversation)
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                        .frame(maxWidth: 760)
                        .frame(maxWidth: .infinity)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ReadingSpace.profilePaper.ignoresSafeArea(.container))
        .tint(AppTheme.primary)
        // Principal menus can request their intrinsic width. Reserve both navigation groups
        // even while the history drawer is moving or the iPad window is resized.
        .onGeometryChange(for: CGFloat.self) { geometry in
            min(200, max(44, geometry.size.width - 208))
        } action: { titleWidth = $0 }
        .readingSpaceNavigation(title: mode.title == nil ? "助手" : "")
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            if let title = mode.title {
                ToolbarItem(placement: .principal) {
                    Menu { menuItems() } label: {
                        ConversationTitle(title: title, pending: mode.pending, width: titleWidth)
                    }
                    .buttonStyle(.plain)
                    .disabled(menuDisabled)
                }
            }
        }
    }

    private var conversation: some View {
        // The overlay stays above the bar without changing the scroll insets when it appears.
        transcript
            .overlay(alignment: .bottom) { latestControl }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                composer()
                    .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 12)
                    .frame(maxWidth: 760).frame(maxWidth: .infinity)
                    .background(usesSolidBar ? ReadingSpace.profilePaper : Color.clear,
                                ignoresSafeAreaEdges: .bottom)
            }
    }

    private var transcript: some View {
        ScrollView {
            ConversationTranscript {
                if let earlier {
                    Button {
                        latest.cancelJump()
                        followsBottom = false
                        earlier.load()
                    } label: {
                        HStack {
                            Text(earlier.loading ? "正在加载更早的消息…" : "查看更早的消息")
                            if earlier.loading { AppActivityIndicator() }
                        }.frame(maxWidth: .infinity, minHeight: 44)
                    }.disabled(earlier.loading || earlier.disabled)
                }
                messages()
                if let error {
                    LoadErrorNotice(message: error, isLoading: refreshing, retry: retry)
                }
                Color.clear.frame(height: ConversationScroll.markerHeight)
                    .accessibilityHidden(true)
            }
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.top, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .modifier(ConversationScrolling(latest: $latest, following: $followsBottom,
                                        paused: readingOverlay, marker: scrollMarker,
                                        waitingForReply: waitingForReply, position: ScrollPosition(idType: String.self)))
        .scrollEdgeEffectStyle(.soft, for: .bottom)
        .scrollEdgeEffectHidden(usesSolidBar, for: .bottom)
    }

    private var latestControl: some View {
        let showsLatest = latest.showsLatest(following: followsBottom) && !readingOverlay
        return ZStack {
            if showsLatest {
                Button { _ = latest.beginJump() } label: {
                    Label("回到最新", systemImage: "arrow.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ReadingSpace.ink)
                        .padding(.horizontal, 14).frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass, fallback: ReadingSpace.paper))
                .accessibilityIdentifier(mode.latestIdentifier)
                .transition(reduceMotion ? .identity : .offset(y: 8).combined(with: .opacity))
            }
        }
        .padding(.bottom, 6)
        .animation(reduceMotion ? nil : AppMotion.panel, value: showsLatest)
    }
}

enum ConversationInputFocus: Hashable {
    case quote
    case message
    case ordinal(String)
}

/// 引用、字数提示和键盘焦点共用一套布局；取材和发送仍调用当前模式的操作。
struct ConversationComposer<Context: View, Action: View, Tools: View>: View {
    @Binding var input: String
    @Binding var quote: AIAgentQuote?
    @FocusState.Binding var focus: ConversationInputFocus?
    @Binding var toolsPresented: Bool
    let historyPresented: Bool
    let inputIdentifier: String
    let messageLength: Int
    let showsAction: Bool
    @ViewBuilder let context: () -> Context
    @ViewBuilder let action: () -> Action
    @ViewBuilder let tools: () -> Tools

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            context()
            if messageLength > 8000 {
                Text("消息已超出 \(messageLength - 8000) 字，请缩短后发送。")
                    .font(.caption).foregroundStyle(AppTheme.danger)
            } else if quote != nil {
                Text("含引用还可输入 \(8000 - messageLength) 字")
                    .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            }
            ConversationQuoteBar(quote: $quote, focus: $focus)
                .onChange(of: quote) { _, value in
                    guard value != nil, focus != .quote, !toolsPresented, !historyPresented else { return }
                    focus = .message
                }
            ConversationInputBar(showsAction: showsAction, openTools: {
                focus = nil
                toolsPresented = true
            }) {
                AgentMessageField(placeholder: "聊聊你的想法…", text: $input)
                    .focused($focus, equals: .message)
                    .accessibilityLabel("消息")
                    .accessibilityIdentifier(inputIdentifier)
            } action: { action() }
            .sheet(isPresented: $toolsPresented) { tools() }
        }
        .background(KeyboardFocusRegion())
        .onChange(of: historyPresented) { _, visible in if visible { focus = nil } }
        .onChange(of: toolsPresented) { _, visible in if visible { focus = nil } }
    }
}

private struct ConversationTranscript<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        // Measure loaded messages before resolving the bottom edge. History is paged.
        VStack(alignment: .leading, spacing: 22) { content() }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
    }
}

private struct ConversationTitle: View {
    let title: String
    let pending: Int
    let width: CGFloat

    private var displayTitle: String { title.isEmpty ? "助手" : title }

    var body: some View {
        HStack(spacing: 4) {
            Text(verbatim: displayTitle)
                .font(.headline)
                .lineLimit(1)
                .truncationMode(.tail)
            if pending > 0 {
                Text(pending, format: .number)
                    .font(.caption.bold()).foregroundStyle(AppTheme.primary)
                    .fixedSize()
            }
            Image(systemName: "chevron.down")
                .font(.caption2).foregroundStyle(ReadingSpace.profileMuted)
                .fixedSize()
        }
        .foregroundStyle(ReadingSpace.ink)
        .frame(width: width)
        .frame(minHeight: 44)
        .clipped()
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: displayTitle))
        .accessibilityHint(pending > 0 ? "\(pending) 项待确认，打开对话菜单" : "打开对话菜单")
    }
}

struct ConversationCitation {
    let excerpt: String
    let offset: Int?
    let endOffset: Int?

    var searchLine: String {
        excerpt.components(separatedBy: .newlines).lazy.map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty } ?? ""
    }

    func range(in text: String) -> NSRange? {
        guard !excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        // Receipts use JS UTF-16 offsets. The preview endpoint also trims and joins lines.
        let body = text as NSString
        if let offset, let endOffset, offset >= 0, endOffset > offset, endOffset <= body.length,
           endOffset - offset == excerpt.utf16.count {
            let saved = NSRange(location: offset, length: endOffset - offset)
            if body.substring(with: saved) == excerpt { return saved }
        }
        let first = body.range(of: excerpt, options: .literal)
        if first.location != NSNotFound {
            return first == body.range(of: excerpt, options: [.literal, .backwards]) ? first : nil
        }
        let matches = ReaderTextHighlight.ranges(in: text, matching: [excerpt])
        return matches.count == 1 ? matches[0] : nil
    }
}

/// Keep a continuous selectable document. TextKit 2 lays out the viewport on demand.
private struct ConversationChapterText: UIViewRepresentable {
    let chapter: ChapterFull
    let highlight: NSRange?
    let savedExcerpt: String?
    let edges: UIEdgeInsets
    let solidEdges: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    final class TextView: UITextView {
        var initialOffset: Int?
        var sizeCategory: DynamicTypeSize?

        override func layoutSubviews() {
            super.layoutSubviews()
            guard let offset = initialOffset, bounds.width > 0, bounds.height > 0 else { return }
            // Reveal just the start, not the end of a quote that spans several screens.
            initialOffset = nil
            let firstCharacter = (textStorage.string as NSString).rangeOfComposedCharacterSequence(at: offset)
            UIView.performWithoutAnimation { scrollRangeToVisible(firstCharacter) }
            guard let start = position(from: beginningOfDocument, offset: offset) else { return }
            let line = caretRect(for: start)
            guard line.height > 0, line.minY.isFinite, line.intersects(bounds) else { return }
            let top = -adjustedContentInset.top
            let bottom = max(top, contentSize.height - bounds.height + adjustedContentInset.bottom)
            let visibleHeight = max(0, bounds.height - adjustedContentInset.top - adjustedContentInset.bottom)
            let y = min(bottom, max(top, line.minY + top - visibleHeight * 0.22))
            setContentOffset(CGPoint(x: 0, y: y), animated: false)
        }
    }

    func makeUIView(context: Context) -> TextView {
        let view = TextView(usingTextLayoutManager: true)
        view.backgroundColor = .clear
        view.isEditable = false
        view.isSelectable = true
        view.contentInsetAdjustmentBehavior = .never
        view.topEdgeEffect.style = .soft
        view.bottomEdgeEffect.style = .soft
        view.automaticallyAdjustsScrollIndicatorInsets = false
        view.textContainerInset = UIEdgeInsets(top: 20, left: 20, bottom: 32, right: 20)
        view.textContainer.lineFragmentPadding = 0
        return view
    }

    func updateUIView(_ view: TextView, context: Context) {
        view.topEdgeEffect.isHidden = solidEdges
        view.bottomEdgeEffect.isHidden = solidEdges
        if view.contentInset != edges {
            let wasAtTop = view.contentOffset.y <= -view.contentInset.top
            view.contentInset = edges
            if wasAtTop { view.contentOffset.y = -edges.top }
            view.verticalScrollIndicatorInsets = edges
        }
        guard view.sizeCategory != typeSize else { return }
        let isOpening = view.sizeCategory == nil
        view.sizeCategory = typeSize
        let title = UIFont.preferredFont(forTextStyle: .title3, compatibleWith: view.traitCollection)
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: view.traitCollection)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 7
        // Match the reader's two full-width spaces without changing UTF-16 citation offsets.
        paragraph.firstLineHeadIndent = (paragraphIndent as NSString).size(withAttributes: [.font: font]).width
        let body: [NSAttributedString.Key: Any] = [
            .font: font, .foregroundColor: UIColor(ReadingSpace.ink), .paragraphStyle: paragraph
        ]
        let text = NSMutableAttributedString()
        if let savedExcerpt, highlight == nil {
            text.append(NSAttributedString(string: "无法在当前章节唯一定位，以下是引用时的节选。\n\n", attributes: [
                .font: UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: view.traitCollection),
                .foregroundColor: UIColor(ReadingSpace.profileMuted)
            ]))
            text.append(NSAttributedString(string: savedExcerpt + "\n\n", attributes: body))
        }
        text.append(NSAttributedString(string: chapter.title + "\n\n", attributes: [
            .font: UIFont(descriptor: title.fontDescriptor.withDesign(.serif) ?? title.fontDescriptor, size: title.pointSize),
            .foregroundColor: UIColor(ReadingSpace.ink)
        ]))
        let bodyStart = text.length
        text.append(NSAttributedString(string: chapter.content, attributes: body))
        if let highlight {
            let mark = NSRange(location: bodyStart + highlight.location, length: highlight.length)
            text.addAttribute(.backgroundColor, value: UIColor(AppTheme.primary).withAlphaComponent(0.18), range: mark)
        }
        view.attributedText = text
        if isOpening {
            view.contentOffset.y = -edges.top
            if let highlight { view.initialOffset = bodyStart + highlight.location }
        }
        view.setNeedsLayout()
    }
}

/// Conversation previews fetch plain text only. They never create a reader session.
struct ConversationChapterPreview: View {
    let novelID: String
    let chapterID: String
    let token: String
    var citation: ConversationCitation? = nil
    var sourceTitle: String? = nil
    var close: (() -> Void)? = nil
    var pager: CitationPager? = nil
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    private var solidEdges: Bool { reduceTransparency || contrast == .increased }
    @State private var reading = false
    @Environment(\.dismiss) private var dismiss
    @State private var highlight: NSRange?
    @State private var chapter: ChapterFull?
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        let access = ContentAccessStore.shared.revision
        Group {
            if let chapter {
                GeometryReader { geometry in
                    // Extend TextKit under both bars while keeping the first and last lines reachable.
                    let top = solidEdges ? 0 : geometry.safeAreaInsets.top
                    let bottom = solidEdges ? 0 : geometry.safeAreaInsets.bottom
                    ConversationChapterText(
                        chapter: chapter, highlight: highlight, savedExcerpt: citation?.excerpt,
                        edges: UIEdgeInsets(top: top, left: 0, bottom: bottom, right: 0),
                        solidEdges: solidEdges
                    )
                    .frame(width: min(geometry.size.width, 740), height: geometry.size.height + top + bottom)
                    .frame(maxWidth: .infinity)
                    .offset(y: -top)
                }
            } else if let error {
                VStack(spacing: 12) {
                    Text(verbatim: error).foregroundStyle(ReadingSpace.profileMuted)
                    Button("重试") { retry += 1 }.frame(minHeight: 44)
                }.padding()
            } else {
                ProgressView("正在载入原文…")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ReadingSpace.profilePaper)
        .toolbarBackground(.hidden, for: .navigationBar)
        .navigationTitle(sourceTitle ?? "原文预览")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { if let close { close() } else { dismiss() } } } }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            CitationControlBar(pager: pager, openReader: citation != nil && highlight != nil ? { reading = true } : nil)
        }
        .fullScreenCover(isPresented: $reading) {
            if let chapter, let citation {
                CitationReader(chapter: chapter, citation: citation, token: token)
            }
        }
        .onChange(of: access) { _, _ in
            reading = false
            chapter = nil
            if let close { close() } else { dismiss() }
        }
        .task(id: retry) {
            error = nil
            do {
                let path = "/api/chapters/\(ReaderMediaAPI.pathSegment(chapterID))?format=text"
                let response: ChapterResponse = try await AdminAPI.parityRequest(
                    "GET", ContentPolicy.readerPath(path, mode: ContentAccessStore.shared.mode), token: token)
                guard !Task.isCancelled, access == ContentAccessStore.shared.revision,
                      APIClient.shared.token == token else { return }
                guard response.chapter.id == chapterID, response.chapter.novelId == novelID else {
                    error = "章节与引用来源不一致。"
                    return
                }
                highlight = citation?.range(in: response.chapter.content)
                chapter = response.chapter
            } catch {
                if !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
            }
        }
    }
}

struct ConversationChapterRequest: Identifiable {
    let link: ReaderChapterLink
    var id: ReaderChapterLink { link }
}
