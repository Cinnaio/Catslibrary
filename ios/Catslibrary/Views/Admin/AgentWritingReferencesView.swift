import SwiftUI
import UIKit
import UniformTypeIdentifiers
import CatslibraryCore

extension EnvironmentValues {
    /// 仅给服务端允许查阅的作品补充封面版本与章数。
    @Entry var creationBookIndex: [AdminNovelSummary] = []
}

struct ConversationReferenceSeed: Identifiable {
    let id = UUID()
    let text: String
    var evidenceID: String? = nil
    var isDraft = false
    var title: String { ConversationReferencePolicy.title(for: text) }
}

struct AgentWritingReferencesView: View {
    let model: AdminAIAgentConversationModel
    var seed: ConversationReferenceSeed? = nil
    var startsWithLookup = false
    var startsWithPassage = false
    var onApply: () -> Void = {}
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var route: ReferenceRoute?
    @State private var detent: PresentationDetent = .large
    @Environment(\.dismiss) private var dismiss
    @State private var references: [AIAgentWritingReference] = []
    @State private var selected: [AIAgentWritingReference] = []
    @State private var choice = AIAgentReferenceSelection(ids: [])
    @State private var query = ""
    @State private var targetTitle = ""
    @State private var hasMore = false
    @State private var loading = false
    @State private var busy = false
    @State private var initialized = false
    @State private var error: String?
    @State private var requestID = UUID()
    @State private var importing = false
    @State private var editing: ReferenceDraft?
    @State private var removing: AIAgentWritingReference?
    private var blocked: Bool { !initialized || busy || loading || !model.canChangeChapterPlan }
    private var characters: Int { selected.reduce(0) { $0 + ($1.title + $1.content + $1.usage + $1.tags.joined(separator: " ")).utf16.count } }

    @State private var reviewingSource = false
    @State private var showingSourceDetail = false
    @State private var discardSelection = false
    private var directSource: ReferenceRoute? {
        guard model.supportsCrossBook, !reviewingSource else { return nil }
        if startsWithPassage { return .passage }
        return startsWithLookup ? .library : nil
    }
    private var selectionChanged: Bool {
        initialized && (selected.map(\.id) != model.selectedReferences.map(\.id)
            || choice != (model.referenceSelection ?? .init(ids: [])))
    }

    var body: some View {
        NavigationStack {
            if let directSource {
                source(directSource)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("取消") { dismiss() }.disabled(busy)
                        }
                    }
                    .onAppear {
                        initializeSelection()
                        detent = directSource == .library && !typeSize.isAccessibilitySize ? .medium : .large
                    }
            } else {
                referenceList
            }
        }
        .onChange(of: showingSourceDetail) { _, visible in
            if !visible && (directSource ?? route) == .library && !typeSize.isAccessibilitySize {
                detent = .medium
            }
        }
        .interactiveDismissDisabled(busy || route != nil || showingSourceDetail || selectionChanged)
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
    }

    private func initializeSelection() {
        guard !initialized else { return }
        selected = model.selectedReferences
        choice = model.referenceSelection ?? .init(ids: [])
        initialized = true
        if let seed {
            var draft = ReferenceDraft()
            draft.title = seed.title
            draft.content = seed.text
            draft.selectAfterSave = true
            editing = draft
        }
    }

    private func closeReferences() {
        guard !busy, route == nil, !showingSourceDetail else { return }
        if selectionChanged { discardSelection = true } else { dismiss() }
    }

    private var referenceList: some View {
        AgentSelectionList("写作参考", detail: "勾选要使用的材料，点标题查看原文。") {
            if let error { AgentPanelNotice(error, isError: true) }
            if let selectedTarget = choice.target {
                if !targetTitle.isEmpty { Text(targetTitle).font(.headline) }
                Text(selectedTarget.quote.map { String($0.prefix(100)) } ?? "已选整章，仅下一次发送生效。")
                    .font(.footnote).lineLimit(3)
            }
            if choice.scope == "book" {
                AgentPanelNotice("发送时会替换本书新对话的默认参考。")
            }
            if !model.canChangeChapterPlan { AgentPanelNotice("请先等待回复完成，或核对待重试消息。") }
            if seed != nil && selected.count >= 6 {
                AgentPanelNotice("已选满 6 份。如需更换，请先取消一份，再从参考库勾选。")
            }
            if !selected.isEmpty {
                Section("已选参考 · \(selected.count)") {
                    ForEach(selected) { item in
                        HStack {
                            Text(item.title).frame(maxWidth: .infinity, alignment: .leading)
                            Button("取消选择") { selected.removeAll { $0.id == item.id } }.disabled(blocked)
                        }.frame(minHeight: 44)
                    }
                }
            }
            if model.supportsCrossBook {
                DisclosureGroup {
                    scopeSettings
                } label: {
                    LabeledContent("参考设置", value: scopeSummary)
                }.disabled(blocked)
                if choice.browse == true {
                    Text("本轮允许查阅其他作品").font(.footnote).foregroundStyle(AppTheme.primary)
                }
            } else {
                Toggle("持续用于当前对话", isOn: Binding(get: { choice.scope == "session" },
                    set: { choice.scope = $0 ? "session" : "turn" })).disabled(blocked)
            }
            if loading && references.isEmpty && projectItems.isEmpty { AppLoadingState("读取参考库…", skeleton: .rows) }
            if !projectItems.isEmpty {
                Section("项目参考") {
                    ForEach(projectItems) { item in referenceRow(item, personal: false) }
                }
            }
            Section {
                ForEach(Array(references.enumerated()), id: \.element.id) { index, item in
                    referenceRow(item, personal: true)
                        .readingSpaceEntrance(index)
                        .swipeActions(allowsFullSwipe: false) {
                            Button("移除") { removing = item }.tint(AppTheme.danger).disabled(blocked)
                            if item.source == nil {
                                Button("编辑") { editing = ReferenceDraft(item) }.disabled(blocked)
                            }
                        }
                }
                if !loading && references.isEmpty && projectItems.isEmpty {
                    Text(query.isEmpty ? "点右上角加号，新建第一份参考。" : "没有匹配的参考。").foregroundStyle(.secondary)
                }
                if hasMore { Button("加载更多") { Task { await load(more: true) } }.disabled(loading || busy) }
            } header: { Text("个人参考库") } footer: {
                Text("个人参考可跨作品使用，发送时读取最新版本，已提交任务保留快照。")
            }
        }
        .animation(reduceMotion ? nil : AppMotion.state, value: query)
        .searchable(text: $query, prompt: "名称、标签或正文")
        .refreshable { if !busy { await load() } }
        .safeAreaInset(edge: .bottom) { selectionBar }
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("关闭", action: closeReferences).disabled(busy) }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("新建参考", systemImage: "square.and.pencil") { editing = ReferenceDraft() }
                    if model.supportsCrossBook {
                        Button("从本书选择原文", systemImage: "book") { route = .passage }
                        Button("从其他作品选原文", systemImage: "books.vertical") { route = .library }
                    }
                    Button("导入文档", systemImage: "doc") { importing = true }
                } label: {
                    AppNavigationIcon("添加参考", systemName: "plus")
                }
                .disabled(blocked)
            }
        }
        .onChange(of: route) { _, destination in
            detent = destination == .library && !typeSize.isAccessibilitySize ? .medium : .large
        }
        .navigationDestination(item: $route) { destination in
            source(destination)
        }
        .task(id: query) {
            initializeSelection()
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            await load()
        }
        .fileImporter(isPresented: $importing,
                      allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText]) { result in
            do {
                let url = try result.get()
                var draft = ReferenceDraft()
                draft.content = try ConversationMaterial.readDocument(url)
                draft.title = String(url.deletingPathExtension().lastPathComponent.prefix(100))
                draft.selectAfterSave = true
                editing = draft
            } catch { self.error = "请选择不超过 256 KB 的 UTF-8 文本文件。" }
        }
        .sheet(item: $editing) { draft in
            AgentWritingReferenceEditor(model: model, original: draft) { reference in
                if let index = selected.firstIndex(where: { $0.id == reference.id }) {
                    selected[index] = reference
                } else if draft.selectAfterSave, selected.count < 6 {
                    selected.append(reference)
                }
                Task { await load() }
            }
        }
        .confirmationDialog("移除这份写作参考？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { item in
            Button("移除「\(item.title)」", role: .destructive) { Task { await remove(item) } }
            Button("取消", role: .cancel) {}
        } message: { _ in Text("已提交任务中的参考快照仍然保留。") }
        .accessibilityAction(.escape) { closeReferences() }
        .confirmationDialog("放弃本次参考选择？", isPresented: $discardSelection, titleVisibility: .visible) {
            Button("放弃选择", role: .destructive) { dismiss() }
            Button("继续选择", role: .cancel) {}
        }
    }

    private func source(_ destination: ReferenceRoute) -> some View {
        AgentReferenceSource(model: model, choice: $choice, busy: $busy, route: destination, detent: $detent, showingDetail: $showingSourceDetail,
                             finish: { title in
                                 if let title { targetTitle = title }
                                 showingSourceDetail = false
                                 reviewingSource = true
                                 detent = .large
                                 route = nil
                             }) { card in
            references.removeAll { $0.id == card.id }
            references.insert(card, at: 0)
            if let index = selected.firstIndex(where: { $0.id == card.id }) { selected[index] = card }
            else if selected.count < 6 { selected.append(card) }
            else { error = "已保存到个人参考库。请先减少选择再勾选。" }
        }
    }

    private var projectItems: [AIAgentWritingReference] {
        model.projectReferences.filter {
            query.isEmpty || ($0.title + $0.usage + $0.content + $0.tags.joined()).localizedCaseInsensitiveContains(query)
        }
    }

    private var selectionBar: some View {
        AppAdaptiveRow(spacing: 12) {
            Text(characters > 24000 ? "超出 \(characters - 24000) 字，请减少选择" : "已选 \(selected.count)/6 · \(characters)/24000 字")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(characters > 24000 ? AppTheme.danger : ReadingSpace.profileMuted)
                .accessibilityHint(characters > 24000 ? "参考内容超过本轮容量，请减少选择" : "")
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("使用参考") {
                model.selectReferences(selected, scope: choice.scope, options: choice)
                onApply()
                dismiss()
            }
            .buttonStyle(.borderedProminent).tint(AppTheme.primary).controlSize(.large)
            .disabled(blocked || characters > 24000)
        }
        .padding(.horizontal, 20).padding(.vertical, 10)
        .background(.bar)
    }

    private func referenceRow(_ item: AIAgentWritingReference, personal: Bool) -> some View {
        let checked = selected.contains { $0.id == item.id }
        let unavailable = item.sourceUnavailable == true || item.source?.novelId == model.session.novelId
        return HStack(alignment: .top, spacing: 8) {
            Button {
                if checked { selected.removeAll { $0.id == item.id } }
                else { selected.append(item) }
            } label: {
                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                    .font(.title3).frame(width: 44, height: 44)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(item.title)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .disabled(blocked || (!checked && (unavailable || selected.count >= 6)))
            DisclosureGroup {
                if unavailable { AgentPanelNotice("原章已变化、不可用或来自本书，请重新查阅。", isError: true) }
                Text(verbatim: item.content).textSelection(.enabled).lineSpacing(5)
                if !item.usage.isEmpty { AgentPanelFact(title: "使用说明", value: item.usage) }
                if personal {
                    HStack {
                        if item.source == nil { Button("编辑") { editing = ReferenceDraft(item) } }
                        Button("移除", role: .destructive) { removing = item }
                    }.buttonStyle(.borderless).disabled(blocked)
                }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.title).font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                    Text(unavailable ? "需重新查阅" : (item.tags + ["\(item.content.utf16.count) 字"]).joined(separator: " · "))
                        .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                }.frame(minHeight: 44)
            }
        }
    }

    private var scopeSummary: String {
        let names = ["turn": "仅本轮", "session": "当前对话", "book": "本书长期", "chapter": "指定章节", "passage": "指定选段"]
        return (choice.reviewOnly == true ? "只读审阅 · " : "") + (names[choice.scope] ?? "选择范围")
    }

    private var scopeSettings: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle("本轮允许助手按要求查阅其他作品", isOn: Binding(get: { choice.browse == true },
                set: { choice.browse = $0 ? true : nil }))
            AgentPanelNotice("查书最多三本，节选合计 6000 字。发送后模型可看到所选资料和查阅结果，工具对话可能增加用量。")
            Menu {
                Button("仅本轮") { reset("turn") }
                Button("当前对话") { reset("session") }
                Button("本书长期") { reset("book") }
            } label: {
                Label(scopeSummary, systemImage: "chevron.up.chevron.down").frame(minHeight: 44)
            }
            if choice.scope == "book" {
                AgentPanelNotice("发送时替换当前对话和本书以后新对话的默认选择，清空后发送可停用。其他已有对话保留原选择。")
            }
            if choice.target != nil {
                AgentPanelNotice("仅下一次发送生效。改写建议由你确认后采纳。")
            }
        }
    }
    private func reset(_ scope: String) {
        choice.scope = scope
        targetTitle = ""
        choice.target = nil
        choice.reviewOnly = nil
        choice.bookRevision = scope == "book" ? (model.session.bookReferenceRevision ?? 0) : nil
    }

    @MainActor private func load(more: Bool = false) async {
        guard model.isCurrentAccount else { return }
        let request = UUID(); requestID = request; loading = true; error = nil
        defer { if requestID == request { loading = false } }
        let term = query
        do {
            let page = try await model.api.writingReferences(query: term, offset: more ? references.count : 0)
            guard model.isCurrentAccount, requestID == request, query == term, !Task.isCancelled else { return }
            references = more ? references + page.references.filter { item in !references.contains { $0.id == item.id } } : page.references
            hasMore = page.hasMore
            selected = selected.map { old in page.references.first { $0.id == old.id } ?? old }
        } catch { if model.isCurrentAccount, requestID == request, !Task.isCancelled { self.error = AppCopy.friendlyError(error) } }
    }
    @MainActor private func remove(_ item: AIAgentWritingReference) async {
        guard !blocked else { return }; busy = true; defer { busy = false }
        do {
            try await model.api.removeWritingReference(item)
            guard model.isCurrentAccount else { return }
            selected.removeAll { $0.id == item.id }; await load()
        } catch { if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) } }
    }
}

private struct ReferenceDraft: Identifiable, Equatable {
    let id = UUID()
    var selectAfterSave = false
    var referenceID: String?
    var revision: Int?
    var title = ""
    var tags = ""
    var content = ""
    var usage = ""
    init() {}
    init(_ reference: AIAgentWritingReference) {
        referenceID = reference.id; revision = reference.revision; title = reference.title
        tags = reference.tags.joined(separator: "、"); content = reference.content; usage = reference.usage
    }
    var tagList: [String] { Array(Set(tags.components(separatedBy: CharacterSet(charactersIn: "、,，\n")).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted() }
    var valid: Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && title.utf16.count <= 100
            && !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && ConversationReferencePolicy.fitsPersonalLibrary(content)
            && usage.utf16.count <= 1000 && tagList.count <= 12 && tagList.allSatisfy { $0.utf16.count <= 32 }
    }
}
private struct AgentWritingReferenceEditor: View {
    let model: AdminAIAgentConversationModel
    let original: ReferenceDraft
    let onSaved: (AIAgentWritingReference) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ReferenceDraft()
    @State private var busy = false
    @State private var error: String?
    @State private var discard = false
    @State private var initialized = false
    private var changed: Bool { initialized && draft != original }

    private func cancel() {
        guard !busy else { return }
        if changed { discard = true } else { dismiss() }
    }

    var body: some View {
        NavigationStack {
            AgentSelectionList(original.referenceID == nil ? "新建写作参考" : "编辑写作参考") {
                if let error { AgentPanelNotice(error + " 编辑内容仍保留；版本冲突时可放弃编辑后重新读取核对。", isError: true) }
                if original.selectAfterSave {
                    AgentPanelNotice("保存到个人参考库后，请核对已选参考和使用范围，再点「使用选中参考」。")
                    if !ConversationReferencePolicy.fitsPersonalLibrary(draft.content) {
                        AgentPanelNotice("材料较长，请选留 8000 字以内的内容。", isError: true)
                    }
                }
                AgentInputField("名称 · 最多 100 字") { TextField("参考名称", text: $draft.title) }
                AgentInputField("标签 · 最多 12 个，每个 32 字") { TextField("以顿号分隔", text: $draft.tags) }
                AgentInputField("参考正文 · 最多 8000 字") { TextField("写下可复用的材料", text: $draft.content, axis: .vertical).lineLimit(6...18) }
                AgentInputField("使用说明 · 最多 1000 字") { TextField("说明想借鉴的方面", text: $draft.usage, axis: .vertical).lineLimit(3...6) }
            }.disabled(busy)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", action: cancel).disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(!draft.valid || busy || !model.canChangeChapterPlan)
                }
            }
            .onAppear { if !initialized { draft = original; initialized = true } }
            .interactiveDismissDisabled(busy || changed)
            .accessibilityAction(.escape) { cancel() }
            .confirmationDialog("放弃未保存的编辑？", isPresented: $discard, titleVisibility: .visible) {
                Button("放弃编辑", role: .destructive) { dismiss() }; Button("继续编辑", role: .cancel) {}
            }
        }
    }
    @MainActor private func save() async {
        guard draft.valid, !busy, model.canChangeChapterPlan else { return }
        busy = true; defer { busy = false }; error = nil
        do {
            let reference = try await model.api.saveWritingReference(id: draft.referenceID, title: draft.title, tags: draft.tagList, content: draft.content, usage: draft.usage, revision: draft.revision)
            guard model.isCurrentAccount else { return }; onSaved(reference); dismiss()
        } catch { if model.isCurrentAccount { self.error = AppCopy.friendlyError(error) } }
    }
}

private enum ReferenceRoute: Hashable { case passage, library }

private struct AgentReferenceSource: View {
    struct Book: Decodable, Identifiable, Sendable { let id, title, author: String }
    struct Books: Decodable, Sendable { let books: [Book] }
    struct Hit: Decodable, Identifiable, Sendable {
        let id, novelId, chapterId, title, book, excerpt, revision: String
        let offset: Int
    }
    struct Preview: Decodable, Sendable { let sources: [Hit]; let style: String? }
    struct Saved: Decodable, Sendable { let reference: AIAgentWritingReference }
    struct Target: Decodable, Identifiable, Sendable {
        let id, kind, title: String

        // 接口给原题加了目录序号。仅折叠相同章号，保留与目录序号不同的原题。
        var displayTitle: String {
            guard kind == "chapter", let separator = title.range(of: " · ") else { return title }
            let prefix = String(title[..<separator.lowerBound])
            let name = title[separator.upperBound...]
            guard name.hasPrefix(prefix) else { return title }
            let remaining = name.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)
            return remaining.isEmpty ? prefix : prefix + " · " + remaining
        }
    }
    struct Options: Decodable, Sendable { let targets: [Target] }
    struct Original: Decodable, Sendable { let revision, content, title: String }
    let model: AdminAIAgentConversationModel
    @Binding var choice: AIAgentReferenceSelection
    @Binding var busy: Bool
    let route: ReferenceRoute
    @Binding var detent: PresentationDetent
    @Environment(\.creationBookIndex) private var bookIndex
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var showingDetail: Bool
    let finish: (String?) -> Void
    let saved: (AIAgentWritingReference) -> Void
    @State private var discardDetail = false
    private var detailChanged: Bool { !quote.isEmpty || !keep.isEmpty || !avoid.isEmpty }

    private func leaveDetail() {
        guard !busy else { return }
        if detailChanged { discardDetail = true } else { showingDetail = false }
    }
    @State private var kind = "chapter"
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var searching = true
    @State private var loadedFilter: String?
    @State private var books: [Book] = []
    @State private var book: Book?
    @State private var mode = "scenes"
    @State private var query = ""
    @State private var related = ""
    @State private var ordinal = "1"
    @State private var preview: Preview?
    @State private var keep = ""
    @State private var avoid = ""
    @State private var filter = ""
    @State private var targets: [Target] = []
    @State private var target: Target?
    @State private var original: Original?
    @State private var quote = ""
    @State private var notice = ""
    @State private var failure: String?
    private var chapterMode: Bool { mode == "style" || mode == "lookup" }
    private var endpoint: String { AdminAgentAPI.path(model.sessionID) + "/references" }

    var body: some View {
        AgentSelectionList(route == .passage ? "添加本书选段" : "选择小说",
                           detail: route == .passage ? model.session.novelTitle : "选择要查阅的其他作品。") {
            if route == .passage {
                if typeSize.isAccessibilitySize {
                    kindPicker.pickerStyle(.menu)
                } else {
                    kindPicker.pickerStyle(.segmented).listRowBackground(Color.clear)
                }
            }
            status
            if searching && loadedFilter != filter { AppLoadingState("正在搜索…", skeleton: route == .passage ? .chapters : .books) }
            else if route == .passage { targetRows }
            else { bookRows }
        }
        .animation(reduceMotion ? nil : AppMotion.state, value: filter)
        .animation(reduceMotion ? nil : AppMotion.state, value: kind)
        .searchable(text: $filter, prompt: route == .passage ? "章名、章号或草稿名" : "搜索书名 / 作者")
        .task(id: filter) { await search() }
        .refreshable { await search() }
        .disabled(busy || !model.canChangeChapterPlan)
        .navigationBarBackButtonHidden(busy)
        .navigationDestination(isPresented: $showingDetail) {
            AgentSelectionList(route == .passage ? "选择原文" : "查阅片段",
                               detail: route == .passage ? (target?.displayTitle ?? "") : (book?.title ?? "")) {
                status
                if route == .passage { passageDetail }
                else { bookControls }
            }
            .disabled(busy || !model.canChangeChapterPlan)
            .navigationBarBackButtonHidden(busy || detailChanged)
            .toolbar {
                if detailChanged {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("返回", action: leaveDetail).disabled(busy)
                    }
                }
            }
            .accessibilityAction(.escape) { leaveDetail() }
            .confirmationDialog("放弃未保存的选段或说明？", isPresented: $discardDetail, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) { showingDetail = false }
                Button("继续编辑", role: .cancel) {}
            }
        }
    }

    private var kindPicker: some View {
        Picker("来源", selection: $kind) {
            Text("已发布章节").tag("chapter")
            Text("草稿").tag("draft")
        }
    }

    @ViewBuilder private var status: some View {
        if busy { AppLoadingState("正在读取…", placement: .inline) }
        if let failure { AgentPanelNotice(failure, isError: true) }
        if !notice.isEmpty { AgentPanelNotice(notice) }
    }

    @State private var searchID = UUID()

    @MainActor private func search() async {
        guard !showingDetail, model.isCurrentAccount, !busy else { return }
        let request = UUID()
        searchID = request
        let term = filter
        searching = true
        failure = nil
        notice = ""
        if loadedFilter != term {
            targets = []
            books = []
            loadedFilter = nil
        }
        defer { if searchID == request { searching = false } }
        do {
            if !term.isEmpty && loadedFilter != term { try await Task.sleep(for: .milliseconds(250)) }
            guard model.isCurrentAccount, searchID == request else { return }
            if route == .passage {
                let result: Options = try await post(["action": "targets", "query": term])
                guard model.isCurrentAccount, !Task.isCancelled, searchID == request, term == filter else { return }
                targets = result.targets
            } else {
                let result: Books = try await AdminAPI.parityRequest("GET", "/api/ai/agent/library/books?" + HomeView.query(["q": term]), token: model.api.token)
                guard model.isCurrentAccount, !Task.isCancelled, searchID == request, term == filter else { return }
                books = result.books.filter { $0.id != model.session.novelId }
            }
            loadedFilter = term
        } catch {
            if !Task.isCancelled, model.isCurrentAccount, searchID == request { failure = AppCopy.friendlyError(error) }
        }
    }

    @ViewBuilder private var targetRows: some View {
        let items = targets.filter { $0.kind == kind }
        if items.isEmpty && failure == nil { Text("没有匹配的正文。").foregroundStyle(.secondary) }
        Section {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                Button {
                    perform {
                        let text: Original = try await post(["action": "text", "kind": item.kind, "id": item.id])
                        target = item
                        original = text
                        quote = ""
                        showingDetail = true
                    }
                } label: {
                    Text(item.displayTitle)
                        .font(serifFont(.headline, .medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .readingSpaceEntrance(index)
            }
        } footer: {
            Text("每类最多显示 20 条匹配结果，可搜索其他章节或草稿。")
        }
    }

    @ViewBuilder private var passageDetail: some View {
        if let target, let original {
            ReferenceOriginal(text: original.content, quote: $quote)
                .frame(height: 300)
            AgentInputField("指定选段") {
                TextField("选中上方原文，或粘贴连续文字", text: $quote, axis: .vertical)
                    .lineLimit(2...8)
            }
            AppAdaptiveRow(spacing: 12) {
                if !quote.isEmpty { Button("清除选段") { quote = "" } }
                Text("留空使用整章 · \(quote.utf16.count) / 6000")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            Button(quote.isEmpty ? "只读审阅本章" : "只读审阅选段") { apply(target, original, review: true) }
            Button(quote.isEmpty ? "限定改写本章" : "限定改写选段") { apply(target, original, review: false) }
        }
    }

    private func apply(_ item: Target, _ text: Original, review: Bool) {
        let original = text.content as NSString
        let match = original.range(of: quote, options: .literal)
        let unique = match.location != NSNotFound && match.location == original.range(of: quote, options: [.literal, .backwards]).location
        guard quote.utf16.count <= 6000, quote.isEmpty || (!quote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && unique) else {
            failure = "请复制正文中能唯一定位的连续原文，最多 6000 字。"
            return
        }
        choice.scope = quote.isEmpty ? "chapter" : "passage"
        choice.bookRevision = nil
        choice.target = .init(kind: item.kind, id: item.id, revision: text.revision, quote: quote.isEmpty ? nil : quote)
        choice.reviewOnly = review ? true : nil
        failure = nil
        finish(item.displayTitle)
    }

    @ViewBuilder private var bookRows: some View {
        if books.isEmpty && failure == nil { Text("搜索书名或作者，查找其他作品。").foregroundStyle(.secondary) }
        ForEach(Array(books.enumerated()), id: \.element.id) { index, item in
            let metadata = bookIndex.first { $0.id == item.id }
            AgentNovelPickerRow(id: item.id, title: item.title, author: item.author,
                                updatedAt: metadata?.updatedAt, chapterCount: metadata?.chapterCount) {
                detent = .large
                book = item
                preview = nil
                failure = nil
                notice = ""
                keep = ""
                avoid = ""
                showingDetail = true
            }.readingSpaceEntrance(index)
        }
    }

    @ViewBuilder private var bookControls: some View {
        if let book {
            Picker("查阅方式", selection: $mode) {
                Text("人物").tag("scenes")
                Text("情节").tag("plot")
                Text("文风").tag("style")
                Text("按章").tag("lookup")
            }.pickerStyle(.menu)
            .onChange(of: mode) { _, _ in preview = nil }
            .onChange(of: [query, related, ordinal]) { _, _ in preview = nil }
            if chapterMode {
                AgentInputField("目录序号") { TextField("从 1 开始", text: $ordinal).keyboardType(.numberPad) }
            } else {
                AgentInputField(mode == "scenes" ? "人物姓名" : "铺垫关键词") { TextField("关键词", text: $query) }
                AgentInputField(mode == "scenes" ? "关系对象或处境" : "后果关键词") { TextField("可留空", text: $related) }
            }
            Button("查阅片段") {
                perform {
                    let result: Preview = try await post(["action": "preview", "novelId": book.id, "mode": mode,
                        "query": chapterMode ? "" : query, "related": chapterMode ? "" : related, "ordinal": chapterMode ? (Int(ordinal) ?? -1) : 0])
                    preview = result
                    if result.sources.isEmpty { notice = "未找到原文，请换个词或指定目录序号。" }
                }
            }
        }
        if let preview, !preview.sources.isEmpty {
            if let style = preview.style { Text(verbatim: style).textSelection(.enabled) }
            AgentInputField("想借鉴什么") { TextField("例如替人留台阶", text: $keep, axis: .vertical) }
            AgentInputField("排除项") { TextField("不要带入什么", text: $avoid, axis: .vertical) }
            ForEach(Array(preview.sources.enumerated()), id: \.element.id) { index, hit in
                VStack(alignment: .leading, spacing: 12) {
                    Text("《" + hit.book + "》 · " + hit.title).font(.headline)
                    Text(verbatim: hit.excerpt).textSelection(.enabled)
                    Button("保存并选用这段") { save(hit) }
                        .buttonStyle(AgentPanelButtonStyle()).disabled(keep.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }.readingSpaceEntrance(index)
            }
        }
    }
    private func save(_ hit: Hit) {
        perform {
            let source: [String: Any] = ["novelId": hit.novelId, "chapterId": hit.chapterId, "revision": hit.revision,
                "offset": hit.offset, "keep": keep, "avoid": avoid]
            let result: Saved = try await post(["action": "save", "source": source])
            saved(result.reference)
            finish(nil)
        }
    }
    @MainActor private func post<T: Decodable & Sendable>(_ body: [String: Any]) async throws -> T {
        let result: T = try await AdminAPI.parityRequest("POST", endpoint, body: body, token: model.api.token)
        guard model.isCurrentAccount else { throw CancellationError() }
        return result
    }
    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy, model.canChangeChapterPlan, model.isCurrentAccount else { return }
        busy = true
        failure = nil
        notice = ""
        Task { @MainActor in
            defer { busy = false }
            do { try await operation() }
            catch { if model.isCurrentAccount { failure = AppCopy.friendlyError(error) } }
        }
    }
}

/// Keep the source immutable. Only an explicit selection replaces the editable excerpt.
private struct ReferenceOriginal: UIViewRepresentable {
    let text: String
    @Binding var quote: String

    func makeCoordinator() -> Coordinator { Coordinator(quote: $quote) }
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.backgroundColor = .clear
        view.delegate = context.coordinator
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.quote = $quote
        if view.text != text { view.text = text }
        if quote.isEmpty && view.selectedRange.length > 0 { view.selectedRange = NSRange(location: 0, length: 0) }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var quote: Binding<String>
        init(quote: Binding<String>) { self.quote = quote }
        func textViewDidChangeSelection(_ view: UITextView) {
            guard let range = view.selectedTextRange, !range.isEmpty, let value = view.text(in: range) else { return }
            quote.wrappedValue = value
        }
    }
}
