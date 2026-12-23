import SwiftUI
import CatslibraryCore

struct AdminAIAgentConversationView: View {
    let historyPresented: Bool
    let usesWorkspaceSurface: Bool
    @Environment(\.scenePhase) private var scenePhase
    @State private var model: AdminAIAgentConversationModel
    @State private var panel: Panel?
    @State private var chapterLink: ReaderChapterLink?
    @State private var nextSession: AIAgentSession?
    let openDiscussion: ((String) -> Void)?
    let onOpenContinuation: (AIAgentSession) -> Void

    private enum Panel: Identifiable {
        case outputs, artifact(String), settings, memory, chapterPlan, outline, storyGraph, writingReferences, lookup, passage, writingStudio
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
            case .lookup: "lookup"
            case .passage: "passage"
            case .writingStudio: "writing-studio"
            }
        }
    }

    init(session: AIAgentSession, userID: String, token: String,
         historyPresented: Bool = false, usesWorkspaceSurface: Bool = false,
         openDiscussion: ((String) -> Void)? = nil,
         onOpenContinuation: @escaping (AIAgentSession) -> Void) {
        self.historyPresented = historyPresented
        self.usesWorkspaceSurface = usesWorkspaceSurface
        self.openDiscussion = openDiscussion
        self.onOpenContinuation = onOpenContinuation
        _model = State(initialValue: AdminAIAgentConversationModel(session: session, userID: userID, token: token))
    }

    var body: some View {
        VStack(spacing: 0) {
            if model.hasLoaded {
                AgentMessagesView(model: model, parentOverlay: historyPresented || panel != nil
                                  || model.selectedAction != nil || chapterLink != nil,
                                  showArtifact: { panel = .artifact($0) }, showOutputs: { panel = .outputs },
                                  showChapterPlan: { panel = $0 ? .outline : .chapterPlan },
                                  showWritingReferences: { panel = .writingReferences }, showLookup: { panel = $0 ? .passage : .lookup },
                                  showWritingStudio: { panel = .writingStudio })
                    .environment(\.openURL, OpenURLAction { url in
                        guard let site = ServerConfig.shared.baseURL,
                              let link = ReaderChapterLink(url: url, site: site) else { return .systemAction }
                        guard model.isCurrentAccount else { return .discarded }
                        chapterLink = link
                        return .handled
                    })
            } else if let error = model.loadError {
                ContentUnavailableView {
                    Label("暂时无法读取对话", systemImage: "bubble.left.and.exclamationmark.bubble.right")
                        .foregroundStyle(ReadingSpace.ink)
                } description: { Text(error).foregroundStyle(ReadingSpace.profileMuted) } actions: {
                    Button("重试") { Task { await model.refresh() } }.buttonStyle(AgentPanelButtonStyle())
                }
            } else {
                AppLoadingState("正在读取对话…")
                    .frame(maxHeight: .infinity)
            }
        }
        .background(usesWorkspaceSurface ? Color.clear : ReadingSpace.profilePaper)
        .readingSpaceNavigation(title: usesWorkspaceSurface ? model.session.novelTitle : "")
        .toolbar(.visible, for: .navigationBar)
        .navigationDestination(item: $chapterLink) { link in
            SavedChapterDestination(novelID: link.novelID, chapterID: link.chapterID)
        }
        .toolbar {
            ToolbarItem(placement: .principal) {
                AgentModelMenu(model: model).disabled(!model.hasLoaded)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Section {
                        if !model.session.title.isEmpty { Text(model.session.title) }
                        Text(contextSummary)
                    } header: {
                        Text(model.session.novelTitle.isEmpty ? "对话创作" : model.session.novelTitle)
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
                        if model.supportsWritingStudio || model.chapterPlan != nil {
                            Menu("创作资料", systemImage: "folder") {
                                if model.chapterPlan != nil {
                                    Button("核对当前计划", systemImage: "list.bullet.rectangle") { panel = .chapterPlan }
                                }
                                if model.supportsWritingStudio {
                                    Button("场景与修改建议", systemImage: "square.and.pencil") { panel = .writingStudio }
                                }
                            }
                        }
                        Button("会话设置", systemImage: "slider.horizontal.3") { panel = .settings }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "ellipsis").scaleEffect(AppNavigationIconStyle.symbolScale)
                        if model.pendingActionCount > 0 {
                            Text(model.pendingActionCount, format: .number).font(.caption.weight(.semibold))
                        }
                    }
                }
                .accessibilityLabel("更多")
                .accessibilityValue(model.pendingActionCount > 0 ? "\(model.pendingActionCount) 项待确认" : "无待确认操作")
                .accessibilityHint("查看文档与采纳、作品记忆和会话设置")
                .disabled(!model.hasLoaded)
            }
        }
        .sheet(item: $panel, onDismiss: openContinuation) { panel in
            switch panel {
            case .outputs: AgentOutputSheet(model: model, onOpenContinuation: finishContinuation)
            case .artifact(let id): AgentOutputSheet(model: model, artifactID: id, onOpenContinuation: finishContinuation)
            case .settings: AgentSettingsSheet(model: model)
            case .memory: AgentMemoryView(model: model)
            case .chapterPlan: AgentChapterPlanSheet(model: model)
            case .outline: AgentChapterPlanSheet(model: model, openOutline: true)
            case .lookup: AgentWritingReferencesView(model: model, startsWithLookup: true)
            case .passage: AgentWritingReferencesView(model: model, startsWithPassage: true)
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

    private var contextSummary: String {
        let session = model.session
        let origin = session.anchorTitle.isEmpty
            ? (session.afterChapterId.isEmpty ? "从头创作" : "续写起点：原章节不可用")
            : "续写起点：\(session.anchorTitle)"
        return session.contentPreferences.adultContentMode == "explicit" ? origin + " · 成人模式" : origin
    }
}

private struct AgentMessagesView: View {
    let model: AdminAIAgentConversationModel
    let parentOverlay: Bool
    @State private var toolsPresented = false
    @State private var material: ConversationMaterial?
    @State private var referenceSeed: ConversationReferenceSeed?
    private var readingOverlay: Bool { parentOverlay || toolsPresented || material != nil || referenceSeed != nil }
    let showArtifact: (String) -> Void
    let showOutputs: () -> Void
    let showChapterPlan: (Bool) -> Void
    let showWritingReferences: () -> Void
    let showLookup: (Bool) -> Void
    let showWritingStudio: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    @State private var followsBottom = true
    @State private var scrollPhase: ScrollPhase = .idle
    @State private var recoveryOffer: AIAgentRecovery?

    private var usesSolidBar: Bool { reduceTransparency || contrast == .increased }

    private struct TranscriptLayout: Equatable {
        let contentSize: CGSize
        let containerSize: CGSize
        let contentInsets: EdgeInsets
    }

    private var scrollMarker: String {
        "\(model.events.last?.id ?? 0):\(model.activeTask?.id ?? ""):\(model.activeTask?.status ?? ""):\(model.activeTask?.step ?? ""):\(model.liveReply?.progress?.updatedAt ?? 0):\(model.interruptedReply?.taskId ?? ""):\(!model.streamErrors.isEmpty)"
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView { transcript }
            .defaultScrollAnchor(.top, for: .alignment)
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { previous, phase in
                scrollPhase = phase
                if previous == .animating && phase == .idle && followsBottom && !readingOverlay {
                    proxy.scrollTo("agent-bottom")
                }
            }
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height - geometry.visibleRect.maxY < 90
            } action: { _, atBottom in
                guard !readingOverlay else { return }
                switch scrollPhase {
                case .tracking, .interacting, .decelerating: followsBottom = atBottom
                default: break
                }
            }
            .onScrollGeometryChange(for: TranscriptLayout.self) { geometry in
                TranscriptLayout(contentSize: geometry.contentSize, containerSize: geometry.containerSize,
                                 contentInsets: geometry.contentInsets)
            } action: { _, _ in
                guard followsBottom, scrollPhase == .idle, !readingOverlay else { return }
                // Reply replacement and keyboard resizing must settle before following the laid-out end.
                proxy.scrollTo("agent-bottom")
            }
            .onChange(of: scrollMarker, initial: true) { old, new in
                if readingOverlay {
                    if old != new { followsBottom = false }
                } else if followsBottom && scrollPhase == .idle {
                    // A forced bottom anchor displaces short conversations when the preview is replaced.
                    proxy.scrollTo("agent-bottom")
                }
            }
            .scrollEdgeEffectStyle(.soft, for: .bottom)
            .scrollEdgeEffectHidden(usesSolidBar, for: .bottom)
            .safeAreaBar(edge: .bottom, spacing: 0) { composerBar(proxy) }
        }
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
    }

    private var transcript: some View {
        let groups = AgentMessageGroup.grouped(model.events)
        return ConversationTranscript {
            if !model.hasEarlier, let excerpts = model.session.libraryDiscussion, !excerpts.isEmpty {
                DisclosureGroup("关联前的讨论节选 · \(excerpts.count) 轮") {
                    ForEach(excerpts, id: \.cursor) { excerpt in
                        VStack(alignment: .leading, spacing: 10) {
                            ConversationQuestion(text: excerpt.question, material: $material)
                            ConversationReply(text: excerpt.answer, material: $material,
                                              canReference: model.supportsWritingReferences && model.canChangeChapterPlan) {
                                referenceSeed = ConversationReferenceSeed(text: excerpt.answer)
                            }
                        }
                        .padding(.vertical, 8)
                    }
                }
                .foregroundStyle(ReadingSpace.ink)
            }
            if model.hasEarlier {
                Button {
                    followsBottom = false
                    Task { await model.loadEarlier() }
                } label: {
                    HStack { Text("查看更早的消息"); if model.loadingEarlier { ProgressView() } }
                        .frame(maxWidth: .infinity, minHeight: 44)
                }.disabled(model.loadingEarlier)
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
            } else if model.events.isEmpty {
                AgentConversationWelcomeView()
            }
            ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                VStack(alignment: .leading, spacing: 12) {
                    replyHeading(for: group.firstEvent, after: index > 0 ? groups[index - 1].firstEvent : nil)
                    if group.activities.isEmpty {
                        AgentMessageRow(event: group.firstEvent, model: model, showArtifact: showArtifact,
                                        pauseFollowing: { followsBottom = false }, material: $material,
                                        referenceSeed: $referenceSeed, showChapterPlan: showChapterPlan,
                                        showWritingStudio: showWritingStudio)
                    } else {
                        AgentActivityGroupView(events: group.activities, showArtifact: showArtifact) { followsBottom = false }
                    }
                }
            }
            replyStatus
            if let offer = model.interruptedReply { recoveryRow(offer) }
            if let error = model.loadError {
                LoadErrorNotice(message: error, isLoading: model.isRefreshing) { Task { await model.refresh() } }
            }
            if !model.streamErrors.isEmpty {
                Text("实时进度暂时断开，正在重新连接。离开对话不会停止任务。")
                    .font(.caption).foregroundStyle(AppTheme.textSecondary)
            }
            Color.clear.frame(height: 1).id("agent-bottom")
        }
    }

    @ViewBuilder private func replyHeading(for event: AIAgentEvent, after previous: AIAgentEvent?) -> some View {
        if event.role != "user", event.role != "assistant", event.taskId.isEmpty {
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
        if let live = model.liveReply, let progress = live.progress {
            VStack(alignment: .leading, spacing: 10) {
                AgentTaskStatusView(task: live, showsDetailedProgress: false)
                if !progress.preview.isEmpty { AgentMarkdownView(content: progress.preview) }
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
                Button("查看已有产出", systemImage: "doc.on.doc", action: showOutputs)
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

    private func composerBar(_ proxy: ScrollViewProxy) -> some View {
        VStack(spacing: 6) {
            if !followsBottom {
                Button {
                    followsBottom = true
                    withAnimation(reduceMotion ? nil : AppMotion.structural) {
                        proxy.scrollTo("agent-bottom")
                    }
                } label: {
                    Label("回到最新", systemImage: "arrow.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(AppTheme.primary)
                        .padding(.horizontal, 14).frame(minHeight: 44)
                }
                .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass, fallback: ReadingSpace.paper))
                .accessibilityIdentifier("agent.scrollToLatest")
                .transition(reduceMotion ? .identity : .offset(y: 8).combined(with: .opacity))
            }
            AgentComposerView(model: model, toolsPresented: $toolsPresented, material: $material,
                              showWritingReferences: showWritingReferences, showLookup: showLookup)
        }
        .padding(.top, 4)
        .frame(maxWidth: .infinity)
        .background {
            if usesSolidBar { ReadingSpace.profilePaper.ignoresSafeArea(.container, edges: .bottom) }
        }
        .animation(reduceMotion ? nil : AppMotion.panel, value: followsBottom)
    }
}

private struct AgentConversationWelcomeView: View {
    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "sparkles")
                .font(.system(size: 30, weight: .regular))
                .foregroundStyle(AppTheme.primary.opacity(0.65))
                .accessibilityHidden(true)
            VStack(spacing: 10) {
                Text("今天想怎么写？")
                    .font(serifFont(.title2, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("聊聊情节，打磨文字，\n或一起构思故事的封面。")
                    .font(.subheadline)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .lineSpacing(5)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 12)
        .padding(.top, 88)
        .padding(.bottom, 32)
        .frame(maxWidth: .infinity)
        .accessibilityIdentifier("agent.welcome")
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

    private static let readingTools: Set<String> = [
        "read_writing_studio", "read_writing_source", "read_writing_edits", "read_outline", "read_story_thread_plans", "list_chapter_edits",
        "search_library", "find_books", "read_book", "read_overview", "find_chapter", "search_chapters", "read_chapter", "read_story_memory",
        "search_story", "list_novel_analyses", "read_novel_analysis",
        "list_drafts", "find_draft_version", "read_draft", "list_covers", "read_task", "read_conversation", "read_conversation_sources",
    ]

    static func grouped(_ events: [AIAgentEvent]) -> [Self] {
        var groups: [Self] = []
        for event in events {
            // Only successful read-only calls collapse; errors and actionable results remain visible.
            let canGroup = event.role == "activity" && event.metadata.error != true
                && event.metadata.artifactTaskId == nil && event.metadata.actionId == nil && event.metadata.memoryId == nil
                && readingTools.contains(event.metadata.tool ?? "")
            if canGroup, let last = groups.last, !last.activities.isEmpty,
               last.firstEvent.taskId == event.taskId {
                groups[groups.count - 1].activities.append(event)
            } else {
                groups.append(Self(firstEvent: event, activities: canGroup ? [event] : []))
            }
        }
        return groups
    }
}

private struct AgentActivityGroupView: View {
    let events: [AIAgentEvent]
    let showArtifact: (String) -> Void
    let onExpand: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if !isExpanded { onExpand() }
                withAnimation(reduceMotion ? nil : AppMotion.state) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "text.book.closed").accessibilityHidden(true)
                    Text("查阅资料").fontWeight(.medium)
                    Text("\(events.count) 次").monospacedDigit()
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                    Spacer(minLength: 0)
                }
                .font(.footnote).foregroundStyle(AppTheme.textSecondary)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("查阅资料，\(events.count) 次")
            .accessibilityValue(isExpanded ? "已展开" : "已折叠")
            .accessibilityHint(isExpanded ? "收起查阅明细" : "展开查看每次查阅")
            .accessibilityIdentifier("agent.activity.\(events.first?.id ?? 0)")

            if isExpanded {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(events) { event in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: "checkmark").font(.caption2).accessibilityHidden(true)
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
                .font(.footnote).foregroundStyle(AppTheme.textSecondary)
                .padding(.leading, 4).padding(.top, 2).padding(.bottom, 8)
                .transition(.opacity)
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
    let event: AIAgentEvent
    let model: AdminAIAgentConversationModel
    let showArtifact: (String) -> Void
    let pauseFollowing: () -> Void
    @Binding var material: ConversationMaterial?
    @Binding var referenceSeed: ConversationReferenceSeed?
    let showChapterPlan: (Bool) -> Void
    let showWritingStudio: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            message
            if let references = event.metadata.writingReferences, !references.isEmpty {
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
            ConversationQuestion(text: event.content, material: $material)
        } else if event.role == "assistant" && event.metadata.error != true {
            ConversationReply(text: event.content, material: $material,
                              canReference: model.supportsWritingReferences && model.canChangeChapterPlan) {
                referenceSeed = ConversationReferenceSeed(text: event.content)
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
                    artifactLink(id)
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

    @ViewBuilder private func artifactLink(_ id: String) -> some View {
        let artifact = model.artifacts.first(where: { $0.id == id })
        let task = model.tasks[id] ?? artifact?.task
        let kind = task.map { AgentDisplay.kind($0.kind) } ?? "创作产出"
        let draft = artifact?.drafts.count == 1 ? artifact?.drafts.first : nil
        let title = draft?.title ?? artifact?.chapterEdit?.chapterTitle ?? artifact?.analysisReport?.title ?? kind
        let status = artifactStatus(task: task, draft: draft, artifact: artifact)
        let warning = draft?.quality?.warnings.first(where: { ["output_limit", "upstream_incomplete", "writing_process"].contains($0.code) })?.message
            ?? draft?.minimumLengthWarning ?? artifact?.rewrite?.minimumLengthWarning
        let hasSuggestion = artifact?.rewrite != nil || artifact?.chapterEdit != nil
        if let draft, task?.status == "completed", (warning ?? "").isEmpty, event.metadata.error != true {
            Button { showArtifact(id) } label: {
                HStack(spacing: 8) {
                    Image(systemName: "doc.text")
                    Text(verbatim: title).appTextLineLimit(2)
                    Text(status ?? "阅读草稿").font(.caption).foregroundStyle(AppTheme.textSecondary)
                    Image(systemName: "arrow.up.right").font(.caption)
                }
                .font(.subheadline.weight(.medium))
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain).foregroundStyle(AppTheme.primary)
            .disabled(model.working).accessibilityHint("阅读草稿《\(draft.title)》并核对采纳操作")
        } else {
            let detail = [title == kind ? nil : kind, status].compactMap { $0 }.joined(separator: " · ")
            Button { showArtifact(id) } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 12) {
                        Image(systemName: "doc.on.doc").foregroundStyle(AppTheme.primary).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: title).font(.body.weight(.medium)).foregroundStyle(ReadingSpace.ink)
                                .appTextLineLimit(2)
                            if !detail.isEmpty {
                                Text(verbatim: detail).font(.caption)
                                    .foregroundStyle(task?.status == "failed" ? AppTheme.danger : AppTheme.textSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "arrow.up.right").font(.footnote)
                            .foregroundStyle(AppTheme.primary).accessibilityHidden(true)
                    }
                    if event.metadata.error != true, !event.content.isEmpty, event.content != title,
                       task?.status != "completed" || (draft == nil && !hasSuggestion) {
                        Text(verbatim: event.content).font(.footnote).foregroundStyle(AppTheme.textSecondary)
                    }
                    if let warning, !warning.isEmpty {
                        Text(verbatim: warning).font(.caption).foregroundStyle(AppTheme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(ReadingSpace.paper, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(ReadingSpace.line, lineWidth: 0.5) }
                .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(model.working)
            .accessibilityHint(draft != nil ? "阅读草稿" : (hasSuggestion ? "查看建议" : "打开完整产出与采纳预览"))
        }
    }

    private func artifactStatus(task: AIAgentTask?, draft: AIAgentArtifact.Draft?, artifact: AIAgentArtifact?) -> String? {
        if let task, task.status != "completed" { return AgentDisplay.status(task.status) }
        if let draft {
            if let deliveryLabel = draft.deliveryLabel { return deliveryLabel }
            switch draft.status {
            case "draft": return "未发布草稿"
            case "published": return "已发布"
            default: return draft.status
            }
        }
        if artifact?.rewrite != nil || artifact?.chapterEdit != nil { return "建议已生成" }
        return task.map { $0.status == "completed" ? "生成完成" : AgentDisplay.status($0.status) }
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
                Text(external ? "仅供借鉴。本书事实和人物知情仍须查本书原文。打开章节可查看参考书当前原文。" : "以下是查阅时保存的片段。打开章节可查看当前原文。")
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

private struct AgentModelMenu: View {
    @Bindable var model: AdminAIAgentConversationModel

    private var modelName: String {
        model.presets.first(where: { $0.id == model.localDraft.providerPresetId })?.name
            ?? (model.localDraft.providerPresetId.isEmpty ? "默认文本模型" : "已保存的预设")
    }

    var body: some View {
        Menu {
            Picker("文本模型", selection: $model.localDraft.providerPresetId) {
                Text("默认文本模型").tag("")
                if !model.localDraft.providerPresetId.isEmpty && !model.presets.contains(where: { $0.id == model.localDraft.providerPresetId }) {
                    Text("已保存的预设（暂不可用）").tag(model.localDraft.providerPresetId)
                }
                ForEach(model.presets) { preset in
                    Text("\(preset.name) · \(preset.model)").tag(preset.id)
                }
            }
            Button("刷新模型列表") { Task { await model.loadPresets() } }
            if let error = model.presetError { Text(error) }
        } label: {
            HStack(spacing: 4) {
                Text(model.localDraft.providerPresetId.isEmpty ? "助手" : modelName)
                    .font(.headline).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2).foregroundStyle(ReadingSpace.profileMuted)
            }
            .foregroundStyle(ReadingSpace.ink)
            .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(model.replying || model.sending || model.localDraft.pending != nil)
        .accessibilityLabel("切换文本模型")
        .accessibilityValue(modelName)
    }

}

private struct AgentComposerView: View {
    @Bindable var model: AdminAIAgentConversationModel
    @Binding var toolsPresented: Bool
    @Binding var material: ConversationMaterial?
    let showWritingReferences: () -> Void
    let showLookup: (Bool) -> Void
    @FocusState private var messageFocused: Bool
    @State private var showDiscard = false

    @State private var destination: Destination?
    private enum Destination { case references, lookup, passage, document, excerpt }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error = model.operationError { Text(error).font(.caption).foregroundStyle(AppTheme.danger).textSelection(.enabled) }
            if let error = model.messageError { Text(error).font(.caption).foregroundStyle(AppTheme.danger).textSelection(.enabled) }
            if let pending = model.localDraft.pending {
                pendingMessage(pending)
            }
            contextBar
            ConversationInputBar(openTools: {
                messageFocused = false
                toolsPresented = true
            }) {
                AgentMessageField(placeholder: "聊聊你的想法…", text: $model.localDraft.input)
                    .focused($messageFocused)
                    .accessibilityLabel("消息")
                    .accessibilityIdentifier("agent.composer")
            } action: {
                messageAction
            }
            .sheet(isPresented: $toolsPresented, onDismiss: openDestination) { tools }
            if model.localDraft.input.utf16.count > 8_000 {
                Text("消息最多 8000 字，请缩短后发送。").font(.caption).foregroundStyle(AppTheme.danger)
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 12)
        .frame(maxWidth: 760).frame(maxWidth: .infinity)
        .confirmationDialog("先核对消息是否已发送", isPresented: $showDiscard, titleVisibility: .visible) {
            Button(model.localDraft.pending?.chapterPlanIntent == nil ? "取回文字，结束本次重试" : "结束本次重试") {
                model.discardPending()
            }
            Button("取消", role: .cancel) {}
        } message: { Text("服务器可能已接收此消息。结束重试不会停止任务，再次发送会创建新的一轮。") }
    }

    private func select(_ target: Destination) {
        destination = target
        toolsPresented = false
    }

    private func openDestination() {
        defer { destination = nil }
        switch destination {
        case .references: showWritingReferences()
        case .lookup: showLookup(false)
        case .passage: showLookup(true)
        case .document: material = ConversationMaterial(title: "文档", importsFile: true)
        case .excerpt: material = ConversationMaterial(title: "参考")
        case nil: break
        }
    }

    private var tools: some View {
        ConversationTools {
            if model.supportsWritingReferences && model.supportsCrossBook {
                Button("添加本书选段", systemImage: "book") { select(.passage) }
                    .disabled(!model.canChangeChapterPlan)
            }
            if model.supportsWritingReferences {
                Button("添加参考", systemImage: "books.vertical") { select(.references) }
                    .disabled(!model.canChangeChapterPlan)
                    .accessibilityValue(referenceSummary)
                    .accessibilityIdentifier("agent.writingReferences")
            } else {
                Button("添加参考", systemImage: "text.quote") { select(.excerpt) }
                    .disabled(model.sending || model.localDraft.pending != nil)
            }
            Button("添加文档", systemImage: "doc") { select(.document) }
                .disabled(model.sending || model.localDraft.pending != nil)
            if model.supportsWritingReferences && model.supportsCrossBook {
                Button("搜索书库", systemImage: "magnifyingglass") { select(.lookup) }
                    .disabled(!model.canChangeChapterPlan)
                    .accessibilityIdentifier("agent.lookup")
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

    @ViewBuilder private var messageAction: some View {
        if model.replying, let taskID = model.activeTask?.id {
            Button { Task { await model.stop(taskID) } } label: {
                ConversationActionIcon(stopping: true)
            }
            .accessibilityLabel("停止回复")
            .disabled(model.working)
            .buttonStyle(.plain)
        } else {
            Button { Task { await model.send() } } label: {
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
            Button("重试原消息") { Task { await model.send(retry: true) } }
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
            HStack(alignment: .top, spacing: 8) {
                if task.isRunning && (!showsDetailedProgress || task.total <= 0) { ProgressView().controlSize(.small).accessibilityHidden(true) }
                Text(task.step.isEmpty ? AgentDisplay.status(task.status)
                     : (task.isRunning ? task.step : "\(AgentDisplay.status(task.status)) · \(task.step)")).font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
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
