import SwiftUI
import UIKit
import CatslibraryCore

struct ManuscriptPassage: Identifiable {
    let id = UUID()
    let draftID: String
    let revision: String
    let text: String
    let range: NSRange
}

struct ManuscriptHistory: Decodable {
    struct Change: Decodable, Identifiable {
        let id, kind: String
        let updatedAt: Int64
        let canRestore: Bool
        let differences: [AIAgentTextDifference]

        var date: Date { Date(timeIntervalSince1970: Double(updatedAt) / 1000) }
        var label: String { kind == "restore_draft" ? "恢复草稿" : "采纳改写" }
    }
    let currentRevision: String
    let changes: [Change]
    let hasMore: Bool
}

struct AgentManuscriptReader: View {
    let model: AdminAIAgentConversationModel
    let draft: AIAgentArtifact.Draft
    let isChapter: Bool
    let returnToConversation: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme
    @State private var settingsOpen = false
    @State private var idea: Inspiration?
    @State private var passage: ManuscriptPassage?
    @State private var suggestionID: String?
    @State private var selectionError: String?
    private var settings: ReaderSettingsStore { .shared }
    private var ink: Color { settings.textColor(systemDark: scheme == .dark) }
    private var editable: Bool { isChapter && model.supportsManuscript && draft.status == "draft" }

    private var manuscript: NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.firstLineHeadIndent = (paragraphIndent as NSString).size(withAttributes: [.font: settings.bodyUIFont(for: typeSize)]).width
        paragraph.lineSpacing = settings.lineSpacing(for: typeSize)
        paragraph.paragraphSpacing = settings.paragraphSpacing(for: typeSize)
        return NSAttributedString(string: draft.content, attributes: [
            .font: settings.bodyUIFont(for: typeSize), .paragraphStyle: paragraph
        ])
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(draft.title).font(settings.titleFont(for: typeSize)).accessibilityAddTraits(.isHeader)
                    Text((draft.deliveryLabel ?? (draft.status == "draft" ? "未发布草稿" : "已发布章节"))
                         + " · \(draft.content.count) 字符").font(.subheadline)
                    if model.supportsInspirations {
                        Text(editable ? "长按选中文字，可改写选段或收藏灵感。" : "长按选中文字，可收藏灵感。").font(.footnote)
                    } else if editable {
                        Text("长按选中文字，选择「改写选段」。").font(.footnote)
                    }
                }
                SelectableTextView(attributedText: manuscript, textColor: UIColor(ink),
                                   isThoughtActionEnabled: editable, selectionActionTitle: "改写选段",
                                   accessibilityID: "agent.manuscript.text",
                                   onInspiration: model.supportsInspirations ? { text, _ in
                                       idea = Inspiration(text, origin: "手稿 · " + draft.title)
                                   } : nil) { text, range in
                    guard Range(range, in: draft.content) != nil,
                          (draft.content as NSString).substring(with: range).utf16.elementsEqual(text.utf16),
                          !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                        selectionError = "请重新选择一段完整的文字。"
                        return
                    }
                    guard text.unicodeScalars.count <= 6000 else {
                        selectionError = "选段超过 6000 个 Unicode 标量，请缩短后再试。"
                        return
                    }
                    selectionError = nil
                    passage = ManuscriptPassage(draftID: draft.id, revision: draft.revision, text: text, range: range)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(ink)
            .padding(.horizontal, 22).padding(.vertical, 30)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(settings.backgroundColor(systemDark: scheme == .dark).ignoresSafeArea())
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { settingsOpen = true } label: {
                    AppNavigationIcon("阅读设置", systemName: "textformat.size")
                }
            }
            if isChapter && model.supportsManuscript {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        ManuscriptVersions(model: model, draft: draft)
                    } label: {
                        AppNavigationIcon("版本对照", systemName: "clock.arrow.circlepath")
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let suggestionID {
                NavigationLink {
                    AnyView(AgentArtifactDetail(model: model, artifactID: suggestionID, returnToConversation: returnToConversation))
                } label: {
                    Label("查看改写建议", systemImage: "text.magnifyingglass").padding(.horizontal, 16)
                }
                .buttonStyle(AppGlassButtonStyle(glass: .regular, fallback: ReadingSpace.paper))
                .padding(.bottom, 8)
            }
        }
        .sheet(isPresented: $settingsOpen) {
            ReaderSettingsView(previewTitle: draft.title, previewParagraphs: [String(draft.content.prefix(96))])
                .environment(settings)
        }
        .modifier(InspirationCapture(token: model.api.token, draft: $idea))
        .sheet(item: $passage) { selected in
            PassageRewriteSheet(model: model, passage: selected) { id in
                suggestionID = id
                passage = nil
            }
        }
        .alert("无法改写选段", isPresented: Binding(get: { selectionError != nil }, set: { if !$0 { selectionError = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(selectionError ?? "") }
    }
}

private struct PassageRewriteSheet: View {
    let model: AdminAIAgentConversationModel
    let passage: ManuscriptPassage
    let submitted: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var mode = "polish"
    @State private var instruction = ""
    @State private var requestID = UUID()
    @State private var busy = false
    @State private var error: String?
    private var overLimit: Bool { instruction.unicodeScalars.count > 2000 }

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                AgentPanelNotice("调用文本模型生成建议。核对差异并确认采纳后才会修改草稿。")
                AgentPlainPreview(title: "所选原文", text: passage.text)
                Picker("改写方式", selection: $mode) {
                    Text("润色").tag("polish")
                    Text("扩写").tag("expand")
                    Text("精简").tag("shorten")
                    Text("自定义").tag("custom")
                }
                .pickerStyle(.menu)
                TextField(mode == "custom" ? "填写改写要求" : "补充要求（可选）", text: $instruction, axis: .vertical)
                    .lineLimit(3...8).textFieldStyle(.plain)
                if overLimit { AgentPanelNotice("改写要求最多 2000 个 Unicode 标量。", isError: true) }
                if let error { AgentPanelNotice(error, isError: true) }
                if model.replying || model.sending { AgentPanelNotice("请等待当前回复结束。") }
                Button(busy ? "正在提交…" : "生成改写建议") { Task { await submit() } }
                    .buttonStyle(AgentPanelButtonStyle(prominent: true))
                    .disabled(model.working || model.replying || model.sending || overLimit ||
                              (mode == "custom" && instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
            .navigationTitle("改写选段")
            .disabled(busy)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
            }
            .onChange(of: mode) { _, _ in requestID = UUID(); error = nil }
            .onChange(of: instruction) { _, _ in requestID = UUID(); error = nil }
        }
        .interactiveDismissDisabled(busy)
    }

    private func submit() async {
        guard !busy, model.isCurrentAccount else { return }
        busy = true
        defer { busy = false }
        do {
            let id = try await model.rewritePassage(passage, mode: mode, instruction: instruction, requestID: requestID.uuidString)
            if model.isCurrentAccount { submitted(id) }
        } catch {
            if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) }
        }
    }
}

private struct ManuscriptVersions: View {
    let model: AdminAIAgentConversationModel
    let draft: AIAgentArtifact.Draft
    @State private var changes: [ManuscriptHistory.Change] = []
    @State private var more = false
    @State private var loading = false
    @State private var revision: String?
    @State private var loadError: String?

    var body: some View {
        AgentPanelForm {
            AgentPanelNotice("仅显示本对话中已确认的改写和恢复。未采纳的建议保留在产出列表。")
            if let revision, revision != draft.revision {
                AgentPanelNotice("当前正文与打开时不同，请返回产出刷新后再改写。")
            }
            if changes.isEmpty && !loading && loadError == nil && revision != nil {
                AgentPanelEmptyState(title: "还没有修改记录", symbol: "clock", detail: "首次采纳改写后，可以在这里对照前后版本。")
            }
            ForEach(changes) { change in
                NavigationLink {
                    ManuscriptComparison(model: model, change: change)
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(change.label).font(.body.weight(.medium))
                            Text(change.date, format: .dateTime.year().month().day().hour().minute().second())
                                .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                            if change.canRestore { Text("修改后与当前稿一致").font(.footnote).foregroundStyle(AppTheme.primary) }
                        }
                        Spacer()
                    }
                    .foregroundStyle(ReadingSpace.ink).frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            if let loadError { AgentPanelNotice(loadError, isError: true) }
            if loading { AppLoadingState("读取版本…", placement: changes.isEmpty ? .page : .inline, skeleton: .rows) }
            else if loadError != nil || more {
                Button(loadError != nil ? "重新读取" : "更早的记录") {
                    Task { await load(reset: loadError != nil) }
                }.buttonStyle(AgentPanelButtonStyle())
            }
        }
        .navigationTitle("版本对照")
        .task { await load(reset: true) }
        .refreshable { await load(reset: true) }
    }

    private func load(reset: Bool) async {
        guard !loading, model.isCurrentAccount else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await model.api.manuscriptHistory(model.sessionID, draftID: draft.id,
                                                           offset: reset ? 0 : changes.count)
            guard model.isCurrentAccount, !Task.isCancelled else { return }
            if !reset && (page.currentRevision != revision || page.changes.contains { row in changes.contains { $0.id == row.id } }) {
                loadError = "版本列表已更新，请重新读取。"
                return
            }
            changes = reset ? page.changes : changes + page.changes
            revision = page.currentRevision
            more = page.hasMore
            loadError = nil
        } catch {
            if model.isCurrentAccount && !Task.isCancelled { loadError = AppCopy.friendlyError(error) }
        }
    }
}

private struct ManuscriptComparison: View {
    let model: AdminAIAgentConversationModel
    let change: ManuscriptHistory.Change
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var changesOnly = true

    var body: some View {
        GeometryReader { proxy in
            AgentPanelPage(change.label) {
                Text(change.date.formatted(date: .abbreviated, time: .standard)).font(.caption).foregroundStyle(.secondary)
                AgentDifferencePicker(changesOnly: $changesOnly)
                if change.differences.allSatisfy({ $0.kind == "equal" }) {
                    AgentPanelNotice("两个版本的正文一致。")
                }
                ForEach(change.differences.indices, id: \.self) { index in
                    let part = change.differences[index]
                    if part.kind == "equal" {
                        if !changesOnly {
                            Text(verbatim: part.before).font(serifFont(.body)).lineSpacing(6).textSelection(.enabled)
                        }
                    } else {
                        let layout = proxy.size.width >= 820 && typeSize < .xxxLarge
                            ? AnyLayout(HStackLayout(alignment: .top, spacing: 20))
                            : AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
                        layout {
                            AgentPlainPreview(title: "修改前", text: part.before.isEmpty ? "（新增）" : part.before)
                            AgentPlainPreview(title: "修改后", text: part.after.isEmpty ? "（删除）" : part.after)
                        }
                    }
                }
                if let error = model.operationError { AgentPanelNotice(error, isError: true) }
                if change.canRestore {
                    Button("预览恢复修改前的草稿") {
                        Task { await model.prepare(.restoreDraft, targetID: change.id) }
                    }
                    .buttonStyle(AgentPanelButtonStyle())
                    .disabled(model.working || model.replying || model.sending)
                }
            }
        }
    }
}


/// View lifetime never owns the writing job. A fresh presentation reconnects by artifact ID.
struct AgentLiveManuscript: View {
    let model: AdminAIAgentConversationModel
    let artifact: AIAgentArtifact
    let returnToConversation: () -> Void
    @State private var saved: AdminAgentAPI.Manuscript?
    @State private var lastText = ""
    @State private var error: String?
    @State private var confirmStop = false
    @State private var confirmResume = false
    @State private var resuming = false
    @State private var destination: String?
    @Environment(\.scenePhase) private var scene

    private var task: AIAgentTask { model.tasks[artifact.id] ?? artifact.task }
    private var draft: AIAgentArtifact.Draft? { artifact.drafts.first }
    private var preview: String {
        if let draft { return draft.content }
        if !task.isRunning, let saved { return saved.content }
        let progress = task.progress
        let live = progress?.preview ?? ""
        // A moving tail must never replace the beginning of a long chapter.
        let completePrefix = progress?.generatedCharacters == live.utf16.count ? live : ""
        let checkpoint = saved?.content ?? ""
        let best = checkpoint.utf16.count > completePrefix.utf16.count ? checkpoint : completePrefix
        return lastText.utf16.count > best.utf16.count ? lastText : best
    }
    private var status: String {
        if draft != nil { return "草稿已生成" }
        if task.isRunning { return preview.isEmpty ? (task.step.isEmpty ? "正在构思" : task.step) : "正在撰写" }
        if task.status == "completed" { return "正在读取草稿" }
        return saved == nil ? AgentDisplay.status(task.status) : "未完成稿已保存"
    }

    var body: some View {
        LiveReadingPage(text: preview, title: draft?.title ?? model.session.novelTitle,
                        status: status, running: task.isRunning) {
            if let error = error ?? model.operationError ?? model.artifactErrors[task.id] {
                Text(error).font(.footnote).foregroundStyle(AppTheme.danger)
            }
            HStack(spacing: 18) {
                if task.isRunning {
                    Button("停止生成") { confirmStop = true }
                } else if draft != nil {
                    NavigationLink("查看草稿与采纳") {
                        AgentPanelPage {
                            AgentArtifactContent(model: model, artifact: artifact, returnToConversation: returnToConversation)
                        }
                    }
                } else {
                    if let saved {
                        if let next = saved.nextTaskId {
                            Button("查看接续稿") { destination = next }
                        } else if ["failed", "cancelled"].contains(task.status) {
                            Button(resuming ? "正在提交…" : "继续生成") { confirmResume = true }
                                .accessibilityIdentifier("agent.manuscript.resume")
                        }
                    }
                    if !preview.isEmpty {
                        Button("复制全文") { UIPasteboard.general.string = preview }
                    }
                    Button("刷新") { Task { await reload() } }
                }
            }
            .font(.subheadline.weight(.medium)).frame(minHeight: 44)
            .disabled(model.working || resuming)
        }
        .navigationDestination(item: $destination) { id in
            AgentArtifactDetail(model: model, artifactID: id, returnToConversation: returnToConversation)
        }
        .confirmationDialog("停止本次生成？已保存的正文会作为未完成稿保留。", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("停止生成", role: .destructive) { Task { await model.stop(task.id); await reload() } }
            Button("继续等待", role: .cancel) {}
        }
        .confirmationDialog("从已保存的末尾继续写本章？会调用当前文本模型，保留原稿并另存为新草稿。", isPresented: $confirmResume, titleVisibility: .visible) {
            Button("继续生成") { Task { await resume() } }
            Button("取消", role: .cancel) {}
        }
        .onChange(of: task.progress?.generatedCharacters, initial: true) { _, _ in
            if task.isRunning && !preview.isEmpty { lastText = preview }
        }
        .task(id: "\(task.id)/\(task.status)/\(scene == .active)") {
            guard scene == .active else { return }
            if !task.isRunning { await reload(); return }
            await readCheckpoint()
            while task.isRunning && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                if let progress = task.progress, progress.generatedCharacters > progress.preview.utf16.count {
                    await readCheckpoint()
                }
            }
        }
    }

    private func readCheckpoint() async {
        guard model.isCurrentAccount else { return }
        do {
            let latest = try await model.api.manuscript(model.sessionID, taskID: artifact.id)
            guard model.isCurrentAccount, !Task.isCancelled else { return }
            saved = latest
            error = nil
        } catch {
            if !Task.isCancelled && !task.isRunning { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func reload() async {
        await model.refreshArtifact(artifact.id)
        if draft == nil { await readCheckpoint() }
        if !task.isRunning && draft == nil && !task.error.isEmpty && error == nil { error = task.error }
    }

    private func resume() async {
        guard !resuming, let saved, model.isCurrentAccount else { return }
        resuming = true
        defer { resuming = false }
        do {
            let id = try await model.api.continueManuscript(model.sessionID, taskID: artifact.id,
                revision: saved.revision, preset: model.localDraft.providerPresetId)
            guard model.isCurrentAccount else { return }
            await model.refreshArtifact(id)
            await model.refresh()
            await readCheckpoint()
            destination = id
        } catch {
            await readCheckpoint()
            self.error = AppCopy.friendlyError(error)
        }
    }
}

struct LiveReadingPage<Controls: View>: View {
    let text: String
    let title: String
    let status: String
    let running: Bool
    @ViewBuilder let controls: () -> Controls
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var settingsOpen = false
    @State private var position = ScrollPosition(edge: .top)
    @State private var following = true
    @State private var phase = ScrollPhase.idle
    @State private var end = ConversationScroll.End.unknown
    private var settings: ReaderSettingsStore { .shared }
    private var paper: Color { settings.backgroundColor(systemDark: scheme == .dark) }
    private var ink: Color { settings.textColor(systemDark: scheme == .dark) }

    private func observeEnd(_ measured: ConversationScroll.End) {
        end = measured
        if measured == .reached { following = true }
        else if measured != .unknown && (phase == .interacting || phase == .decelerating) {
            following = false
        }
    }

    var body: some View {
        let paragraphs = text.split(whereSeparator: \.isNewline)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: settings.paragraphSpacing(for: typeSize)) {
                Text(title).font(settings.titleFont(for: typeSize)).accessibilityAddTraits(.isHeader)
                    .padding(.bottom, 12)
                ForEach(paragraphs.indices, id: \.self) { index in
                    Text(verbatim: paragraphIndent + paragraphs[index].trimmingCharacters(in: .whitespaces))
                        .font(settings.bodyFont(for: typeSize))
                        .lineSpacing(settings.lineSpacing(for: typeSize))
                        .fixedSize(horizontal: false, vertical: true)
                }
                if text.isEmpty && running { ConversationProgress(step: status) }
            }
            .foregroundStyle(ink)
            .textSelection(.enabled)
            .padding(.horizontal, 22).padding(.vertical, 28)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollPosition($position)
        .onScrollPhaseChange { _, value, context in
            phase = value
            observeEnd(context.geometry.conversationEnd)
        }
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { old, new in
            if new > old && following && phase == .idle && !settingsOpen && running {
                position.scrollTo(edge: .bottom)
            }
        }
        .onScrollGeometryChange(for: ConversationScroll.End.self) { $0.conversationEnd } action: { _, end in
            observeEnd(end)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 2) {
                HStack {
                    Text("\(status) · \(text.count) 字符").font(.footnote).foregroundStyle(ink.opacity(0.76))
                    Spacer()
                    let visible = end == .away && !following
                    Button("回到最新") { following = true; position.scrollTo(edge: .bottom) }
                        .font(.footnote).frame(minHeight: 44)
                        .opacity(visible ? 1 : 0)
                        .allowsHitTesting(visible)
                        .accessibilityHidden(!visible)
                }
                controls()
            }
            .padding(.horizontal, 22).padding(.top, 8).background(paper)
        }
        .background(paper.ignoresSafeArea())
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { settingsOpen = true } label: { AppNavigationIcon("阅读设置", systemName: "textformat.size") }
            }
        }
        .sheet(isPresented: $settingsOpen) {
            ReaderSettingsView(previewTitle: title, previewParagraphs: [String(text.prefix(96))]).environment(settings)
        }
    }
}
