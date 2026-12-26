import SwiftUI
import CatslibraryCore

private enum AgentOutputRoute: Hashable {
    case artifact(String)
    case action
}

struct AgentOutputSheet: View {
    let model: AdminAIAgentConversationModel
    var artifactID: String? = nil
    let onOpenContinuation: (AIAgentSession) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var path: [AgentOutputRoute] = []
    @Environment(\.dynamicTypeSize) private var typeSize

    private var compact: Bool {
        artifactID == nil && path.isEmpty && !typeSize.isAccessibilitySize
            && model.artifacts.isEmpty && model.actions.isEmpty && model.loadError == nil
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let artifactID {
                    AgentArtifactDetail(model: model, artifactID: artifactID, returnToConversation: { dismiss() })
                } else {
                    AgentArtifactsView(model: model)
                }
            }
            .toolbar {
                if path.isEmpty {
                    ToolbarItem(placement: .cancellationAction) {
                        Button { dismiss() } label: {
                            AppNavigationIcon("关闭", systemName: "xmark")
                        }
                        .disabled(model.working)
                    }
                }
            }
            .navigationDestination(for: AgentOutputRoute.self) { route in
                switch route {
                case .artifact(let id):
                    AgentArtifactDetail(model: model, artifactID: id, returnToConversation: { dismiss() })
                        .navigationBarBackButtonHidden(model.working)
                case .action:
                    if let action = model.selectedAction {
                        AgentActionPreview(model: model, initialAction: action, returnToConversation: { dismiss() },
                                           onOpenContinuation: onOpenContinuation)
                            .navigationBarBackButtonHidden(model.working)
                    }
                }
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(compact ? [.medium, .large] : [.large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(model.working || model.selectedAction != nil)
        .onChange(of: model.selectedAction?.id) { _, id in
            if id != nil, path.last != .action { path.append(.action) }
        }
        .onChange(of: path) { oldPath, newPath in
            if oldPath.last == .action, newPath.last != .action { model.selectedAction = nil }
        }
    }
}

private struct AgentArtifactsView: View {
    let model: AdminAIAgentConversationModel
    private var pendingActions: [AIAgentAction] { model.actions.filter(\.canConfirm) }
    private var history: [AIAgentAction] { model.actions.filter { !$0.canConfirm } }

    var body: some View {
        AgentSelectionList("产出与采纳", detail: model.session.novelTitle) {
            if let error = model.operationError { AgentPanelNotice(error, isError: true) }
            if let error = model.loadError {
                LoadErrorNotice(message: error, isLoading: model.isRefreshing) { Task { await model.refresh() } }
            }
            if !pendingActions.isEmpty {
                Section("等待你的确认 · \(pendingActions.count)") {
                    ForEach(Array(pendingActions.enumerated()), id: \.element.id) { index, action in
                        actionRow(action).readingSpaceEntrance(index)
                    }
                }
            }
            if !model.artifacts.isEmpty {
                Section("生成产出 · \(model.artifacts.count)") {
                    ForEach(Array(model.artifacts.enumerated()), id: \.element.id) { index, artifact in
                        NavigationLink(value: AgentOutputRoute.artifact(artifact.id)) { outputRow(artifact) }
                            .buttonStyle(.plain).disabled(model.working).readingSpaceEntrance(index)
                    }
                }
            }
            if !history.isEmpty {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(history) { action in actionRow(action) }
                    }
                    .padding(.top, 12)
                } label: {
                    Text("采纳记录 · \(history.count)")
                        .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                }
            }
            if model.artifacts.isEmpty, model.actions.isEmpty, model.loadError == nil {
                if model.isRefreshing {
                    AppLoadingState("正在读取产出…", skeleton: .rows)
                } else {
                    AgentOutputRow(title: "还没有产出", subtitle: "在对话中生成草稿、改写建议或封面后，可以在这里查看和采纳。",
                                   symbol: "doc.on.doc")
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { Task { await model.refresh() } } label: {
                    if model.isRefreshing { ProgressView() } else { Image(systemName: "arrow.clockwise").scaleEffect(AppNavigationIcon.symbolScale) }
                }
                .accessibilityLabel("刷新列表").disabled(model.isRefreshing)
            }
        }
        .refreshable { await model.refresh() }
    }

    private func actionRow(_ action: AIAgentAction) -> some View {
        Button { Task { await model.openAction(action.id) } } label: {
            AgentOutputRow(title: action.title, subtitle: AgentDisplay.status(action.status),
                           symbol: action.canConfirm ? "checkmark.circle" : "clock.arrow.circlepath", highlighted: action.canConfirm)
        }
        .buttonStyle(.plain).disabled(model.working)
    }

    private func outputRow(_ artifact: AIAgentArtifact) -> some View {
        let task = model.tasks[artifact.id] ?? artifact.task
        let kind = AgentDisplay.kind(task.kind)
        let draft = artifact.drafts.count == 1 ? artifact.drafts.first : nil
        let title = draft?.title ?? artifact.analysisReport?.title ?? kind
        let status = task.status == "completed" ? artifact.drafts.compactMap(\.deliveryLabel).first
            ?? draft.map { $0.status == "draft" ? "未发布" : "已发布" } : nil
        let liveWords = task.progress?.generatedCharacters ?? 0
        let chapter = task.total <= 1 && ["continue", "write_chapter"].contains(task.kind)
        let state = chapter && liveWords > 0 && task.status != "completed"
            ? (task.isRunning ? "实时预览" : "未完成") + " · \(liveWords) 字符"
            : status ?? AgentDisplay.status(task.status)
        return AgentOutputRow(title: title, subtitle: title == kind ? state : "\(kind) · \(state)", symbol: outputSymbol(task.kind))
    }

    private func outputSymbol(_ kind: String) -> String {
        switch kind {
        case "cover": return "photo"
        case "rewrite_selection", "chapter_edit": return "pencil.line"
        case "novel_analysis", "analyze_plot", "analyze_relationships": return "text.magnifyingglass"
        default: return "doc.text"
        }
    }
}

private struct AgentOutputRow: View {
    let title: String
    let subtitle: String
    let symbol: String
    var highlighted = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: AppLayout.rowIconSpacing) {
            AppRowIcon(symbol)
                .foregroundStyle(highlighted ? AppTheme.primary : ReadingSpace.profileMuted)
            VStack(alignment: .leading, spacing: 7) {
                Text(verbatim: title).font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                Text(verbatim: subtitle).font(.footnote).foregroundStyle(highlighted ? AppTheme.primary : ReadingSpace.profileMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.headline)
        .padding(.vertical, 10)
        .frame(minHeight: AppLayout.minimumTouchTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct AgentArtifactDetail: View {
    let model: AdminAIAgentConversationModel
    let artifactID: String
    let returnToConversation: () -> Void
    @State private var attemptedLoad = false
    @State private var readingLive = false

    private var artifact: AIAgentArtifact? { model.artifacts.first { $0.id == artifactID } }
    private var isLoading: Bool { model.loadingArtifacts.contains(artifactID) }

    var body: some View {
        Group {
            if let artifact {
                let task = model.tasks[artifactID] ?? artifact.task
                if readingLive || (task.total <= 1 && ["write_chapter", "continue"].contains(task.kind) && task.status != "completed" && artifact.drafts.isEmpty) {
                    AgentLiveManuscript(model: model, artifact: artifact, returnToConversation: returnToConversation)
                        .onAppear { readingLive = true }
                } else {
                    details(artifact)
                }
            } else if !attemptedLoad || isLoading {
                AppLoadingState("读取产出…", skeleton: .text).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView {
                    Label("暂时无法读取这项产出", systemImage: "doc.text.magnifyingglass")
                        .foregroundStyle(ReadingSpace.ink)
                } description: {
                    if let error = model.artifactErrors[artifactID] { Text(error).foregroundStyle(ReadingSpace.profileMuted) }
                } actions: {
                    Button("重试") { Task { await load() } }.buttonStyle(AgentPanelButtonStyle())
                }
            }
        }
        .agentPanelSurface()
        .task { if !attemptedLoad { await load() } }
    }

    private func details(_ artifact: AIAgentArtifact) -> some View {
        AgentPanelPage {
            if let error = model.operationError ?? model.artifactErrors[artifactID] {
                AgentPanelNotice(error, isError: true)
            }
            AgentArtifactContent(model: model, artifact: artifact, returnToConversation: returnToConversation)
        }
        .refreshable { await load() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if isLoading {
                    ProgressView().accessibilityLabel("正在刷新产出")
                } else {
                    Button { Task { await load() } } label: {
                        AppNavigationIcon("刷新产出", systemName: "arrow.clockwise")
                    }
                    .disabled(model.working)
                }
            }
        }
    }

    private func load() async {
        await model.refreshArtifact(artifactID)
        if !Task.isCancelled { attemptedLoad = true }
    }
}

struct AgentArtifactContent: View {
    @State private var showsFullPreview = false
    let model: AdminAIAgentConversationModel
    let artifact: AIAgentArtifact
    let returnToConversation: () -> Void
    private var task: AIAgentTask { model.tasks[artifact.id] ?? artifact.task }
    private var analysisURL: URL? {
        guard let report = artifact.analysisReport, report.url.hasPrefix("/admin/ai?"),
              let base = ServerConfig.shared.baseURL else { return nil }
        return URL(string: report.url, relativeTo: base)?.absoluteURL
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            Text(AgentDisplay.kind(task.kind)).font(.caption.weight(.medium))
                .foregroundStyle(ReadingSpace.profileMuted)
            if task.status != "completed" || !task.error.isEmpty { AgentTaskStatusView(task: task) }
            if task.isRunning {
                Button("停止此任务", systemImage: "stop.circle") { Task { await model.stop(task.id) } }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(model.working)
            }
            if let progress = task.progress, !progress.preview.isEmpty, task.status != "completed" {
                if task.isRunning {
                    AgentPanelSection("生成中的预览") {
                        let preview = progress.preview
                        let shortened = !showsFullPreview && preview.count > 240
                        Text(verbatim: shortened ? String(preview.prefix(240)) + "…" : preview)
                            .font(serifFont(.body)).lineSpacing(7)
                            .foregroundStyle(ReadingSpace.ink).textSelection(.enabled)
                        if preview.count > 240 {
                            Button(showsFullPreview ? "收起预览" : "展开完整预览") { showsFullPreview.toggle() }
                                .buttonStyle(ReaderPanelInlineButtonStyle())
                        }
                    }
                } else {
                    DisclosureGroup("未完成的预览") {
                        Text(verbatim: progress.preview).font(.callout).textSelection(.enabled).lineSpacing(5).padding(.top, 12)
                    }
                }
            }
            if let warnings = artifact.referenceWarnings, !warnings.isEmpty {
                AgentPanelSection("参考待核对") {
                    ForEach(Array(warnings.enumerated()), id: \.offset) { _, hint in
                        AgentPanelNotice(hint)
                    }
                }
            }
            if let change = artifact.focusedChange {
                AgentPanelSection("本轮改动") {
                    AgentPlainPreview(title: "这轮调整前", text: change.before)
                    AgentPlainPreview(title: "这轮调整后", text: change.after)
                }
            }
            ForEach(artifact.drafts) { draft in
                AgentDraftResultView(model: model, draft: draft, publishable: ["continue", "write_chapter"].contains(task.kind),
                                     returnToConversation: returnToConversation)
                if let receipt = draft.inputReceipt {
                    DisclosureGroup("查看生成时的创作依据") {
                        VStack(alignment: .leading, spacing: 12) {
                            AgentPanelNotice("\(receipt.model) · 提示词指纹 \(receipt.promptFingerprint.prefix(12))")
                            ForEach(receipt.chapters) { source in
                                Text("\(source.title) · 正文修订 \(source.revision)")
                            }
                            ForEach(receipt.cards) { source in
                                Text("\(source.title) · 资料第 \(source.revision) 版")
                            }
                            ForEach(Array(receipt.materials.enumerated()), id: \.offset) { _, material in
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(material.label).font(.subheadline.weight(.semibold))
                                    Text(material.revision.map { "版本 " + String($0.prefix(16)) }
                                         ?? "内容指纹 " + String(material.fingerprint.prefix(12)))
                                        .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                                    Text(verbatim: material.preview).font(.callout).textSelection(.enabled)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 12)
                    }
                }
            }
            if let report = artifact.analysisReport {
                AgentPanelHeading(report.title)
                if let analysisURL {
                    Link(destination: analysisURL) {
                        Label("阅读分析报告", systemImage: "arrow.up.right")
                    }
                    .buttonStyle(AgentPanelButtonStyle())
                } else {
                    AgentPanelNotice("暂时无法打开报告")
                }
            }
            if let rewrite = artifact.rewrite { rewriteResult(rewrite) }
            if let edit = artifact.chapterEdit {
                VStack(alignment: .leading, spacing: 20) {
                    AgentPanelHeading(edit.chapterTitle, detail: "章节修改建议")
                    NavigationLink {
                        AgentTextComparison(title: "章节修改对照", beforeTitle: "原章节", afterTitle: "建议正文", before: edit.before, after: edit.after)
                    } label: {
                        Label("对照原章节", systemImage: "rectangle.split.2x1")
                    }
                    .buttonStyle(AgentPanelButtonStyle())
                    if let revision = edit.selectionRevision, let differences = edit.differences {
                        AgentRewriteSelectionView(model: model, artifactID: artifact.id, kind: .applyChapterEdit,
                            revision: revision, differences: differences, before: edit.before, after: edit.after, returnToConversation: returnToConversation)
                    } else {
                        AgentPlainPreview(title: "建议正文", text: edit.after)
                        Button("预览写回原章节") { Task { await model.prepare(.applyChapterEdit, targetID: artifact.id) } }
                            .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(model.working)
                    }
                }
            }
            ForEach(Array(artifact.covers.enumerated()), id: \.element.id) { index, cover in
                VStack(alignment: .leading, spacing: 20) {
                    AgentPanelHeading(artifact.covers.count > 1 ? "封面候选 \(index + 1)" : "封面候选")
                    AgentCoverPreview(sessionID: model.sessionID, candidateID: cover.id)
                        .frame(maxWidth: .infinity)
                    DisclosureGroup {
                        Text(verbatim: cover.prompt).font(.callout).lineSpacing(5).textSelection(.enabled).padding(.top, 12)
                    } label: {
                        Text("画面描述").font(.subheadline).frame(minHeight: 44)
                    }
                    Button("预览设为封面") { Task { await model.prepare(.adoptCover, targetID: cover.id) } }
                        .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(model.working)
                }
            }
            if task.status == "completed", artifact.drafts.isEmpty, artifact.covers.isEmpty, artifact.rewrite == nil, artifact.chapterEdit == nil, artifact.analysisReport == nil {
                AgentPanelNotice(task.kind == "cover" ? "候选可能已采纳或移除，可在产出与采纳中查看记录。" : "任务已完成，详细结果可在 AI 任务中查看。")
                NavigationLink("查看 AI 任务") { AdminAITasksView() }
                    .buttonStyle(AgentPanelButtonStyle())
            }
        }
    }

    private func rewriteResult(_ rewrite: AIAgentArtifact.Rewrite) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            AgentPanelHeading("改写建议", detail: "阅读新版文字，或展开原文逐段对照。")
            NavigationLink {
                AgentTextComparison(title: "原文与改写", beforeTitle: "原文", afterTitle: "改写后", before: rewrite.before, after: rewrite.after)
            } label: {
                Label("对照原文", systemImage: "rectangle.split.2x1")
            }
            .buttonStyle(AgentPanelButtonStyle())
            if let warning = rewrite.minimumLengthWarning { AgentPanelNotice(warning) }
            if let revision = rewrite.selectionRevision, let differences = rewrite.differences {
                AgentRewriteSelectionView(model: model, artifactID: artifact.id, kind: .applyRewrite,
                    revision: revision, differences: differences, before: rewrite.before, after: rewrite.after, returnToConversation: returnToConversation)
            } else {
                AgentPlainPreview(title: "改写后", text: rewrite.after)
                Button { Task { await model.prepare(.applyRewrite, targetID: artifact.id) } } label: { Text("预览采纳") }
                    .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(model.working)
            }
        }
    }
}

struct AgentTextComparison: View {
    let title: String
    let beforeTitle: String
    let afterTitle: String
    let before: String
    let after: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        GeometryReader { geometry in
            AgentPanelPage {
                AgentPanelHeading(title)
                let layout = geometry.size.width >= 820 && dynamicTypeSize < .xxxLarge
                    ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                    : AnyLayout(VStackLayout(alignment: .leading, spacing: 28))
                layout {
                    AgentPlainPreview(title: beforeTitle, text: before)
                    AgentPlainPreview(title: afterTitle, text: after)
                }
            }
        }
        .agentPanelSurface()
    }
}

private struct AgentDraftResultView: View {
    let model: AdminAIAgentConversationModel
    let draft: AIAgentArtifact.Draft
    let publishable: Bool
    let returnToConversation: () -> Void
    @State private var title: String
    @State private var showsPublishFields = false
    @FocusState private var titleFocused: Bool

    init(model: AdminAIAgentConversationModel, draft: AIAgentArtifact.Draft, publishable: Bool, returnToConversation: @escaping () -> Void) {
        self.model = model
        self.draft = draft
        self.publishable = publishable
        self.returnToConversation = returnToConversation
        _title = State(initialValue: draft.title == "未命名章节" ? "" : draft.title)
    }

    private var excerpt: String {
        let opening = draft.content.drop(while: \.isWhitespace).prefix(481)
        if opening.count > 480 { return String(opening.prefix(480)) + "…" }
        return String(opening)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            AgentPanelHeading(draft.title, detail: draft.deliveryLabel ?? (draft.status == "draft" ? "未发布草稿" : "已发布章节"))
            let opening = excerpt
            ForEach(draft.quality?.warnings ?? [], id: \.code) { warning in
                AgentPanelNotice(warning.message)
            }
            if draft.quality == nil, let warning = draft.minimumLengthWarning {
                AgentPanelNotice(warning)
            } else if let length = draft.lengthCheck, draft.quality?.warnings.contains(where: {
                ["minimum_length", "short_chapter", "long_chapter"].contains($0.code)
            }) != true {
                let target = length.minimumWords.map { "要求至少 \($0) 字" } ?? length.targetWords.map { "目标约 \($0) 字" } ?? ""
                Text(target.isEmpty ? "正文 \(length.actualWords) 字" : "正文 \(length.actualWords) 字 · \(target)")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            if !opening.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Text("正文节选").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    ReadingSpacePassage(text: opening)
                }
            }
            NavigationLink { draftReader } label: {
                Label("阅读全文", systemImage: "doc.plaintext")
            }
            .buttonStyle(AgentPanelButtonStyle())
            if publishable && draft.status == "draft" {
                Divider().overlay(ReadingSpace.profileLine)
                DisclosureGroup {
                    AgentDraftReviewContent(model: model, draft: draft, returnToConversation: returnToConversation)
                        .id(draft.revision)
                } label: {
                    Label("核对草稿", systemImage: "text.magnifyingglass")
                        .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                        .foregroundStyle(AppTheme.primary)
                }
                publishFields
            }
        }
    }

    private var draftReader: some View {
        AgentManuscriptReader(model: model, draft: draft, isChapter: publishable,
                              returnToConversation: returnToConversation)
    }

    private var publishFields: some View {
        DisclosureGroup(isExpanded: $showsPublishFields) {
            VStack(alignment: .leading, spacing: 16) {
                AgentInputField("发布章节标题", isFocused: titleFocused) {
                    TextField("输入章节标题", text: $title, axis: .vertical).lineLimit(1...3).focused($titleFocused)
                        .accessibilityLabel("发布章节标题").disabled(model.working)
                }
                if title.utf16.count > 200 {
                    AgentPanelNotice("章节标题过长，请缩短后再预览。", isError: true)
                }
                Button {
                    titleFocused = false
                    Task { await model.prepare(.publishDraft, targetID: draft.id, title: title) }
                } label: {
                    Text("预览发布章节")
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(model.working || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || title.utf16.count > 200)
            }
            .padding(.top, 16)
        } label: {
            Label("准备发布", systemImage: "square.and.arrow.up")
                .font(.subheadline.weight(.medium)).frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        }
    }
}

private struct AgentDraftReviewContent: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let model: AdminAIAgentConversationModel
    let draft: AIAgentArtifact.Draft
    let returnToConversation: () -> Void
    @State private var literary = false
    @State private var report: AgentDraftReview?
    @State private var checking = false
    @State private var error: String?
    @State private var requestVersion = 0
    @State private var rewritingIndex: Int?
    @State private var rewriteTaskID: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    reviewType.themedMenuPicker().frame(minHeight: AppLayout.minimumTouchTarget)
                } else {
                    reviewType.pickerStyle(.segmented)
                }
            }
            .disabled(checking || rewritingIndex != nil)
            AgentPanelNotice(literary ? "单独审阅人物口吻、情绪、重复描写、景物和节奏。调用文本模型，润色预览由你决定是否采纳。" : "核对任务保存的作者要求和作品资料。检查会调用文本模型，完整结果可复用。")
            Button { Task { await load(run: true) } } label: {
                HStack(spacing: 8) { Text(checking ? "正在检查…" : literary ? "开始文学审阅" : "检查草稿"); if checking { ProgressView() } }
            }
            .buttonStyle(AgentPanelButtonStyle()).disabled(checking || model.working || rewritingIndex != nil)
            if let error { AgentPanelNotice(error, isError: true) }
            if let rewriteTaskID {
                NavigationLink("查看局部改写建议") {
                    AnyView(AgentArtifactDetail(model: model, artifactID: rewriteTaskID, returnToConversation: returnToConversation))
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
            }
            if let report {
                let stale = report.stale == true || report.draftRevision != draft.revision
                if stale { AgentPanelNotice("草稿或来源已变化，请重新检查。") }
                if report.completeness == "partial" { AgentPanelNotice("检查结果不完整，下方仅显示通过校验的条目。") }
                if report.findings.isEmpty && report.completeness != "partial" {
                    Label(literary ? "本次没有可定位的润色建议。" : "本次材料范围内未发现有依据的问题。", systemImage: "checkmark.circle")
                        .font(.subheadline).foregroundStyle(ReadingSpace.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(report.findings.indices, id: \.self) { index in
                    let finding = report.findings[index]
                    VStack(alignment: .leading, spacing: 16) {
                        Text(finding.label).font(serifFont(.title3, .medium)).accessibilityAddTraits(.isHeader)
                        Text(verbatim: finding.description).lineSpacing(5).textSelection(.enabled)
                        if !finding.draftQuote.isEmpty {
                            AgentPlainPreview(title: "草稿原文", text: finding.draftQuote)
                        }
                        if let direction = finding.direction {
                            AgentPlainPreview(title: "润色方向", text: direction)
                        }
                        let quotes = finding.draftContinuity?.relatedQuotes ?? []
                        if !quotes.isEmpty || !finding.evidence.isEmpty {
                            DisclosureGroup {
                                VStack(alignment: .leading, spacing: 16) {
                                    ForEach(quotes.indices, id: \.self) { quoteIndex in
                                        AgentPlainPreview(title: "关联原句", text: quotes[quoteIndex])
                                    }
                                    ForEach(finding.evidence.indices, id: \.self) { evidenceIndex in
                                        let evidence = finding.evidence[evidenceIndex]
                                        let title = report.sources.first(where: { $0.id == evidence.sourceId })?.title ?? "引用依据"
                                        AgentPlainPreview(title: title, text: evidence.quote)
                                    }
                                }
                                .padding(.top, 12)
                            } label: {
                                Text("原句与依据 · \(quotes.count + finding.evidence.count)")
                                    .font(.subheadline).frame(minHeight: AppLayout.minimumTouchTarget)
                            }
                        }
                        if !stale && !finding.draftQuote.isEmpty {
                            findingActions(finding, index: index, hash: report.inputHash)
                        }
                    }
                    .padding(.vertical, 12)
                    .readingSpaceEntrance(index)
                    if index < report.findings.count - 1 { Divider().overlay(ReadingSpace.profileLine) }
                }
            }
        }
        .padding(.top, 16)
        .task(id: literary) {
            report = nil
            rewriteTaskID = nil
            await load(run: false)
        }
    }

    private var reviewType: some View {
        Picker("审阅类型", selection: $literary) {
            Text("事实核对").tag(false)
            Text("文学审阅").tag(true)
        }
    }

    @ViewBuilder
    private func findingActions(_ finding: AgentDraftReview.Finding, index: Int, hash: String?) -> some View {
        if let hash {
            if let chapter = finding.draftContinuity {
                ForEach(chapter.choices.indices, id: \.self) { choiceIndex in
                    Button(rewritingIndex == index ? "正在提交…" : "生成修正 · \(chapter.choices[choiceIndex].direction)") {
                        Task { await rewrite(index: index, hash: hash, choiceIndex: choiceIndex) }
                    }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(model.working || checking || rewritingIndex != nil)
                }
            } else if finding.continuity != "check" {
                Button(rewritingIndex == index ? "正在提交…" : literary ? "生成选段润色预览" : finding.continuity == "conflict" ? "为这一处生成修正" : "为这一段生成改写") {
                    Task { await rewrite(index: index, hash: hash) }
                }
                .buttonStyle(AgentPanelButtonStyle()).disabled(model.working || checking || rewritingIndex != nil)
            }
        }
        let shouldVerify = finding.continuity == "check" || finding.draftContinuity != nil
        Button(shouldVerify ? "带到对话中核对" : "带到对话中修改") {
            var lines = ["请读取草稿 \(draft.id)。质量检查指出：\(finding.description)", "对应原文：“\(finding.draftQuote)”"]
            if let direction = finding.direction { lines.append("润色方向：" + direction) }
            if let chapter = finding.draftContinuity {
                lines += chapter.relatedQuotes.map { "关联原句：“\($0)”" }
                lines.append("请结合已确认计划核对这些位置，并列出需要一起调整的片段及可选方向，等我确认。")
            } else {
                lines.append(shouldVerify ? "先核对原文与作者要求，说明依据和不确定的地方，暂时只查证。" : "请核对原文与作者要求。若问题确实存在，请只针对这一点提出改写建议。")
            }
            let prompt = lines.joined(separator: "\n")
            let input = model.localDraft.input
            model.localDraft.input = input.isEmpty ? prompt : input + "\n\n" + prompt
            returnToConversation()
        }
        .buttonStyle(AgentPanelButtonStyle()).disabled(model.working)
    }

    private func rewrite(index: Int, hash: String, choiceIndex: Int? = nil) async {
        guard model.isCurrentAccount, rewritingIndex == nil else { return }
        rewritingIndex = index
        error = nil
        defer { rewritingIndex = nil }
        do {
            let taskID = try await model.api.rewriteReviewFinding(draft, sessionID: model.sessionID, inputHash: hash, index: index, choiceIndex: choiceIndex)
            guard model.isCurrentAccount, !Task.isCancelled else { return }
            rewriteTaskID = taskID
            await model.refresh()
        } catch {
            if model.isCurrentAccount, !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func load(run: Bool) async {
        guard model.isCurrentAccount, !checking else { return }
        requestVersion += 1
        let version = requestVersion
        if run { checking = true }
        defer { if run { checking = false } }
        error = nil
        do {
            let result = try await model.api.draftReview(draft, run: run, literary: literary)
            guard model.isCurrentAccount, !Task.isCancelled, version == requestVersion else { return }
            report = result
        } catch {
            guard model.isCurrentAccount, !Task.isCancelled, version == requestVersion else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }
}

struct AgentPlainPreview: View {
    let title: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.caption.weight(.medium)).foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: text).font(serifFont(.body)).foregroundStyle(ReadingSpace.ink)
                .textSelection(.enabled).lineSpacing(7).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, 16)
        .overlay(alignment: .leading) {
            Rectangle().fill(ReadingSpace.profileLine).frame(width: 2).allowsHitTesting(false)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AgentCoverPreview: View {
    let sessionID: String
    let candidateID: String

    var body: some View {
        CachedAsyncImage(isCover: true, url: AdminAgentAPI.coverURL(sessionID: sessionID, candidateID: candidateID),
                         targetSize: CGSize(width: 300, height: 420)) { image in
            image.resizable().scaledToFit()
        } placeholder: {
            VStack(spacing: 12) {
                Image(systemName: "photo").font(.largeTitle)
                Text("封面预览").font(.caption)
            }
            .foregroundStyle(ReadingSpace.profileMuted)
            .frame(maxWidth: .infinity, minHeight: 220)
            .background(ReadingSpace.profileFill)
        }
        .frame(maxWidth: 300, maxHeight: 420)
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .overlay {
            RoundedRectangle(cornerRadius: 18).strokeBorder(ReadingSpace.profileLine, lineWidth: 1).allowsHitTesting(false)
        }
        .accessibilityLabel("候选封面")
    }
}

struct AgentActionSheet: View {
    let model: AdminAIAgentConversationModel
    let initialAction: AIAgentAction
    let onOpenContinuation: (AIAgentSession) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            AgentActionPreview(model: model, initialAction: initialAction, returnToConversation: { dismiss() },
                               onOpenContinuation: onOpenContinuation)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.disabled(model.working) }
                }
        }
        .interactiveDismissDisabled(model.working)
    }
}

private struct AgentActionPreview: View {
    let model: AdminAIAgentConversationModel
    let initialAction: AIAgentAction
    let returnToConversation: () -> Void
    let onOpenContinuation: (AIAgentSession) -> Void
    private var action: AIAgentAction { model.selectedAction ?? initialAction }

    private var draftTitle: String? {
        guard let id = action.preview.draftId, action.kind != .publishDraft else { return nil }
        return model.artifacts.lazy.flatMap(\.drafts).first(where: { $0.id == id })?.title
    }

    private var confirmLabel: String {
        if action.status == "executing" { return "核对后继续执行" }
        switch action.kind {
        case .publishDraft: return "按此位置发布"
        case .applyRewrite: return "替换草稿中的选段"
        case .adoptCover: return "设为当前封面"
        case .restoreDraft: return "恢复上一版草稿"
        case .applyChapterEdit: return "确认写回原章节"
        case .restoreChapter: return "确认恢复原章节"
        }
    }

    var body: some View {
        AgentPanelPage(action.title) {
            Text(action.preview.description).font(.subheadline).foregroundStyle(.secondary)
            AppAdaptiveRow(spacing: 20) {
                AgentPanelFact(title: "作品", value: model.session.novelTitle)
                if let draftTitle { AgentPanelFact(title: "草稿", value: draftTitle) }
            }
            Label(AgentDisplay.status(action.status), systemImage: action.status == "completed" ? "checkmark.circle" : "doc.text")
                .font(.subheadline).foregroundStyle(action.status == "completed" ? AppTheme.success : ReadingSpace.profileMuted)
            if action.continuationAvailable == true {
                NavigationLink {
                    AgentContinuationView(model: model, action: action, onOpenSession: onOpenContinuation)
                } label: {
                    Label("继续下一章", systemImage: "arrow.right")
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(model.working)
            }
            if action.status == "pending", action.chapterImpactAvailable == true {
                AgentChapterImpactView(model: model, action: action, returnToConversation: returnToConversation)
                    .id(action.id)
            }
            if let before = action.preview.before { AgentPlainPreview(title: "修改前", text: before) }
            if let after = action.preview.after { AgentPlainPreview(title: action.kind == .publishDraft ? "发布内容" : "修改后", text: after) }
            if let id = action.preview.candidateId {
                AgentCoverPreview(sessionID: model.sessionID, candidateID: id).frame(maxWidth: .infinity)
            }
            if !action.error.isEmpty { AgentPanelNotice(action.error, isError: true) }
            if let error = model.operationError { AgentPanelNotice(error, isError: true) }
            Divider().overlay(ReadingSpace.profileLine)
            controls
        }
        .id(action.id)
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 16) {
            if action.canConfirm {
                Button { Task { await model.confirm(action) } } label: {
                    HStack(spacing: 8) { Text(confirmLabel); if model.working { ProgressView() } }
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(model.working)
            }
            if action.status == "pending" {
                Button("放弃这次采纳", role: .destructive) { Task { await model.reject(action) } }
                    .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44).disabled(model.working)
            }
            if action.status == "completed", action.kind == .applyChapterEdit || action.kind == .restoreChapter {
                Button("预览恢复修改前的章节") { Task { await model.prepare(.restoreChapter, targetID: action.id) } }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(model.working)
            }
            if action.status == "completed", action.kind == .applyRewrite || action.kind == .restoreDraft {
                Button("预览恢复修改前的草稿") { Task { await model.prepare(.restoreDraft, targetID: action.id) } }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(model.working)
            }
            if action.status == "failed" {
                AgentPanelNotice("请核对当前内容，返回产出区重新预览；已变化的版本不会被覆盖。")
            }
            Button("刷新操作状态", systemImage: "arrow.clockwise") { Task { await model.openAction(action.id) } }
                .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44).disabled(model.working)
        }
    }
}

private struct AgentContinuationView: View {
    let model: AdminAIAgentConversationModel
    let action: AIAgentAction
    let onOpenSession: (AIAgentSession) -> Void
    @State private var preview: AIAgentContinuationPreview?
    @State private var selected: Set<String> = []
    @State private var note = ""
    @State private var loading = true
    @State private var reviewing = false
    @State private var error: String?
    @FocusState private var noteFocused: Bool

    var body: some View {
        AgentPanelPage("继续下一章") {
            if loading { AppLoadingState("正在读取续写起点和承接事项…", skeleton: .rows) }
            if let error {
                AgentPanelNotice(error, isError: true)
                Button("重新读取") { Task { await load() } }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(loading || reviewing || model.working)
            }
            if let preview {
                AgentPanelFact(title: "续写起点", value: preview.chapter.title)
                if preview.existingSession != nil {
                    AgentPanelNotice("这次发布已开启下一章对话。")
                } else {
                    options(preview)
                }
                Button(preview.existingSession == nil ? "开启下一章对话" : "打开下一章对话") {
                    Task { await open(preview) }
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(loading || reviewing || model.working || note.utf16.count > AIAgentContinuationPreview.noteLimit)
            }
        }
        .navigationBarBackButtonHidden(model.working || reviewing)
        .task { await load() }
    }

    private func options(_ preview: AIAgentContinuationPreview) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            if preview.reviewAvailable == true && preview.reviewed != true {
                Button(reviewing ? "正在核对正文…" : "核对本章变化与下一章计划") { Task { await review(preview) } }
                    .buttonStyle(AgentPanelButtonStyle())
                if preview.reviewStale == true { AgentPanelNotice("正文或大纲已更新，请重新核对。") }
            }
            if preview.reviewed == true && !preview.candidates.contains(where: { $0.checkKind != nil }) {
                AgentPanelNotice("本次没有可加入的正文变化或计划调整。")
            }
            if !preview.candidates.isEmpty {
                AgentPanelSection("要带进新对话的事项（选填）") {
                    ForEach(Array(preview.candidates.enumerated()), id: \.element.id) { index, item in
                        Toggle(isOn: Binding(get: { selected.contains(item.id) }, set: { enabled in
                            if enabled { selected.insert(item.id) } else { selected.remove(item.id) }
                        })) {
                            VStack(alignment: .leading, spacing: 4) {
                                AgentPanelFact(title: item.title, value: item.text)
                                if let source = item.source {
                                    Text("本章原文「\(source.quote)」").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                                }
                                if item.checkKind == "outline_adjustment" {
                                    Text("勾选后用作新对话的章节计划。 ").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                                }
                            }
                        }
                        .frame(minHeight: 44)
                        .disabled(!selected.contains(item.id) && selected.count >= AIAgentContinuationPreview.selectionLimit)
                        .readingSpaceEntrance(index)
                    }
                    Text("已选 \(selected.count) / \(AIAgentContinuationPreview.selectionLimit)")
                        .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            AgentInputField("补充给下一章（选填）", isFocused: noteFocused) {
                TextField("补充给下一章", text: $note, axis: .vertical)
                    .lineLimit(3...7).focused($noteFocused)
            }
            if note.utf16.count > AIAgentContinuationPreview.noteLimit {
                AgentPanelNotice("补充内容最多 \(AIAgentContinuationPreview.noteLimit) 字。", isError: true)
            }
        }
        .disabled(model.working || reviewing)
    }

    private func review(_ preview: AIAgentContinuationPreview) async {
        guard model.isCurrentAccount, !reviewing, !loading else { return }
        reviewing = true
        error = nil
        defer { reviewing = false }
        do {
            let updated = try await model.api.reviewContinuation(model.sessionID, actionID: action.id, revision: preview.revision)
            guard model.isCurrentAccount, !Task.isCancelled else { return }
            selected.formIntersection(updated.candidates.map(\.id))
            self.preview = updated
        } catch {
            if model.isCurrentAccount, !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func load() async {
        guard model.isCurrentAccount else { return }
        preview = nil
        selected = []
        error = nil
        loading = true
        defer { loading = false }
        do {
            let value = try await model.api.continuation(model.sessionID, actionID: action.id)
            if model.isCurrentAccount, !Task.isCancelled { preview = value }
        } catch {
            if model.isCurrentAccount, !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func open(_ preview: AIAgentContinuationPreview) async {
        guard model.isCurrentAccount, !model.working else { return }
        if let existing = preview.existingSession {
            onOpenSession(existing)
            return
        }
        error = nil
        do {
            let next = try await model.continueChapter(action, revision: preview.revision,
                                                       selectedIDs: preview.candidates.map(\.id).filter { selected.contains($0) }, note: note)
            onOpenSession(next)
        } catch {
            if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) }
        }
    }
}

private struct AgentChapterImpactView: View {
    let model: AdminAIAgentConversationModel
    let action: AIAgentAction
    let returnToConversation: () -> Void
    @State private var chapterCount = 3
    @State private var checking = false
    @State private var report: AIAgentChapterImpactReport?
    @State private var error: String?

    var body: some View {
        AgentPanelSection("跨章影响检查") {
            Picker("检查范围", selection: $chapterCount) {
                ForEach(1...10, id: \.self) { count in Text("后续 \(count) 章").tag(count) }
            }
            .frame(minHeight: 44)
            .disabled(checking || model.working)
            .onChange(of: chapterCount) { _, _ in
                report = nil
                error = nil
            }
            Button {
                Task { await check() }
            } label: {
                HStack(spacing: 8) {
                    if checking { ProgressView() }
                    Text(checking ? "正在核对后续章节…" : checkTitle)
                }
            }
            .buttonStyle(AgentPanelButtonStyle())
            .disabled(checking || model.working)
            Text("只核对本次将写回的改动，调用文本模型时计入用量。")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)

            if let error { AgentPanelNotice(error, isError: true) }
            if let report {
                Text(summary(report)).font(.subheadline).foregroundStyle(ReadingSpace.ink)
                if !report.checkedChapters.isEmpty {
                    Text(report.checkedChapters.map(\.title).joined(separator: " · "))
                        .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                }
                if report.rejectedFindings > 0 {
                    AgentPanelNotice("有 \(report.rejectedFindings) 条结果的引文无法核对，可以重试。")
                }
                ForEach(report.findings.indices, id: \.self) { index in
                    findingView(report.findings[index]).readingSpaceEntrance(index)
                }
            }
        }
    }

    private var checkTitle: String {
        error != nil || (report?.rejectedFindings ?? 0) > 0 ? "重试影响检查" : "检查后续影响"
    }

    private func summary(_ report: AIAgentChapterImpactReport) -> String {
        guard !report.checkedChapters.isEmpty else { return "这章之后没有已发布章节。" }
        let scope = "已检查 \(report.checkedChapters.count) 章"
        if !report.findings.isEmpty { return scope + "，发现 \(report.findings.count) 处疑点" }
        return report.rejectedFindings > 0 ? scope : scope + "，未发现有原文支持的疑点"
    }

    private func findingView(_ finding: AIAgentChapterImpactReport.Finding) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            NavigationLink {
                SavedChapterDestination(novelID: model.session.novelId, chapterID: finding.chapterId)
            } label: {
                Label(finding.chapterTitle, systemImage: "book").frame(minHeight: 44, alignment: .leading)
            }
            Text(finding.description).font(.subheadline).foregroundStyle(ReadingSpace.ink)
            if !finding.beforeQuote.isEmpty { AgentPanelFact(title: "改动前", value: finding.beforeQuote) }
            if !finding.afterQuote.isEmpty { AgentPanelFact(title: "改动后", value: finding.afterQuote) }
            AgentPanelFact(title: "后文原句", value: finding.chapterQuote)
            Button("带到对话中修改") { discuss(finding) }
                .buttonStyle(AgentPanelButtonStyle()).disabled(model.working)
        }
    }

    private func check() async {
        guard !checking, !model.working, model.isCurrentAccount else { return }
        checking = true
        error = nil
        report = nil
        defer { checking = false }
        do {
            let result = try await model.api.chapterImpact(model.sessionID, actionID: action.id, chapterCount: chapterCount)
            if model.isCurrentAccount { report = result }
        } catch {
            if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func discuss(_ finding: AIAgentChapterImpactReport.Finding) {
        guard model.isCurrentAccount else { return }
        let chapterTitle = action.preview.chapterTitle ?? action.title
        let prompt = [
            "请核对「\(chapterTitle)」的待采纳改动与后文「\(finding.chapterTitle)」（章节 ID：\(finding.chapterId)）。",
            finding.description,
            finding.beforeQuote.isEmpty ? "" : "改动前：\(finding.beforeQuote)",
            finding.afterQuote.isEmpty ? "" : "改动后：\(finding.afterQuote)",
            "后文原句：\(finding.chapterQuote)",
            "如果疑点成立，请只对这一处提出后文修改建议。若后文章节超出本对话的可编辑范围，请根据引文给出建议，提示我从该章开始新对话写回。"
        ].filter { !$0.isEmpty }.joined(separator: "\n")
        let input = model.localDraft.input
        model.localDraft.input = input.isEmpty ? prompt : input + "\n\n" + prompt
        model.selectedAction = nil
        returnToConversation()
    }
}
