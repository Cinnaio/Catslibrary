import SwiftUI
import CatslibraryCore

private extension AdminAIAgentConversationModel {
    var transcriptQuote: Binding<AIAgentQuote?>? {
        guard !sending, localDraft.pending == nil else { return nil }
        return Binding(get: { self.localDraft.quote }, set: { value in
            guard self.isCurrentAccount, !self.sending, self.localDraft.pending == nil else { return }
            self.localDraft.quote = value
        })
    }
}

struct BookConversationMode: View {
    let historyPresented: Bool
    @Environment(\.scenePhase) private var scenePhase
    @State private var model: AdminAIAgentConversationModel
    @State private var panel: Panel?
    @State private var requestedScale: AgentScale?
    @State private var chapterLink: ConversationChapterRequest?
    @State private var citationSelection: CitationSelection?
    @State private var nextSession: AIAgentSession?
    let openDiscussion: ((String) -> Void)?
    let onOpenContinuation: (AIAgentSession) -> Void

    private enum Panel: Identifiable {
        case outputs, artifact(String), settings, memory, chapterPlan, outline, storyGraph, writingReferences, writingStudio
        var id: String {
            switch self {
            case .outputs: "outputs"
            case .artifact(let id): "artifact:\(id)"
            case .settings: "settings"
            case .memory: "memory"
            case .chapterPlan: "chapter-plan"
            case .outline: "outline"
            case .storyGraph: "story-graph"
            case .writingReferences: "writing-references"
            case .writingStudio: "writing-studio"
            }
        }
    }

    init(session: AIAgentSession, userID: String, token: String,
         historyPresented: Bool = false,
         openDiscussion: ((String) -> Void)? = nil,
         onOpenContinuation: @escaping (AIAgentSession) -> Void) {
        self.historyPresented = historyPresented
        self.openDiscussion = openDiscussion
        self.onOpenContinuation = onOpenContinuation
        _model = State(initialValue: AdminAIAgentConversationModel(session: session, userID: userID, token: token))
    }

    @State private var toolsPresented = false
    @State private var material: ConversationMaterial?
    @State private var referenceSeed: ConversationReferenceSeed?
    @State private var followsBottom = true
    @State private var recoveryOffer: AIAgentRecovery?

    private var readingOverlay: Bool {
        historyPresented || panel != nil || model.selectedAction != nil || chapterLink != nil || citationSelection != nil ||
        toolsPresented || material != nil || referenceSeed != nil || recoveryOffer != nil
    }

    private var earlier: ConversationHistoryPage? {
        guard model.hasEarlier else { return nil }
        return ConversationHistoryPage(loading: model.loadingEarlier, disabled: false) {
            Task { await model.loadEarlier() }
        }
    }

    private var scrollMarker: String {
        "\(model.events.last?.id ?? 0):\(model.activeTask?.id ?? ""):\(model.activeTask?.status ?? ""):\(model.activeTask?.step ?? ""):\(model.interruptedReply?.taskId ?? ""):\(!model.streamErrors.isEmpty)"
    }

    private var page: some View {
        ConversationPage(
            mode: .book(title: model.session.title.isEmpty ? model.session.novelTitle : model.session.title,
                        pending: model.pendingActionCount),
            menuDisabled: !model.hasLoaded,
            ready: model.hasLoaded, error: model.loadError, refreshing: model.isRefreshing,
            retry: { Task { await model.refresh() } }, earlier: earlier,
            readingOverlay: readingOverlay, scrollMarker: scrollMarker,
            waitingForReply: (model.sending || model.replying) && (model.liveReply?.progress?.preview.isEmpty ?? true),
            followsBottom: $followsBottom
        ) {
            menuItems
        } messages: {
            messages
        } composer: {
            AgentComposerView(model: model, historyPresented: historyPresented, followsBottom: $followsBottom,
                              toolsPresented: $toolsPresented,
                              showWritingReferences: { panel = .writingReferences })
        }
        .environment(\.openURL, OpenURLAction { url in
            guard let site = ServerConfig.shared.baseURL,
                  let link = ReaderChapterLink(url: url, site: site) else { return .systemAction }
            guard model.isCurrentAccount else { return .discarded }
            followsBottom = false
            chapterLink = ConversationChapterRequest(link: link)
            return .handled
        })
        .sheet(item: $citationSelection) { selection in
            CitationSheet(selection: selection, token: model.api.token)
        }
        .sheet(item: $chapterLink) { request in
            NavigationStack {
                ConversationChapterPreview(novelID: request.link.novelID, chapterID: request.link.chapterID,
                                           token: model.api.token)
            }
        }
    }

    @ViewBuilder private var menuItems: some View {
        Section {
            Text(contextSummary)
            ConversationSettingsMenu(presetID: $model.localDraft.providerPresetId, presets: model.presets,
                presetError: model.presetError, reload: { await model.loadPresets() },
                scale: Binding(get: { AgentScale(model.session.contentPreferences) }, set: selectScale),
                automatic: model.session.automaticScaleAvailable == true,
                locked: model.working || model.replying || model.sending || model.localDraft.pending != nil) {
                requestedScale = nil
                panel = .settings
            }
        }
        Section {
            if let source = model.session.librarySessionId, let openDiscussion {
                Button("回看关联前的讨论", systemImage: "text.bubble") { openDiscussion(source) }
            }
            Button(model.pendingMemoryCount > 0 ? "作品记忆 · \(model.pendingMemoryCount) 条待确认" : "作品记忆",
                   systemImage: "bookmark") { panel = .memory }
            Button("故事星图", systemImage: "point.3.connected.trianglepath.dotted") { panel = .storyGraph }
            Button("文档与采纳", systemImage: "doc.on.doc") { panel = .outputs }
                .badge(model.pendingActionCount)
        }
    }

    var body: some View {
        page
            .sheet(item: $material) { item in
                ConversationMaterialEditor(material: item, input: Binding(
                    get: { model.localDraft.input },
                    set: { model.localDraft.input = $0 }
                ), canInsert: model.isCurrentAccount && !model.sending && model.localDraft.pending == nil)
            }
            .sheet(item: $referenceSeed) { seed in
                AgentWritingReferencesView(model: model, seed: seed)
            }
            .confirmationDialog(recoveryOffer?.canRetryPlanning == true ? "重试拟计划？" : "继续整理回复？", isPresented: Binding(get: { recoveryOffer != nil }, set: {
                if !$0 { recoveryOffer = nil }
            }), titleVisibility: .visible, presenting: recoveryOffer) { offer in
                Button(offer.canRetryPlanning == true ? "确认重试拟计划" : "确认继续整理") { Task { await model.resume(offer) } }
                Button("取消", role: .cancel) {}
            } message: { offer in
                Text(offer.canRetryPlanning == true ? "会再次调用文本模型，用原来的要求和取材重新拟定计划。草稿仍须另行确认生成。"
                     : "会再次调用文本模型，仅查阅和答复。已有草稿、封面和采纳预览会保留，不会重新生成。")
            }
            .sheet(item: $panel, onDismiss: openContinuation) { panel in
                switch panel {
                case .outputs: AgentOutputSheet(model: model, onOpenContinuation: finishContinuation)
                case .artifact(let id): AgentOutputSheet(model: model, artifactID: id, onOpenContinuation: finishContinuation)
                case .settings: AgentSettingsSheet(model: model, requestedScale: requestedScale)
                case .memory: AgentMemoryView(model: model)
                case .chapterPlan: AgentChapterPlanSheet(model: model)
                case .outline: AgentChapterPlanSheet(model: model, openOutline: true)
                case .writingReferences: AgentWritingReferencesView(model: model)
                case .writingStudio: AgentWritingStudioView(model: model)
                case .storyGraph:
                    NavigationStack {
                        AdminStoryGraphView(novelID: model.session.novelId, novelTitle: model.session.novelTitle,
                                            afterChapterID: model.session.afterChapterId.isEmpty ? nil : model.session.afterChapterId)
                            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { self.panel = nil } } }
                    }
                }
            }
            .sheet(item: Binding(get: { panel == nil ? model.selectedAction : nil },
                                 set: { if panel == nil { model.selectedAction = $0 } }), onDismiss: openContinuation) { action in
                AgentActionSheet(model: model, initialAction: action, onOpenContinuation: finishContinuation)
            }
            .task(id: scenePhase) {
                guard scenePhase == .active else { model.pause(); return }
                await model.monitor()
            }
            .onDisappear { model.pause() }
    }

    private func finishContinuation(_ session: AIAgentSession) {
        guard model.isCurrentAccount else { return }
        nextSession = session
        model.selectedAction = nil
        panel = nil
    }

    private func openContinuation() {
        guard let session = nextSession else { return }
        nextSession = nil
        if model.isCurrentAccount { onOpenContinuation(session) }
    }

    private func selectScale(_ scale: AgentScale) {
        let session = model.session
        guard scale != AgentScale(session.contentPreferences), model.isCurrentAccount else { return }
        let confirmed = session.contentPreferences.adultCharactersConfirmed
            || AgentScaleDefaults(userID: model.userID).fallback.adultCharactersConfirmed
        if scale == .explicit && (!confirmed || ContentAccessStore.shared.mode != "adult") {
            requestedScale = scale
            panel = .settings
            return
        }
        let preferences = scale.preferences(confirmed: confirmed)
        Task {
            do {
                try await model.saveSettings(brief: session.brief, preferences: preferences,
                                             updatedAt: session.updatedAt, bookSettingsRevision: nil)
                AgentScaleDefaults(userID: model.userID).remember(model.session.contentPreferences)
                model.operationError = nil
            } catch {
                if model.isCurrentAccount { model.operationError = AppCopy.friendlyError(error) }
            }
        }
    }

    private var contextSummary: String {
        let session = model.session
        let origin = session.anchorTitle.isEmpty
            ? (session.afterChapterId.isEmpty ? "从头创作" : "续写起点：原章节不可用")
            : "续写起点：\(session.anchorTitle)"
        let scale = AgentScale(session.contentPreferences)
        if scale != .off && ContentAccessStore.shared.mode != "adult" { return origin + " · 安全模式下按常规创作" }
        if scale == .auto && !session.contentPreferences.adultCharactersConfirmed {
            return origin + " · 常规创作，可在会话设置中确认成年角色"
        }
        return origin
    }

    @ViewBuilder private var messages: some View {
        let groups = AgentMessageGroup.grouped(model.events)
        if !model.hasEarlier, let excerpts = model.session.libraryDiscussion, !excerpts.isEmpty {
            DisclosureGroup("关联前的讨论节选 · \(excerpts.count) 轮") {
                ForEach(excerpts, id: \.cursor) { excerpt in
                    VStack(alignment: .leading, spacing: 10) {
                        ConversationQuestion(text: excerpt.question, quoted: model.transcriptQuote)
                        ConversationReply(text: excerpt.answer, material: $material,
                                  quoted: model.transcriptQuote,
                                          canReference: model.supportsWritingReferences && model.canChangeChapterPlan) {
                            referenceSeed = ConversationReferenceSeed(text: excerpt.answer)
                        }
                    }
                    .padding(.vertical, 8)
                }
            }
            .foregroundStyle(ReadingSpace.ink)
        }
        if model.session.continuationNotesStale == true {
            AgentPanelNotice("起点正文已更新，旧的正文交接事项暂不带入写作。")
        }
        if let notes = model.session.continuationNotes, !notes.isEmpty {
            DisclosureGroup("承接的创作事项") {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(notes.indices, id: \.self) { index in
                        AgentPanelFact(title: notes[index].kind.title, value: notes[index].text)
                    }
                }.padding(.top, 10)
            }
            .font(.subheadline).foregroundStyle(ReadingSpace.ink)
        }
        if model.events.isEmpty, model.session.librarySessionId != nil {
            AgentPanelNotice("已关联《\(model.session.novelTitle)》。讨论节选只供参考，不会自动写入作品记忆。")
        }
        ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
            VStack(alignment: .leading, spacing: 12) {
                replyHeading(for: group.firstEvent, after: index > 0 ? groups[index - 1].firstEvent : nil)
                if group.firstEvent.role != "activity" || group.activities.isEmpty {
                    AgentMessageRow(group: group, model: model, citationSelection: $citationSelection, showArtifact: { panel = .artifact($0) },
                                    pauseFollowing: { followsBottom = false }, material: $material,
                                    referenceSeed: $referenceSeed, showChapterPlan: { panel = $0 ? .outline : .chapterPlan },
                                    showWritingStudio: { panel = .writingStudio })
                }
                if group.firstEvent.role != "assistant", !group.activities.isEmpty || !group.references.isEmpty {
                    AgentActivityGroupView(events: group.activities, references: group.references, showArtifact: { panel = .artifact($0) }) { followsBottom = false }
                }
            }
            .padding(.top, index > 0 && group.firstEvent.role == "user" ? 6 : 0)
        }
        replyStatus
        if let offer = model.interruptedReply { recoveryRow(offer) }
        if !model.streamErrors.isEmpty {
            Text("实时进度暂时断开，正在重新连接。离开对话不会停止任务。")
                .font(.caption).foregroundStyle(AppTheme.textSecondary)
        }
    }

    @ViewBuilder private func replyHeading(for event: AIAgentEvent, after previous: AIAgentEvent?) -> some View {
        if event.taskId.isEmpty, event.metadata.artifactTaskId != nil, event.metadata.actionId == nil {
            EmptyView()
        } else if event.role != "user", event.role != "assistant", event.taskId.isEmpty {
            AgentReplyHeading(createdAt: event.createdAt,
                              title: event.metadata.actionId == nil ? "操作记录" : "采纳记录",
                              symbol: "clock")
                .padding(.top, 6)
        } else if event.role != "user", !event.taskId.isEmpty,
           previous?.role == "user" || previous?.taskId != event.taskId {
            let followsRequest = previous?.role == "user" && previous?.taskId == event.taskId
            if !followsRequest {
                let request = model.events.last { $0.role == "user" && $0.taskId == event.taskId }
                AgentReplyHeading(createdAt: event.createdAt, request: request)
                    .padding(.top, 6)
            }
        }
    }

    @ViewBuilder private var replyStatus: some View {
        if let task = model.activeTask, task.isRunning {
            LiveReplyActivity(activity: task.activity, onExpand: { followsBottom = false }).id(task.id)
        }
        if let live = model.liveReply, let progress = live.progress {
            VStack(alignment: .leading, spacing: 10) {
                if progress.preview.isEmpty || !live.isRunning {
                    AgentTaskStatusView(task: live, showsDetailedProgress: false)
                }
                if !progress.preview.isEmpty {
                    ConversationStreamText(preview: progress.preview, running: live.isRunning)
                        .id("\(live.id)-\(progress.round ?? 0)")
                }
                if !live.isRunning { Text("未完成的回复").font(.caption).foregroundStyle(AppTheme.textSecondary) }
            }
        } else if let task = model.activeTask, task.isRunning || task.status == "failed" || task.status == "cancelled" {
            AgentTaskStatusView(task: task, showsDetailedProgress: false)
        } else if model.replying {
            AppLoadingState("正在读取回复状态…", placement: .inline)
        }
    }

    private func recoveryRow(_ offer: AIAgentRecovery) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(AgentDisplay.recoveryPhase(offer.phase)).font(.footnote.weight(.semibold))
            Text(offer.message).font(.footnote).foregroundStyle(AppTheme.textSecondary)
            if !model.artifacts.isEmpty || !model.actions.isEmpty {
                Button("查看已有产出", systemImage: "doc.on.doc") { panel = .outputs }
                    .font(.footnote).frame(minHeight: 44)
            }
            if offer.canResume {
                Button(offer.canRetryPlanning == true ? "重试拟计划" : "继续整理回复", systemImage: "arrow.clockwise") { recoveryOffer = offer }
                    .font(.footnote).frame(minHeight: 44)
                    .disabled(model.working || model.sending || model.localDraft.pending != nil)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

}

struct AgentReplyHeading: View {
    let createdAt: Int64
    var request: AIAgentEvent? = nil
    var title = "创作助手"
    var symbol = "sparkle"

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            AppAdaptiveRow(spacing: 8) {
                Label(title, systemImage: symbol)
                    .fontWeight(.medium)
                    .foregroundStyle(AppTheme.primary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if createdAt > 0 {
                    Text(Date(timeIntervalSince1970: Double(createdAt) / 1000),
                         format: .dateTime.month().day().hour().minute())
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            .font(.caption)
            if let request {
                Text(verbatim: "回应「\(String(request.content.prefix(48)))\(request.content.count > 48 ? "…" : "")」")
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .appTextLineLimit(2)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct AgentMessageGroup: Identifiable {
    let firstEvent: AIAgentEvent
    var activities: [AIAgentEvent]
    var id: Int64 { firstEvent.id }
    var references: [AIAgentEvent.Metadata.ReferenceReceipt] = []
    var attachments: [AIAgentEvent] = []

    private var isAttachment: Bool {
        let meta = firstEvent.metadata
        return firstEvent.role == "activity" && meta.artifactTaskId?.isEmpty == false
            && meta.error != true && meta.actionId == nil && meta.memoryId == nil
            && meta.sources?.isEmpty != false && meta.externalSources?.isEmpty != false
            && meta.writingReferences?.isEmpty != false && meta.draftReads?.isEmpty != false
    }

    private static let readingTools: Set<String> = [
        "read_writing_studio", "read_writing_source", "read_writing_edits", "read_outline", "read_story_thread_plans", "list_chapter_edits",
        "search_library", "find_books", "read_book", "read_overview", "find_chapter", "search_chapters", "read_chapter", "read_story_memory",
        "search_story", "list_novel_analyses", "read_novel_analysis",
        "list_drafts", "find_draft_version", "read_draft", "list_covers", "read_task", "read_conversation", "read_conversation_sources",
    ]

    static func grouped(_ events: [AIAgentEvent]) -> [Self] {
        var groups: [Self] = []
        // A child task may emit both a standalone receipt and a tool result.
        // Prefer the task-bound event. Never discard evidence, errors or actions.
        let outputs = Set(events.compactMap { event -> String? in
            guard event.role == "activity", !event.taskId.isEmpty, event.metadata.error != true else { return nil }
            return event.metadata.artifactTaskId
        })
        for event in events {
            let meta = event.metadata
            if event.role == "activity", event.taskId.isEmpty, let output = meta.artifactTaskId,
               !output.isEmpty, outputs.contains(output), meta.error != true, meta.actionId == nil,
               meta.memoryId == nil, meta.sources == nil, meta.externalSources == nil,
               meta.draftReads == nil, meta.writingReferences == nil { continue }
            // Only successful read-only calls collapse; errors and actionable results remain visible.
            let canGroup = event.role == "activity" && event.metadata.error != true
                && event.metadata.artifactTaskId == nil && event.metadata.actionId == nil && event.metadata.memoryId == nil
                && readingTools.contains(event.metadata.tool ?? "")
            if canGroup, let last = groups.last,
               !last.activities.isEmpty || (last.firstEvent.role == "user" && !event.taskId.isEmpty),
               last.firstEvent.taskId == event.taskId {
                groups[groups.count - 1].activities.append(event)
            } else {
                var group = Self(firstEvent: event, activities: canGroup ? [event] : [])
                if event.role == "user" { group.references = event.metadata.writingReferences ?? [] }
                if event.role == "assistant", event.metadata.error != true, !event.taskId.isEmpty {
                    // Only collect the uninterrupted suffix belonging to this saved reply.
                    while let previous = groups.last, previous.firstEvent.taskId == event.taskId {
                        if previous.firstEvent.role == "user" {
                            group.references = previous.references
                            group.activities = previous.activities + group.activities
                            groups[groups.count - 1].references = []
                            groups[groups.count - 1].activities = []
                            break
                        } else if previous.isAttachment {
                            group.attachments.insert(previous.firstEvent, at: 0)
                        } else if previous.firstEvent.role == "activity", !previous.activities.isEmpty {
                            group.activities = previous.activities + group.activities
                        } else { break }
                        groups.removeLast()
                    }
                }
                groups.append(group)
            }
        }
        return groups
    }
}

private struct AgentActivityGroupView: View {
    let events: [AIAgentEvent]
    let references: [AIAgentEvent.Metadata.ReferenceReceipt]
    var execution: AgentExecution? = nil
    let showArtifact: (String) -> Void
    let onExpand: () -> Void

    var body: some View {
        Group {
            if let execution {
                ReplyActivity(execution: execution, hasRecords: !events.isEmpty || !references.isEmpty,
                              onExpand: onExpand) {
                    if !references.isEmpty {
                        ActivityDisclosure(title: "已附上 \(references.count) 份参考", icon: "paperclip", onExpand: onExpand) {
                            referenceRows
                        }
                    }
                    if !events.isEmpty {
                        if let updates = execution.commentary {
                            ForEach(updates.indices, id: \.self) { index in
                                Text(verbatim: updates[index].text).font(.subheadline).lineSpacing(3).foregroundStyle(ReadingSpace.ink)
                            }
                        }
                        ActivityDisclosure(title: "已查阅 \(events.count) 次", icon: "book", onExpand: onExpand) {
                            eventRows
                        }
                    } else {
                        ExecutionSteps(steps: execution.steps, commentary: execution.commentary, onExpand: onExpand)
                    }
                }
            } else {
                let title = [references.isEmpty ? nil : "\(references.count) 份参考",
                             events.isEmpty ? nil : "\(events.count) 次查阅"].compactMap { $0 }.joined(separator: " · ")
                ActivityDisclosure(title: title, onExpand: onExpand) {
                    referenceRows
                    eventRows
                }
            }
        }
        .accessibilityIdentifier("agent.activity.\(events.first?.id ?? 0)")
    }

    private var referenceRows: some View {
        ForEach(references) { item in
            Text(verbatim: item.title + " · 版本 " + String(item.revision))
        }
    }

    private var eventRows: some View {
        ForEach(events) { event in
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: event.content).textSelection(.enabled)
                    ForEach(event.metadata.draftReads ?? []) { read in
                        let label = draftReadLabel(read)
                        if read.kind == "rewrite", let taskId = read.taskId {
                            Button { showArtifact(taskId) } label: {
                                Text(verbatim: label)
                                    .foregroundStyle(AppTheme.primary)
                                    .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .accessibilityHint("打开这份改写建议")
                        } else {
                            Text(verbatim: label).font(.caption)
                        }
                    }
                    if let external = event.metadata.externalSources, !external.isEmpty {
                        AgentEvidenceView(sources: external, onExpand: onExpand, external: true)
                    }
                    if let sources = event.metadata.sources, !sources.isEmpty {
                        AgentEvidenceView(sources: sources, onExpand: onExpand)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func draftReadLabel(_ read: AIAgentEvent.DraftRead) -> String {
        var label = "《\(read.title)》· \(read.kind == "rewrite" ? "改写建议" : "草稿正文")"
        if read.kind == "rewrite", let time = read.createdAt {
            label += " · " + Date(timeIntervalSince1970: Double(time) / 1000).formatted(.dateTime.month().day().hour().minute())
        }
        if read.truncated == true { label += " · 已读节选" }
        return label
    }
}

private struct AgentMessageRow: View {
    let group: AgentMessageGroup
    private var event: AIAgentEvent { group.firstEvent }
    let model: AdminAIAgentConversationModel
    @Binding var citationSelection: CitationSelection?
    let showArtifact: (String) -> Void
    let pauseFollowing: () -> Void
    @Binding var material: ConversationMaterial?
    @Binding var referenceSeed: ConversationReferenceSeed?
    let showChapterPlan: (Bool) -> Void
    let showWritingStudio: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            message
            if event.role != "user", let references = event.metadata.writingReferences, !references.isEmpty {
                DisclosureGroup("本轮写作参考 · \(references.count) 份") {
                    ForEach(references) { item in
                        Text(verbatim: item.title + " · 版本 " + String(item.revision)).font(.caption)
                    }
                }
            }
            if let external = event.metadata.externalSources, !external.isEmpty {
                AgentEvidenceView(sources: external, onExpand: pauseFollowing, external: true)
            }
            if let sources = event.metadata.sources, !sources.isEmpty {
                AgentEvidenceView(sources: sources, onExpand: pauseFollowing)
            }
        }
    }

    @ViewBuilder private var message: some View {
        if event.role == "user" {
            ConversationQuestion(text: event.content, quoted: model.transcriptQuote)
        } else if event.role == "assistant" && event.metadata.error != true {
            VStack(alignment: .leading, spacing: 6) {
                VStack(alignment: .leading, spacing: 0) {
                    if event.metadata.execution != nil || !group.activities.isEmpty || !group.references.isEmpty {
                        AgentActivityGroupView(events: group.activities, references: group.references,
                                               execution: event.metadata.execution, showArtifact: showArtifact, onExpand: pauseFollowing)
                            .padding(.bottom, 12)
                    }
                    replyText
                }
                ForEach(group.attachments) { receipt in
                    if let id = receipt.metadata.artifactTaskId {
                        artifactLink(id, receipt: receipt).padding(.top, 6)
                    }
                }
                replyActions
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if event.metadata.error == true {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.circle")
                            .foregroundStyle(AppTheme.danger).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(failureTitle).font(.footnote.weight(.semibold)).foregroundStyle(AppTheme.danger)
                            Text(verbatim: failureReason).font(.footnote).foregroundStyle(ReadingSpace.ink)
                                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        }
                    }
                    .padding(.vertical, 4)
                } else if model.supportsOutline && event.metadata.tool == "propose_outline" {
                    Button("核对多章大纲", systemImage: "list.bullet.rectangle") { showChapterPlan(true) }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                } else if model.supportsChapterPlan && event.metadata.tool == "propose_chapter_plan" {
                    Button("核对当前章节计划", systemImage: "list.bullet.rectangle") { showChapterPlan(false) }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        .accessibilityIdentifier("agent.chapterPlan")
                } else if model.supportsWritingStudio && event.metadata.tool == "propose_writing_card" {
                    Button("查看修改建议", systemImage: "square.and.pencil", action: showWritingStudio)
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                } else if event.metadata.artifactTaskId == nil {
                    Text(verbatim: event.content).textSelection(.enabled)
                        .font(.footnote).foregroundStyle(AppTheme.textSecondary)
                }
                if let id = event.metadata.artifactTaskId {
                    artifactLink(id, receipt: event)
                }
                if let id = event.metadata.actionId {
                    let pending = model.actions.first(where: { $0.id == id })?.canConfirm == true
                    Button(pending ? "查看待确认操作" : "查看采纳记录", systemImage: "checkmark.rectangle") {
                        Task { await model.openAction(id) }
                    }
                    .font(.footnote).frame(minHeight: 44).disabled(model.working)
                }
            }
        }
    }

    private var failureTitle: String {
        if let operation = AgentDisplay.operation(event.metadata.tool) { return "\(operation)未完成" }
        if event.metadata.tool != nil { return "这一步未完成" }
        return event.taskId.isEmpty ? "这次操作未完成" : "这次回复未完成"
    }

    private var failureReason: String {
        guard let operation = AgentDisplay.operation(event.metadata.tool) else { return event.content }
        let prefix = operation + "："
        guard event.content.hasPrefix(prefix), event.content.count > prefix.count else { return event.content }
        return String(event.content.dropFirst(prefix.count))
    }

    private var replyActions: ConversationReplyActions {
        ConversationReplyActions(text: event.content, material: $material,
                                 quoted: model.transcriptQuote,
                                 canReference: model.supportsWritingReferences && model.canChangeChapterPlan) {
            referenceSeed = ConversationReferenceSeed(text: event.content)
        }
    }

    private var citationActions: CitationActions {
        // Only the tool's explicit number belongs to this response. Internal evidence IDs are not ordinals.
        let receipts = (group.activities + [event]).flatMap { $0.metadata.externalSources ?? [] }
        let numbered = Dictionary(grouping: receipts.compactMap { source -> CitationSource? in
            guard let number = source.number, source.chapterId != nil else { return nil }
            return CitationSource(number: number, title: source.title, novelID: source.novelId, chapterID: source.chapterId,
                                  citation: ConversationCitation(excerpt: source.excerpt, offset: source.offset, endOffset: source.endOffset))
        }, by: \.number)
        let sources = numbered.values.compactMap { $0.count == 1 ? $0.first : nil }
        var actions = CitationActions(sources: sources, open: { items in
            guard model.isCurrentAccount, !items.isEmpty else { return }
            pauseFollowing()
            citationSelection = CitationSelection(sources: items)
        })
        if model.localDraft.quote == nil && model.localDraft.pending == nil && !model.sending && !model.replying {
            actions.quote = { source in
                guard model.isCurrentAccount, model.localDraft.quote == nil, model.localDraft.pending == nil,
                      !model.sending, !model.replying else { return }
                model.localDraft.quote = AIAgentQuote(label: source.title, text: source.citation.excerpt)
            }
        }
        return actions
    }

    @ViewBuilder private var replyText: some View {
        let actions = citationActions
        let text = AgentMarkdownView(content: event.content, citations: Set(actions.sources.map(\.number)),
                                     quoteTarget: model.transcriptQuote)
            .environment(\.citationActions, actions)
            .foregroundStyle(ReadingSpace.ink)
        if group.attachments.count == 1, let id = group.attachments.first?.metadata.artifactTaskId,
           let task = model.tasks[id] ?? model.artifacts.first(where: { $0.id == id })?.task,
           task.isTerminal, isSubmissionNotice {
            DisclosureGroup {
                text.padding(.top, 6)
            } label: {
                Text(verbatim: completionSummary(task))
                    .foregroundStyle(ReadingSpace.ink)
                    .frame(minHeight: 44, alignment: .leading)
            }
            .tint(ReadingSpace.profileMuted)
            .accessibilityHint("展开查看提交时的原回复")
        } else {
            text
        }
    }

    private var isSubmissionNotice: Bool {
        let body = event.content.trimmingCharacters(in: .whitespacesAndNewlines)
        return ["已提交", "任务已提交", "正在生成"].contains(where: { body.hasPrefix($0) })
            && ["正在生成", "生成完成后", "尚未生成完成"].contains(where: { body.contains($0) })
    }

    private func completionSummary(_ task: AIAgentTask) -> String {
        let name = task.kind == "chapter_edit" ? "章节改写建议" : AgentDisplay.kind(task.kind)
        switch task.status {
        case "completed": return name + "已生成。"
        case "failed": return name + "生成失败。"
        case "partial": return name + "仅完成了一部分。"
        default: return name + "已停止生成。"
        }
    }

    @ViewBuilder private func artifactLink(_ id: String, receipt: AIAgentEvent) -> some View {
        let artifact = model.artifacts.first(where: { $0.id == id })
        let task = model.tasks[id] ?? artifact?.task
        let kind = task.map { AgentDisplay.kind($0.kind) } ?? "创作产出"
        let draft = artifact?.drafts.count == 1 ? artifact?.drafts.first : nil
        let title = draft?.title ?? artifact?.chapterEdit?.chapterTitle ?? artifact?.analysisReport?.title ?? kind
        let status = artifactStatus(id: id, task: task, draft: draft, artifact: artifact)
        let warning = draft?.quality?.warnings.first(where: { ["output_limit", "upstream_incomplete", "writing_process"].contains($0.code) })?.message
            ?? draft?.minimumLengthWarning ?? artifact?.rewrite?.minimumLengthWarning
        let hasSuggestion = artifact?.rewrite != nil || artifact?.chapterEdit != nil
        let changes = (artifact?.chapterEdit?.differences ?? artifact?.rewrite?.differences)?.filter { $0.kind != "equal" }.count
        let chapter = task?.kind == "continue" || task?.kind == "write_chapter"
        let words = draft?.lengthCheck?.actualWords ?? (chapter ? task?.progress?.generatedCharacters : nil)
        let detail = [title == kind ? nil : kind, status, changes.map { "改动 \($0) 处" },
                      words.map { "\($0) 字" }].compactMap { $0 }.joined(separator: " · ")
        Button { showArtifact(id) } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 10) {
                    Text(verbatim: title).font(.system(.callout, design: .serif).weight(.medium))
                        .foregroundStyle(ReadingSpace.ink).appTextLineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if task?.isRunning == true { ProgressView().controlSize(.small) }
                }
                if !detail.isEmpty {
                    Text(verbatim: detail).font(.footnote)
                        .foregroundStyle(task?.status == "failed" ? AppTheme.danger : ReadingSpace.profileMuted)
                }
                if let task, task.status == "failed", !task.error.isEmpty {
                    Text(verbatim: task.error).font(.footnote).foregroundStyle(AppTheme.danger)
                } else if task?.status == "completed", let draft, !draft.content.isEmpty {
                    Text(verbatim: String(draft.content.prefix(120)))
                        .font(.subheadline).lineSpacing(3).foregroundStyle(ReadingSpace.profileMuted)
                        .lineLimit(2)
                } else if task == nil, receipt.metadata.error != true, receipt.content != title {
                    Text(verbatim: receipt.content).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                }
                if let warning, !warning.isEmpty {
                    Text(verbatim: warning).font(.caption).foregroundStyle(AppTheme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 12)
            .overlay(alignment: .leading) {
                Capsule().fill(AppTheme.primary.opacity(0.35)).frame(width: 2)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.working)
        .accessibilityHint(draft != nil ? "阅读草稿" : (hasSuggestion ? "查看建议" : "打开完整产出与采纳预览"))
    }

    private func artifactStatus(id: String, task: AIAgentTask?, draft: AIAgentArtifact.Draft?, artifact: AIAgentArtifact?) -> String? {
        if let task, task.status != "completed" {
            let rewrite = ["chapter_edit", "rewrite_selection"].contains(task.kind)
            switch task.status {
            case "queued": return rewrite ? "正在准备改写…" : "等待生成"
            case "running" where task.kind == "continue" || task.kind == "write_chapter":
                return task.progress?.preview.isEmpty == false ? "正在撰写 · 查看正文" : "正在构思"
            case "running": return rewrite ? "正在生成改写建议…" : "正在生成…"
            case "failed": return "生成失败"
            case "partial": return "部分完成"
            default: return AgentDisplay.status(task.status)
            }
        }
        if artifact?.rewrite != nil || artifact?.chapterEdit != nil {
            let kind: AIAgentActionKind = artifact?.chapterEdit != nil ? .applyChapterEdit : .applyRewrite
            let actions = model.actions.filter { $0.kind == kind && $0.preview.sourceTaskId == id }
            if actions.contains(where: { $0.status == "completed" }) { return "已采纳" }
            if let action = actions.max(by: { $0.createdAt < $1.createdAt }) {
                if action.canConfirm { return "待确认" }
                if action.status == "executing" { return "正在采纳…" }
                if action.status == "failed" { return "采纳失败" }
                if action.status == "rejected" { return "已放弃采纳" }
            }
            return "待审阅"
        }
        if let draft {
            if let deliveryLabel = draft.deliveryLabel { return deliveryLabel }
            switch draft.status {
            case "draft": return "未发布草稿"
            case "published": return "已发布"
            default: return draft.status
            }
        }
        return task == nil ? nil : "已完成"
    }
}

private struct AgentEvidenceView: View {
    let sources: [AIAgentEvidence]
    let onExpand: () -> Void
    var external = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 14) {
                Text(external ? "仅供借鉴。本书事实和人物知情仍须查本书原文。可预览参考书当前原文，不计入阅读记录。" : "以下是查阅时保存的片段。可预览当前原文，不计入阅读记录。")
                    .font(.caption).foregroundStyle(AppTheme.textSecondary)
                ForEach(sources) { source in
                    AgentEvidenceRow(source: source)
                }
            }
            .padding(.bottom, 4)
        } label: {
            Text((external ? "外书参考" : "查阅依据") + " · \(sources.count) 条")
                .font(.footnote.weight(.medium))
                .frame(minHeight: 44, alignment: .leading)
                .foregroundStyle(AppTheme.primary)
        }
        .onChange(of: isExpanded) { _, expanded in if expanded { onExpand() } }
        .transaction { transaction in
            if reduceMotion {
                transaction.animation = nil
                transaction.disablesAnimations = true
            }
        }
    }
}

private struct AgentEvidenceRow: View {
    let source: AIAgentEvidence

    private var link: URL? {
        guard let base = ServerConfig.shared.baseURL, !source.novelId.isEmpty else { return nil }
        if source.kind == "chapter", let chapter = source.chapterId, !chapter.isEmpty {
            let path = "/read/\(ReaderMediaAPI.pathSegment(source.novelId))/\(ReaderMediaAPI.pathSegment(chapter))"
            return APIRequestURL.resolve(path, relativeTo: base)
        }
        if source.kind == "analysis", let report = source.reportId, !report.isEmpty {
            let query = HomeView.query(["sub": "writing", "view": "analysis", "novel": source.novelId, "report": report])
            return APIRequestURL.resolve("/admin/ai?\(query)", relativeTo: base)
        }
        return nil
    }

    private var sourceLabel: String {
        if source.origin == "published" { return "章节原文" }
        if source.kind == "analysis" { return source.origin == "manual" ? "人工修订报告" : "自动分析报告" }
        return source.origin == "manual" ? "人工修订档案" : "自动分析档案"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let link {
                Link(destination: link) {
                    Text(verbatim: source.title)
                        .foregroundStyle(AppTheme.primary)
                        .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .font(.footnote.weight(.semibold))
            } else {
                Text(verbatim: source.title)
                    .font(.footnote.weight(.semibold)).foregroundStyle(AppTheme.textPrimary)
            }
            Text(verbatim: sourceLabel + (source.truncated ? " · 节选" : ""))
                .font(.caption).foregroundStyle(AppTheme.textSecondary)
            if source.kind == "analysis", let revision = source.reportRevision {
                Text("查阅时修订版本 \(revision)").font(.caption).foregroundStyle(AppTheme.textSecondary)
            }
            if let end = source.throughChapter {
                let range = source.fromChapter.map { "《\($0.title)》至《\(end.title)》" } ?? "截至《\(end.title)》"
                Text("覆盖范围 \(range)，仅供对照原文。")
                    .font(.caption).foregroundStyle(AppTheme.textSecondary)
            }
            Text(verbatim: source.excerpt)
                .font(.footnote).foregroundStyle(AppTheme.textPrimary)
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ConversationSettingsMenu: View {
    @Binding var presetID: String
    let presets: [AIAgentPreset]
    let presetError: String?
    let reload: () async -> Void
    @Binding var scale: AgentScale
    let automatic: Bool
    let locked: Bool
    let settings: () -> Void

    private var modelName: String {
        presets.first(where: { $0.id == presetID })?.name
            ?? (presetID.isEmpty ? "默认文本模型" : "已保存的预设")
    }

    var body: some View {
        Menu {
            Picker("文本模型", selection: $presetID) {
                Text("默认文本模型").tag("")
                if !presetID.isEmpty && !presets.contains(where: { $0.id == presetID }) {
                    Text("已保存的预设（暂不可用）").tag(presetID)
                }
                ForEach(presets) { preset in
                    Text("\(preset.name) · \(preset.model)").tag(preset.id)
                }
            }
            Button("刷新模型列表") { Task { await reload() } }
            if let error = presetError { Text(error) }
        } label: {
            Text(modelName)
        }
        .disabled(locked)
        .accessibilityLabel("切换文本模型")
        .accessibilityValue(modelName)
        Menu("对话尺度 · \(scale.title)") {
            Picker("对话尺度", selection: $scale) {
                Text("关闭").tag(AgentScale.off)
                if automatic { Text("自动").tag(AgentScale.auto) }
                Text("成人向").tag(AgentScale.explicit).disabled(ContentAccessStore.shared.mode != "adult")
            }
        }
        .disabled(locked)
        Button("会话设置", action: settings).disabled(locked)
    }

}

private struct AgentComposerView: View {
    @Bindable var model: AdminAIAgentConversationModel
    let historyPresented: Bool
    @Binding var followsBottom: Bool
    @Binding var toolsPresented: Bool
    let showWritingReferences: () -> Void
    @FocusState private var inputFocus: ConversationInputFocus?
    @State private var showDiscard = false

    @State private var destination: Destination?
    private enum Destination: Identifiable {
        case references, lookup, passage, document, excerpt
        var id: Self { self }
    }

    var body: some View {
        ConversationComposer(
            input: $model.localDraft.input, quote: $model.localDraft.quote, focus: $inputFocus,
            toolsPresented: $toolsPresented, historyPresented: historyPresented,
            inputIdentifier: "agent.composer", messageLength: model.composedInput.utf16.count,
            showsAction: model.replying || model.sending || model.canSend || !model.localDraft.input.isEmpty
        ) {
            if let error = model.operationError { Text(error).font(.caption).foregroundStyle(AppTheme.danger).textSelection(.enabled) }
            if let error = model.messageError { Text(error).font(.caption).foregroundStyle(AppTheme.danger).textSelection(.enabled) }
            if let pending = model.localDraft.pending {
                pendingMessage(pending)
            }
            contextBar
        } action: {
            messageAction
        } tools: {
            tools
        }
        .confirmationDialog("先核对消息是否已发送", isPresented: $showDiscard, titleVisibility: .visible) {
            Button(model.localDraft.pending?.chapterPlanIntent == nil ? "取回文字，结束本次重试" : "结束本次重试") {
                let restore = model.localDraft.pending?.chapterPlanIntent == nil
                model.discardPending()
                if restore { inputFocus = .message }
            }
            Button("取消", role: .cancel) {}
        } message: { Text("服务器可能已接收此消息。结束重试不会停止任务，再次发送会创建新的一轮。") }
    }

    private func select(_ target: Destination) {
        destination = target
    }

    private var tools: some View {
        ConversationTools(destination: $destination) {
            if model.supportsWritingReferences && model.supportsCrossBook {
                Button("添加本书选段") { select(.passage) }
                    .disabled(!model.canChangeChapterPlan)
            }
            if model.supportsWritingReferences {
                Button("写作参考") { select(.references) }
                    .disabled(!model.canChangeChapterPlan)
                    .accessibilityValue(referenceSummary)
                    .accessibilityIdentifier("agent.writingReferences")
            } else {
                Button("添加摘录") { select(.excerpt) }
                    .disabled(model.sending || model.localDraft.pending != nil)
            }
            Button("导入文档") { select(.document) }
                .disabled(model.sending || model.localDraft.pending != nil)
            if model.supportsWritingReferences && model.supportsCrossBook {
                Button("搜索书库") { select(.lookup) }
                    .disabled(!model.canChangeChapterPlan)
                    .accessibilityIdentifier("agent.lookup")
            }
        } page: { target, applied in
            switch target {
            case .references, .lookup, .passage:
                AgentWritingReferencesView(model: model, startsWithLookup: target == .lookup,
                                           startsWithPassage: target == .passage, onApply: applied)
            case .document, .excerpt:
                ConversationMaterialEditor(
                    material: ConversationMaterial(title: target == .document ? "文档" : "参考",
                                                   importsFile: target == .document),
                    input: $model.localDraft.input,
                    canInsert: model.isCurrentAccount && !model.sending && model.localDraft.pending == nil,
                    onInsert: applied)
            }
        }
    }

    @ViewBuilder private var contextBar: some View {
        let hasReferences = model.supportsWritingReferences && (!model.selectedReferences.isEmpty || model.referenceSelection?.target != nil || model.referenceSelection?.browse == true || model.referenceSelection?.scope == "book")
        if hasReferences {
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    Button(action: showWritingReferences) {
                        Label(referenceLabel, systemImage: "books.vertical")
                            .padding(.leading, 12)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityValue(referenceSummary)
                    Button { model.selectReferences([], scope: "turn") } label: {
                        Image(systemName: "xmark")
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("本轮不使用参考")
                }
                .disabled(!model.canChangeChapterPlan)
                .background(AppTheme.primaryLight, in: Capsule())
                .font(.caption)
                .foregroundStyle(AppTheme.primaryDeep)
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
            .scrollIndicators(.hidden)
        }
    }

    private var referenceLabel: String {
        let selection = model.referenceSelection
        let scope = ["turn": "本轮", "session": "对话", "book": "本书长期", "chapter": "本章", "passage": "选段"][selection?.scope ?? "turn"] ?? "本轮"
        return (selection?.browse == true ? "可查书 · " : "") + (selection?.reviewOnly == true ? "只读审阅" : "") + scope + " · \(model.selectedReferences.count) 份"
    }

    private var referenceSummary: String {
        let titles = model.selectedReferences.map(\.title).joined(separator: "、")
        return referenceLabel + " " + titles
    }

    private func didStageMessage() {
        inputFocus = nil
        followsBottom = true
    }

    @ViewBuilder private var messageAction: some View {
        if model.replying, let taskID = model.activeTask?.id {
            Button { Task { await model.stop(taskID) } } label: {
                ConversationActionIcon(stopping: true)
            }
            .accessibilityLabel("停止回复")
            .disabled(model.working)
            .buttonStyle(.plain)
        } else {
            Button {
                Task { await model.send { didStageMessage() } }
            } label: {
                ConversationActionIcon(stopping: false)
            }
            .accessibilityLabel(model.sending ? "正在发送" : "发送消息")
            .accessibilityIdentifier("agent.send")
            .disabled(!model.canSend)
            .keyboardShortcut(.return, modifiers: .command)
            .buttonStyle(.plain)
        }
    }

    private func pendingMessage(_ pending: AIAgentPendingMessage) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(model.sending ? "正在发送…" : (model.pendingReceiptChecked ? "暂未查到送达回执" : "上次消息尚未确认送达"))
                .font(.caption.weight(.medium))
            Text(verbatim: pending.content).font(.caption).lineLimit(2).foregroundStyle(AppTheme.textSecondary)
            if !model.sending {
                ViewThatFits(in: .horizontal) {
                    HStack { pendingActions }
                    VStack(alignment: .leading) { pendingActions }
                }
            }
        }
    }
    @ViewBuilder private var pendingActions: some View {
        Button(model.isRefreshing ? "正在核对…" : "核对发送状态") { Task { await model.refresh() } }
            .font(.caption).frame(minHeight: 44).disabled(model.isRefreshing)
        if model.pendingReceiptChecked {
            Button("重试原消息") { Task { await model.send(retry: true) { didStageMessage() } } }
                .font(.caption).frame(minHeight: 44).disabled(model.working || model.replying || model.isRefreshing)
        }
        Button(model.localDraft.pending?.chapterPlanIntent == nil ? "取回文字" : "结束重试") { showDiscard = true }
            .font(.caption).frame(minHeight: 44)
    }
}

struct AgentTaskStatusView: View {
    let task: AIAgentTask
    var showsDetailedProgress = true
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if task.isRunning {
                let progress = task.progress
                ConversationProgress(step: task.step, reasoningCharacters: progress?.phase == "thinking" ? (progress?.reasoningCharacters ?? 0) : 0)
            } else {
                Text(task.step.isEmpty ? AgentDisplay.status(task.status) : "\(AgentDisplay.status(task.status)) · \(task.step)")
                    .font(.footnote).foregroundStyle(AppTheme.textSecondary)
            }
            if showsDetailedProgress && task.isRunning && task.total > 0 {
                ProgressView(value: Double(max(0, min(task.current, task.total))), total: Double(task.total))
                    .tint(AppTheme.primary)
            }
            if showsDetailedProgress, let progress = task.progress, task.isRunning {
                Text(progress.phase == "thinking" ? "正在构思…" : "已输出 \(progress.generatedCharacters) 字")
                    .font(.caption).foregroundStyle(AppTheme.textSecondary)
            }
            if !task.error.isEmpty { Text(verbatim: task.error).font(.caption).foregroundStyle(AppTheme.danger).textSelection(.enabled) }
        }
    }
}

enum AgentDisplay {
    static func operation(_ tool: String?) -> String? {
        guard let tool else { return nil }
        return [
            "read_overview": "读取小说和章节目录", "find_chapter": "定位原章节", "search_chapters": "检索章节依据",
            "search_library": "全库检索相似片段", "search_story": "检索人物与情节依据", "read_chapter": "阅读章节原文", "list_novel_analyses": "查看小说分析目录",
            "read_novel_analysis": "查阅小说分析", "list_drafts": "查找草稿", "find_draft_version": "定位草稿版本",
            "read_draft": "读取草稿", "list_covers": "查看封面候选", "read_task": "读取任务结果",
            "read_conversation": "查阅早前对话", "read_conversation_sources": "核对作者原话",
            "propose_chapter_plan": "整理章节计划", "generate_draft": "生成章节草稿",
            "rewrite_chapter": "生成原章节改写建议", "refine_chapter_edit": "调整原章节建议",
            "list_chapter_edits": "查看章节修改历史", "rewrite_draft": "生成改写建议",
            "refine_rewrite": "调整上一版改写建议", "generate_cover": "生成封面候选",
            "analyze_novel": "生成小说分析报告", "propose_memory": "提出创作记忆", "prepare_action": "准备采纳预览",
        ][tool]
    }

    static func recoveryPhase(_ value: String) -> String {
        ["context": "准备对话时中断", "retrieval": "查阅资料时中断", "model": "整理回复时中断",
         "generation": "提交创作操作时中断", "save": "保存回复时中断", "summary": "更新对话摘要时中断"][value] ?? "本轮回复中断"
    }

    static func status(_ value: String) -> String {
        ["queued": "等待处理", "running": "正在处理", "completed": "已完成", "failed": "处理失败",
         "cancelled": "已停止", "pending": "待确认", "executing": "正在执行", "rejected": "已放弃"][value] ?? value
    }
    static func kind(_ value: String) -> String {
        ["continue": "续写草稿", "write_chapter": "章节草稿", "write_outline": "章节大纲", "cover": "封面候选",
         "rewrite_selection": "改写建议", "chapter_edit": "原章节改写", "analyze_plot": "情节档案", "analyze_relationships": "关系档案",
         "novel_analysis": "小说分析报告", "agent_chat": "助手回复"][value] ?? "创作任务"
    }
}
