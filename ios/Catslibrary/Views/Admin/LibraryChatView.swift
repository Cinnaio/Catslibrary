import SwiftUI
import CatslibraryCore

private struct LibraryProject: Decodable, Equatable {
    var title = ""
    var author = ""
    var characters = ""
    var world = ""
    var plot = ""
    var preferences = ""
    var revision = 0
    var sessionId: String?
    var fields: [String: String] {
        ["title": title, "author": author, "characters": characters,
         "world": world, "plot": plot, "preferences": preferences]
    }
}
private struct ProjectResult: Decodable {
    let project: LibraryProject
    let session: AIAgentSession?
}

private struct LibraryPlan: Decodable {
    var keep = ""
    var avoid = ""
    var scope = ""
    var days = 0
    var expiresAt: Double = 0
}
struct LibrarySession: Decodable, Identifiable {
    let id, title: String
    let workspaceId: String?
    let updatedAt: Int64?
    var linkedSessionId: String? = nil
    fileprivate let plan: LibraryPlan?
    fileprivate let project: LibraryProject?
}
private struct LibrarySelection: Identifiable {
    let id, title: String
    var ordinal = ""
    var pin: LibraryPin? = nil
}
private struct LibraryTurn: Decodable, Identifiable {
    struct Source: Decodable, Identifiable {
        let id, book, title, excerpt, novelId: String
        let chapterId: String?
        let offset, endOffset: Int?
        let number: Int
    }
    struct Input: Decodable {
        struct Reference: Decodable {
            let novelId: String
            let ordinal: Int
            let pin: LibraryPin?
        }
        let selection: [Reference]
        let useLibrary: Bool
    }
    let cursor, taskId, question, status: String
    let materials: [String]?
    let hint: String?
    let answer, error, step: String?
    let sources: [Source]
    let selection: Input
    var id: String { taskId }
    var active: Bool { status == "queued" || status == "running" }
}

/// 不持久化对话正文、创作计划、项目内容和服务端能力开关。
struct SavedLibraryIndex: Codable {
    static let key = "creation-library"
    struct Row: Codable {
        let id, title: String
        let workspaceId: String?
        let updatedAt: Int64?
    }
    let rows: [Row]
    let projects: [LibraryWorkspace]

    init(_ index: LibraryHistory) {
        rows = index.sessions.map { Row(id: $0.id, title: $0.title, workspaceId: $0.workspaceId, updatedAt: $0.updatedAt) }
        projects = index.workspaces ?? []
    }

    var index: LibraryHistory {
        let sessions = rows.map {
            LibrarySession(id: $0.id, title: $0.title, workspaceId: $0.workspaceId, updatedAt: $0.updatedAt,
                           plan: nil, project: nil)
        }
        return LibraryHistory(sessions: sessions, workspaces: projects, librarySearchAvailable: nil)
    }
}

struct LibraryHistory: Decodable {
    let sessions: [LibrarySession]
    let workspaces: [LibraryWorkspace]?
    let librarySearchAvailable: Bool?
    var inspirationsAvailable: Bool? = nil
    var linkingAvailable: Bool? = nil

    func context(for session: LibrarySession) -> String {
        guard let id = session.workspaceId else { return "书库对话" }
        return workspaces?.first { $0.id == id }?.title ?? "创作项目"
    }
}

// Owned by the account-scoped workspace, so popping or replacing a chat keeps its draft.
@Observable final class LibraryChatDraft {
    var sendOnOpen = false
    var canAddReference: Bool { selection.count < 3 }
    var referenceLabel: String {
        guard allowSearch, !selection.isEmpty else { return "选择作品" }
        return "已引用 \(selection.count) 部作品"
    }
    var current: LibrarySession?
    var input = ""
    var quote: AIAgentQuote?
    var composedInput: String { quote?.composed(with: input) ?? input }
    fileprivate var selection: [LibrarySelection] = []
    var allowSearch = true
    var busy = false
    var requestID = UUID()
    var pending: Data?

    init(_ session: LibrarySession?) { current = session }
}

enum LibraryInputFocus: Hashable {
    case message
    case ordinal(String)
}

struct LibraryReferenceRows: View {
    @Bindable var message: LibraryChatDraft
    @FocusState.Binding var inputFocus: LibraryInputFocus?
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var verticalSize

    var body: some View {
        if message.allowSearch && !message.selection.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                if typeSize >= .xxxLarge || verticalSize == .compact {
                    ScrollView { referenceRows }
                        .scrollBounceBehavior(.basedOnSize)
                        .frame(maxHeight: verticalSize == .compact ? 88 : 160)
                } else {
                    referenceRows
                }
            } label: {
                Label(message.selection.count == 1 ? (message.selection.first?.title ?? "已引用作品") : message.referenceLabel,
                      systemImage: "books.vertical")
                    .font(.footnote).appTextLineLimit(1).frame(minHeight: 44)
                    .accessibilityHint("展开后可指定章节或移除引用")
            }
            .onChange(of: expanded) { _, value in
                if !value, case .ordinal = inputFocus { inputFocus = nil }
            }
        }
    }

    private var referenceRows: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach($message.selection) { $item in
                AppAdaptiveRow {
                    Text(item.title)
                        .foregroundStyle(ReadingSpace.ink)
                        .appTextLineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if item.pin != nil {
                        Text("已固定原文").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    } else {
                        TextField("目录序号（可选）", text: $item.ordinal)
                            .keyboardType(.numberPad)
                            .focused($inputFocus, equals: .ordinal(item.id))
                            .foregroundStyle(ReadingSpace.ink)
                            .frame(maxWidth: typeSize >= .xxxLarge ? .infinity : 145, minHeight: 44)
                            .accessibilityLabel("《\(item.title)》目录序号（可选）")
                    }
                    Button {
                        let id = item.id
                        if inputFocus == .ordinal(id) { inputFocus = nil }
                        message.selection.removeAll { $0.id == id }
                    } label: {
                        Text("移除").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(ReaderPanelInlineButtonStyle())
                    .accessibilityLabel("移除《\(item.title)》的引用")
                }
                .font(.subheadline)
            }
        }
    }
}

struct LibraryReferencePicker: View {
    let message: LibraryChatDraft
    let books: [AdminNovelSummary]
    let loadingBooks: Bool
    let booksError: String?
    let retryBooks: () -> Void

    var body: some View {
        AdminNovelPickerSheet(
            options: books,
            selection: .reference(Set(message.selection.map(\.id))),
            loading: loadingBooks,
            loadError: booksError,
            retry: retryBooks
        ) { book in
            guard !message.busy, message.canAddReference,
                  !message.selection.contains(where: { $0.id == book.id }) else { return }
            message.allowSearch = true
            message.selection.append(LibrarySelection(id: book.id, title: book.title))
        }
    }
}

struct LibraryChatView: View {
    @Bindable var message: LibraryChatDraft
    let startSearch: Bool
    let startNotebook: Bool
    let historyPresented: Bool
    let index: LibraryHistory?
    let reload: () async -> Void
    let books: [AdminNovelSummary]
    let loadingBooks: Bool
    let booksError: String?
    let retryBooks: () -> Void
    let didCreate: (LibrarySession) -> Void
    let didDelete: (String) -> Void
    @FocusState private var inputFocus: LibraryInputFocus?
    @State private var appeared = false
    private var current: LibrarySession? { message.current }
    private var busy: Bool { message.busy }
    private var searchAvailable: Bool { index?.librarySearchAvailable == true }
    private struct Page: Decodable { let session: LibrarySession; let turns: [LibraryTurn]; let more: Bool }
    private let root = "/api/ai/agent/library"
    let token: String
    let enter: (AIAgentSession) -> Void
    @State private var project = LibraryProject()
    @State private var reviewingFields = false
    @State private var working = LibraryProject()
    @State private var editingProject = false
    @State private var confirmBook = false
    @State private var excerpt = ""
    @State private var category = 0
    @State private var showingLaunch = false
    @State private var showingNotebook = false
    @State private var referenceSeed: ConversationReferenceSeed?
    @State private var expandedSources: Set<String> = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var reviewing = false
    @State private var proposedName = ""
    @State private var turns: [LibraryTurn] = []
    @State private var more = false
    @State private var plan: LibraryPlan?
    @State private var draft = LibraryPlan()
    @State private var editingPlan = false
    @State private var planReady = false
    private enum Tool { case reference, search, excerpt, document, notebook }
    @State private var material: ConversationMaterial?
    @State private var followsBottom = true
    @State private var awayFromEnd = false
    @State private var scrollPhase: ScrollPhase = .idle
    private var readingOverlay: Bool {
        historyPresented || toolsPresented || material != nil || showingNotebook || referenceSeed != nil ||
        showingLaunch || choosingTarget || editingProject || editingPlan || picking || searchingLibrary
    }
    @State private var choosingTarget = false
    @State private var selectedBook: AdminNovelSummary?
    @State private var linkedResult: AIAgentSession?
    private var linkedID: String? {
        guard let id = current?.id else { return nil }
        return index?.sessions.first(where: { $0.id == id })?.linkedSessionId
    }
    @State private var toolsPresented = false
    @State private var selectedTool: Tool?
    @State private var searchingLibrary = false
    @State private var picking = false
    @State private var error = ""
    @State private var title = ""
    @State private var rename = false
    @State private var remove = false
    private var active: Bool { turns.last?.active == true }
    private var path: String { root + "/sessions/" + (current?.id ?? "") }

    var body: some View {
        Group {
            VStack(spacing: 8) {
                transcript
                if !error.isEmpty {
                    AgentPanelNotice(error, isError: true)
                    Button("刷新") { Task { await refresh() } }.buttonStyle(AgentPanelButtonStyle())
                }
                composer
            }
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
            .tint(AppTheme.primary)
            .background(ReadingSpace.profilePaper)
            .readingSpaceNavigation(title: current == nil ? "助手" : "")
            .toolbar {
                if current != nil {
                    ToolbarItem(placement: .principal) { conversationMenu.disabled(busy) }
                }
            }
            .onChange(of: historyPresented) { _, visible in if visible { inputFocus = nil } }
            .task {
                if !appeared {
                    appeared = true
                    // Consume once, even if SwiftUI rebuilds the destination during navigation.
                    let sendOnOpen = message.sendOnOpen
                    message.sendOnOpen = false
                    if sendOnOpen && current == nil {
                        guard !message.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                        Task { await send() }
                        return
                    } else if startSearch && searchAvailable { searchingLibrary = true }
                    else if startNotebook && current != nil { showingNotebook = true }
                    else if current == nil { inputFocus = .message }
                }
                // A send may have begun in a previous presentation of this draft.
                while busy && !Task.isCancelled {
                    do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
                }
                if !Task.isCancelled { await read() }
            }
            .task(id: error.isEmpty ? turns.last?.taskId : nil) {
                while active && !Task.isCancelled && error.isEmpty {
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    if !busy && !Task.isCancelled { await read() }
                }
            }
            .sheet(isPresented: $showingNotebook, onDismiss: { proposedName = ""; Task { await refresh() } }) {
                LibraryNotebookView(token: token, path: path + "/notebook", clips: notebookClips,
                                    sources: notebookSources, reviewing: reviewing, referenceSeed: nil, suggestedName: proposedName)
            }
            .sheet(item: $referenceSeed, onDismiss: { Task { await refresh() } }) { seed in
                LibraryNotebookView(token: token, path: path + "/notebook", clips: notebookClips,
                                    sources: notebookSources, reviewing: false, referenceSeed: seed)
            }
            .sheet(isPresented: $showingLaunch) {
                if let workspace = current?.workspaceId {
                    LibraryLaunchView(token: token, path: path + "/launch", workspace: workspace) { session in
                        showingLaunch = false
                        enter(session)
                    }
                }
            }
            .sheet(item: $material) { item in
                ConversationMaterialEditor(material: item, input: $message.input,
                                           canInsert: !message.busy && message.pending == nil && APIClient.shared.token == token)
            }
            .sheet(isPresented: $choosingTarget, onDismiss: {
                selectedBook = nil
                if let linkedResult {
                    self.linkedResult = nil
                    enter(linkedResult)
                }
            }) {
                if let book = selectedBook, let id = current?.id {
                    AdminAIAgentCreateSheet(novelID: book.id, novelTitle: book.title, initialAnchor: "",
                                            token: token, libraryID: id) { linkedResult = $0 }
                } else {
                    AdminNovelPickerSheet(options: books, selection: .creation(""), loading: loadingBooks,
                                          loadError: booksError, retry: retryBooks, dismissOnSelect: false) {
                        selectedBook = $0
                    }
                }
            }
            .sheet(isPresented: $editingProject) { projectEditor }
            .sheet(isPresented: $editingPlan) { planEditor }
            .sheet(isPresented: $picking) {
                LibraryReferencePicker(message: message, books: books, loadingBooks: loadingBooks,
                                       booksError: booksError, retryBooks: retryBooks)
            }
            .sheet(isPresented: $searchingLibrary) {
                LibrarySearchView(token: token, selected: message.selection.map(\.id)) { hit in
                    message.allowSearch = true
                    message.selection.append(LibrarySelection(id: hit.novelId, title: hit.book + " · " + hit.title,
                        pin: LibraryPin(chapterId: hit.chapterId, revision: hit.revision, offset: hit.offset)))
                    searchingLibrary = false
                }
            }
            .alert("修改对话标题", isPresented: $rename) {
                TextField("标题", text: $title)
                Button("保存") { Task { await mutate(delete: false) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("删除对话、全部消息和本对话的新书草案？独立项目、参考卡和已建作品会保留。", isPresented: $remove, titleVisibility: .visible) {
                Button("删除", role: .destructive) { Task { await mutate(delete: true) } }
            }
        }
    }

    private var notebookClips: [String] {
        let chat = turns.flatMap { [$0.question, $0.answer ?? ""] }
        return (chat + [project.characters, project.world, project.plot, project.preferences, plan?.keep ?? "", plan?.avoid ?? ""]).filter { !$0.isEmpty }
    }

    private var notebookSources: [LibraryWorkspace] {
        var seen = Set<String>()
        return turns.flatMap { $0.sources }.compactMap { source in
            guard source.chapterId != nil, seen.insert(source.id).inserted else { return nil }
            var label = "《" + source.book + "》" + source.title
            if let start = source.offset, let end = source.endOffset {
                label += " · 位置 \(start + 1)–\(end)"
            }
            label += " · " + String(source.excerpt.trimmingCharacters(in: .whitespacesAndNewlines).prefix(20))
            return LibraryWorkspace(id: source.id, title: label)
        }
    }

    private var conversationMenu: some View {
        Menu {
            if current != nil {
                if index?.linkingAvailable == true, linkedID == nil {
                    Button("关联已有作品", systemImage: "link") { choosingTarget = true }
                        .disabled(active || !planReady || message.pending != nil)
                        .accessibilityIdentifier("agent.library.connect")
                }
                if let linkedID {
                    Button("返回作品对话", systemImage: "book") { Task { await resumeWriting(linkedID) } }
                }
                Button("重命名") { title = current?.title ?? ""; rename = true }
                Button("删除", role: .destructive) { remove = true }
            }
        } label: {
            ConversationTitle(title: current?.title ?? "助手")
        }
        .buttonStyle(.plain)
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                ConversationTranscript {
                    if more {
                        Button("查看更早消息") { followsBottom = false; Task { await read(older: true) } }
                            .buttonStyle(ReaderPanelInlineButtonStyle())
                            .disabled(active || busy)
                    }
                    if turns.isEmpty {
                        AgentPanelEmptyState(title: "想写一个怎样的故事？", symbol: "books.vertical",
                            detail: "直接聊灵感，或用 @ 选书，比较人物和情节。")
                    }
                    ForEach(turns) { turn in
                        exchange(turn)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { _, phase in scrollPhase = phase }
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.conversationAwayFromEnd
            } action: { _, away in
                awayFromEnd = away
                if !away { followsBottom = true; return }
                guard !readingOverlay else { return }
                switch scrollPhase {
                case .tracking, .interacting, .decelerating: followsBottom = false
                default: break
                }
            }
            .onChange(of: turns.last?.taskId) { _, _ in followReply(proxy) }
            .onChange(of: turns.last?.status) { _, _ in followReply(proxy) }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                if awayFromEnd && !followsBottom {
                    Button {
                        followsBottom = true
                        withAnimation(reduceMotion ? nil : AppMotion.structural) { proxy.scrollTo("end") }
                    } label: {
                        Label("回到最新", systemImage: "arrow.down")
                            .font(.footnote.weight(.semibold)).padding(.horizontal, 14).frame(minHeight: 44)
                    }
                    .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass, fallback: ReadingSpace.paper))
                    .accessibilityIdentifier("agent.library.scrollToLatest")
                }
            }
        }
    }

    private func followReply(_ proxy: ScrollViewProxy) {
        if readingOverlay || scrollPhase != .idle { followsBottom = false }
        if followsBottom { proxy.scrollTo("end") }
    }

    private func exchange(_ turn: LibraryTurn) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ConversationQuestion(text: turn.question, quoted: $message.quote)
            if !turn.sources.isEmpty { evidence(turn) }
            if let answer = turn.answer {
                if turn.active || answer.contains("当前权限无法查看这条回复") {
                    AgentMarkdownView(content: answer).foregroundStyle(ReadingSpace.ink)
                } else {
                    ConversationReply(text: answer, material: $material,
                                      quoted: $message.quote,
                                      canReference: current != nil && !active && planReady && !busy) {
                        referenceSeed = ConversationReferenceSeed(text: answer)
                    }
                }
            } else if turn.active {
                ProgressView(turn.step ?? "正在准备回复")
            } else {
                Text(verbatim: turn.status == "cancelled" ? "已停止" : turn.error ?? "回复未完成")
                    .textSelection(.enabled)
                    .foregroundStyle(turn.status == "cancelled" ? ReadingSpace.profileMuted : AppTheme.danger)
                Button("恢复到输入框") {
                    message.quote = nil
                    message.input = turn.question
                    message.allowSearch = turn.selection.useLibrary
                    message.selection = turn.selection.selection.map { ref in
                        LibrarySelection(id: ref.novelId, title: turn.sources.first { $0.novelId == ref.novelId }?.book ?? "原引用",
                            ordinal: ref.ordinal > 0 ? String(ref.ordinal) : "", pin: ref.pin)
                    }
                }
                .buttonStyle(ReaderPanelInlineButtonStyle())
                .disabled(busy)
            }
            if let answer = turn.answer, !turn.active, !answer.contains("当前权限无法查看这条回复") {
                if let review = ConversationReview.requested(in: turn.question) {
                    let label = review == .book && project.sessionId != nil ? "继续创作《\(project.title)》"
                        : (review == .launch && current?.workspaceId == nil ? "核对创作项目" : review.rawValue)
                    Button(label) {
                        prepareReview(review, answer: answer)
                    }
                    .buttonStyle(ReaderPanelInlineButtonStyle())
                    .disabled(active || busy || !planReady || message.pending != nil)
                } else if let hint = turn.hint, turn.cursor == turns.last?.cursor {
                    Button("核对" + hint) { reviewing = true; showingNotebook = true }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        .disabled(active || busy || !planReady)
                }
            }
            if turn.sources.isEmpty && turn.materials?.isEmpty == false {
                evidence(turn)
            }
        }
    }

    private func prepareReview(_ review: ConversationReview, answer: String) {
        let fields = ConversationReview.fields(in: answer)
        func suggestion(_ key: String, _ saved: String) -> String {
            saved.isEmpty ? (fields[key] ?? "") : saved
        }
        switch review {
        case .workspace, .launch:
            if review == .launch && current?.workspaceId != nil { showingLaunch = true }
            else {
                proposedName = fields["项目名"] ?? fields["项目名称"] ?? fields["书名"] ?? ""
                reviewing = true
                showingNotebook = true
            }
        case .book:
            working = project
            if project.sessionId != nil {
                Task { await changeProject(confirm: true) }
                return
            }
            working.title = suggestion("书名", project.title)
            working.author = suggestion("作者", project.author)
            working.characters = suggestion("人物", project.characters)
            working.world = suggestion("世界观", project.world)
            working.plot = suggestion("情节", project.plot)
            working.preferences = suggestion("参考偏好", project.preferences)
            category = 2
            excerpt = working == project && project.revision == 0 ? answer : ""
            reviewingFields = working != project || project.revision > 0
            editingProject = true
        case .reference:
            draft = plan ?? LibraryPlan()
            draft.scope = suggestion("适用范围", draft.scope)
            draft.keep = suggestion("借鉴", draft.keep)
            draft.avoid = suggestion("排除", draft.avoid)
            if plan == nil && draft.keep.isEmpty && draft.avoid.isEmpty {
                draft.keep = fields["保留"] ?? answer
            }
            editingPlan = true
        }
    }

    private func evidence(_ turn: LibraryTurn) -> some View {
        DisclosureGroup(isExpanded: Binding(
            get: { expandedSources.contains(turn.id) },
            set: { expanded in
                if expanded {
                    followsBottom = false
                    expandedSources.insert(turn.id)
                } else {
                    expandedSources.remove(turn.id)
                }
            }
        )) {
            ForEach(turn.sources) { source in
                DisclosureGroup("[\(source.number)] 《\(source.book)》 · \(source.title)") {
                    Text(source.excerpt).foregroundStyle(ReadingSpace.ink).textSelection(.enabled)
                    if let chapter = source.chapterId {
                        NavigationLink("阅读原章") {
                            SavedChapterDestination(novelID: source.novelId, chapterID: chapter)
                        }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        if !source.excerpt.isEmpty && !active && planReady && !busy {
                            Button("用作写作参考", systemImage: "books.vertical") {
                                referenceSeed = ConversationReferenceSeed(text: source.excerpt, evidenceID: source.id)
                            }
                            .buttonStyle(ReaderPanelInlineButtonStyle())
                            .accessibilityHint("带入节选和原章依据，保存前可编辑")
                        }
                    }
                }.font(.subheadline)
            }
            if let list = turn.materials, !list.isEmpty {
                DisclosureGroup("本轮资料 · \(list.count)") {
                    ForEach(list.indices, id: \.self) { index in Text(list[index]).font(.caption) }
                }
            }
        } label: {
            Label(turn.sources.isEmpty ? "使用的资料" : "查阅资料 · \(turn.sources.count) 处",
                  systemImage: "text.book.closed")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                .frame(minHeight: 44)
        }
    }

    private var projectEditor: some View {
        NavigationStack {
            AgentPanelForm {
                Section {
                    Menu("从对话摘录") {
                        if let plan, plan.expiresAt == 0 || plan.expiresAt > Date().timeIntervalSince1970 * 1000 {
                            Button("参考档案（转为长期约定）") {
                                category = 3
                                excerpt = ["范围：" + plan.scope, "借鉴：" + plan.keep, "排除：" + plan.avoid].joined(separator: "\n")
                            }
                        }
                        ForEach(turns) { turn in
                            Button("我 · " + String(turn.question.prefix(32))) { excerpt = turn.question }
                            if let answer = turn.answer {
                                Button("助手 · " + String(answer.prefix(32))) { excerpt = answer }
                            }
                        }
                    }
                    if !excerpt.isEmpty {
                        TextField("编辑摘录", text: $excerpt, axis: .vertical)
                        Picker("加入栏目", selection: $category) {
                            Text("人物").tag(0)
                            Text("世界观").tag(1)
                            Text("情节").tag(2)
                            Text("参考偏好").tag(3)
                        }.themedMenuPicker()
                        Button("加入草案") {
                            let fields = [$working.characters, $working.world, $working.plot, $working.preferences]
                            let field = fields[category]
                            field.wrappedValue = [field.wrappedValue, excerpt].filter { !$0.isEmpty }.joined(separator: "\n")
                            excerpt = ""
                            reviewingFields = true
                        }
                        Button("舍弃摘录") { excerpt = "" }
                    }
                }
                Section("新书资料 · 建书时必填") {
                    TextField("书名", text: $working.title)
                    TextField("作者", text: $working.author)
                }
                DisclosureGroup("核对创作约定", isExpanded: $reviewingFields) {
                    projectField("人物", $working.characters)
                    projectField("世界观", $working.world)
                    projectField("情节", $working.plot)
                    projectField("参考偏好", $working.preferences)
                }
                Section("仅管理员可见，不发布正文") {
                    Button("保存草案") { Task { await changeProject(confirm: false) } }
                        .buttonStyle(AgentPanelButtonStyle(prominent: true))
                        .disabled(working == project || !excerpt.isEmpty)
                    if working == project && project.revision > 0 && !project.title.isEmpty && !project.author.isEmpty &&
                        ![project.characters, project.world, project.plot, project.preferences].allSatisfy({ $0.isEmpty }) {
                        Button("确认建书") { confirmBook = true }
                            .buttonStyle(AgentPanelButtonStyle(prominent: true))
                            .disabled(!excerpt.isEmpty)
                    }
                    if !error.isEmpty { Text(error).foregroundStyle(AppTheme.danger) }
                }
            }
            .disabled(busy)
            .navigationTitle("新书草案")
            .toolbar { Button(working == project ? "完成" : "放弃修改") { editingProject = false }.disabled(busy) }
            .confirmationDialog("确认创建《\(project.title)》并写入以上创作约定？", isPresented: $confirmBook, titleVisibility: .visible) {
                Button("创建并开始创作") { Task { await changeProject(confirm: true) } }
            }
        }
        .interactiveDismissDisabled(busy || working != project || !excerpt.isEmpty)
    }

    private func projectField(_ label: String, _ value: Binding<String>) -> some View {
        VStack(alignment: .leading) {
            Text(label).font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            TextField(label, text: value, axis: .vertical)
        }
    }

    private func changeProject(confirm: Bool) async {
        guard !busy, !active else { return }
        message.busy = true
        defer { message.busy = false }
        var body: [String: Any] = ["action": confirm ? "confirm" : "save", "revision": working.revision]
        if !confirm { body["draft"] = working.fields }
        do {
            let result: ProjectResult = try await AdminAPI.parityRequest("POST", path + "/project", body: body, token: token)
            project = result.project
            working = project
            error = ""
            if let session = result.session {
                editingProject = false
                enter(session)
            }
        } catch { self.error = error.localizedDescription }
    }

    private var planEditor: some View {
        NavigationStack {
            AgentPanelForm {
                Section("仅对本对话生效，请核对借鉴和排除内容") {
                    TextField("适用范围，如男主与妹妹相处时", text: $draft.scope)
                    TextField("借鉴，如嘴硬却会悄悄帮忙", text: $draft.keep, axis: .vertical)
                    TextField("排除，如家庭背景和控制欲", text: $draft.avoid, axis: .vertical)
                }
                Section {
                    if let plan, plan.expiresAt > 0 {
                        let end = Date(timeIntervalSince1970: plan.expiresAt / 1000)
                        Text(end <= Date() ? "已过期" : "有效至 " + end.formatted())
                    }
                    Picker("从保存时起", selection: $draft.days) {
                        Text("长期").tag(0)
                        ForEach([1, 7, 30], id: \.self) { days in Text("\(days) 天").tag(days) }
                    }.themedMenuPicker()
                    Button("保存档案") { Task { await updatePlan(clear: false) } }
                        .buttonStyle(AgentPanelButtonStyle(prominent: true))
                    if plan != nil {
                        Button("撤销档案（保留聊天记录）", role: .destructive) { Task { await updatePlan(clear: true) } }
                    }
                }
                if !error.isEmpty { Text(error).foregroundStyle(AppTheme.danger) }
            }
            .disabled(busy)
            .navigationTitle("参考档案")
            .toolbar { Button("取消") { editingPlan = false }.disabled(busy) }
        }
        .interactiveDismissDisabled(busy)
    }

    private func updatePlan(clear: Bool) async {
        guard !busy, !active else { return }
        message.busy = true
        defer { message.busy = false }
        var body: [String: Any] = ["plan": NSNull()]
        if !clear {
            let values: [String: Any] = ["keep": draft.keep, "avoid": draft.avoid, "scope": draft.scope, "days": draft.days]
            body["plan"] = values
        }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest("PATCH", path, body: body, token: token)
            editingPlan = false
            await read()
        } catch { self.error = error.localizedDescription }
    }

    private func resumeWriting(_ id: String) async {
        guard !busy, linkedID == id, APIClient.shared.token == token else { return }
        let revision = ContentAccessStore.shared.revision
        message.busy = true
        defer { message.busy = false }
        do {
            let detail = try await AdminAgentAPI(token: token).detail(id)
            guard revision == ContentAccessStore.shared.revision, APIClient.shared.token == token,
                  detail.session.librarySessionId == current?.id, linkedID == id else { return }
            enter(detail.session)
        } catch {
            guard APIClient.shared.token == token else { return }
            self.error = AppCopy.friendlyError(error)
            await reload()
        }
    }

    private func chooseTool(_ tool: Tool) {
        selectedTool = tool
        toolsPresented = false
    }

    private func openSelectedTool() {
        defer { selectedTool = nil }
        switch selectedTool {
        case .notebook:
            guard current != nil else { return }
            reviewing = false
            showingNotebook = true
        case .reference: picking = true
        case .search: searchingLibrary = true
        case .excerpt: material = ConversationMaterial(title: "参考")
        case .document: material = ConversationMaterial(title: "文档", importsFile: true)
        case nil: break
        }
    }

    private var tools: some View {
        LibraryToolSheet(allowSearch: $message.allowSearch,
                         canReference: message.canAddReference,
                         canAttach: message.pending == nil,
                         searchAvailable: searchAvailable, active: active,
                         context: current.map { index?.context(for: $0) ?? "当前对话" },
                         onBook: { chooseTool(.reference) }, onExcerpt: { chooseTool(.excerpt) },
                         onDocument: { chooseTool(.document) }, onSearch: { chooseTool(.search) },
                         onNotebook: { chooseTool(.notebook) })
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !message.allowSearch {
                Button("查书已关闭", systemImage: "books.vertical") { toolsPresented = true }
                    .font(.subheadline)
                    .frame(minHeight: 44)
            }
            if message.composedInput.utf16.count > 8000 {
                Text("消息最多 8000 字，请缩短后发送。").font(.caption).foregroundStyle(AppTheme.danger)
            }
            LibraryReferenceRows(message: message, inputFocus: $inputFocus)
            ConversationQuoteBar(quote: $message.quote)
                .onChange(of: message.quote?.label) { _, label in
                    if label != nil { inputFocus = .message }
                }
            ConversationInputBar(showsAction: active || !message.input.isEmpty, openTools: {
                inputFocus = nil
                toolsPresented = true
            }) {
                AgentMessageField(placeholder: "聊聊你的想法…", text: $message.input)
                    .focused($inputFocus, equals: .message)
                    .accessibilityLabel("消息")
                    .accessibilityIdentifier("agent.library.input")
                    .onChange(of: message.input) { _, value in
                        if message.allowSearch && message.canAddReference && value.hasSuffix("@") {
                            message.input = String(value.dropLast())
                            picking = true
                        }
                    }
            } action: {
                Button {
                    if active { Task { await cancel() } }
                    else { followsBottom = true; Task { await send() } }
                } label: {
                    ConversationActionIcon(stopping: active)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(active ? "停止" : "发送")
                .disabled(!active && (message.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.composedInput.utf16.count > 8000))
            }
            .sheet(isPresented: $toolsPresented, onDismiss: openSelectedTool) { tools }
        }
        .padding(.horizontal, 16).padding(.bottom, 12)
        .disabled(busy || (current != nil && !planReady && message.pending == nil))
    }

    private func refresh() async {
        await reload()
        await read()
    }

    private func read(older: Bool = false) async {
        guard let id = current?.id else { return }
        let suffix = older ? "?before=" + (turns.first?.cursor ?? "") : ""
        do {
            let page: Page = try await AdminAPI.parityRequest("GET", path + suffix, token: token)
            guard !Task.isCancelled, current?.id == id else { return }
            if !older {
                message.current = page.session
                plan = page.session.plan
                project = page.session.project ?? LibraryProject()
                planReady = true
            }
            turns = page.turns + (older ? turns : [])
            more = page.more
            error = ""
        } catch { if !Task.isCancelled && current?.id == id { self.error = error.localizedDescription } }
    }

    private func send() async {
        guard !busy, !active, message.composedInput.utf16.count <= 8000,
              current == nil || planReady || message.pending != nil else { return }
        let command = message.composedInput.filter { !$0.isWhitespace }
        if current != nil, planReady, message.pending == nil, message.quote == nil, message.selection.isEmpty {
            // Reopen saved material even if the model is unavailable.
            switch command {
            case "查看参考档案", "打开参考档案":
                draft = plan ?? LibraryPlan()
                editingPlan = true
            case "查看新书草案", "打开新书草案":
                prepareReview(.book, answer: "")
                message.input = ""
                return
            case "查看创作项目", "打开创作项目", "打开参考库", "打开创作手记", "查看创作手记":
                reviewing = false
                showingNotebook = true
            default: break
            }
            if editingPlan || editingProject || showingNotebook {
                message.input = ""
                return
            }
        }
        if current?.workspaceId != nil, planReady, message.pending == nil, message.quote == nil,
           command.range(of: #"^(?:好(?:了|啦|的)?[，,]?)?(?:我们)?(?:就用这个故事[，,]?)?(?:正式开始写书|正式建书|从项目正式建书)(?:吧|啦)?[。！!]*$"#, options: .regularExpression) != nil {
            showingLaunch = true
            message.input = ""
            return
        }
        message.busy = true
        defer { message.busy = false }
        do {
            let refs: [[String: Any]] = (message.allowSearch ? message.selection : []).map { item in
                var ref: [String: Any] = ["novelId": item.id, "ordinal": item.ordinal.isEmpty ? 0 : Int(item.ordinal) ?? -1]
                if let pin = item.pin {
                    let value: [String: Any] = ["chapterId": pin.chapterId, "revision": pin.revision, "offset": pin.offset]
                    ref["pin"] = value
                }
                return ref
            }
            var body: [String: Any] = ["content": message.composedInput, "selection": refs, "useLibrary": message.allowSearch]
            let fingerprint = try JSONSerialization.data(withJSONObject: body, options: .sortedKeys)
            if message.pending != fingerprint { message.pending = fingerprint; message.requestID = UUID() }
            body["requestId"] = message.requestID.uuidString
            if current == nil {
                let created: LibrarySession = try await AdminAPI.parityRequest("POST", root + "/sessions", body: [:], token: token)
                message.current = created
                didCreate(created)
            }
            let _: EmptyResponse = try await AdminAPI.parityRequest("POST", path + "/messages", body: body, token: token)
            message.input = ""; message.quote = nil; message.selection = []; message.pending = nil
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    private func cancel() async {
        guard let taskID = turns.last?.taskId else { return }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest("POST", path + "/cancel", body: ["taskId": taskID], token: token)
            await read()
        } catch { self.error = error.localizedDescription }
    }

    private func mutate(delete: Bool) async {
        message.busy = true
        defer { message.busy = false }
        let cache = ReaderSnapshot()
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest(delete ? "DELETE" : "PATCH", path,
                body: delete ? nil : ["title": title], token: token)
            await cache?.invalidateLibrary(SavedLibraryIndex.key)
            guard APIClient.shared.token == token else { return }
            if delete, let id = current?.id { didDelete(id); return }
            await refresh()
        } catch { self.error = error.localizedDescription }
    }
}

private struct LibraryLaunchView: View {
    private struct Choice: Decodable, Identifiable {
        let id, kind, title: String
        let revision: Int
        let versions: [Int]
    }
    private struct Receipt: Decodable { let token, title: String }
    private struct Catalog: Decodable { let options: [Choice]; let books: [Receipt] }
    private struct Material: Decodable {
        let destination, title, content, usage: String
        let revision: Int
    }
    private struct Preview: Decodable {
        let token, title, author, description, rating, brief: String
        let warnings: [String]
        let items: [Material]
    }
    private struct Created: Decodable { let session: AIAgentSession }

    let token: String
    let path: String
    let workspace: String
    let enter: (AIAgentSession) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var catalog: Catalog?
    @State private var preview: Preview?
    @State private var versions: [String: Int] = [:]
    @State private var title = ""
    @State private var author = ""
    @State private var summary = ""
    @State private var brief = ""
    @State private var busy = false
    @State private var error = ""

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                if busy { ProgressView() }
                if !error.isEmpty {
                    Section {
                        Text(error)
                        Button("重新选择资料") { Task { await run("list") } }
                            .buttonStyle(AgentPanelButtonStyle())
                    }
                }
                if let preview { verification(preview) }
                else if let catalog { editor(catalog) }
            }
            .disabled(busy)
            .navigationTitle(preview == nil ? "从项目正式建书" : "确认建书内容")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .interactiveDismissDisabled(busy)
            .task { await run("list") }
        }
    }

    @ViewBuilder private func editor(_ page: Catalog) -> some View {
        if !page.books.isEmpty {
            Section("已有作品") {
                ForEach(page.books, id: \.token) { book in
                    Button("继续创作《\(book.title)》") { Task { await run("open", book.token) } }
                }
            }
        }
        Section("仅管理员可见，保留项目和讨论") {
            TextField("书名", text: $title)
            TextField("作者", text: $author)
            TextField("简介", text: $summary, axis: .vertical)
            TextField("补充创作约定", text: $brief, axis: .vertical)
        }
        Section("选择项目资料") {
            Text("已确定的设定写入创作约定，放不下的转为作品记忆。试写仅存草稿。长期参考改版或停用后停止引用。")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            ForEach(page.options) { item in
                Toggle(item.kind + " · " + item.title, isOn: Binding(
                    get: { versions[item.id] != nil },
                    set: { versions[item.id] = $0 ? item.revision : nil }
                ))
                if versions[item.id] != nil && item.versions.count > 1 {
                    Picker("试写版本", selection: Binding(
                        get: { versions[item.id] ?? item.revision },
                        set: { versions[item.id] = $0 }
                    )) {
                        ForEach(item.versions, id: \.self) { v in Text("第 \(v) 版").tag(v) }
                    }.themedMenuPicker()
                }
            }
        }
        Button("预览建书内容") { Task { await run("preview") } }
            .buttonStyle(AgentPanelButtonStyle(prominent: true))
            .disabled(title.isEmpty || author.isEmpty || (brief.isEmpty && versions.isEmpty))
    }

    @ViewBuilder private func verification(_ value: Preview) -> some View {
        Section("《\(value.title)》 · \(value.author)") {
            Text(value.rating == "restricted" ? "限制级 · 仅管理员可见" : "未分级 · 仅管理员可见")
            Text(value.description.isEmpty ? "暂无简介" : value.description)
            ForEach(value.warnings, id: \.self) { warning in Text(warning) }
        }
        if !value.brief.isEmpty { Section("创作约定") { Text(value.brief) } }
        ForEach(value.items.indices, id: \.self) { index in
            let item = value.items[index]
            Section("\(item.destination) · \(item.title) · 第 \(item.revision) 版") {
                Text(item.content)
                if !item.usage.isEmpty { Text(item.usage).font(.footnote) }
            }
        }
        Section("保留原项目，不发布章节") {
            Button("返回修改") { preview = nil; error = "" }
                .buttonStyle(AgentPanelButtonStyle())
            Button("确认建书并进入作品助手") { Task { await run("confirm", value.token) } }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
        }
    }

    @MainActor private func run(_ action: String, _ receipt: String = "") async {
        guard !busy else { return }
        busy = true
        error = ""
        defer { busy = false }
        var body: [String: Any] = ["action": action, "workspaceId": workspace]
        do {
            switch action {
            case "list":
                versions = [:]
                preview = nil
                catalog = nil
                let page: Catalog = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                catalog = page
            case "preview":
                body["title"] = title
                body["author"] = author
                body["description"] = summary
                body["brief"] = brief
                let picks: [[String: Any]] = (catalog?.options ?? []).compactMap { item in
                    guard let v = versions[item.id] else { return nil }
                    return ["id": item.id, "revision": item.revision, "version": v]
                }
                body["picks"] = picks
                let value: Preview = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                preview = value
            default:
                body["token"] = receipt
                let created: Created = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                enter(created.session)
            }
        } catch { self.error = error.localizedDescription }
    }
}

private struct LibraryPin: Decodable {
    let chapterId, revision: String
    let offset: Int
}

private struct LibrarySearchHit: Decodable, Identifiable {
    let novelId, book, author, title, excerpt, chapterId, revision: String
    let offset: Int
    let reasons, people: [String]
    var id: String { chapterId }
    var link: URL? {
        guard let base = ServerConfig.shared.baseURL else { return nil }
        let path = "/read/\(ReaderMediaAPI.pathSegment(novelId))/\(ReaderMediaAPI.pathSegment(chapterId))"
        return APIRequestURL.resolve(path, relativeTo: base)
    }
}

private struct LibrarySearchView: View {
    @FocusState private var queryFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private struct Status: Decodable {
        let enabled, paused, scanning, canManage: Bool
        let total, indexed, skipped, queued, passages, batchSize, budgetMiB: Int
        let bytes: Double
        let failure: String
        var label: String {
            if !enabled { return "尚未启用" }
            if paused { return "已暂停" }
            return scanning || queued > 0 ? "正在更新" : "已就绪"
        }
    }
    private struct Results: Decodable {
        let notice: String
        let hits: [LibrarySearchHit]
    }
    private enum Facet: String, CaseIterable {
        case all, character, relationship, plot, mood, style, exact
        var label: String {
            switch self {
            case .all: return "综合"
            case .character: return "人物"
            case .relationship: return "关系"
            case .plot: return "情节"
            case .mood: return "情绪"
            case .style: return "文风"
            case .exact: return "原句"
            }
        }
    }

    let token: String
    let selected: [String]
    let choose: (LibrarySearchHit) -> Void
    private let root = "/api/ai/agent/library"
    @Environment(\.dismiss) private var dismiss
    @State private var status: Status?
    @State private var results: Results?
    @State private var query = ""
    @State private var facet = Facet.all
    @State private var error = ""
    @State private var busy = false
    @State private var confirmation = false
    @State private var rebuild = false
    @State private var expanded = false

    var body: some View {
        NavigationStack {
            AgentSelectionList("全库检索", detail: "在服务器本地查找相似片段。加入引用后，需回到对话发送。") {
                if !error.isEmpty {
                    AgentPanelNotice(error, isError: true)
                    if status == nil {
                        Button("重试") { Task { await update() } }
                            .buttonStyle(AgentPanelButtonStyle())
                    }
                }
                if let status {
                    resources(status)
                    if status.enabled { searchForm }
                }
                if busy && status == nil {
                    AppLoadingState("正在读取索引状态…", skeleton: .settings)
                } else if busy { ProgressView("正在处理…") }
                if let results {
                    Section("候选片段 · \(results.hits.count)") {
                        AgentPanelNotice(results.notice)
                        ForEach(Array(results.hits.enumerated()), id: \.element.id) { index, hit in
                            evidence(hit).readingSpaceEntrance(index)
                        }
                    }
                }
            }
            .disabled(busy)
            .onChange(of: query) { _, _ in results = nil }
            .onChange(of: facet) { _, _ in results = nil }
            .animation(reduceMotion ? nil : AppMotion.state, value: results?.hits.map(\.id))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Task { await update() } } label: {
                        AppNavigationIcon("刷新进度", systemName: "arrow.clockwise")
                    }.disabled(busy)
                }
            }
            .task { await update() }
            .confirmationDialog("清除全库索引", isPresented: $confirmation, titleVisibility: .visible) {
                Button(rebuild ? "确认重建" : "确认停用并清理", role: .destructive) {
                    Task { await update(rebuild ? "rebuild" : "clear") }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("仅清除检索索引，保留小说、对话与参考。" + (rebuild ? "将分批重新建立索引。" : "此后停止更新。"))
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(busy)
    }

    @ViewBuilder private func resources(_ info: Status) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            AppAdaptiveRow {
                Text("本地索引").font(serifFont(.headline, .medium))
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(info.label).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            }
            ProgressView(value: Double(min(info.indexed, info.total)), total: Double(max(1, info.total)))
                .accessibilityLabel("索引进度")
                .accessibilityValue("已索引 \(info.indexed) 章，共 \(info.total) 章")
            Text("已索引 \(info.indexed) / \(info.total) 章 · \(info.passages) 个片段")
                .font(.footnote.monospacedDigit()).foregroundStyle(ReadingSpace.profileMuted)
        }
        if !info.failure.isEmpty { AgentPanelNotice(info.failure, isError: true) }
        if !info.enabled && info.canManage {
            VStack(alignment: .leading, spacing: 12) {
                Text("开启后每 3 秒最多处理 \(info.batchSize) 章，空间预算为 \(info.budgetMiB) MiB。建立索引不调用模型。")
                    .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                Button("开启本地索引") { Task { await update("start") } }
                    .buttonStyle(AgentPanelButtonStyle(prominent: true))
            }
        } else if !info.canManage {
            Text("索引设置由超级管理员管理。").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
        }
        DisclosureGroup(isExpanded: $expanded) {
            indexSettings(info)
        } label: {
            Text("索引与资源").font(.subheadline.weight(.medium)).frame(minHeight: 44)
        }
    }

    private func indexSettings(_ info: Status) -> some View {
        let size = String(format: "%.2f", info.bytes / 1048576)
        return VStack(alignment: .leading, spacing: 14) {
            LabeledContent("待更新", value: "\(info.queued) 章")
            LabeledContent("已跳过", value: "\(info.skipped) 章")
            LabeledContent("空间占用", value: "\(size) / \(info.budgetMiB) MiB")
            if info.canManage {
                LabeledContent("每批章数") {
                    Menu("\(info.batchSize) 章") {
                        ForEach(1...12, id: \.self) { count in
                            Button("\(count) 章") { Task { await update("pace", count: count) } }
                        }
                    }
                }.frame(minHeight: 44)
                LabeledContent("空间预算") {
                    Menu("\(info.budgetMiB) MiB") {
                        ForEach([256, 1024, 4096, 16384, 65536], id: \.self) { budget in
                            Button("\(budget) MiB") { Task { await update("budget", count: budget) } }
                        }
                    }
                }.frame(minHeight: 44)
            }
            Text("每 3 秒最多处理 \(info.batchSize) 章，跳过超过 128 KiB 的章节。每批开始前检查预算，达到后暂停。请为单批增量、队列和数据库日志预留空间。建立索引不调用模型。")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted).lineSpacing(3)
            if info.canManage && info.enabled {
                Button(info.paused ? "继续索引" : "暂停索引") {
                    Task { await update(info.paused ? "resume" : "pause") }
                }.buttonStyle(AgentPanelButtonStyle())
                Button("重建索引") { rebuild = true; confirmation = true }
                    .buttonStyle(AgentPanelButtonStyle())
                Button("停用并清理", role: .destructive) { rebuild = false; confirmation = true }
                    .buttonStyle(AgentPanelButtonStyle())
            }
        }
        .font(.subheadline)
        .buttonStyle(.borderless)
        .padding(.vertical, 10)
    }

    private var searchForm: some View {
        Group {
            LabeledContent("检索侧重") {
                Picker("检索侧重", selection: $facet) {
                    ForEach(Facet.allCases, id: \.self) { item in Text(item.label).tag(item) }
                }.themedMenuPicker().labelsHidden().accessibilityLabel("检索侧重")
            }
            AgentInputField("检索内容", isFocused: queryFocused) {
                TextField("描述人物、情节、情绪或输入原句", text: $query, axis: .vertical)
                    .lineLimit(1...5).focused($queryFocused)
                    .accessibilityLabel("检索内容")
            }
            Button("查找片段") { Task { await search() } }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(!(2...160).contains(query.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
            if query.isEmpty {
                ForEach(["表面高冷，实际很黏人，又不肯承认", "彼此喜欢却没说出口，意外暴露感情", "温馨日常中隐约有些悲伤"], id: \.self) { phrase in
                    Button(phrase) { query = phrase; facet = .all }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        .multilineTextAlignment(.leading)
                }
            }
        }
    }

    private func evidence(_ hit: LibrarySearchHit) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("《\(hit.book)》 · \(hit.author)").font(.headline).foregroundStyle(ReadingSpace.ink)
            if let link = hit.link { Link(hit.title + " ↗", destination: link) } else { Text(hit.title) }
            Text(hit.reasons.joined(separator: " · ")).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            if !hit.people.isEmpty {
                AgentPanelNotice("可能的人名 " + hit.people.joined(separator: "、"))
            }
            Text(hit.excerpt).foregroundStyle(ReadingSpace.ink).lineSpacing(5).textSelection(.enabled)
            let included = selected.contains(hit.novelId)
            Button(included ? "已引用这本书" : selected.count >= 3 ? "已选三本书" : "引用这段原文") {
                guard APIClient.shared.token == token else { return }
                choose(hit)
            }
            .buttonStyle(AgentPanelButtonStyle())
            .disabled(included || selected.count >= 3)
            Divider().overlay(ReadingSpace.profileLine)
        }
    }

    private func update(_ action: String? = nil, count: Int? = nil) async {
        guard !busy, APIClient.shared.token == token else { return }
        busy = true
        error = ""
        defer { busy = false }
        do {
            var body: [String: Any] = [:]
            if let action { body["action"] = action }
            if let count { body[action == "budget" ? "budgetMiB" : "batchSize"] = count }
            if action == "clear" || action == "rebuild" { body["confirm"] = true }
            let info: Status = try await AdminAPI.parityRequest(action == nil ? "GET" : "POST",
                root + "/index", body: action == nil ? nil : body, token: token)
            guard APIClient.shared.token == token, !Task.isCancelled else { return }
            status = info
            if !info.failure.isEmpty { expanded = true }
            else if action == "start" || action == "clear" { expanded = false }
            if !info.enabled || action == "rebuild" { results = nil }
        } catch { self.error = error.localizedDescription }
    }

    private func search() async {
        guard !busy, APIClient.shared.token == token else { return }
        busy = true
        error = ""
        results = nil
        defer { busy = false }
        do {
            let data: Results = try await AdminAPI.parityRequest("POST", root + "/search",
                body: ["query": query.trimmingCharacters(in: .whitespacesAndNewlines), "facet": facet.rawValue], token: token)
            guard APIClient.shared.token == token, !Task.isCancelled else { return }
            results = data
        } catch { self.error = error.localizedDescription }
    }
}

private struct LibraryToolSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @Binding var allowSearch: Bool
    let canReference, canAttach, searchAvailable, active: Bool
    let context: String?
    let onBook, onExcerpt, onDocument, onSearch, onNotebook: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                HStack {
                    Text("添加到对话").font(serifFont(.title2, .semibold)).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button { dismiss() } label: {
                        Image(systemName: "xmark").font(.body.weight(.medium))
                            .frame(width: 32, height: 32).background(ReadingSpace.profileFill, in: Circle())
                            .frame(width: 44, height: 44)
                    }.accessibilityLabel("关闭")
                }
                Grid(horizontalSpacing: 10, verticalSpacing: 10) {
                    GridRow {
                        tile("book", "引用书籍", "选择书库作品", onBook)
                            .disabled(!allowSearch || !canReference)
                        if !typeSize.isAccessibilitySize { excerpt }
                    }
                    if typeSize.isAccessibilitySize { excerpt }
                    GridRow {
                        tile("doc", "导入文档", "从文件中导入", onDocument)
                            .disabled(!canAttach)
                            .gridCellColumns(searchAvailable || typeSize.isAccessibilitySize ? 1 : 2)
                        if searchAvailable && !typeSize.isAccessibilitySize { search }
                    }
                    if searchAvailable && typeSize.isAccessibilitySize { search }
                }
                Divider()
                Button(action: onNotebook) {
                    HStack(spacing: 12) {
                        Image(systemName: "book.closed").foregroundStyle(AppTheme.primary)
                        Text("创作手记").layoutPriority(1)
                        Spacer(minLength: 0)
                        Text(context ?? "发送后可用").font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                            .lineLimit(2)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(LibraryToolButtonStyle()).disabled(context == nil || active || !canAttach)
                Divider()
                Toggle(isOn: $allowSearch) {
                    HStack(spacing: 12) {
                        Image(systemName: "books.vertical").foregroundStyle(AppTheme.primary)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("允许 AI 查书")
                            Text("回答时可检索书库内容").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                        }
                    }
                }.frame(minHeight: 48)
            }.padding(.horizontal, 20).padding(.vertical, 22)
        }
        .scrollBounceBehavior(.basedOnSize)
        .foregroundStyle(ReadingSpace.ink)
        .tint(AppTheme.primary)
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(472), .large])
        .presentationDragIndicator(.visible)
    }

    private var excerpt: some View {
        tile("text.quote", "添加摘录", "粘贴参考内容", onExcerpt).disabled(!canAttach)
    }

    private var search: some View {
        tile("magnifyingglass", "搜索书库", "查找相关内容", onSearch)
            .disabled(!allowSearch || active || !canReference)
    }

    private func tile(_ symbol: String, _ title: String, _ detail: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                Image(systemName: symbol).font(.title2).foregroundStyle(AppTheme.primary)
                    .frame(minHeight: 28).accessibilityHidden(true)
                Text(title).font(.body.weight(.medium))
                Text(detail).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 17))
            .contentShape(Rectangle())
        }.buttonStyle(LibraryToolButtonStyle())
    }
}

private struct LibraryToolButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
