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

private struct LibraryPlan: Decodable, Equatable {
    var keep = ""
    var avoid = ""
    var scope = ""
    var days = 0
    var expiresAt: Double = 0
}
struct LibraryDialogSettings: Codable, Equatable {
    var contentPreferences = AIAgentPreferences()
    var providerPresetId = ""
    var brief = ""
    var overrideScale = false
}

struct LibrarySession: Decodable, Identifiable {
    let id, title: String
    let workspaceId: String?
    let updatedAt: Int64?
    var dialogSettings: LibraryDialogSettings? = nil
    var settingsRevision: Int? = nil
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
        var citation: ConversationCitation {
            ConversationCitation(excerpt: excerpt, offset: offset, endOffset: endOffset)
        }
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
    let requestId: String?
    let materials: [String]?
    let hint: String?
    let answer, error, step: String?
    let execution: AgentExecution?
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
    var sessions: [LibrarySession]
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
    // Keep only the current task preview in the account-scoped draft, never in saved history.
    fileprivate let live = LibraryReplyStream()
    fileprivate var stopped: [(id: String, text: String)] = []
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
    fileprivate struct Outgoing {
        let id = UUID().uuidString
        let input: String
        let quote: AIAgentQuote?
        let selection: [LibrarySelection]
        let allowSearch: Bool
        let reasoningMode = AgentReasoningPreference.current
        var text: String { quote?.composed(with: input) ?? input }
        var taskID: String?
        var failure: String?
    }
    fileprivate var pending: Outgoing?
    var awaitingReceipt: Bool { pending != nil }
    var hasDraft: Bool { !input.isEmpty || quote != nil || !selection.isEmpty }
    var deliveryFailure: String? { pending?.failure }

    @discardableResult func stageMessage() -> Bool {
        guard !busy, pending == nil, composedInput.utf16.count <= 8000,
              !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        pending = Outgoing(input: input, quote: quote, selection: selection, allowSearch: allowSearch)
        input = ""
        quote = nil
        selection = []
        return true
    }

    @discardableResult func editFailedMessage(replacing: Bool = false) -> Bool {
        guard !busy, replacing || !hasDraft, let pending, pending.failure != nil, pending.taskID == nil else { return false }
        input = pending.input
        quote = pending.quote
        selection = pending.selection
        allowSearch = pending.allowSearch
        self.pending = nil
        return true
    }

    init(_ session: LibrarySession?) { current = session }
}

struct LibraryReferenceRows: View {
    @Bindable var message: LibraryChatDraft
    @FocusState.Binding var inputFocus: ConversationInputFocus?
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
    var onInsert: () -> Void = {}

    var body: some View {
        AdminNovelPickerSheet(
            options: books,
            selection: .reference(Set(message.selection.map(\.id))),
            loading: loadingBooks,
            loadError: booksError,
            retry: retryBooks
        ) { book in
            guard !message.busy, !message.awaitingReceipt, message.canAddReference,
                  !message.selection.contains(where: { $0.id == book.id }) else { return }
            message.allowSearch = true
            message.selection.append(LibrarySelection(id: book.id, title: book.title))
            onInsert()
        }
    }
}

private enum LibraryTool: Identifiable {
    case reference, search, excerpt, document
    var id: Self { self }
}

struct LibraryConversationTools: View {
    @Bindable var message: LibraryChatDraft
    let index: LibraryHistory?
    let active: Bool
    let token: String
    let books: [AdminNovelSummary]
    let loadingBooks: Bool
    let booksError: String?
    let retryBooks: () -> Void
    var openNotebook: (() -> Void)? = nil
    @State private var destination: LibraryTool?
    private var searchAvailable: Bool { index?.librarySearchAvailable == true }

    @Environment(\.dynamicTypeSize) private var typeSize

    private var notebookLabel: some View {
        let context = message.current.map { index?.context(for: $0) ?? "当前对话" } ?? "发送首条消息后可用"
        let stacked = typeSize >= .xxxLarge
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                             : AnyLayout(HStackLayout(spacing: 12))
        return HStack(spacing: 8) {
            layout {
                Text("创作手记").layoutPriority(1)
                if !stacked { Spacer(minLength: 0) }
                Text(context)
                    .font(.subheadline)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .lineLimit(stacked ? nil : 1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.forward")
                .font(.caption.weight(.medium))
                .foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityHidden(true)
        }
        .multilineTextAlignment(.leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("创作手记")
        .accessibilityValue(context)
    }

    var body: some View {
        ConversationTools(destination: $destination) {
            Button("引用书籍") { destination = .reference }
                .disabled(!message.allowSearch || !message.canAddReference)
            Button("添加摘录") { destination = .excerpt }
                .disabled(message.pending != nil)
            Button("导入文档") { destination = .document }
                .disabled(message.pending != nil)
            if searchAvailable {
                Button("搜索书库") { destination = .search }
                    .disabled(!message.allowSearch || active || !message.canAddReference)
            }
            Button { openNotebook?() } label: {
                notebookLabel
                    .frame(minHeight: 36)
                    .overlay(alignment: .top) {
                        Rectangle().fill(ReadingSpace.profileLine).frame(height: 0.5)
                            .offset(y: -8).allowsHitTesting(false).accessibilityHidden(true)
                    }
            }
            .disabled(openNotebook == nil || message.current == nil || active || message.pending != nil)
            Toggle("允许 AI 查书", isOn: $message.allowSearch)
                .tint(AppTheme.primary)
                .accessibilityHint("开启后，AI 可在回答时检索书库内容。")
        } page: { target, applied in
            switch target {
            case .reference:
                LibraryReferencePicker(message: message, books: books, loadingBooks: loadingBooks,
                                       booksError: booksError, retryBooks: retryBooks, onInsert: applied)
            case .excerpt, .document:
                ConversationMaterialEditor(
                    material: ConversationMaterial(title: target == .document ? "文档" : "参考",
                                                   importsFile: target == .document),
                    input: $message.input,
                    canInsert: !message.busy && message.pending == nil && APIClient.shared.token == token,
                    onInsert: applied)
            case .search:
                LibrarySearchView(token: token, message: message, onInsert: applied)
            }
        }
    }
}

@Observable private final class LibraryReplyStream {
    var taskID = ""
    // Let the page observe only the handoff, not every streamed character.
    private(set) var hasPreview = false
    var text = "" {
        didSet { if oldValue.isEmpty != text.isEmpty { hasPreview = !text.isEmpty } }
    }
    var step = ""
    var activity: AgentLiveActivity?
    var reconnecting = false
    private var round: Int?

    func begin(_ id: String) {
        guard id != taskID else { return }
        taskID = id
        text = ""
        step = ""
        activity = nil
        round = nil
        reconnecting = false
    }

    func receive(_ task: AIAgentTask) {
        guard taskID == task.id else { return }
        reconnecting = false
        step = task.step
        if let update = task.activity, activity != update { activity = update }
        if let progress = task.progress {
            if round != progress.round || progress.preview.utf16.count >= text.utf16.count {
                round = progress.round
                text = progress.preview
            }
        } else if task.isRunning && (task.step == "正在查阅书库" || task.step == "正在阅读相关章节" ||
                                      task.step == "正在查阅项目资料" || task.step == "正在整理试写提纲") {
            text = ""
        }
    }
}

private struct LibraryReadingRequest: Identifiable { let id: String }

private struct LibraryLiveText: View {
    let live: LibraryReplyStream
    let id: String
    let step: String?
    let onExpand: () -> Void
    let openReader: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if live.taskID == id {
                LiveReplyActivity(activity: live.activity, onExpand: onExpand)
            }
            let writing = live.taskID == id && !live.text.isEmpty
            // One stable row from the first status to the last streamed paragraph.
            ZStack(alignment: .leading) {
                if writing {
                    Button("实时阅读", action: openReader)
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        .transition(.opacity)
                } else {
                    ConversationProgress(step: live.taskID == id && !live.step.isEmpty ? live.step : step,
                                         reasoningCharacters: live.taskID == id ? (live.activity?.reasoningCharacters ?? 0) : 0)
                        .transition(.opacity)
                }
            }
            .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .animation(reduceMotion ? nil : AppMotion.state, value: writing)
            if writing {
                ConversationStreamText(preview: live.text)
            }
            if live.taskID == id && live.reconnecting {
                Text("正在恢复连接…").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            }
        }
    }
}

// Observe the draft here so composing marked text does not rebuild the transcript.
private struct LibraryComposerHost<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View { content() }
}

struct LibraryConversationMode: View {
    @Bindable var message: LibraryChatDraft
    let startNotebook: Bool
    let composerMotion: Namespace.ID
    let historyPresented: Bool
    let index: LibraryHistory?
    let reload: () async -> Void
    let books: [AdminNovelSummary]
    let loadingBooks: Bool
    let booksError: String?
    let retryBooks: () -> Void
    let didCreate: (LibrarySession) -> Void
    let didDelete: (String) -> Void
    let didDisconnect: (LibrarySession) -> Void
    @State private var disconnectTarget: String?
    @FocusState private var inputFocus: ConversationInputFocus?
    @State private var appeared = false
    private var current: LibrarySession? { message.current }
    private var busy: Bool { message.busy }
    private struct Page: Decodable { let session: LibrarySession; let turns: [LibraryTurn]; let more: Bool }
    private let root = "/api/ai/agent/library"
    let token: String
    let returnToBook: (() -> Void)?
    let enter: (AIAgentSession) -> Void
    @State private var project = LibraryProject()
    @State private var reviewingFields = false
    @State private var working = LibraryProject()
    @State private var editingProject = false
    @State private var editingSettings = false
    @State private var settingsDraft = LibraryDialogSettings()
    @State private var presets: [AIAgentPreset] = []
    @State private var presetError: String?
    @State private var confirmBook = false
    @State private var discardingProject = false
    @State private var discardingPlan = false
    @State private var clearingPlan = false
    @State private var excerpt = ""
    @State private var category = 0
    @State private var showingLaunch = false
    @State private var showingNotebook = false
    @State private var referenceSeed: ConversationReferenceSeed?
    @State private var chapterRequest: ConversationChapterRequest?
    @State private var sourceRequest: LibrarySourceRequest?
    @State private var citationSelection: CitationSelection?
    @State private var pendingSource: ConversationReferenceSeed?
    @State private var readingRequest: LibraryReadingRequest?
    @State private var draftAfterReading: ConversationReferenceSeed?
    @State private var reviewing = false
    @State private var proposedName = ""
    @State private var turns: [LibraryTurn] = []
    @State private var more = false
    @State private var plan: LibraryPlan?
    @State private var draft = LibraryPlan()
    @State private var editingPlan = false
    @State private var planReady = false
    @State private var material: ConversationMaterial?
    @State private var followsBottom = true
    @State private var loadingEarlier = false
    @State private var refreshing = false
    private var readingOverlay: Bool {
        historyPresented || toolsPresented || confirmRecovery || restoreTarget != nil || material != nil || sourceRequest != nil || citationSelection != nil || chapterRequest != nil || showingNotebook || referenceSeed != nil ||
        readingRequest != nil || editingSettings || showingLaunch || choosingTarget || editingProject || editingPlan || picking || rename || remove
    }
    @State private var choosingTarget = false
    @State private var selectedBook: AdminNovelSummary?
    @State private var linkedResult: AIAgentSession?
    private var linkedID: String? {
        guard let id = current?.id else { return nil }
        return index?.sessions.first(where: { $0.id == id })?.linkedSessionId
    }
    @State private var toolsPresented = false
    @State private var toolNotebook = false
    @State private var picking = false
    @State private var restoreTarget: LibraryTurn?
    @State private var confirmRecovery = false

    private func recoverOutgoing(replacing: Bool = false) {
        guard token == APIClient.shared.token else { return }
        if message.hasDraft && !replacing { confirmRecovery = true; return }
        guard message.editFailedMessage(replacing: replacing) else { return }
        error = ""
        inputFocus = .message
    }

    private var quoteTarget: Binding<AIAgentQuote?>? {
        guard !busy, !message.awaitingReceipt else { return nil }
        return Binding(get: { message.quote }, set: { value in
            guard !message.busy, !message.awaitingReceipt, token == APIClient.shared.token else { return }
            message.quote = value
        })
    }
    @State private var error = ""
    @State private var title = ""
    @State private var rename = false
    @State private var remove = false
    private var active: Bool { turns.last?.active == true }
    private var path: String { root + "/sessions/" + (current?.id ?? "") }

    private var earlier: ConversationHistoryPage? {
        guard more else { return nil }
        return ConversationHistoryPage(loading: loadingEarlier, disabled: active || busy || refreshing) {
            Task { await read(older: true) }
        }
    }

    private var page: some View {
        ConversationPage(
            mode: .library(title: current?.title), menuDisabled: busy || message.pending != nil,
            ready: current == nil || planReady || message.pending != nil,
            error: message.pending != nil || error.isEmpty ? nil : error, refreshing: refreshing || busy,
            retry: { Task { await refresh() } }, earlier: earlier,
            readingOverlay: readingOverlay,
            scrollMarker: message.pending?.id ?? "\(turns.last?.taskId ?? ""):\(turns.last?.status ?? "")",
            waitingForReply: message.pending != nil || (active && turns.last?.answer == nil &&
                (message.live.taskID != turns.last?.taskId || !message.live.hasPreview)),
            followsBottom: $followsBottom
        ) {
            menuItems
        } messages: {
            ForEach(turns) { turn in exchange(turn) }
            if let outgoing = message.pending {
                VStack(alignment: .leading, spacing: 10) {
                    ConversationBubble(text: outgoing.text)
                    if let failure = outgoing.failure {
                        LoadErrorNotice(message: failure, isLoading: busy, retry: { Task { await deliver() } })
                        if outgoing.taskID == nil {
                            Button("恢复到输入框") { recoverOutgoing() }
                            .confirmationDialog("用待确认的消息替换当前草稿和引用？", isPresented: $confirmRecovery, titleVisibility: .visible) {
                                Button("替换草稿", role: .destructive) { recoverOutgoing(replacing: true) }
                                Button("保留当前草稿", role: .cancel) {}
                            }
                            .buttonStyle(ReaderPanelInlineButtonStyle())
                            .disabled(busy)
                        }
                    } else {
                        ConversationProgress(step: outgoing.taskID == nil ? "正在发送" : "正在思考")
                            .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                    }
                }
                .accessibilityIdentifier("agent.library.outgoing")
            }
        } composer: {
            LibraryComposerHost { composer }
        }
    }

    var body: some View {
        page
            .task {
                if !appeared {
                    appeared = true
                    // Consume once, even if SwiftUI rebuilds the destination during navigation.
                    let sendOnOpen = message.sendOnOpen
                    message.sendOnOpen = false
                    if sendOnOpen && current == nil {
                        Task { await deliver() }
                        return
                    } else if startNotebook && current != nil { showingNotebook = true }
                    else if current == nil { inputFocus = .message }
                }
                // A send may have begun in a previous presentation of this draft.
                while busy && !Task.isCancelled {
                    do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
                }
                if !Task.isCancelled { await read() }
            }
            .task(id: current?.settingsRevision != nil) {
                if current?.settingsRevision != nil { await loadPresets() }
            }
            .sheet(isPresented: $editingSettings) {
                LibrarySettingsSheet(draft: settingsDraft, save: saveSettings)
            }
            .task(id: active ? turns.last?.taskId : nil) {
                if active, let id = turns.last?.taskId { await followReply(id) }
            }
            .sheet(isPresented: $showingNotebook, onDismiss: { proposedName = ""; Task { await refresh() } }) {
                LibraryNotebookView(token: token, path: path + "/notebook", clips: notebookClips,
                                    sources: notebookSources, reviewing: reviewing, referenceSeed: nil, suggestedName: proposedName)
            }
            .sheet(item: $chapterRequest) { request in
                NavigationStack {
                    ConversationChapterPreview(novelID: request.link.novelID, chapterID: request.link.chapterID, token: token)
                }
            }
            .sheet(item: $citationSelection) { selection in
                CitationSheet(selection: selection, token: token)
            }
            .sheet(item: $sourceRequest, onDismiss: {
                if let pendingSource {
                    self.pendingSource = nil
                    referenceSeed = pendingSource
                }
            }) { request in
                if let turn = turns.first(where: { $0.id == request.id }) {
                    LibrarySourcePanel(turn: turn, token: token, number: request.number, canReference: !active && planReady && !busy) {
                        pendingSource = ConversationReferenceSeed(text: $0.excerpt, evidenceID: $0.id)
                        sourceRequest = nil
                    }
                }
            }
            .sheet(item: $readingRequest, onDismiss: {
                if let draftAfterReading {
                    self.draftAfterReading = nil
                    referenceSeed = draftAfterReading
                }
            }) { request in
                NavigationStack {
                    readingPage(request.id)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("完成") { readingRequest = nil }
                            }
                        }
                }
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
                AdminNovelPickerSheet(options: books, selection: .creation(""), loading: loadingBooks,
                                      loadError: booksError, retry: retryBooks, dismissOnSelect: false) {
                    selectedBook = $0
                }
                .sheet(item: $selectedBook, onDismiss: {
                    if linkedResult != nil { choosingTarget = false }
                }) { book in
                    if let id = current?.id {
                        AdminAIAgentCreateSheet(novelID: book.id, novelTitle: book.title, initialAnchor: "",
                                                token: token, libraryID: id) { linkedResult = $0 }
                    }
                }
            }
            .sheet(isPresented: $editingProject) { projectEditor }
            .sheet(isPresented: $editingPlan) { planEditor }
            .sheet(isPresented: $picking, onDismiss: {
                if !historyPresented && !message.awaitingReceipt { inputFocus = .message }
            }) {
                LibraryReferencePicker(message: message, books: books, loadingBooks: loadingBooks,
                                       booksError: booksError, retryBooks: retryBooks) {
                    if message.input.last == "@" { message.input.removeLast() }
                }
            }
            .confirmationDialog("用这条历史消息替换当前草稿和引用？", isPresented: Binding(
                get: { restoreTarget != nil }, set: { if !$0 { restoreTarget = nil } }
            ), titleVisibility: .visible, presenting: restoreTarget) { turn in
                Button("替换草稿", role: .destructive) { restore(turn) }
                Button("保留当前草稿", role: .cancel) {}
            }
            .alert("修改对话标题", isPresented: $rename) {
                TextField("标题", text: $title)
                Button("保存") { Task { await mutate(delete: false) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("解除关联后，两段对话会分别出现在历史中。已生成的内容和作品都会保留。",
                isPresented: Binding(get: { disconnectTarget != nil }, set: { if !$0 { disconnectTarget = nil } }),
                titleVisibility: .visible, presenting: disconnectTarget) { target in
                Button("解除作品关联") { Task { await disconnect(target) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("删除对话、全部消息和本对话的新书草案？独立项目、参考卡和已建作品会保留。", isPresented: $remove, titleVisibility: .visible) {
                Button("删除", role: .destructive) { Task { await mutate(delete: true) } }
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

    private var settings: LibraryDialogSettings { current?.dialogSettings ?? LibraryDialogSettings() }

    private func loadPresets() async {
        do {
            presets = try await AdminAgentAPI(token: token).presets()
            presetError = nil
        } catch { if !Task.isCancelled { presetError = error.localizedDescription } }
    }

    private func updateSettings(_ value: LibraryDialogSettings) {
        Task {
            do { try await saveSettings(value) }
            catch { self.error = error.localizedDescription }
        }
    }

    private func saveSettings(_ value: LibraryDialogSettings) async throws {
        guard let revision = current?.settingsRevision, let id = current?.id,
              !busy, !active, message.pending == nil, APIClient.shared.token == token else { throw CancellationError() }
        message.busy = true
        defer { message.busy = false }
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
        let saved: LibrarySession = try await AdminAPI.parityRequest("PATCH", path,
            body: ["expectedRevision": revision, "dialogSettings": encoded], token: token)
        guard current?.id == id, APIClient.shared.token == token else { throw CancellationError() }
        if settings.contentPreferences != value.contentPreferences, let user = AppState.shared.user {
            AgentScaleDefaults(userID: user.id).remember(value.contentPreferences)
        }
        message.current = saved
        error = ""
    }

    private func selectScale(_ scale: AgentScale) {
        var next = settings
        guard scale != AgentScale(next.contentPreferences) else { return }
        let confirmed = next.contentPreferences.adultCharactersConfirmed ||
            AppState.shared.user.map { AgentScaleDefaults(userID: $0.id).fallback.adultCharactersConfirmed } == true
        next.contentPreferences = scale.preferences(confirmed: confirmed)
        next.overrideScale = true
        if scale == .explicit && (!confirmed || ContentAccessStore.shared.mode != "adult") {
            settingsDraft = next
            editingSettings = true
        } else { updateSettings(next) }
    }

    @ViewBuilder private var menuItems: some View {
        if current?.settingsRevision != nil {
            Section {
                ConversationSettingsMenu(presetID: Binding(get: { settings.providerPresetId }, set: { id in
                    var next = settings
                    next.providerPresetId = id
                    updateSettings(next)
                }), presets: presets, presetError: presetError, reload: loadPresets,
                scale: Binding(get: { AgentScale(settings.contentPreferences) }, set: selectScale),
                automatic: true, locked: active || !planReady || message.pending != nil) {
                    settingsDraft = settings
                    editingSettings = true
                }
            }
        }
        Section {
            Button("写作参考与草稿") { reviewing = false; showingNotebook = true }
            if returnToBook == nil && linkedID == nil {
                Button(project.sessionId == nil ? "创建新作品" : "继续创作") { prepareReview(current?.workspaceId == nil ? .book : .launch, answer: "") }
            }
        }
        .disabled(active || !planReady || message.pending != nil)
        if returnToBook == nil, index?.linkingAvailable == true, linkedID == nil {
            Button("关联已有作品", systemImage: "link") { choosingTarget = true }
                .disabled(active || !planReady || message.pending != nil)
                .accessibilityIdentifier("agent.library.connect")
        }
        if let returnToBook {
            Button("返回作品对话", systemImage: "book", action: returnToBook)
        } else if let linkedID {
            Button("返回作品对话", systemImage: "book") { Task { await resumeWriting(linkedID) } }
        }
        if let linkedID, current?.settingsRevision != nil {
            Button("解除作品关联") { disconnectTarget = linkedID }.disabled(active || message.pending != nil)
        }
        Button("重命名") { title = current?.title ?? ""; rename = true }
        Button("删除", role: .destructive) { remove = true }
    }

    @ViewBuilder private func readingPage(_ id: String) -> some View {
        if let turn = turns.first(where: { $0.taskId == id }) {
            let fragment = message.stopped.first(where: { $0.id == id })?.text
            let live = message.live.taskID == id ? message.live.text : ""
            let body = turn.answer ?? fragment ?? live
            let state = turn.active ? "正在生成" : (turn.answer == nil ? "未完成" : "已完成")
            LiveReadingPage(text: body, title: current?.title ?? "对话", status: state, running: turn.active) {
                if turn.active {
                    Button("停止生成") { Task { await cancel() } }.frame(minHeight: 44)
                } else if !body.isEmpty && !body.contains("当前权限无法查看这条回复") {
                    Button("保存为草稿") {
                        draftAfterReading = ConversationReferenceSeed(text: body, isDraft: true)
                        readingRequest = nil
                    }.frame(minHeight: 44)
                } else {
                    Text(turn.error ?? "暂时没有可阅读的正文").font(.footnote)
                }
            }
        }
    }

    private func continueFragment(_ text: String) {
        // Allow for the quote markers without cutting a grapheme.
        var budget = 7900
        let tail = text.reversed().prefix { character in
            budget -= character.isNewline ? 3 : character.utf16.count
            return budget >= 0
        }
        let excerpt = String(tail.reversed())
        message.quote = AIAgentQuote(label: excerpt == text ? "未完成稿" : "未完成稿末尾节选", text: excerpt)
        message.input = "请接着这份未完成稿的末尾继续写，只回复新增正文。"
        inputFocus = .message
    }

    private func restore(_ turn: LibraryTurn) {
        guard !busy, !message.awaitingReceipt, token == APIClient.shared.token else { return }
        message.quote = nil
        message.input = turn.question
        message.allowSearch = turn.selection.useLibrary
        message.selection = turn.selection.selection.map { ref in
            LibrarySelection(id: ref.novelId, title: turn.sources.first { $0.novelId == ref.novelId }?.book ?? "原引用",
                             ordinal: ref.ordinal > 0 ? String(ref.ordinal) : "", pin: ref.pin)
        }
        inputFocus = .message
    }

    private func exchange(_ turn: LibraryTurn) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ConversationQuestion(text: turn.question, quoted: quoteTarget)
            VStack(alignment: .leading, spacing: 0) {
                if let execution = turn.execution {
                    ReplyActivity(execution: execution, onExpand: { followsBottom = false }) {
                        ExecutionSteps(steps: execution.steps, commentary: execution.commentary, onExpand: { followsBottom = false })
                    }
                    .padding(.bottom, 12)
                    .id(turn.taskId)
                }
                if !turn.sources.isEmpty || turn.materials?.isEmpty == false { evidence(turn) }
                if let answer = turn.answer {
                    if turn.active || answer.contains("当前权限无法查看这条回复") {
                        AgentMarkdownView(content: answer).foregroundStyle(ReadingSpace.ink)
                    } else {
                        ConversationReply(citations: Set(turn.sources.map(\.number)), text: answer, material: $material,
                                          quoted: quoteTarget, canReference: current != nil && !active && planReady && !busy,
                                          saveDraft: current?.settingsRevision == nil ? nil : {
                            referenceSeed = ConversationReferenceSeed(text: answer, isDraft: true)
                        }) {
                            referenceSeed = ConversationReferenceSeed(text: answer)
                        }
                    }
                } else if turn.active {
                    LibraryLiveText(live: message.live, id: turn.taskId, step: turn.step, onExpand: { followsBottom = false }) {
                        readingRequest = LibraryReadingRequest(id: turn.taskId)
                    }
                } else {
                    if turn.status == "cancelled", let fragment = message.stopped.first(where: { $0.id == turn.taskId }) {
                        ConversationStreamText(preview: fragment.text, running: false).padding(.bottom, 8)
                        HStack(spacing: 16) {
                            Button("复制") { UIPasteboard.general.string = fragment.text }
                            Button("保存为草稿") {
                                referenceSeed = ConversationReferenceSeed(text: fragment.text, isDraft: true)
                            }
                            if message.input.isEmpty && message.quote == nil && !active && message.pending == nil {
                                Button("接着写") { continueFragment(fragment.text) }
                            }
                        }
                        .buttonStyle(ReaderPanelInlineButtonStyle())
                        .disabled(busy)
                    }
                    Text(verbatim: turn.status == "cancelled" ? "已停止" : turn.error ?? "回复未完成")
                        .textSelection(.enabled)
                        .foregroundStyle(turn.status == "cancelled" ? ReadingSpace.profileMuted : AppTheme.danger)
                    Button("恢复到输入框") {
                        if message.hasDraft || message.allowSearch != turn.selection.useLibrary { restoreTarget = turn }
                        else { restore(turn) }
                    }
                    .buttonStyle(ReaderPanelInlineButtonStyle())
                    .disabled(busy || message.awaitingReceipt)
                }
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
        }
        .environment(\.citationActions, citationActions(for: turn))
        .environment(\.openURL, OpenURLAction { url in
            guard let site = ServerConfig.shared.baseURL,
                  let link = ReaderChapterLink(url: url, site: site) else { return .systemAction }
            followsBottom = false
            chapterRequest = ConversationChapterRequest(link: link)
            return .handled
        })
    }

    private func citationActions(for turn: LibraryTurn) -> CitationActions {
        let sources = turn.sources.map {
            CitationSource(number: $0.number, title: "《\($0.book)》 · \($0.title)", novelID: $0.novelId,
                           chapterID: $0.chapterId, citation: $0.citation)
        }
        var actions = CitationActions(sources: sources, open: { items in
            guard token == APIClient.shared.token, let first = items.first else { return }
            followsBottom = false
            if items.count == 1 && first.chapterID == nil {
                sourceRequest = LibrarySourceRequest(id: turn.id, number: first.number)
            } else {
                citationSelection = CitationSelection(sources: items)
            }
        })
        if !active && planReady && !busy && !message.awaitingReceipt && message.quote == nil {
            actions.quote = { source in
                guard token == APIClient.shared.token, !active, !busy, !message.awaitingReceipt, planReady, message.quote == nil else { return }
                message.quote = AIAgentQuote(label: source.title, text: source.citation.excerpt)
                inputFocus = .message
            }
        }
        return actions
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
        Button {
            followsBottom = false
            sourceRequest = LibrarySourceRequest(id: turn.id, number: nil)
        } label: {
            Text(turn.sources.isEmpty ? "本轮资料" : "查看 \(turn.sources.count) 处原文")
                .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var projectChanged: Bool { working != project || !excerpt.isEmpty }
    private var planChanged: Bool { draft != (plan ?? LibraryPlan()) }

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
                Section {
                    TextField("书名", text: $working.title)
                    TextField("作者", text: $working.author)
                } header: {
                    Text("新书资料 · 建书时必填")
                } footer: {
                    Text("仅管理员可见，不发布正文。")
                }
                DisclosureGroup("核对创作约定", isExpanded: $reviewingFields) {
                    projectField("人物", $working.characters)
                    projectField("世界观", $working.world)
                    projectField("情节", $working.plot)
                    projectField("参考偏好", $working.preferences)
                }
                Section {
                    if !excerpt.isEmpty {
                        AgentPanelNotice("保存前，请先将摘录加入草案或舍弃摘录。")
                    }
                    if !projectChanged && project.revision > 0 && !project.title.isEmpty && !project.author.isEmpty &&
                        ![project.characters, project.world, project.plot, project.preferences].allSatisfy({ $0.isEmpty }) {
                        Button("确认建书") { confirmBook = true }
                            .buttonStyle(AgentPanelButtonStyle(prominent: true))
                            .disabled(active)
                    }
                    if busy { ProgressView("正在处理…") }
                    if !error.isEmpty { AgentPanelNotice(error, isError: true) }
                }
            }
            .disabled(busy)
            .navigationTitle("新书草案")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(projectChanged ? "取消" : "完成") {
                        if projectChanged { discardingProject = true } else { editingProject = false }
                    }
                    .disabled(busy)
                    .confirmationDialog("放弃未保存的草案和摘录？", isPresented: $discardingProject, titleVisibility: .visible) {
                        Button("放弃修改", role: .destructive) { editingProject = false }
                        Button("继续编辑", role: .cancel) {}
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await changeProject(confirm: false) } }
                        .disabled(busy || active || working == project || !excerpt.isEmpty)
                }
            }
            .confirmationDialog("确认创建《\(project.title)》并写入以上创作约定？", isPresented: $confirmBook, titleVisibility: .visible) {
                Button("创建并开始创作") { Task { await changeProject(confirm: true) } }
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .interactiveDismissDisabled(busy || projectChanged)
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
            if confirm { body["fallbackPreferences"] = try AgentScaleDefaults.requestFields(token: token)["fallbackPreferences"] }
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
                }
                if busy { ProgressView("正在处理…") }
                if !error.isEmpty { AgentPanelNotice(error, isError: true) }
                if plan != nil {
                    Section {
                        Button("撤销档案", role: .destructive) { clearingPlan = true }
                            .disabled(active)
                            .confirmationDialog("撤销档案并放弃本次编辑？聊天记录会保留。", isPresented: $clearingPlan, titleVisibility: .visible) {
                                Button("撤销档案", role: .destructive) { Task { await updatePlan(clear: true) } }
                                Button("取消", role: .cancel) {}
                            }
                    } footer: { Text("撤销后保留聊天记录。") }
                }
            }
            .disabled(busy)
            .navigationTitle("参考档案")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        if planChanged { discardingPlan = true } else { editingPlan = false }
                    }
                    .disabled(busy)
                    .confirmationDialog("放弃未保存的档案修改？", isPresented: $discardingPlan, titleVisibility: .visible) {
                        Button("放弃修改", role: .destructive) { editingPlan = false }
                        Button("继续编辑", role: .cancel) {}
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await updatePlan(clear: false) } }.disabled(busy || active)
                }
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .interactiveDismissDisabled(busy || planChanged)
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

    private func disconnect(_ target: String) async {
        guard let current, linkedID == target, !busy, !active, APIClient.shared.token == token else { return }
        message.busy = true
        defer { message.busy = false }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest("POST", path + "/disconnect",
                body: ["sessionId": target], token: token)
            didDisconnect(current)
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

    private var composer: some View {
        let length = message.composedInput.utf16.count
        return ConversationComposer(
            input: Binding(get: { message.input }, set: { value in
                let previous = message.input
                message.input = value
                if inputFocus == .message && !busy && !message.awaitingReceipt && message.allowSearch
                    && message.canAddReference && ConversationReferencePolicy.startsReference(previous: previous, current: value) {
                    inputFocus = nil
                    picking = true
                }
            }), quote: $message.quote, focus: $inputFocus,
            toolsPresented: $toolsPresented, historyPresented: historyPresented,
            inputIdentifier: "agent.library.input", messageLength: length,
            showsAction: active || !message.input.isEmpty
        ) {
            if !message.allowSearch {
                Button("查书已关闭", systemImage: "books.vertical") { toolsPresented = true }
                    .font(.subheadline).frame(minHeight: 44)
            }
            LibraryReferenceRows(message: message, inputFocus: $inputFocus)
        } action: {
            Button {
                if active { Task { await cancel() } }
                else { Task { await send() } }
            } label: {
                ConversationActionIcon(stopping: active)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(active ? "停止" : "发送")
            .disabled(!active && (message.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || length > 8000))
        } tools: {
            LibraryConversationTools(message: message, index: index, active: active, token: token,
                                     books: books, loadingBooks: loadingBooks, booksError: booksError,
                                     retryBooks: retryBooks, openNotebook: { toolNotebook = true })
                .sheet(isPresented: $toolNotebook, onDismiss: { Task { await refresh() } }) {
                    LibraryNotebookView(token: token, path: path + "/notebook", clips: notebookClips,
                                        sources: notebookSources, reviewing: false, referenceSeed: nil)
                }
        }
        .matchedGeometryEffect(id: "assistantComposer", in: composerMotion, properties: .position)
        .disabled(busy || message.pending != nil || (current != nil && !planReady))
    }

    private func refresh() async {
        refreshing = true
        defer { refreshing = false }
        await reload()
        await read()
    }

    private func followReply(_ id: String) async {
        let api = AdminAgentAPI(token: token)
        let live = message.live
        live.begin(id)
        var failures = 0
        func stillCurrent() -> Bool {
            !Task.isCancelled && APIClient.shared.token == token && active && turns.last?.taskId == id
        }
        while stillCurrent() {
            do {
                for try await event in api.taskStream(id) {
                    guard stillCurrent() else { return }
                    live.receive(event)
                    failures = 0
                    if !event.isRunning { break }
                }
            } catch {
                guard stillCurrent() else { return }
                if case APIError.http(let status, _) = error, [401, 403].contains(status) {
                    live.begin("")
                    self.error = error.localizedDescription
                    return
                }
                failures += 1
            }
            guard stillCurrent() else { return }
            // A closed stream can mean completion, a network drop or the server's auth renewal.
            // Only reread history. Never resubmit the message to restart a stream.
            await read()
            guard stillCurrent() else { return }
            if !error.isEmpty { failures += 1 }
            live.reconnecting = failures > 0
            do { try await Task.sleep(for: .milliseconds(failures == 0 ? 500 : min(6000, failures * 1000))) }
            catch { return }
        }
    }

    private func read(older: Bool = false) async {
        guard let id = current?.id else { return }
        if older {
            guard !loadingEarlier else { return }
            loadingEarlier = true
        }
        defer { if older { loadingEarlier = false } }
        let suffix = older ? "?before=" + (turns.first?.cursor ?? "") : ""
        do {
            let page: Page = try await AdminAPI.parityRequest("GET", path + suffix, token: token)
            guard !Task.isCancelled, current?.id == id else { return }
            if !older && (page.session.settingsRevision ?? 0) >= (current?.settingsRevision ?? 0) {
                message.current = page.session
                plan = page.session.plan
                project = page.session.project ?? LibraryProject()
                planReady = true
            }
            if !older, let outgoing = message.pending {
                if page.turns.contains(where: { $0.requestId == outgoing.id || $0.taskId == outgoing.taskID }) {
                    message.pending = nil
                } else if outgoing.taskID != nil {
                    message.pending?.failure = "消息已送达，请刷新查看回复。"
                }
            }
            if !older, let last = page.turns.last, !last.active && last.taskId == message.live.taskID {
                if last.status == "cancelled" && !message.live.text.isEmpty {
                    // Explicitly local only: a stopped preview never becomes a completed reply or prompt.
                    message.stopped.append((last.taskId, message.live.text))
                    if message.stopped.count > 4 { message.stopped.removeFirst() }
                }
                message.live.begin("")
            }
            turns = page.turns + (older ? turns : [])
            more = page.more
            error = ""
        } catch {
            guard !Task.isCancelled, current?.id == id else { return }
            if message.pending != nil { message.pending?.failure = error.localizedDescription }
            else { self.error = error.localizedDescription }
        }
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
        guard !AppState.shared.pathUnavailable else {
            AppFeedbackCenter.shared.show("连接网络后可发送，草稿已保留", kind: .info)
            return
        }
        guard message.stageMessage() else { return }
        await deliver()
    }

    private struct Delivery: Decodable { let taskId: String }

    private func deliver() async {
        guard !busy, let outgoing = message.pending, APIClient.shared.token == token else { return }
        guard !AppState.shared.pathUnavailable else {
            message.pending?.failure = "连接网络后可重试"
            return
        }
        // Release the focus binding before disabling the field for the receipt.
        inputFocus = nil
        followsBottom = true
        message.busy = true
        message.pending?.failure = nil
        error = ""
        defer { message.busy = false }
        // Once acknowledged, a retry only reads the receipt. Never repeat the model request.
        if outgoing.taskID != nil { await read(); return }
        do {
            let refs: [[String: Any]] = (outgoing.allowSearch ? outgoing.selection : []).map { item in
                var ref: [String: Any] = ["novelId": item.id, "ordinal": item.ordinal.isEmpty ? 0 : Int(item.ordinal) ?? -1]
                if let pin = item.pin {
                    let value: [String: Any] = ["chapterId": pin.chapterId, "revision": pin.revision, "offset": pin.offset]
                    ref["pin"] = value
                }
                return ref
            }
            var body: [String: Any] = ["content": outgoing.text, "selection": refs, "useLibrary": outgoing.allowSearch, "reasoningMode": outgoing.reasoningMode]
            if current == nil {
                let created: LibrarySession = try await AdminAPI.parityRequest("POST", root + "/sessions", body: try AgentScaleDefaults.requestFields(token: token), token: token)
                guard APIClient.shared.token == token else { throw CancellationError() }
                message.current = created
                planReady = true
                didCreate(created)
            }
            body["contentMode"] = ContentAccessStore.shared.mode
            body["settingsRevision"] = current?.settingsRevision
            body["requestId"] = outgoing.id
            let receipt: Delivery = try await AdminAPI.parityRequest("POST", path + "/messages", body: body, token: token)
            guard APIClient.shared.token == token else { return }
            message.pending?.taskID = receipt.taskId
            Task { await reload() }
            await read()
        } catch {
            message.pending?.failure = error.localizedDescription
        }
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
        guard let id = current?.id, !id.isEmpty else { return }
        let cache = ReaderSnapshot()
        do {
            if delete {
                try await AdminAgentAPI(token: token).removeLibrarySession(id)
            } else {
                let _: EmptyResponse = try await AdminAPI.parityRequest("PATCH", path, body: ["title": title], token: token)
            }
            await cache?.invalidateLibrary(SavedLibraryIndex.key)
            guard APIClient.shared.token == token else { return }
            if delete { didDelete(id); return }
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

    @State private var discarding = false

    private var hasInput: Bool {
        !title.isEmpty || !author.isEmpty || !summary.isEmpty || !brief.isEmpty || !versions.isEmpty
    }

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                if busy { ProgressView("正在处理…") }
                if !error.isEmpty {
                    Section {
                        AgentPanelNotice(error, isError: true)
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
                    Button(preview == nil ? "取消" : "返回修改") {
                        if preview != nil {
                            preview = nil
                            error = ""
                        } else if hasInput {
                            discarding = true
                        } else {
                            dismiss()
                        }
                    }
                    .disabled(busy)
                    .confirmationDialog("放弃本次建书填写的内容？", isPresented: $discarding, titleVisibility: .visible) {
                        Button("放弃修改", role: .destructive) { dismiss() }
                        Button("继续编辑", role: .cancel) {}
                    }
                }
            }
            .task { await run("list") }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .interactiveDismissDisabled(busy || hasInput)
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
                let page: Catalog = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                versions = [:]
                preview = nil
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
                body["fallbackPreferences"] = try AgentScaleDefaults.requestFields(token: token)["fallbackPreferences"]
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
}

private extension LibraryChatDraft {
    func insert(_ hit: LibrarySearchHit) -> Bool {
        guard !busy, !awaitingReceipt, canAddReference, !selection.contains(where: { $0.id == hit.novelId }) else { return false }
        allowSearch = true
        selection.append(LibrarySelection(id: hit.novelId, title: hit.book + " · " + hit.title,
            pin: LibraryPin(chapterId: hit.chapterId, revision: hit.revision, offset: hit.offset)))
        return true
    }
}

struct LibrarySearchView: View {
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
    let message: LibraryChatDraft
    var onInsert: () -> Void = {}
    private var selected: [String] { message.selection.map(\.id) }
    private let root = "/api/ai/agent/library"
    @Environment(\.dismiss) private var dismiss
    @State private var status: Status?
    @State private var results: Results?
    @State private var previewHit: LibrarySearchHit?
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
            .sheet(item: $previewHit) { hit in
                NavigationStack {
                    ConversationChapterPreview(novelID: hit.novelId, chapterID: hit.chapterId, token: token)
                }
            }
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
            Button { previewHit = hit } label: {
                Text(verbatim: hit.title).frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.borderless)
            .accessibilityHint("预览原章，不计入阅读记录")
            Text(hit.reasons.joined(separator: " · ")).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            if !hit.people.isEmpty {
                AgentPanelNotice("可能的人名 " + hit.people.joined(separator: "、"))
            }
            Text(hit.excerpt).foregroundStyle(ReadingSpace.ink).lineSpacing(5).textSelection(.enabled)
            let included = selected.contains(hit.novelId)
            Button(included ? "已引用这本书" : selected.count >= 3 ? "已选三本书" : "引用这段原文") {
                guard APIClient.shared.token == token else { return }
                guard message.insert(hit) else { return }
                onInsert()
                dismiss()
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

private struct LibrarySourceRequest: Identifiable {
    let id: String
    let number: Int?
}

private struct LibrarySourcePanel: View {
    let turn: LibraryTurn
    let token: String
    let number: Int?
    let canReference: Bool
    let useReference: (LibraryTurn.Source) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var detent: PresentationDetent = .medium

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        ForEach(turn.sources) { source in
                            sourceRow(source).id(source.number)
                        }
                        if let materials = turn.materials, !materials.isEmpty {
                            Text("本轮资料").font(.headline)
                            ForEach(materials.indices, id: \.self) { index in
                                Text(verbatim: materials[index]).font(.subheadline)
                            }
                        }
                    }
                    .frame(maxWidth: 700, alignment: .leading)
                    .padding(20)
                }
                .onAppear { if let number { proxy.scrollTo(number, anchor: .top) } }
            }
            .background(ReadingSpace.profilePaper)
            .navigationTitle(turn.sources.isEmpty ? "本轮资料" : "引用原文")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
    }

    private func sourceRow(_ source: LibraryTurn.Source) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: "\(source.number)  ·  《\(source.book)》")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            Text(verbatim: source.title).font(.system(.headline, design: .serif))
            if !source.excerpt.isEmpty {
                Text(verbatim: source.excerpt).lineSpacing(6).textSelection(.enabled)
                    .padding(.leading, 14)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(AppTheme.primary.opacity(number == source.number ? 0.7 : 0.2)).frame(width: 2)
                    }
            }
            if let chapter = source.chapterId {
                AppAdaptiveRow(spacing: 12) {
                    NavigationLink("预览原章") {
                        ConversationChapterPreview(novelID: source.novelId, chapterID: chapter, token: token, citation: source.citation)
                            .onAppear { detent = .large }
                    }
                    if canReference && !source.excerpt.isEmpty {
                        Button("用作写作参考") { useReference(source) }
                            .accessibilityHint("带入节选和原章依据，保存前可编辑")
                    }
                }
                .buttonStyle(ReaderPanelInlineButtonStyle())
            }
            Divider()
        }
        .foregroundStyle(ReadingSpace.ink)
    }
}
