import SwiftUI
import CatslibraryCore

/// Shared by the bottom tab, AI services and the book workspace.
struct AdminAIAgentView: View {
    var initialNovel: Novel? = nil
    var afterChapterID: String? = nil
    var isTabRoot = false
    @Environment(AppState.self) private var appState
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var composerMotion
    @FocusState private var homeFocus: ConversationInputFocus?
    @State private var showHomeSearch = false
    @State private var showHomeReferences = false
    @State private var homeMention = false
    @State private var showAttachments = false
    @State private var selectedID = ""
    @State private var books: [AdminNovelSummary] = []
    @State private var sessions: [AIAgentSession] = []
    @State private var savedHistory: SavedBookHistory?
    @State private var booksRequest = UUID()
    @State private var openingRequest = UUID()
    @State private var indexRevision: UUID?
    @State private var sessionsRevision: UUID?
    private static let booksKey = "creation-books"

    private var indexScope: [String] {
        [appState.user?.id ?? "", appState.user?.role ?? "", ServerConfig.serverURL, ContentAccessStore.shared.revision.uuidString]
    }

    private func accepts(_ token: String, _ cache: ReaderSnapshot?, _ scope: [String]) -> Bool {
        !Task.isCancelled && appState.user?.isAdmin == true && APIClient.shared.token == token
            && scope == indexScope && cache?.isCurrent != false
    }
    private enum Destination {
        case book(AIAgentSession)
        case library(LibraryChatDraft, notebook: Bool)
    }

    @State private var destination: Destination?
    @State private var discussion: LibraryChatDraft?
    private var discussionPresented: Binding<Bool> {
        Binding(get: { discussion != nil }, set: { if !$0 { discussion = nil } })
    }
    @State private var library: LibraryHistory?
    @State private var libraryRequest = UUID()
    @State private var libraryError: String?
    // The empty key is reserved for the one unsent, unbound conversation.
    @State private var libraryDrafts: [String: LibraryChatDraft] = [:]
    @State private var showInspirations = false
    @State private var showProjects = false
    @State private var projectSelection: LibrarySession?
    @State private var openNotebook = false
    @State private var selectedForCreation = false
    @State private var loadingLibrary = true
    private var activeSession: AIAgentSession? {
        if case .book(let session) = destination { return session }
        return nil
    }
    private var selectedHistoryID: String? {
        if let activeSession { return CreationHistoryItem.book(activeSession).id }
        if case .library(let draft, _) = destination, let session = draft.current {
            if let target = library?.sessions.first(where: { $0.id == session.id })?.linkedSessionId,
               historyItems.contains(where: { $0.id == "book:" + target }) { return "book:" + target }
            return CreationHistoryItem.library(session, "").id
        }
        return nil
    }
    private var inConversation: Binding<Bool> {
        Binding(get: { destination != nil }, set: { if !$0 { returnHome() } })
    }
    private var historyItems: [CreationHistoryItem] {
        let revision = ContentAccessStore.shared.revision
        var books: [CreationHistoryItem] = []
        if listNovelID == historyNovelID, sessionsRevision == revision {
            books = savedHistory?.rows.map(CreationHistoryItem.saved) ?? sessions.map(CreationHistoryItem.book)
        }
        guard !filterByBook, indexRevision == revision, let library else { return books }
        let titles = Dictionary((library.workspaces ?? []).map { ($0.id, $0.title) },
                                uniquingKeysWith: { first, _ in first })
        // Suppress the source only when its destination is actually loaded (including paged history).
        let visibleIDs = Set(books.map(\.id))
        let chats = library.sessions.filter { source in
            guard let target = source.linkedSessionId else { return true }
            return !visibleIDs.contains("book:" + target)
        }.map { session in
            CreationHistoryItem.library(session, session.workspaceId.map { titles[$0] ?? "创作项目" } ?? "书库对话")
        }
        // Old servers already order library sessions but do not return timestamps.
        return (books + chats).sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
    }
    @State private var showHistory = false
    @State private var sidebarExpanded = true
    @State private var historySearch = ""
    @State private var hasMore = false
    @State private var loadingBooks = false
    @State private var loadingSessions = true
    @State private var error: String?
    @State private var booksError: String?
    @State private var showPicker = false
    @State private var showCreate = false
    @State private var created: AIAgentSession?
    @State private var listRequest = UUID()
    @State private var listNovelID = ""
    @State private var nextSessionOffset = 0
    @State private var filterByBook = false
    @State private var deleteTarget: CreationHistoryItem?
    @State private var showDelete = false
    @State private var deleting = false
    @State private var deleteError: String?

    private var currentNovelID: String { activeSession?.novelId ?? (isTabRoot ? "" : selectedID) }
    private var historyNovelID: String { filterByBook ? currentNovelID : "" }

    private var bookTitle: String {
        books.first(where: { $0.id == selectedID })?.title ?? (initialNovel?.id == selectedID ? initialNovel?.title : nil) ?? "选择小说"
    }

    var body: some View {
        Group {
            if appState.user?.isAdmin == true {
                if isTabRoot {
                    workspace()
                } else {
                    workspace()
                        .navigationDestination(isPresented: inConversation) {
                            workspace(embeddedChat: true)
                        }
                }
            }
            else {
                AgentPanelEmptyState(title: "需要管理员权限", symbol: "lock.shield")
                    .readingSpaceNavigation(softTopEdge: false)
            }
        }
        .toolbarVisibility(isTabRoot ? (showHistory || destination != nil ? .hidden : .visible) : .automatic, for: .tabBar)
        .task(id: indexScope + [appState.refreshRevision.uuidString]) {
            if indexRevision != ContentAccessStore.shared.revision || appState.user?.isAdmin != true {
                library = nil
                books = []
                libraryError = nil
                booksError = nil
                discussion = nil
                showInspirations = false
                showProjects = false
                showCreate = false
                selectedForCreation = false
                showPicker = false
                showHomeSearch = false
                showHomeReferences = false
                showAttachments = false
                indexRevision = ContentAccessStore.shared.revision
            }
            guard appState.user?.isAdmin == true else { return }
            if selectedID.isEmpty, let initialNovel { selectedID = initialNovel.id }
            async let index: Void = loadBooks()
            await loadLibrary()
            await index
        }
        .task(id: indexScope + [historyNovelID, appState.refreshRevision.uuidString]) { await loadSessions() }
        .sheet(isPresented: $showInspirations) {
            if let token = APIClient.shared.token { InspirationsView(token: token) }
        }
        .sheet(isPresented: $showProjects, onDismiss: {
            if let session = projectSelection {
                openLibrary(session, notebook: openNotebook)
                projectSelection = nil
                Task { await loadLibrary() }
            }
        }) {
            if let token = APIClient.shared.token {
                CreationProjectsSheet(index: library, token: token) { session, notebook in
                    projectSelection = session
                    openNotebook = notebook
                    showProjects = false
                }
            }
        }
        .sheet(isPresented: $showPicker, onDismiss: finishCreation) {
            AdminNovelPickerSheet(options: books, selection: .creation(selectedID), loading: loadingBooks,
                                  loadError: booksError, retry: { Task { await loadBooks() } },
                                  dismissOnSelect: !isTabRoot) {
                selectedID = $0.id
                selectedForCreation = isTabRoot
            }
            .sheet(isPresented: $selectedForCreation, onDismiss: {
                if created != nil { showPicker = false }
            }) { creationSheet }
        }
        .sheet(isPresented: $showCreate, onDismiss: finishCreation) { creationSheet }
    }

    @ViewBuilder private var creationSheet: some View {
        if let token = APIClient.shared.token {
            AdminAIAgentCreateSheet(novelID: selectedID, novelTitle: bookTitle,
                initialAnchor: initialNovel?.id == selectedID ? (afterChapterID ?? "") : "", token: token) { created = $0 }
        }
    }

    private func finishCreation() {
        guard let created else { return }
        self.created = nil
        openSession(created)
        Task { await loadSessions() }
    }

    @ViewBuilder
    private func workspace(embeddedChat: Bool = false) -> some View {
        if ReadingSpaceWindowLayout.usesIPadLayout {
            iPadWorkspace(embeddedChat: embeddedChat)
        } else {
            phoneWorkspace(embeddedChat: embeddedChat)
        }
    }

    private func phoneWorkspace(embeddedChat: Bool) -> some View {
        GeometryReader { geometry in
            let isWide = geometry.size.width >= 820 && !dynamicTypeSize.isAccessibilitySize
            let drawerOpen = showHistory && !isWide
            let historyVisible = isWide ? sidebarExpanded : drawerOpen
            let historyWidth = min(340, max(0, geometry.size.width - (dynamicTypeSize.isAccessibilitySize ? 52 : 76)))
            ZStack(alignment: .leading) {
                if !isWide {
                    historySidebar(isPresented: drawerOpen)
                        .frame(width: historyWidth)
                        .allowsHitTesting(drawerOpen)
                        .accessibilityHidden(!drawerOpen)
                        .accessibilityAction(.escape) { setHistoryVisible(false) }
                }

                HStack(spacing: 0) {
                    if isWide {
                        historySidebar(isPresented: sidebarExpanded)
                            .animation(nil, value: sidebarExpanded)
                            .geometryGroup()
                            .frame(width: 300)
                            .frame(width: sidebarExpanded ? 300 : 0, alignment: .leading)
                            .mask {
                                Rectangle().ignoresSafeArea(.container, edges: .vertical)
                            }
                            .allowsHitTesting(sidebarExpanded)
                            .accessibilityHidden(!sidebarExpanded)
                    }
                    navigationPane(
                        isWide: isWide, historyVisible: historyVisible, drawerOpen: drawerOpen, embeddedChat: embeddedChat
                    )
                        .disabled(drawerOpen)
                        .allowsHitTesting(!drawerOpen)
                        .accessibilityHidden(drawerOpen)
                        .animation(nil, value: historyVisible)
                        // Resolve the slide on the pane so native navigation and content move together.
                        .geometryGroup()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                        .background(ReadingSpace.profilePaper)
                        // Round the full paper, including the status and home-indicator areas.
                        // Clipping at the layout bounds would cut off the transparent navigation underlap.
                        .mask {
                            UnevenRoundedRectangle(
                                topLeadingRadius: drawerOpen || (isWide && sidebarExpanded) ? 32 : 0,
                                bottomLeadingRadius: drawerOpen || (isWide && sidebarExpanded) ? 32 : 0
                            )
                            .ignoresSafeArea(.container, edges: .vertical)
                        }
                        .shadow(color: .black.opacity(drawerOpen ? 0.10 : 0), radius: 12, x: -4, y: 0)
                        .overlay {
                            Button { setHistoryVisible(false) } label: {
                                Color.clear.contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("关闭对话历史")
                            .accessibilityIdentifier("agent.history.dismiss")
                            .allowsHitTesting(drawerOpen)
                            .accessibilityHidden(!drawerOpen)
                        }
                        .offset(x: drawerOpen ? historyWidth : 0)
                }
                .animation(reduceMotion ? nil : AppMotion.state, value: historyVisible)
            }
            // Contain the horizontal slide without cutting off drawing in the vertical safe areas.
            // Only the mask expands; navigation controls and keyboard avoidance keep their safe areas.
            .mask {
                Rectangle().ignoresSafeArea(.container, edges: .vertical)
            }
            .background(ReadingSpace.canvas.ignoresSafeArea(.container))
            .onChange(of: isWide) { _, wide in
                if wide { showHistory = false }
            }
        }
        .alert("删除对话？", isPresented: $showDelete, presenting: deleteTarget) { session in
            Button("取消", role: .cancel) { deleteTarget = nil }
            Button("删除", role: .destructive) { Task { await remove(session) } }
        } message: { session in
            Text(verbatim: session.deletionMessage)
        }
    }

    private func iPadWorkspace(embeddedChat: Bool) -> some View {
        GeometryReader { geometry in
            let isWide = geometry.size.width >= 820 && !dynamicTypeSize.isAccessibilitySize
            let drawerOpen = showHistory && !isWide
            let historyVisible = isWide ? sidebarExpanded : drawerOpen
            let historyWidth = ReadingSpaceWindowLayout.historyWidth(
                for: geometry.size.width, accessibility: dynamicTypeSize.isAccessibilitySize
            )
            ZStack(alignment: .leading) {
                // 一份历史视图同时承载宽屏侧栏与窄屏抽屉，跨断点不重置搜索和滚动。
                historySidebar(isPresented: historyVisible)
                    .animation(nil, value: historyVisible)
                    .geometryGroup()
                    .frame(width: historyWidth)
                    .frame(width: isWide && !sidebarExpanded ? 0 : historyWidth, alignment: .leading)
                    .mask { Rectangle().ignoresSafeArea(.container, edges: .vertical) }
                    .disabled(!historyVisible)
                    .allowsHitTesting(historyVisible)
                    .accessibilityHidden(!historyVisible)
                    .accessibilityAction(.escape) {
                        if isWide { sidebarExpanded = false }
                        else { setHistoryVisible(false) }
                    }

                navigationPane(
                    isWide: isWide, historyVisible: historyVisible, drawerOpen: drawerOpen, embeddedChat: embeddedChat
                )
                    .disabled(drawerOpen)
                    .allowsHitTesting(!drawerOpen)
                    .accessibilityHidden(drawerOpen)
                    .animation(nil, value: historyVisible)
                    // Resolve the slide on the pane so native navigation and content move together.
                    .geometryGroup()
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .background(ReadingSpace.profilePaper)
                    // Round the full paper, including the status and home-indicator areas.
                    // Clipping at the layout bounds would cut off the transparent navigation underlap.
                    .mask {
                        UnevenRoundedRectangle(
                            topLeadingRadius: drawerOpen || (isWide && sidebarExpanded) ? 32 : 0,
                            bottomLeadingRadius: drawerOpen || (isWide && sidebarExpanded) ? 32 : 0
                        )
                        .ignoresSafeArea(.container, edges: .vertical)
                    }
                    .shadow(color: .black.opacity(drawerOpen ? 0.10 : 0), radius: 12, x: -4, y: 0)
                    .overlay {
                        Button { setHistoryVisible(false) } label: {
                            Color.clear.contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("关闭对话历史")
                        .accessibilityIdentifier("agent.history.dismiss")
                        .allowsHitTesting(drawerOpen)
                        .accessibilityHidden(!drawerOpen)
                    }
                    .padding(.leading, isWide && sidebarExpanded ? historyWidth : 0)
                    .offset(x: drawerOpen ? historyWidth : 0)
            }
            .animation(reduceMotion ? nil : AppMotion.state, value: historyVisible)
            // Contain the horizontal slide without cutting off drawing in the vertical safe areas.
            // Only the mask expands; navigation controls and keyboard avoidance keep their safe areas.
            .mask {
                Rectangle().ignoresSafeArea(.container, edges: .vertical)
            }
            .background(ReadingSpace.canvas.ignoresSafeArea(.container))
            .onChange(of: isWide) { _, wide in
                if wide { showHistory = false }
            }
        }
        .alert("删除对话？", isPresented: $showDelete, presenting: deleteTarget) { session in
            Button("取消", role: .cancel) { deleteTarget = nil }
            Button("删除", role: .destructive) { Task { await remove(session) } }
        } message: { session in
            Text(verbatim: session.deletionMessage)
        }
    }

    // The tab owns its navigation inside the moving pane. Pushed entries retain their parent stack and back button.
    @ViewBuilder private func navigationPane(
        isWide: Bool, historyVisible: Bool, drawerOpen: Bool, embeddedChat: Bool
    ) -> some View {
        if isTabRoot {
            NavigationStack {
                Group {
                    if destination != nil {
                        conversation(historyPresented: drawerOpen)
                            .toolbarVisibility(.hidden, for: .tabBar)
                            .transition(.opacity)
                    } else {
                        creationHome.transition(.opacity)
                    }
                }
                .background(ReadingSpace.profilePaper)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        historyToggle(isWide: isWide, historyVisible: historyVisible)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: beginNewConversation) {
                            AppNavigationIcon("新建对话", systemName: "square.and.pencil")
                        }
                    }
                }
            }
        } else {
            Group {
                if embeddedChat {
                    conversation(historyPresented: drawerOpen)
                } else {
                    creationHome
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    historyToggle(isWide: isWide, historyVisible: historyVisible)
                }
            }
        }
    }

    private func historyToggle(isWide: Bool, historyVisible: Bool) -> some View {
        Button { toggleHistory(isWide: isWide) } label: {
            Image(systemName: "line.3.horizontal").scaleEffect(AppNavigationIcon.symbolScale)
        }
        .accessibilityLabel(historyVisible ? "收起对话历史" : "打开对话历史")
        .accessibilityValue(historyVisible ? "已展开" : "已收起")
        .accessibilityIdentifier("agent.history.toggle")
    }

    private func historySidebar(isPresented: Bool) -> some View {
        AdminAgentHistorySidebar(
            isPresented: isPresented,
            sessions: historyItems,
            selectedSessionID: selectedHistoryID,
            currentNovelTitle: activeSession?.novelTitle ?? bookTitle,
            hasCurrentNovel: !currentNovelID.isEmpty,
            filterByBook: $filterByBook,
            search: $historySearch,
            loading: loadingSessions || loadingLibrary || listNovelID != historyNovelID,
            hasMore: listNovelID == historyNovelID && hasMore,
            deleting: deleting,
            error: error ?? libraryError,
            deleteError: deleteError,
            onNewConversation: beginNewConversation,
            onProjects: { showProjects = true },
            projectsAvailable: library != nil,
            onArchive: library?.inspirationsAvailable == true ? { self.showInspirations = true } : nil,
            onOpen: openHistoryItem,
            onDelete: { session in
                deleteTarget = session
                showDelete = true
            },
            onRefresh: { await refreshHistory() },
            onLoadMore: { await loadSessions(more: true) }
        )
    }

    @ViewBuilder private func conversation(historyPresented: Bool) -> some View {
        if let user = appState.user, user.isAdmin, let token = APIClient.shared.token {
            switch destination {
            case .book(let session):
                BookConversationMode(session: session, userID: user.id, token: token,
                                             historyPresented: historyPresented,
                                             openDiscussion: { sourceID in
                    guard activeSession?.id == session.id, APIClient.shared.token == token else { return }
                    let ticket = UUID()
                    openingRequest = ticket
                    if let source = library?.sessions.first(where: { $0.id == sourceID }) {
                        openDiscussion(source)
                    } else {
                        Task {
                            await loadLibrary()
                            guard openingRequest == ticket, activeSession?.id == session.id, APIClient.shared.token == token else { return }
                            if let source = library?.sessions.first(where: { $0.id == sourceID }) { openDiscussion(source) }
                            else { showHistory = true; libraryError = libraryError ?? "原讨论已不可用" }
                        }
                    }
                }) { next in
                    guard activeSession?.id == session.id else { return }
                    openSession(next)
                    Task { await loadSessions() }
                }
                .environment(\.creationBookIndex, books)
                .id(session.id)
                .navigationDestination(isPresented: discussionPresented) {
                    if let discussion {
                        libraryConversation(discussion, notebook: false, historyPresented: historyPresented,
                                            token: token, fromBook: true)
                            .navigationBarBackButtonHidden(false)
                    }
                }
            case .library(let draft, let notebook):
                libraryConversation(draft, notebook: notebook, historyPresented: historyPresented, token: token)
            case nil:
                EmptyView()
            }
        }
    }

    private func openDiscussion(_ session: LibrarySession) {
        guard activeSession != nil else { return }
        let draft = libraryDrafts[session.id] ?? LibraryChatDraft(session)
        libraryDrafts[session.id] = draft
        discussion = draft
    }

    private func libraryConversation(_ draft: LibraryChatDraft, notebook: Bool, historyPresented: Bool,
                                     token: String, fromBook: Bool = false) -> some View {
        LibraryConversationMode(message: draft, startNotebook: notebook, composerMotion: composerMotion,
            historyPresented: historyPresented, index: library, reload: { await loadLibrary() },
            books: books, loadingBooks: loadingBooks, booksError: booksError,
            retryBooks: { Task { await loadBooks() } },
            didCreate: { session in
                guard APIClient.shared.token == token else { return }
                if libraryDrafts[""] === draft { libraryDrafts[""] = nil }
                libraryDrafts[session.id] = draft
                Task { await loadLibrary() }
            }, didDelete: { id in
                guard APIClient.shared.token == token else { return }
                didRemoveLibrarySession(id)
            }, didDisconnect: { source in
                guard APIClient.shared.token == token else { return }
                if discussion === draft { openLibrary(source) }
                Task { await refreshHistory() }
            }, token: token, returnToBook: fromBook ? { discussion = nil } : nil) { session in
            guard APIClient.shared.token == token else { return }
            if fromBook {
                guard discussion === draft else { return }
                discussion = nil
                if activeSession?.id == session.id { return }
            } else {
                guard case .library(let visible, _) = destination, visible === draft else { return }
            }
            if let preset = draft.current?.dialogSettings?.providerPresetId, !preset.isEmpty,
               let user = AppState.shared.user, draft.current?.linkedSessionId == nil, !fromBook {
                let store = AIAgentDraftStore()
                let site = ServerConfig.shared.baseURL?.absoluteString ?? ""
                var local = store.read(site: site, userID: user.id, sessionID: session.id)
                if local.pending == nil && local.providerPresetId.isEmpty {
                    local.providerPresetId = preset
                    store.save(local, site: site, userID: user.id, sessionID: session.id)
                }
            }
            openSession(session)
            Task { await loadBooks(); await refreshHistory() }
        }
        .id(ObjectIdentifier(draft))
    }

    private var creationHome: some View {
        GeometryReader { viewport in
            ScrollView {
                VStack(alignment: .leading, spacing: 28) {
                    if isTabRoot {
                        homeWritingArea
                            .padding(.bottom, min(56, viewport.size.height * 0.08))
                    } else {
                        creationTitle
                        chatEntry
                        creationPanel
                    }

                    if let libraryError {
                        LoadErrorNotice(message: libraryError, isLoading: loadingLibrary) { Task { await loadLibrary() } }
                    }
                    if let booksError {
                        LoadErrorNotice(message: booksError, isLoading: loadingBooks) { Task { await loadBooks() } }
                    }
                }
                .padding(.horizontal, isTabRoot ? 20 : 22)
                .padding(.vertical, isTabRoot ? 16 : 32)
                .frame(maxWidth: ReadingSpaceWindowLayout.usesIPadLayout ? ReadingSpaceWindowLayout.creationWidth : 560)
                .frame(maxWidth: .infinity, minHeight: isTabRoot ? viewport.size.height : nil, alignment: .center)
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .readingSpaceNavigation(title: isTabRoot ? "助手" : "")
        .refreshable { await refreshHistory(); await loadBooks() }
    }

    private var creationTitle: some View {
        AgentPanelHeading("继续你的故事", detail: "聊聊灵感，或一起推敲文字。")
    }

    private var chatEntry: some View {
        Button { openLibrary(nil) } label: {
            Label(libraryDrafts[""]?.input.isEmpty == false ? "继续编辑未发送的想法…" : "和我聊聊你的想法…",
                  systemImage: "sparkles")
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityIdentifier("agent.home.chat")
    }

    private func homeDraft() -> LibraryChatDraft {
        if let draft = libraryDrafts[""] { return draft }
        let draft = LibraryChatDraft(nil)
        libraryDrafts[""] = draft
        return draft
    }

    private var homeWritingArea: some View {
        let writing = homeFocus == .message && libraryDrafts[""]?.input.isEmpty == false
        return VStack(spacing: 0) {
            Text("今天想聊些什么？")
                .font(serifFont(.title, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
                .padding(.bottom, 22)
            homeComposer
            if !writing {
                shortcuts.padding(.top, 10)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity)
        .animation(reduceMotion ? nil : AppMotion.state, value: writing)
    }

    private var homeComposer: some View {
        let draft = libraryDrafts[""]
        let input = Binding<String>(
            get: { libraryDrafts[""]?.input ?? "" },
            set: { value in
                let draft = homeDraft()
                let previous = draft.input
                draft.input = value
                if homeFocus == .message && !draft.busy && !draft.awaitingReceipt && draft.allowSearch
                    && draft.canAddReference && ConversationReferencePolicy.startsReference(previous: previous, current: value) {
                    homeMention = true
                    homeFocus = nil
                    showHomeReferences = true
                }
            }
        )
        let text = input.wrappedValue
        let tooLong = (draft?.composedInput ?? text).utf16.count > 8000
        let canSend = !tooLong && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return VStack(alignment: .leading, spacing: 4) {
            if let draft {
                if !draft.allowSearch {
                    Button("查书已关闭", systemImage: "books.vertical", action: openHomeTools)
                        .font(.subheadline).frame(minHeight: 44)
                }
                LibraryReferenceRows(message: draft, inputFocus: $homeFocus)
                ConversationQuoteBar(quote: Binding(get: { draft.quote }, set: { draft.quote = $0 }), focus: $homeFocus)
            }
            AgentMessageField(placeholder: "聊聊你的想法…", text: input, minimumLines: 2)
                .font(.body)
                .focused($homeFocus, equals: .message)
                .accessibilityIdentifier("agent.home.chat")
            if tooLong {
                Text("消息最多 8000 字，请缩短后发送。").font(.caption).foregroundStyle(AppTheme.danger)
            }
            homeActions(canSend: canSend)
                .padding(.horizontal, -8)
        }
        .padding(.horizontal, 18)
        .padding(.top, 16)
        .padding(.bottom, 8)
        .background {
            shape.fill(ReadingSpace.paper)
                .shadow(color: AppTheme.cardShadow.opacity(0.45), radius: 10, y: 3)
        }
        .overlay {
            shape.strokeBorder(homeFocus == nil ? ReadingSpace.profileLine : AppTheme.primary.opacity(0.55),
                               lineWidth: homeFocus == nil ? 0.5 : 1)
                .allowsHitTesting(false)
        }
        .tint(AppTheme.primary)
        .background(KeyboardFocusRegion())
        .matchedGeometryEffect(id: "assistantComposer", in: composerMotion, properties: .position)
        .disabled(draft?.busy == true || draft?.awaitingReceipt == true)
        .onChange(of: draft?.deliveryFailure, initial: true) { _, failure in
            if destination == nil && failure != nil { draft?.editFailedMessage() }
        }
        .sheet(isPresented: $showAttachments) {
            if let draft = libraryDrafts[""], let token = APIClient.shared.token {
                LibraryConversationTools(message: draft, index: library, active: false, token: token,
                                         books: books, loadingBooks: loadingBooks, booksError: booksError,
                                         retryBooks: { Task { await loadBooks() } })
            }
        }
        .sheet(isPresented: $showHomeSearch) {
            if let draft = libraryDrafts[""], let token = APIClient.shared.token {
                LibrarySearchView(token: token, message: draft)
            }
        }
        .sheet(isPresented: $showHomeReferences, onDismiss: {
            if homeMention && destination == nil && !showHistory { homeFocus = .message }
            homeMention = false
        }) {
            if let draft = libraryDrafts[""] {
                LibraryReferencePicker(message: draft, books: books, loadingBooks: loadingBooks,
                                       booksError: booksError, retryBooks: { Task { await loadBooks() } }) {
                    if homeMention && draft.input.last == "@" { draft.input.removeLast() }
                }
            }
        }
        .onChange(of: showHistory) { _, open in if open { homeFocus = nil } }
    }

    private func openHomeTools() {
        homeFocus = nil
        _ = homeDraft()
        showAttachments = true
    }

    private func homeActions(canSend: Bool) -> some View {
        HStack(spacing: 8) {
            Button(action: openHomeTools) {
                Image(systemName: "plus")
                    .font(.body.weight(.medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("添加资料")
            .accessibilityIdentifier("agent.tools")
            Spacer(minLength: 0)
            Button { openLibrary(nil, sendOnOpen: true) } label: {
                ConversationActionIcon(stopping: false)
            }
            .accessibilityLabel("发送")
            .disabled(!canSend)
        }
        .buttonStyle(.plain)
    }

    private var shortcuts: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 18) { shortcutItems }.fixedSize(horizontal: true, vertical: false)
            VStack(spacing: 0) { shortcutItems }
        }
    }

    @ViewBuilder private var shortcutItems: some View {
        shortcut("聊聊角色", symbol: "book") {
            _ = homeDraft()
            showHomeReferences = true
        }
        .disabled(libraryDrafts[""]?.canAddReference == false || libraryDrafts[""]?.allowSearch == false)
        shortcut("继续写作", symbol: "pencil.line") { showPicker = true }
            .disabled(loadingBooks && books.isEmpty)
            .accessibilityIdentifier("agent.novelPicker")
        if library?.librarySearchAvailable == true {
            shortcut("找原文", symbol: "text.magnifyingglass") {
                _ = homeDraft()
                showHomeSearch = true
            }
            .disabled(libraryDrafts[""]?.canAddReference == false || libraryDrafts[""]?.allowSearch == false)
        }
    }

    private func shortcut(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button {
            homeFocus = nil
            action()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol).font(.footnote).accessibilityHidden(true)
                Text(title).font(.subheadline)
            }
            .foregroundStyle(ReadingSpace.profileMuted)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var creationPanel: some View {
        VStack(alignment: .leading, spacing: 16) {
            bookSelection
            AgentPanelNotice(initialNovel?.id == selectedID && !(afterChapterID ?? "").isEmpty
                ? "开始前核对带入的续写起点，生成内容先存为草稿。"
                : "开始前确认续写起点，生成内容先存为草稿。")
            Button {
                if selectedID.isEmpty {
                    showPicker = true
                } else {
                    created = nil
                    showCreate = true
                }
            } label: {
                Text(selectedID.isEmpty ? "选择作品" : "开始对话")
                    .frame(maxWidth: .infinity, minHeight: 28)
            }
            .buttonStyle(.borderedProminent).controlSize(.large)
            .tint(ReadingSpace.summary).foregroundStyle(ReadingSpace.onSummary)
            .disabled(selectedID.isEmpty && books.isEmpty)
            .accessibilityIdentifier("agent.create")
        }
    }

    private var bookSelection: some View {
        Button { showPicker = true } label: {
            HStack(spacing: 12) {
                selectedBookCover.accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(selectedID.isEmpty ? "创作作品" : "当前作品")
                        .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    Text(selectedID.isEmpty ? (books.isEmpty && !loadingBooks && booksError == nil
                         ? "还没有可创作的作品" : "选一本想写的书") : bookTitle)
                        .font(serifFont(.title3, .medium)).foregroundStyle(ReadingSpace.ink)
                        .multilineTextAlignment(.leading)
                        .appTextLineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if loadingBooks && books.isEmpty {
                    ProgressView().tint(ReadingSpace.ink).accessibilityLabel("正在加载作品")
                } else {
                    Image(systemName: "chevron.down")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(books.isEmpty)
        .accessibilityIdentifier("agent.novelPicker")
    }

    private var selectedBookCover: some View {
        let book = books.first(where: { $0.id == selectedID })
        let updatedAt = book?.updatedAt ?? initialNovel?.updatedAt ?? 0
        return CachedAsyncImage(
            isCover: true,
            url: selectedID.isEmpty ? nil : APIClient.shared.coverURL(novelId: selectedID, updatedAt: updatedAt),
            targetSize: CGSize(width: 44, height: 64),
            showsRetry: false
        ) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            ZStack {
                ReadingSpace.profileFill
                Image(systemName: "book.closed")
                    .font(.system(size: 18, weight: .light))
                    .foregroundStyle(AppTheme.primary)
            }
        }
        .frame(width: 44, height: 64)
        .clipShape(RoundedRectangle(cornerRadius: 5))
    }

    private func setHistoryVisible(_ visible: Bool) {
        if !visible { openingRequest = UUID() }
        showHistory = visible
    }

    private func toggleHistory(isWide: Bool) {
        let opens = isWide ? !sidebarExpanded : !showHistory
        if isWide { sidebarExpanded = opens }
        else { showHistory = opens }
        if opens { Task { await refreshHistory() } }
        else { openingRequest = UUID() }
    }

    private func openSession(_ session: AIAgentSession) {
        guard appState.user?.isAdmin == true, APIClient.shared.token != nil else { return }
        discussion = nil
        destination = .book(session)
        setHistoryVisible(false)
    }

    private func beginNewConversation() {
        if destination != nil { returnHome() }
        else if isTabRoot {
            setHistoryVisible(false)
            homeFocus = .message
        } else { openLibrary(nil) }
    }

    private func openHistoryItem(_ item: CreationHistoryItem) {
        let ticket = UUID()
        openingRequest = ticket
        switch item {
        case .saved(let row):
            guard let token = APIClient.shared.token, appState.user?.isAdmin == true else { return }
            let scope = indexScope
            let novel = historyNovelID
            let cache = ReaderSnapshot()
            Task {
                do {
                    let detail: AIAgentDetail = try await AdminAPI.parityRequest("GET", AdminAgentAPI.path(row.id),
                        token: token, timeout: ReaderSnapshot.refreshTimeout)
                    guard ticket == openingRequest, accepts(token, cache, scope), historyNovelID == novel,
                          detail.session.id == row.id else { return }
                    openSession(detail.session)
                } catch {
                    guard ticket == openingRequest, accepts(token, cache, scope), historyNovelID == novel else { return }
                    self.error = AppCopy.friendlyError(error)
                    if ReaderSnapshot.deniesBook(error) {
                        savedHistory = nil
                        await cache?.invalidateLibrary(SavedBookHistory.key(novel))
                    }
                }
            }
        case .book(let book): openSession(book)
        case .library(let session, _): openLibrary(session)
        }
    }

    private func openLibrary(_ session: LibrarySession?, notebook: Bool = false,
                             sendOnOpen: Bool = false) {
        guard appState.user?.isAdmin == true, APIClient.shared.token != nil else { return }
        openingRequest = UUID()
        let key = session?.id ?? ""
        let draft = libraryDrafts[key] ?? LibraryChatDraft(session)
        guard destination == nil || !sendOnOpen else { return }
        if sendOnOpen {
            guard !appState.pathUnavailable else {
                AppFeedbackCenter.shared.show("连接网络后可发送，草稿已保留", kind: .info)
                return
            }
            guard draft.stageMessage() else { return }
            draft.sendOnOpen = true
        }
        homeFocus = nil
        libraryDrafts[key] = draft
        filterByBook = false
        discussion = nil
        if sendOnOpen && isTabRoot && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { destination = .library(draft, notebook: notebook) }
        } else {
            destination = .library(draft, notebook: notebook)
        }
        setHistoryVisible(false)
    }

    private func returnHome() {
        guard destination != nil else { return }
        openingRequest = UUID()
        discussion = nil
        destination = nil
        showHistory = false
        historySearch = ""
        filterByBook = false
        Task { await refreshHistory() }
    }

    private func refreshHistory() async {
        async let books: Void = loadSessions()
        await loadLibrary()
        await books
    }

    private func loadLibrary() async {
        guard appState.user?.isAdmin == true, let token = APIClient.shared.token else { return }
        let ticket = UUID()
        let scope = indexScope
        let cache = ReaderSnapshot()
        libraryRequest = ticket
        loadingLibrary = true
        defer { if ticket == libraryRequest { loadingLibrary = false } }
        if library == nil, let saved = await cache?.read(SavedLibraryIndex.self, key: SavedLibraryIndex.key) {
            guard ticket == libraryRequest, accepts(token, cache, scope) else { return }
            library = saved.index
        }
        guard ticket == libraryRequest, accepts(token, cache, scope) else { return }
        do {
            let result: LibraryHistory = try await AdminAPI.parityRequest(
                "GET", "/api/ai/agent/library/sessions", token: token, timeout: ReaderSnapshot.refreshTimeout
            )
            guard ticket == libraryRequest, accepts(token, cache, scope) else { return }
            library = result
            libraryError = nil
            await cache?.save(SavedLibraryIndex(result), key: SavedLibraryIndex.key)
        } catch {
            guard ticket == libraryRequest, accepts(token, cache, scope) else { return }
            libraryError = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                library = nil
                discussion = nil
                showInspirations = false
                showProjects = false
                await cache?.invalidateLibrary(SavedLibraryIndex.key)
            }
        }
    }

    private func loadBooks() async {
        guard appState.user?.isAdmin == true, let token = APIClient.shared.token else { return }
        let ticket = UUID()
        booksRequest = ticket
        let scope = indexScope
        let cache = ReaderSnapshot()
        loadingBooks = true
        defer { if booksRequest == ticket { loadingBooks = false } }
        if books.isEmpty, let local = await cache?.read([AdminNovelSummary].self, key: Self.booksKey) {
            guard ticket == booksRequest, accepts(token, cache, scope) else { return }
            books = local
        }
        guard ticket == booksRequest, accepts(token, cache, scope) else { return }
        do {
            var all: [AdminNovelSummary] = []
            var offset = 0
            while true {
                let page: AgentNovelIndexPage = try await AdminAPI.parityRequest("GET",
                    "/api/admin/novel-index?limit=100&offset=\(offset)", token: token, timeout: ReaderSnapshot.refreshTimeout)
                guard ticket == booksRequest, accepts(token, cache, scope) else { return }
                all.append(contentsOf: page.novels)
                if !page.hasMore { break }
                guard !page.novels.isEmpty else { throw APIError.invalidResponse }
                offset += page.novels.count
            }
            var seen = Set<String>()
            books = all.filter { seen.insert($0.id).inserted }
            booksError = nil
            await cache?.save(books, key: Self.booksKey)
        } catch {
            guard ticket == booksRequest, accepts(token, cache, scope) else { return }
            booksError = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                books = []
                selectedForCreation = false
                showPicker = false
                showHomeSearch = false
                showHomeReferences = false
                showAttachments = false
                await cache?.invalidateLibrary(Self.booksKey)
            }
        }
    }

    private func loadSessions(more: Bool = false) async {
        let novelID = historyNovelID
        let ticket = UUID()
        if more && (loadingSessions || savedHistory != nil) { return }
        listRequest = ticket
        if listNovelID != novelID || sessionsRevision != ContentAccessStore.shared.revision || appState.user?.isAdmin != true {
            sessions = []; savedHistory = nil; hasMore = false; nextSessionOffset = 0; error = nil
            listNovelID = novelID
            sessionsRevision = ContentAccessStore.shared.revision
            openingRequest = UUID()
        }
        guard appState.user?.isAdmin == true, let token = APIClient.shared.token else {
            loadingSessions = false
            return
        }
        let scope = indexScope
        let cache = ReaderSnapshot()
        let key = SavedBookHistory.key(novelID)
        @MainActor func current() -> Bool {
            listRequest == ticket && historyNovelID == novelID && accepts(token, cache, scope)
        }
        loadingSessions = true
        defer { if listRequest == ticket { loadingSessions = false } }
        if !more, sessions.isEmpty, savedHistory == nil, let local = await cache?.read(SavedBookHistory.self, key: key) {
            guard current() else { return }
            savedHistory = local
        }
        guard current() else { return }
        do {
            let target = savedHistory?.offset ?? nextSessionOffset
            var offset = more ? nextSessionOffset : 0
            var fresh = more ? sessions : []
            var seen = Set(fresh.map(\.id))
            var remaining = false
            repeat {
                let result = try await AdminAgentAPI(token: token).sessions(novelID: novelID, offset: offset)
                guard current() else { return }
                let incoming = result.sessions.filter { seen.insert($0.id).inserted }
                fresh += incoming
                offset += result.sessions.count
                remaining = result.hasMore && !incoming.isEmpty
            } while !more && remaining && offset < target
            sessions = fresh
            savedHistory = nil
            hasMore = remaining
            nextSessionOffset = offset
            error = nil
            let saved = SavedBookHistory(rows: fresh.map(SavedBookSession.init), offset: offset)
            await cache?.save(saved, key: key)
        } catch {
            guard current() else { return }
            self.error = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                sessions = []; savedHistory = nil; hasMore = false; nextSessionOffset = 0
                await cache?.invalidateLibrary(key)
            }
        }
    }

    private func didRemoveLibrarySession(_ id: String) {
        libraryRequest = UUID()
        library?.sessions.removeAll { $0.id == id }
        libraryDrafts[id] = nil
        if discussion?.current?.id == id { discussion = nil }
        if case .library(let visible, _) = destination, visible.current?.id == id {
            returnHome()
        } else {
            Task { await loadLibrary() }
        }
    }

    private func remove(_ item: CreationHistoryItem) async {
        guard !deleting, let user = appState.user, user.isAdmin, let token = APIClient.shared.token else { return }
        let site = ServerConfig.shared.baseURL?.absoluteString ?? ""
        let scope = indexScope
        let cache = ReaderSnapshot()
        let api = AdminAgentAPI(token: token)
        deleting = true
        deleteError = nil
        defer { deleting = false; deleteTarget = nil }
        do {
            let session: AIAgentSession
            switch item {
            case .library(let source, _):
                guard !source.id.isEmpty else { return }
                guard libraryDrafts[source.id]?.busy != true else {
                    deleteError = "这段对话正在处理中，请稍后再试。"
                    return
                }
                try await api.removeLibrarySession(source.id)
                await cache?.invalidateLibrary(SavedLibraryIndex.key)
                guard accepts(token, cache, scope) else { return }
                didRemoveLibrarySession(source.id)
                return
            case .saved(let row):
                // Cached titles omit the novel ID. Resolve the owned session before deleting.
                let detail: AIAgentDetail = try await AdminAPI.parityRequest("GET", AdminAgentAPI.path(row.id),
                    token: token, timeout: ReaderSnapshot.refreshTimeout)
                guard accepts(token, cache, scope) else { return }
                guard detail.session.id == row.id else {
                    deleteError = "对话信息不一致，请刷新后重试。"
                    return
                }
                session = detail.session
            case .book(let book):
                session = book
            }
            try await api.remove(session.id)
            AIAgentDraftStore().remove(site: site, userID: user.id, sessionID: session.id)
            guard accepts(token, cache, scope) else { return }
            listRequest = UUID()
            savedHistory = nil
            sessions.removeAll { $0.id == session.id }
            await cache?.invalidateLibrary(SavedBookHistory.key(""))
            await cache?.invalidateLibrary(SavedBookHistory.key(session.novelId))
            guard accepts(token, cache, scope) else { return }
            if activeSession?.id == session.id { returnHome() }
            await loadSessions()
            if session.librarySessionId != nil { await loadLibrary() }
        } catch {
            if accepts(token, cache, scope) { deleteError = AppCopy.friendlyError(error) }
        }
    }
}


private struct CreationProjectsSheet: View {
    let index: LibraryHistory?
    let token: String
    let onSelect: (LibrarySession, Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var starting = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                Section {
                    Button("新建项目对话", systemImage: "plus") { Task { await start(nil) } }
                    if starting { ProgressView("正在创建对话…") }
                    if let error { AgentPanelNotice(error, isError: true) }
                } footer: {
                    Text("新建对话后，在创作手记中展开「本次对话」，建立或加入项目。")
                }
                Section("已有项目") {
                    if index?.workspaces?.isEmpty == true { AgentPanelNotice("还没有创作项目。") }
                    ForEach(index?.workspaces ?? []) { project in
                        NavigationLink {
                            AgentPanelForm {
                                Button("在此项目中新开对话", systemImage: "square.and.pencil") {
                                    Task { await start(project) }
                                }
                                ForEach(index?.sessions.filter { $0.workspaceId == project.id } ?? []) { session in
                                    Button { onSelect(session, false) } label: {
                                        Text(session.title.isEmpty ? "未命名对话" : session.title)
                                            .foregroundStyle(ReadingSpace.ink)
                                            .multilineTextAlignment(.leading)
                                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                                if let error { AgentPanelNotice(error, isError: true) }
                                if starting { ProgressView("正在创建对话…") }
                            }
                            .navigationTitle(project.title)
                            .disabled(starting)
                            .navigationBarBackButtonHidden(starting)
                        } label: {
                            Label {
                                Text(project.title).font(serifFont(.headline, .medium))
                            } icon: { Image(systemName: "folder") }
                        }
                    }
                }
            }
            .navigationTitle("创作项目")
            .disabled(starting)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(starting) }
            }
        }
        .interactiveDismissDisabled(starting)
    }

    private func start(_ project: LibraryWorkspace?) async {
        guard !starting, token == APIClient.shared.token else { return }
        starting = true
        defer { starting = false }
        do {
            var body: [String: Any] = [:]
            if let project { body["workspaceId"] = project.id }
            let session: LibrarySession = try await AdminAPI.parityRequest("POST",
                "/api/ai/agent/library/sessions", body: body, token: token)
            guard token == APIClient.shared.token else { return }
            onSelect(session, project == nil)
        } catch { self.error = AppCopy.friendlyError(error) }
    }
}

private struct AgentNovelIndexPage: Decodable {
    let novels: [AdminNovelSummary]
    let hasMore: Bool
}

struct AdminAIAgentCreateSheet: View {
    let novelID: String
    let novelTitle: String
    let initialAnchor: String
    let token: String
    var libraryID: String? = nil
    let onCreated: (AIAgentSession) -> Void
    @State private var includeDiscussion = true
    @Environment(\.dismiss) private var dismiss
    @State private var anchor = ""
    @State private var chapters: [ChapterMeta] = []
    @State private var loaded = false
    @State private var loading = false
    @State private var creating = false
    @State private var error: String?

    private var anchorTitle: String {
        if !loaded && chapters.isEmpty { return loading ? "读取章节…" : "尚未读取章节" }
        if anchor.isEmpty { return chapters.isEmpty ? "从头创作" : "最新正式章节" }
        return chapters.first { $0.id == anchor }?.title ?? "请重新选择续写起点"
    }

    private var invalidAnchor: Bool {
        !anchor.isEmpty && !chapters.contains { $0.id == anchor }
    }

    private var startPoint: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("续写起点").font(.subheadline.weight(.medium))
            Menu {
                Picker("起始章节", selection: $anchor) {
                    if invalidAnchor { Text("请重新选择续写起点").tag(anchor).disabled(true) }
                    Text(chapters.isEmpty ? "从头创作" : "最新正式章节").tag("")
                    ForEach(chapters) { chapter in Text(chapter.title).tag(chapter.id) }
                }
            } label: {
                HStack {
                    Text(anchorTitle).multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    if loading { ProgressView().controlSize(.small) }
                    Image(systemName: "chevron.up.chevron.down").font(.caption)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("续写起点")
            .accessibilityValue(anchorTitle)
            .disabled((!loaded && chapters.isEmpty) || creating)
            if !loaded && !chapters.isEmpty { AgentPanelNotice("正在显示本机目录，联网核对后可开始对话。") }
            if loaded && invalidAnchor { AgentPanelNotice("原章节已不在目录中，请重新选择续写起点。", isError: true) }
            if let error { AgentPanelNotice(error, isError: true) }
            if !loaded && !loading {
                Button("重试读取章节", systemImage: "arrow.clockwise") { Task { await load() } }
                    .buttonStyle(AgentPanelButtonStyle())
            }
            AgentPanelNotice("此起点用于本次对话取材，生成结果先保存为草稿。")
        }
    }

    var body: some View {
        NavigationStack {
            AgentSelectionList(libraryID == nil ? "新建对话" : "关联已有作品") {
                VStack(alignment: .leading, spacing: 6) {
                    Text("当前作品").font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                    Text(novelTitle).font(serifFont(.title3, .medium)).fixedSize(horizontal: false, vertical: true)
                }
                if libraryID != nil {
                    Text("关联后可回看原讨论。每段讨论只能关联一本作品。").font(.footnote)
                    Toggle("带入近期讨论", isOn: $includeDiscussion).disabled(creating)
                    AgentPanelNotice(includeDiscussion
                        ? "最多带入三轮可用讨论的节选，仅供理解上下文。受限、已归档或资料失效的内容会跳过。不会写入作品记忆。"
                        : "只保留回看入口，不将原讨论发给作品助手。")
                    AgentPanelNotice("未发送的文字和引用留在原讨论。关联后新增的书库消息不会自动带入。")
                }
                startPoint
                Button { Task { await create() } } label: {
                    HStack {
                        if creating { ProgressView().tint(ReadingSpace.onSummary) }
                        Text(libraryID == nil ? "开始对话" : "确认关联并继续")
                    }.frame(maxWidth: .infinity, minHeight: 28)
                }
                .buttonStyle(.borderedProminent).controlSize(.large)
                .tint(ReadingSpace.summary).foregroundStyle(ReadingSpace.onSummary)
                .accessibilityValue(creating ? "正在创建对话" : "")
                .disabled(!loaded || creating || invalidAnchor)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(creating) }
            }
            .task { anchor = initialAnchor; await load() }
            .interactiveDismissDisabled(creating)
        }
        .presentationBackground(ReadingSpace.profilePaper)
    }

    private func load() async {
        guard !loading, AppState.shared.user?.isAdmin == true, APIClient.shared.token == token else { return }
        loading = true
        defer { loading = false }
        let cache = ReaderSnapshot()
        let key = "creation-directory-" + novelID
        @MainActor func current() -> Bool {
            !Task.isCancelled && cache?.isCurrent != false && APIClient.shared.token == token && AppState.shared.user?.isAdmin == true
        }
        if chapters.isEmpty, let saved = await cache?.read(ChaptersResponse.self, key: key),
           current(), saved.chapters.allSatisfy({ $0.novelId == novelID }) {
            chapters = saved.chapters
        }
        guard current() else { return }
        do {
            let value: ChaptersResponse = try await AdminAPI.parityRequest("GET",
                "/api/chapters?" + HomeView.query(["novelId": novelID]), token: token, timeout: ReaderSnapshot.refreshTimeout)
            guard current() else { return }
            guard value.chapters.allSatisfy({ $0.novelId == novelID }) else { throw APIError.invalidResponse }
            chapters = value.chapters
            loaded = true
            error = nil
            await cache?.save(value, key: key)
        } catch {
            guard current() else { return }
            self.error = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                chapters = []
                await cache?.invalidateLibrary(key)
            }
        }
    }

    private func create() async {
        guard !creating, loaded, !invalidAnchor, AppState.shared.user?.isAdmin == true, APIClient.shared.token == token else { return }
        creating = true
        defer { creating = false }
        do {
            let cache = ReaderSnapshot()
            let api = AdminAgentAPI(token: token)
            let value: AIAgentSession
            if let libraryID {
                value = try await api.connectLibrary(libraryID, novelID: novelID, afterChapterID: anchor, includeDiscussion: includeDiscussion)
            } else {
                value = try await api.create(novelID: novelID, afterChapterID: anchor)
            }
            await cache?.invalidateLibrary(SavedBookHistory.key(""))
            await cache?.invalidateLibrary(SavedBookHistory.key(novelID))
            guard cache?.isCurrent != false, APIClient.shared.token == token else { return }
            onCreated(value)
            dismiss()
        } catch { if APIClient.shared.token == token { self.error = AppCopy.friendlyError(error) } }
    }
}
