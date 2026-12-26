import SwiftUI
import CatslibraryCore

struct AgentChapterPlanSheet: View {
    let model: AdminAIAgentConversationModel
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focusedField: String?
    @State private var input = AIAgentChapterPlanInput()
    @State private var wordCount = "2000"
    @State private var editingRevision: Int?
    @State private var busy = false
    @State private var error: String?
    private enum PlanPage: Identifiable {
        case outline, threads, branches
        var id: Self { self }
    }
    @State private var subpage: PlanPage?
    @State private var discussing = false
    @State private var detailChanged = false
    @State private var discardDetail = false
    @State private var showOutline: Bool

    init(model: AdminAIAgentConversationModel, openOutline: Bool = false) {
        self.model = model
        _showOutline = State(initialValue: openOutline)
    }
    @State private var threadEditing = false
    @State private var outlineEditing = false
    @State private var confirmation: Confirmation?
    @State private var basis: AIAgentPlanInputs?
    @State private var basisError: String?
    @State private var basisRefresh = 0

    private struct BasisRequest: Equatable {
        let revision: Int?
        let references: AIAgentReferenceSelection?
        let refresh: Int
    }
    private var basisRequest: BasisRequest {
        .init(revision: model.supportsPlanInputs && !editing ? model.chapterPlan?.revision : nil,
              references: model.referenceSelection, refresh: basisRefresh)
    }

    private enum Confirmation {
        case discard
        case write(AIAgentChapterPlan, String?)

        var title: String {
            switch self {
            case .discard: "放弃这次编辑？"
            case .write: "按这版计划写作？"
            }
        }
    }

    private var editing: Bool { editingRevision != nil }
    private var conflict: Bool {
        guard let editingRevision else { return false }
        return editingRevision != (model.chapterPlan?.revision ?? 0)
    }

    private var valid: Bool {
        guard let words = Int(wordCount), (300...30_000).contains(words) else { return false }
        return PlanTextField.allCases.allSatisfy { field in
            let value = input[keyPath: field.keyPath]
            return value.utf16.count <= field.limit
                && (!field.required || !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if showOutline {
                    AgentOutlinePage(model: model, busy: $busy, editing: $outlineEditing, onDiscussed: { dismiss() }) { showOutline = false }
                } else {
                    planPage.id(editing)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if showOutline {
                        Button("关闭") { dismiss() }.disabled(busy || outlineEditing)
                    } else if editing {
                        Button("取消编辑") { confirmation = .discard }.disabled(busy)
                    } else {
                        Button("关闭") { dismiss() }.disabled(busy)
                    }
                }
            }
            .interactiveDismissDisabled(busy || editing || outlineEditing || threadEditing)
            .confirmationDialog(confirmation?.title ?? "", isPresented: Binding(
                get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
            ), titleVisibility: .visible, presenting: confirmation) { option in
                switch option {
                case .discard:
                    Button("放弃编辑", role: .destructive) { endEditing() }
                    Button("继续编辑", role: .cancel) {}
                case .write(let plan, let version):
                    Button("确认生成草稿") { Task { await submit(plan, version: version) } }
                    Button("取消", role: .cancel) {}
                }
            } message: { option in
                switch option {
                case .discard:
                    Text("尚未保存的改动会丢失。")
                case .write(let plan, _):
                    Text("将按第 \(plan.revision) 版《\(plan.input.title)》生成一章草稿，写完后可在「产出与采纳」中审阅。")
                }
            }
            .task(id: basisRequest) { await readBasis(basisRequest) }
        }
        .sheet(item: $subpage, onDismiss: {
            detailChanged = false
            if discussing {
                discussing = false
                dismiss()
            }
        }) { page in
            NavigationStack {
                planDetail(page)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("返回计划", action: leaveDetail)
                                .disabled(busy || outlineEditing || threadEditing)
                        }
                    }
            }
            .presentationBackground(ReadingSpace.profilePaper)
            .interactiveDismissDisabled(busy || outlineEditing || threadEditing || detailChanged)
            .accessibilityAction(.escape) { leaveDetail() }
            .confirmationDialog("放弃未保存的修改？", isPresented: $discardDetail, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) { subpage = nil }
                Button("继续编辑", role: .cancel) {}
            }
        }
    }

    private func leaveDetail() {
        guard !busy, !outlineEditing, !threadEditing else { return }
        if detailChanged { discardDetail = true } else { subpage = nil }
    }

    @ViewBuilder private func planDetail(_ page: PlanPage) -> some View {
        switch page {
        case .threads:
            AgentStoryThreadsPage(model: model, busy: $busy, editing: $threadEditing, changed: $detailChanged,
                                  onApplied: { subpage = nil }, onDiscussed: discussFromDetail)
        case .outline:
            AgentOutlinePage(model: model, busy: $busy, editing: $outlineEditing,
                             onDiscussed: discussFromDetail, onApplied: { subpage = nil })
        case .branches:
            AgentPlanBranchesView(model: model, busy: $busy, changed: $detailChanged) { subpage = nil }
        }
    }

    private func discussFromDetail() {
        discussing = true
        subpage = nil
    }

    private var planPage: some View {
        AgentPanelForm {
            Text(model.chapterPlan.map { "第 \($0.revision) 版" }
                ?? "请助手拟定计划，或手动填写。").font(.footnote).foregroundStyle(.secondary)
            if model.replying { AgentPanelNotice("助手正在处理这段对话，回复结束后可以修改计划。") }
            if !model.sending && model.localDraft.pending != nil {
                AgentPanelNotice("请先回到对话核对上次的发送状态。")
            }
            if let error {
                VStack(alignment: .leading, spacing: 8) {
                    AgentPanelNotice(error, isError: true)
                    Button("重新读取计划") { Task { await reload() } }
                        .frame(minHeight: AppLayout.minimumTouchTarget)
                        .disabled(busy || model.isRefreshing)
                }
            }
            if conflict {
                AgentPanelNotice("当前计划已在别处更新，编辑内容仍保留。取消编辑后可查看最新版本。", isError: true)
            }
            if editing {
                editor
            } else {
                if let plan = model.chapterPlan {
                    if model.supportsPlanInputs, let basis, basis.revision == plan.revision {
                        if let anchor = basis.anchor {
                            NavigationLink {
                                SavedChapterDestination(novelID: model.session.novelId, chapterID: anchor.id)
                            } label: {
                                HStack {
                                    AgentPanelFact(title: "续写起点", value: "\(anchor.title) · 正文第 \(anchor.revision) 版")
                                }
                                .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                            }
                        } else { AgentPanelFact(title: "续写起点", value: "从本书开篇写起") }
                    }
                    if plan.handoffStale == true { AgentPanelNotice("交接所用的正文或大纲已更新。请核对并重新保存本章计划。") }
                    if let threads = plan.storyThreads, !threads.isEmpty {
                        AgentPanelNotice("本章已带入：" + threads.map { $0.thread.title }.joined(separator: "、") + "。调整安排后需重新保存本章选择。")
                    }
                    if let branch = plan.sourceBranch {
                        AgentPanelNotice("当前走向来自分支「\(branch.name)」。")
                    }
                    Section("核对计划") {
                        ForEach(PlanTextField.allCases) { field in
                            AgentPanelFact(title: field.title, value: plan.input.displayValue(for: field))
                        }
                        AgentPanelFact(title: "目标篇幅", value: "约 \(plan.input.targetWords) 字")
                    }
                    if model.supportsPlanInputs { planBasis }
                    Button("确认计划并写作", systemImage: "pencil.and.outline") { confirmation = .write(plan, basis?.version) }
                        .buttonStyle(AgentPanelButtonStyle(prominent: true))
                        .disabled(busy || !model.canChangeChapterPlan || plan.handoffStale == true
                                  || (model.supportsPlanInputs && basis?.revision != plan.revision))
                }
                planActions
            }
        }
        .navigationTitle(editing ? "编辑计划" : "章节计划")
    }

    @ViewBuilder
    private var planBasis: some View {
        if let basis, basis.revision == model.chapterPlan?.revision {
            ForEach(basis.changedChapters) { chapter in
                if chapter.missing {
                    AgentPanelNotice("上份草稿依据的「\(chapter.title)」已移除。")
                } else {
                    NavigationLink {
                        SavedChapterDestination(novelID: model.session.novelId, chapterID: chapter.id)
                    } label: {
                        Label("上份草稿依据的「\(chapter.title)」正文已更新", systemImage: "book")
                            .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                    }
                    if let comparison = chapter.comparison {
                        NavigationLink {
                            PlanChapterComparison(chapter: chapter, versions: comparison)
                        } label: {
                            Label("查看正文差异", systemImage: "rectangle.split.2x1")
                        }.buttonStyle(AgentPanelButtonStyle())
                    }
                }
            }
            DisclosureGroup("本次写作依据") {
                VStack(alignment: .leading, spacing: 12) {
                    if !basis.brief.isEmpty { AgentPanelFact(title: "创作约定", value: basis.brief) }
                    AgentPanelFact(title: "已确认的作者约定", value: materialNames(basis.agreements, empty: "暂无"))
                    AgentPanelFact(title: "本次选用的写作参考", value: materialNames(basis.references, empty: "未选择"))
                    ForEach(Array((basis.continuityPoints ?? []).enumerated()), id: \.offset) { _, point in
                        AgentPanelFact(title: point.stale ? "续写要点 · 来源已变化，本轮略过" : "续写要点", value: point.statement)
                        if !point.stale { Text(verbatim: "原文：“\(point.quote)”").font(.footnote).textSelection(.enabled) }
                        NavigationLink {
                            SavedChapterDestination(novelID: model.session.novelId, chapterID: point.chapterId)
                        } label: {
                            Label(point.title, systemImage: "book").frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                        }
                    }
                }.padding(.top, 12)
            }.frame(minHeight: AppLayout.minimumTouchTarget)
        } else if let basisError {
            AgentPanelNotice(basisError, isError: true)
            Button("重新核对写作依据") { basisRefresh += 1 }.buttonStyle(AgentPanelButtonStyle())
        } else { ProgressView("正在核对写作依据…") }
    }

    private func materialNames(_ items: [AIAgentPlanInputs.Material], empty: String) -> String {
        items.isEmpty ? empty : items.map { "\($0.title)（第 \($0.revision) 版）" }.joined(separator: "、")
    }

    private func readBasis(_ request: BasisRequest) async {
        basis = nil
        basisError = nil
        guard let revision = request.revision else { return }
        do {
            let response = try await model.api.planInputs(model.sessionID, revision: revision, selection: request.references)
            guard model.isCurrentAccount, !Task.isCancelled, request == basisRequest else { return }
            basis = response
        } catch {
            guard model.isCurrentAccount, !Task.isCancelled, request == basisRequest else { return }
            basisError = AppCopy.friendlyError(error)
        }
    }

    private var planActions: some View {
        Section {
            Button { Task { await submit() } } label: {
                HStack {
                    Label(model.chapterPlan == nil ? "请助手拟定计划" : "请助手完善计划", systemImage: "sparkles")
                    if busy { ProgressView() }
                }
            }
            .disabled(busy || !model.canChangeChapterPlan)
            Button(model.chapterPlan == nil ? "手动填写" : "编辑计划", systemImage: "pencil") { beginEditing() }
                .disabled(busy || !model.canChangeChapterPlan)
            if model.chapterPlan != nil && model.supportsPlanBranches {
                Button("分支对比", systemImage: "arrow.branch") { error = nil; subpage = .branches }.disabled(busy)
            }
            if model.supportsStoryThreads {
                Button("线索安排", systemImage: "point.3.connected.trianglepath.dotted") { error = nil; subpage = .threads }
                    .disabled(busy)
            }
            if model.supportsOutline {
                Button("多章大纲", systemImage: "list.bullet.rectangle") { error = nil; subpage = .outline }.disabled(busy)
            }
        } footer: {
            Text("请助手拟定或完善计划会调用当前选定的文本模型。")
        }
    }

    private var editor: some View {
        Group {
            ForEach(PlanTextField.allCases) { field in
                let label = field.required ? "\(field.title)（必填）" : field.title
                let count = input[keyPath: field.keyPath].utf16.count
                Section {
                    TextField(field.title, text: $input[dynamicMember: field.keyPath], axis: .vertical)
                        .lineLimit(field == .title ? 1...3 : 3...8)
                        .focused($focusedField, equals: field.id)
                        .accessibilityLabel(label)
                } header: {
                    Text(label)
                } footer: {
                    if focusedField == field.id || count > field.limit {
                        Text("\(count) / \(field.limit)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(count > field.limit ? AppTheme.danger : ReadingSpace.profileMuted)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
            }
            Section("目标字数（300–30000）") {
                TextField("目标字数", text: $wordCount)
                    .keyboardType(.numberPad)
                    .focused($focusedField, equals: "wordCount")
                    .accessibilityLabel("目标字数")
            }
            Button {
                Task { await save() }
            } label: {
                HStack(spacing: 8) {
                    if busy { ProgressView() }
                    Text("保存计划")
                }
            }
            .buttonStyle(AgentPanelButtonStyle(prominent: true))
            .disabled(!valid || conflict || busy || !model.canChangeChapterPlan)
        }
        .disabled(busy)
    }

    private func beginEditing() {
        input = model.chapterPlan?.input ?? AIAgentChapterPlanInput()
        wordCount = String(input.targetWords)
        editingRevision = model.chapterPlan?.revision ?? 0
        error = nil
    }

    private func endEditing() {
        focusedField = nil
        editingRevision = nil
        error = nil
    }

    private func reload() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        await model.refresh()
        error = model.loadError
    }

    private func save() async {
        guard !busy, !conflict, valid, let revision = editingRevision, let words = Int(wordCount) else { return }
        busy = true
        focusedField = nil
        defer { busy = false }
        error = nil
        var updated = input
        updated.targetWords = words
        do {
            try await model.saveChapterPlan(updated, expectedRevision: revision)
            endEditing()
        } catch {
            guard model.isCurrentAccount else { return }
            self.error = AppCopy.friendlyError(error)
            if case APIError.http(let status, _) = error, status == 409 { await model.refresh() }
        }
    }

    private func submit(_ plan: AIAgentChapterPlan? = nil, version: String? = nil) async {
        guard !busy, !editing, model.canChangeChapterPlan else { return }
        busy = true
        defer { busy = false }
        error = nil
        if await model.sendChapterPlan(confirmed: plan, inputsVersion: version) {
            dismiss()
        } else {
            error = model.messageError
            basisRefresh += 1
        }
    }
}

private struct PlanChapterComparison: View {
    let chapter: AIAgentPlanInputs.ChapterChange
    let versions: AIAgentPlanInputs.ChapterChange.Comparison
    @State private var texts: (before: String, after: String)?
    @State private var error: String?

    var body: some View {
        Group {
            if let texts {
                AgentTextComparison(title: chapter.title, beforeTitle: "上份草稿所用正文", afterTitle: "更新后正文",
                                    before: texts.before, after: texts.after)
            } else {
                AgentPanelPage {
                    if let error {
                        AgentPanelNotice(error, isError: true)
                        Button("重新读取") { Task { await load() } }.buttonStyle(AgentPanelButtonStyle())
                    } else { AppLoadingState("正在读取两版正文…", skeleton: .text) }
                }
            }
        }.agentPanelSurface()
        .task { await load() }
    }

    private func load() async {
        error = nil
        let path = "/api/chapters/" + ReaderMediaAPI.pathSegment(chapter.id) + "/history/"
        do {
            async let before: ChapterBodyVersionResponse = APIClient.shared.getChapterHistory(path + String(versions.before), offlineScope: false)
            async let after: ChapterBodyVersionResponse = APIClient.shared.getChapterHistory(path + String(versions.after), offlineScope: false)
            let copies = try await (before, after)
            guard !Task.isCancelled else { return }
            texts = (copies.0.content, copies.1.content)
        } catch {
            if !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
        }
    }
}

private struct AgentOutlinePage: View {
    let model: AdminAIAgentConversationModel
    @Binding var busy: Bool
    @Binding var editing: Bool
    let onDiscussed: () -> Void
    let onApplied: () -> Void
    @State private var outline: AIAgentOutline?
    @State private var draft: [AIAgentOutlineChapter] = []
    @State private var revision = 0
    @State private var discardOutline = false
    @State private var chosen: Int?
    @State private var loading = true
    @State private var error: String?

    private enum Field: String, CaseIterable {
        case title, goal, beats
        var label: String {
            switch self {
            case .title: "标题"
            case .goal: "本章目标"
            case .beats: "情节步骤"
            }
        }
        var limit: Int {
            switch self {
            case .title: 80
            case .goal: 180
            case .beats: 1_000
            }
        }
        var path: WritableKeyPath<AIAgentOutlineChapter, String> {
            switch self {
            case .title: \.title
            case .goal: \.goal
            case .beats: \.beats
            }
        }
    }

    private var stale: Bool { editing && revision != (outline?.revision ?? 0) }
    private var valid: Bool {
        draft.allSatisfy { chapter in
            Field.allCases.allSatisfy { field in
                let value = chapter[keyPath: field.path]
                return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value.utf16.count <= field.limit
            }
        }
    }

    var body: some View {
        AgentPanelPage(editing ? "编辑大纲" : "多章大纲") {
            AgentPanelNotice("按顺序安排接下来 3 至 5 章。设为章节计划后，可以继续核对和编辑。")
            if model.supportsOutlineWorkflow && !editing {
                Button(outline == nil ? "请助手拟定多章大纲" : "请助手核对进度并完善大纲") { Task {
                    if await model.discussWorkflow("请先读取本书多章大纲及实际草稿、发布进度，结合我们的讨论拟定或完善未来 3 至 5 章安排。保留已有章节标识，核对实际写出的情节，指出后续哪些安排需要调整，再用 propose_outline 保存待核对大纲。只做规划，暂不生成正文。") { onDiscussed() }
                    else { error = model.messageError }
                } }.buttonStyle(AgentPanelButtonStyle()).disabled(busy || loading || !model.canChangeChapterPlan)
            }
            if loading && outline == nil { AppLoadingState("正在读取作品大纲…", skeleton: .text) }
            if let error {
                AgentPanelNotice(error, isError: true)
                Button("重新读取大纲") { Task { await load(); await model.refresh() } }
                    .buttonStyle(AgentPanelButtonStyle()).disabled(busy || loading)
            }
            if editing {
                editor
            } else if let outline {
                reading(outline)
            } else if !loading && error == nil {
                AgentPanelNotice("这本书还没有保存的大纲。")
                Button("新建大纲") { edit() }.buttonStyle(AgentPanelButtonStyle(prominent: true))
            }
        }
        .task { await load() }
    }

    private func reading(_ outline: AIAgentOutline) -> some View {
        VStack(alignment: .leading, spacing: 24) {
            Text("本书大纲 · 第 \(outline.revision) 版").font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            if let chosen, outline.chapters.indices.contains(chosen) {
                let title = outline.chapters[chosen].title
                let text = model.chapterPlan == nil ? "将使用「\(title)」建立当前章节计划。" : "将使用「\(title)」替换当前章节计划。"
                AgentPanelNotice(text + "写作仍需返回计划确认。")
                AppAdaptiveRow(spacing: 12) {
                    Button("取消选择") { self.chosen = nil }.buttonStyle(AgentPanelButtonStyle())
                    Button("确认设为章节计划") {
                        Task {
                            await write {
                                try await model.applyOutlineChapter(chosen, outlineRevision: outline.revision,
                                                                    planRevision: model.chapterPlan?.revision ?? 0)
                                if model.isCurrentAccount { onApplied() }
                            }
                        }
                    }.buttonStyle(AgentPanelButtonStyle(prominent: true))
                        .disabled(!model.canChangeChapterPlan)
                }
            } else {
                Button("编辑大纲") { edit() }.buttonStyle(AgentPanelButtonStyle())
            }
            ForEach(outline.chapters.indices, id: \.self) { index in
                let chapter = outline.chapters[index]
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 14) {
                        if let progress = chapter.progress {
                            Text(progress.label + (index == outline.chapters.firstIndex(where: { $0.progress?.status != "published" }) ? " · 下一项" : ""))
                                .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                            if progress.changedSinceWriting { AgentPanelNotice("大纲在写作后有更新，已有稿件仍保留当时的计划。请核对后续安排。") }
                            ForEach(progress.drafts) { draft in
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(draft.title + " · " + (draft.status == "published" ? draft.chapterId == nil ? "正式章节已不可用" : "已发布" : "草稿")).font(.subheadline)
                                    if let chapterID = draft.chapterId {
                                        NavigationLink("阅读已发布章节") { SavedChapterDestination(novelID: model.session.novelId, chapterID: chapterID) }
                                    }
                                    if !draft.sessionId.isEmpty {
                                        NavigationLink("打开创作对话") { AgentOutlineConversationDestination(model: model, sessionID: draft.sessionId) }
                                    }
                                }
                            }
                        }
                        AgentPanelFact(title: "本章目标", value: chapter.goal)
                        AgentPanelFact(title: "情节步骤", value: chapter.beats)
                        Button("选作章节计划") { chosen = index }
                            .buttonStyle(AgentPanelButtonStyle(prominent: chosen == index))
                            .accessibilityAddTraits(chosen == index ? .isSelected : [])
                            .disabled(!model.canChangeChapterPlan)
                    }.padding(.vertical, 10)
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("\(index + 1). \(chapter.title)").font(serifFont(.headline, .medium))
                            .foregroundStyle(ReadingSpace.ink)
                        Text(chosen == index ? "已选择，等待确认" : chapter.progress?.label ?? chapter.goal)
                            .font(.caption).foregroundStyle(ReadingSpace.profileMuted).lineLimit(2)
                    }.frame(minHeight: 44)
                }.readingSpaceEntrance(index)
            }
        }
        .disabled(busy || loading)
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 24) {
            if stale {
                AgentPanelNotice("已保存的大纲发生变化，当前编辑仍保留。放弃编辑后可查看新版本。", isError: true)
            }
            ForEach(draft.indices, id: \.self) { index in
                AgentPanelSection("大纲第 \(index + 1) 章") {
                    ForEach(Field.allCases, id: \.self) { field in
                        let value = text(index, field)
                        AgentInputField(field.label) {
                            TextField(field.label, text: value, axis: .vertical)
                                .lineLimit(field == .title ? 1...3 : 2...6)
                        }
                        if value.wrappedValue.utf16.count > field.limit {
                            AgentPanelNotice("\(field.label)最多 \(field.limit) 字。", isError: true)
                        }
                    }
                    if draft.count > 3 {
                        Button("移除这一章") { draft.remove(at: index) }.buttonStyle(AgentPanelButtonStyle())
                    }
                }
            }
            if draft.count < 5 {
                Button("添加一章", systemImage: "plus") { draft.append(.init()) }.buttonStyle(AgentPanelButtonStyle())
            }
            AppAdaptiveRow(spacing: 12) {
                Button("放弃编辑") { discardOutline = true }
                    .buttonStyle(AgentPanelButtonStyle())
                    .confirmationDialog("放弃未保存的大纲修改？", isPresented: $discardOutline, titleVisibility: .visible) {
                        Button("放弃修改", role: .destructive) { editing = false; error = nil }
                        Button("继续编辑", role: .cancel) {}
                    }
                Button("保存大纲") {
                    Task {
                        await write {
                            let saved = try await model.api.saveOutline(model.sessionID, chapters: draft, revision: revision)
                            guard model.isCurrentAccount else { return }
                            outline = saved
                            editing = false
                        }
                    }
                }.buttonStyle(AgentPanelButtonStyle(prominent: true))
                    .disabled(!valid || stale)
            }
        }.disabled(busy || loading)
    }

    private func text(_ index: Int, _ field: Field) -> Binding<String> {
        Binding(get: { draft.indices.contains(index) ? draft[index][keyPath: field.path] : "" },
                set: { if draft.indices.contains(index) { draft[index][keyPath: field.path] = $0 } })
    }

    private func edit() {
        revision = outline?.revision ?? 0
        draft = outline?.chapters ?? Array(repeating: AIAgentOutlineChapter(), count: 3)
        editing = true
    }

    private func load() async {
        guard model.isCurrentAccount else { return }
        loading = true
        error = nil
        chosen = nil
        defer { loading = false }
        do {
            let value = try await model.api.outline(model.sessionID)
            if model.isCurrentAccount, !Task.isCancelled { outline = value }
        } catch {
            if model.isCurrentAccount, !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
        }
    }

    private func write(_ operation: () async throws -> Void) async {
        guard !busy, !loading, model.isCurrentAccount else { return }
        busy = true
        error = nil
        defer { busy = false }
        do { try await operation() }
        catch { if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) } }
    }
}

enum PlanTextField: String, CaseIterable, Identifiable {
    case title, goal, beats, characters, ending, constraints

    var id: String { rawValue }
    var title: String {
        switch self {
        case .title: "章节标题"
        case .goal: "章节目标"
        case .beats: "情节步骤"
        case .characters: "人物变化"
        case .ending: "结尾悬念"
        case .constraints: "约束"
        }
    }
    var keyPath: WritableKeyPath<AIAgentChapterPlanInput, String> {
        switch self {
        case .title: \.title
        case .goal: \.goal
        case .beats: \.beats
        case .characters: \.characters
        case .ending: \.ending
        case .constraints: \.constraints
        }
    }
    var required: Bool { self == .title || self == .goal || self == .beats }
    var limit: Int {
        switch self {
        case .title: 200
        case .beats: 4000
        default: 1200
        }
    }
}

extension AIAgentChapterPlanInput {
    func displayValue(for field: PlanTextField) -> String {
        let value = self[keyPath: field.keyPath]
        return value.isEmpty ? "尚未决定" : value
    }
}

private struct AgentOutlineConversationDestination: View {
    let model: AdminAIAgentConversationModel
    let sessionID: String
    @State private var session: AIAgentSession?
    @State private var error: String?
    var body: some View {
        Group {
            if let session {
                BookConversationMode(session: session, userID: model.userID, token: model.api.token,
                    onOpenContinuation: { self.session = $0 }).id(session.id)
            } else if let error { AgentPanelNotice(error, isError: true) }
            else { AppLoadingState("读取创作对话…", skeleton: .rows) }
        }.task(id: sessionID) {
            do { let result = try await model.api.detail(sessionID)
                if model.isCurrentAccount, !Task.isCancelled { session = result.session }
            } catch { if model.isCurrentAccount, !Task.isCancelled { self.error = AppCopy.friendlyError(error) } }
        }
    }
}
