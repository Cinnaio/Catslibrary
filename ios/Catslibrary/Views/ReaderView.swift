import SwiftUI
import CatslibraryCore
import UIKit

private final class ReaderPercentBox {
    var value: Double = 0
}

/// 段评草稿绑定原章节与原选段，侧栏切换、窗口缩放时不会挪到另一段正文。
private struct ReaderThoughtContext: Hashable {
    let accessRevision: UUID
    let chapterID: String
    let paragraphIndex: Int
    let paragraphHash: String
    let selection: String
}

/// Caches the expensive text-to-NSAttributedString conversion for each
/// paragraph. Scroll progress updates the reader chrome frequently, but does
/// not change the paragraph's visual content.
private final class ReaderParagraphTextCache {
    private struct Entry {
        let text: String
        let thoughtsKey: String
        let renderKey: String
        let value: NSAttributedString
    }

    private var entries: [Int: Entry] = [:]

    func value(
        for index: Int,
        text: String,
        thoughtsKey: String,
        renderKey: String,
        make: () -> NSAttributedString
    ) -> NSAttributedString {
        if let entry = entries[index],
           entry.text == text,
           entry.thoughtsKey == thoughtsKey,
           entry.renderKey == renderKey {
            return entry.value
        }

        let value = make()
        entries[index] = Entry(
            text: text,
            thoughtsKey: thoughtsKey,
            renderKey: renderKey,
            value: value
        )
        return value
    }

    func removeAll() {
        entries.removeAll(keepingCapacity: true)
    }
}

/// 中文段首缩进：两个全角空格（U+3000 宽恰为一个汉字，随字号自动缩放）。
let paragraphIndent = "\u{3000}\u{3000}"

/// 阅读器：滚动/翻页双模式、纸面主题、点击翻页开关、正文双向滑动、按段/页恢复进度。
///
/// 布局：正文占满阅读区（点击中部可收起/展开阅读控制），顶部为系统导航条
/// （滚动时柔化经过的正文），底部安全区只在控制栏自身使用材质，保留稳定的阅读区域。
struct ReaderView: View {
    let novel: Novel
    let preloadedChapters: [ChapterMeta]
    let offlineOnly: Bool
    @State var chapterOrder: Int

    @Environment(AppState.self) private var appState
    @Environment(ReaderSettingsStore.self) private var settings
    @Environment(OfflineReadingStore.self) private var offlineStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var systemScheme
    @ScaledMetric(relativeTo: .footnote) private var readerControlWidth: CGFloat = 300

    @State private var chapter: ChapterFull?
    @State private var directory = ReaderDirectory()
    @State private var directorySelection = UUID()
    @State private var loadedAccess: UUID?
    @State private var returnPositions: [String: Double] = [:]
    @State private var positionSession: UUID?
    private var chapterMetas: [ChapterMeta] {
        get { directory.chapters }
        nonmutating set { directory = ReaderDirectory(newValue.filter { $0.novelId == novel.id }) }
    }
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var statsOwner = UUID()
    private enum ReaderTool: Equatable { case contents, search, settings, thoughts }
    @State private var activeTool: ReaderTool?
    // 工具只使用页面内的独立区域或弹层，不让系统 inspector 改组阅读导航。
    @State private var inlineToolWidth: CGFloat?
    @State private var toolUsesSheet = false
    @State private var thoughtDrafts: [ReaderThoughtContext: String] = [:]
    @State private var submittingThoughts: Set<ReaderThoughtContext> = []
    @State private var bodySearchSnapshot: BookSearchSnapshot?
    @State private var searchQuery: String
    @State private var requestedChapterID: String
    @State private var initialCitation: ConversationCitation?
    @State private var searchNeedsJump: Bool
    @State private var echoNavigationRevision = 0
    @State private var pendingSearchCharacter: Int?
    @State private var searchLocationMissing = false
    @State private var showEdge = false
    @State private var edgeStore = ReaderEdgeStore()
    @State private var showChrome = true
    @State private var scrollTapGuard = ReaderTapGuard()
    @State private var scrollPosition = ScrollPosition(idType: Int.self)
    @State private var pendingScrollRestore: Int?
    @State private var openingScrollTarget: Int?
    @State private var openingTargetIsVisible = false
    @State private var openingViewportPosition = OpeningViewportPosition.top
    @State private var entryProgress: ReadingProgress?
    @State private var paragraphCount = 0
    /// 章节正文一次性切分缓存，避免滚动时反复 split 整章字符串。
    @State private var paragraphs: [String] = []
    @State private var saveTask: Task<Void, Never>?
    @State private var percentBox = ReaderPercentBox()
    /// 展示用百分比（@Observable 之外的可变参考 → 派生为可观察 State，驱动 Chrome 刷新）。
    @State private var progressPercent = 0.0
    @State private var suppressPercent = false
    /// 恢复完成前，生命周期回调不能把初始化的 0 当作新的阅读位置。
    @State private var progressRestored = false
    @State private var restoredProgressSession: UUID?
    @State private var paragraphTextCache = ReaderParagraphTextCache()
    /// 翻页模式：分页结果、当前页、每页对应的整章字符区间、待恢复的进度百分比。
    @State private var pages: [NSAttributedString] = []
    @State private var pageRanges: [NSRange] = []
    @State private var pageIllustrations: [Int: ChapterIllustration] = [:]
    @State private var chapterIllustrations: ChapterIllustrationsResponse?
    @State private var illustrationPositions: [String: Int] = [:]
    @State private var illustrationsError: String?
    @State private var showIllustrationsNotice = false
    @State private var illustrationsAttempt = 0
    @State private var currentPage = 0
    @State private var pendingRestorePercent: Double?
    @State private var interactionFeedback = 0
    @State private var fontRevision = 0
    @State private var chapterIsSaved = false
    /// 同一宽度与字阶下只增加保留高度，避免进度文字换行导致分页反复重排。
    @State private var measuredChromeSize = CGSize(width: 0, height: 78)
    @State private var measuredChromeTypeSize: DynamicTypeSize?
    private var readerChromeHeight: CGFloat { measuredChromeSize.height }
    /// Scroll target before the chapter title. Paragraph IDs start at zero.
    private let readerTopScrollID = -1
    @StateObject private var sourceThoughts = SourceThoughtsStore()
    @State private var sourceThoughtsAttempt = 0
    @State private var chapterThoughts: [Thought] = []
    @State private var thoughtParagraphPositions: [String: Int] = [:]
    @State private var thoughtsLoadTask: Task<Void, Never>?
    @State private var isLoadingThoughts = false
    @State private var thoughtsError: String?
    @State private var activeThoughtParagraph: Int?
    @State private var activeThoughtSelection = ""
    @GestureState private var swiping = false
    @State private var swipe = ReaderChapterSwipe()
    @State private var chapterSwipeProgress: CGFloat = 0
    @State private var hasFiredSwipeHaptic = false
    @State private var textSelection = ReaderTextSelection()
    private var isSelectingBodyText: Bool { textSelection.owner != nil }
    private var allowsBodyGesture: Bool {
        !hasReadingOverlay && textSelection.allowsTap(at: ProcessInfo.processInfo.systemUptime)
    }
    @State private var showBookmark = false
    @State private var showRecap = false
    @State private var showKeepsakes = false
    @State private var showChapterHistory = false
    @State private var echoEnabled = false
    @State private var characterCardsEnabled = false
    @State private var evidenceSelectionMessage = ""
    @State private var echoInput: StoryEchoInput?
    @State private var echoTarget: StoryEchoSource?
    @State private var echoReturnSource: StoryEchoSource?
    @State private var echoSelectionError = false
    @State private var showAdminWorkspace = false
    @State private var recapEnabled = false
    @State private var autoScrollPaused = true

    private enum OpeningViewportPosition: Equatable { case top, middle, end }

    private var previousChapter: ChapterMeta? {
        directory.neighbor(order: chapterOrder, offset: -1, offline: offlineOnly || appState.readingLocally)
    }

    private var isPositioningChapter: Bool { openingScrollTarget != nil }
    private var scrolledParagraph: Int? { scrollPosition.viewID(type: Int.self) }

    private var nextChapter: ChapterMeta? {
        directory.neighbor(order: chapterOrder, offset: 1, offline: offlineOnly || appState.readingLocally)
    }

    private var hasReadingOverlay: Bool {
        showTOC || showBodySearch || showSettings || showEdge || showThoughtPanel || showBookmark || showChapterHistory
            || showRecap || echoInput != nil || showKeepsakes || showIllustrationsNotice || showAdminWorkspace
    }

    private var statisticsVisible: Bool {
        !isLoading && chapter != nil && pendingScrollRestore == nil && !isPositioningChapter
            && (!novel.isRestricted || (!offlineOnly && ContentAccessStore.shared.mode == "adult"))
            && !hasReadingOverlay && scenePhase == .active
    }

    private var autoScrollActive: Bool {
        !autoScrollPaused && settings.pageMode == "scroll" && !isLoading && chapter != nil
            && pendingScrollRestore == nil && !isPositioningChapter
            && !hasReadingOverlay && !isSelectingBodyText && scenePhase == .active
    }

    private var edgeContext: ReaderEdgeContext? {
        guard !offlineOnly, let user = appState.user, user.isAdmin,
              ContentAccessStore.shared.mode == "adult" else { return nil }
        return ReaderEdgeContext(server: ServerConfig.serverURL, userID: user.id, bookID: novel.id,
                                 accountRevision: ContentAccessStore.shared.accountRevision)
    }

    private func openReaderEdge() {
        guard edgeContext != nil, scenePhase == .active else { return }
        showEdge = true
        interactionFeedback += 1
    }

    init(
        novel: Novel,
        chapterOrder: Int,
        preloadedChapters: [ChapterMeta] = [],
        offlineOnly: Bool = false,
        searchQuery: String = "",
        initialChapterID: String = "",
        initialCitation: ConversationCitation? = nil,
        searchSnapshot: BookSearchSnapshot? = nil,
        entryProgress: ReadingProgress? = nil
    ) {
        self.novel = novel
        self.preloadedChapters = preloadedChapters
        self.offlineOnly = offlineOnly
        _chapterOrder = State(initialValue: chapterOrder)
        _searchQuery = State(initialValue: searchQuery)
        let resumeID = entryProgress?.novelId == novel.id ? entryProgress?.chapterId : nil
        _requestedChapterID = State(initialValue: initialChapterID.isEmpty ? (resumeID ?? "") : initialChapterID)
        _initialCitation = State(initialValue: initialCitation)
        _searchNeedsJump = State(initialValue: !searchQuery.isEmpty)
        _bodySearchSnapshot = State(initialValue: searchSnapshot)
        _entryProgress = State(initialValue: entryProgress)
    }

    var totalOrderCount: Int {
        max(chapterMetas.last?.order ?? 0, chapterOrder, offlineOnly ? chapterMetas.count : novel.chapterCount)
    }

    /// 系统深色：跟随 @Environment 而非 UIScreen.main（多窗口/iPad 更准，且实时响应外观切换）。
    private var systemIsDark: Bool { systemScheme == .dark }
    private var paper: Color { settings.backgroundColor(systemDark: systemIsDark) }
    private var ink: Color { settings.textColor(systemDark: systemIsDark) }
    private var inkUIColor: UIColor { UIColor(ink) }
    private var scheme: ColorScheme? { settings.colorSchemeOverride(systemDark: systemIsDark) }
    private var readerTitleFont: Font { settings.titleFont(for: dynamicTypeSize) }
    private var readerBodyUIFont: UIFont { settings.bodyUIFont(for: dynamicTypeSize) }
    private var readerTitleUIFont: UIFont { settings.titleUIFont(for: dynamicTypeSize) }
    private var readerLineSpacing: CGFloat { settings.lineSpacing(for: dynamicTypeSize) }
    private var readerParagraphSpacing: CGFloat { settings.paragraphSpacing(for: dynamicTypeSize) }

    private var sourceThoughtsKey: String {
        "\(chapter?.id ?? ""):\(ContentAccessStore.shared.revision):\(offlineOnly)"
    }
    private var currentSourceCounts: SourceThoughtCounts? {
        sourceThoughts.key == sourceThoughtsKey && !offlineOnly ? sourceThoughts.counts : nil
    }
    private func sourceCount(for index: Int) -> Int {
        guard paragraphs.indices.contains(index) else { return 0 }
        return currentSourceCounts?.paragraphs.first {
            $0.paragraphIndex == index && $0.paragraphHash == Self.paragraphHash(paragraphs[index])
        }?.count ?? 0
    }
    private func sourcePanelContext(for index: Int) -> SourceThoughtPanelContext? {
        guard paragraphs.indices.contains(index), sourceThoughts.key == sourceThoughtsKey, !offlineOnly, let chapter else { return nil }
        let row = currentSourceCounts?.paragraphs.first {
            $0.paragraphIndex == index && $0.paragraphHash == Self.paragraphHash(paragraphs[index])
        }
        let anchor = row.map { SourceThoughtAnchor(chapterID: chapter.id, paragraphIndex: index, paragraphHash: $0.paragraphHash) }
        return SourceThoughtPanelContext(counts: currentSourceCounts, anchor: anchor, loading: sourceThoughts.loading,
                                         error: sourceThoughts.error, retry: { sourceThoughtsAttempt += 1 })
    }
    private var mergedThoughtSelections: [Int: [String]] {
        var result = thoughtsByParagraph.mapValues { $0.map(\.selectedText) }
        for row in currentSourceCounts?.paragraphs ?? [] where sourceCount(for: row.paragraphIndex) > 0 {
            if !(result[row.paragraphIndex] ?? []).contains("") { result[row.paragraphIndex, default: []].append("") }
        }
        return result
    }

    private var thoughtsByParagraph: [Int: [Thought]] {
        Dictionary(grouping: chapterThoughts) {
            thoughtParagraphPositions[$0.id] ?? -1
        }
    }

    private var currentDisplayName: String {
        guard let user = appState.user else { return "" }
        let name = user.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? user.id : name
    }

    private var percentText: String {
        "本章已读 \(Int((progressPercent * 100).rounded()))%"
    }

    private var atChapterEnd: Bool {
        settings.pageMode == "page"
            && !pages.isEmpty
            && currentPage == pages.count - 1
            && hasNextChapter
    }

    private var hasPreviousChapter: Bool { previousChapter != nil }
    private var hasNextChapter: Bool { nextChapter != nil }

    /// Bound the generic modifier chains so Release compilation can infer each layer independently.
    private var readerSurface: some View {
        VStack(spacing: 0) {
            if edgeContext != nil {
                ReaderEdgeBar(store: edgeStore, open: openReaderEdge)
                    .foregroundStyle(ink)
                    .opacity(scenePhase == .active ? 1 : 0)
                    .accessibilityHidden(scenePhase != .active)
            }
            GeometryReader { geo in
                if settings.pageMode == "page" {
                    pagedReader(geo: geo)
                } else {
                    readerScroll(geo: geo)
                }
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if !showChrome {
                readerChromeRevealButton
                    .padding(.trailing, 16)
                    .padding(.bottom, 14)
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.8).combined(with: .opacity))
            }
        }
        .background(paper.ignoresSafeArea())
        .readingSpaceNavigation(title: chapter?.title ?? "阅读", paper: paper, softTopEdge: settings.pageMode != "page")
        .toolbar(.visible, for: .navigationBar)
        .toolbar(.hidden, for: .bottomBar)
        .statusBarHidden(false)
        .persistentSystemOverlays(.automatic)
        .toolbar {
            // 保留导航栈的完整章名，避免系统在中间再次绘制标题。
            ToolbarItem(placement: .principal) {
                Color.clear.frame(width: 1, height: 1).accessibilityHidden(true)
            }
            if showChrome {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        showSettings = true
                        interactionFeedback += 1
                    } label: {
                        AppNavigationIcon("阅读设置", systemName: "textformat.size")
                    }
                    .accessibilityIdentifier("reader.toolbar.settings")

                    readerMoreMenu
                }
            }
        }
        .sensoryFeedback(.selection, trigger: chapterOrder)
        .sensoryFeedback(.selection, trigger: currentPage)
        .sensoryFeedback(.selection, trigger: interactionFeedback)
    }

    private var readerWithPanels: some View {
        readerWithToolPanels
        .sheet(isPresented: $showBookmark) {
            if let chapter {
                BookmarkEditorView(novelID: novel.id, chapterID: chapter.id, chapterTitle: chapter.title)
            }
        }
        .alert("搜索位置已变更", isPresented: $searchLocationMissing) {
            Button("好", role: .cancel) {}
        } message: {
            Text("当前正文中未找到原搜索关键词，请重新搜索。")
        }
        .sheet(isPresented: $showAdminWorkspace) {
            AdminNovelWorkspaceSheet(novel: novel, afterChapterID: chapter?.id)
        }
        .sheet(isPresented: $showKeepsakes) {
            ReadingKeepsakesView(novelId: novel.id)
        }
        .sheet(isPresented: $showChapterHistory) {
            if let chapter {
                ChapterHistoryView(chapter: chapter, offlineOnly: offlineOnly,
                                   userID: offlineStore.activeUserID, signedIn: appState.user != nil)
                    .id("\(chapter.id):\(offlineStore.activeUserID ?? ""):\(ContentAccessStore.shared.revision)")
                    .preferredColorScheme(scheme)
            }
        }
        .sheet(item: $echoInput) { input in
            ReaderStoryEchoesView(input: input, chapterTitle: chapter?.title ?? "当前章节") { source in
                if let chapter {
                    echoReturnSource = StoryEchoSource(chapterId: chapter.id, chapterTitle: chapter.title,
                        chapterOrder: chapter.order, paragraphIndex: input.paragraphIndex,
                        paragraphHash: input.paragraphHash, quote: input.selectedText, purpose: input.purpose)
                }
                echoInput = nil
                navigateToEcho(source)
            }
            .preferredColorScheme(scheme)
        }
        .alert("请重新选择正文", isPresented: $echoSelectionError) {
            Button("知道了", role: .cancel) { }
        } message: { Text(evidenceSelectionMessage) }
        .sheet(isPresented: $showRecap) {
            if let previousChapter {
                ReaderRecapView(source: .chapter(id: previousChapter.id, title: previousChapter.title))
            }
        }
        .sheet(isPresented: $showEdge) {
            ReaderEdgeSheet(store: edgeStore)
                .preferredColorScheme(scheme)
                .presentationBackground(ReadingSpace.profilePaper)
                .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    // 设备分支在旋转和窗口缩放时保持稳定；iPhone 沿用原来的四种 sheet 配置。
    @ViewBuilder private var readerWithToolPanels: some View {
        if ReadingSpaceWindowLayout.usesIPadLayout {
            ipadReaderWithToolPanels
            .onChange(of: activeTool) { previous, current in
                if previous == .thoughts, current != .thoughts {
                    activeThoughtParagraph = nil
                    activeThoughtSelection = ""
                }
            }
        } else {
            readerSurface
                .sheet(isPresented: phoneToolPresented(.contents)) {
                    readerToolContent(for: .contents)
                        .preferredColorScheme(scheme)
                        .presentationBackground(ReadingSpace.profilePaper)
                        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
                }
                .sheet(isPresented: phoneToolPresented(.search)) {
                    readerToolContent(for: .search)
                        .preferredColorScheme(scheme)
                }
                .sheet(isPresented: phoneToolPresented(.settings)) {
                    readerToolContent(for: .settings)
                        .preferredColorScheme(scheme)
                        .presentationBackground(ReadingSpace.profilePaper)
                        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
                        .presentationDragIndicator(.visible)
                }
                .sheet(isPresented: phoneToolPresented(.thoughts), onDismiss: {
                    activeThoughtParagraph = nil
                    activeThoughtSelection = ""
                }) {
                    if let index = activeThoughtParagraph, paragraphs.indices.contains(index), chapter != nil {
                        readerThoughtPanel()
                            .preferredColorScheme(scheme)
                            .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
                            .presentationDragIndicator(.visible)
                    } else {
                        readerThoughtPanel()
                    }
                }
        }
    }

    private var ipadReaderWithToolPanels: some View {
        GeometryReader { geometry in
            let panelWidth = ReadingSpaceWindowLayout.readerToolWidth(
                for: geometry.size.width, accessibility: dynamicTypeSize.isAccessibilitySize
            )
            // 正文始终是同一个 HStack 子节点，开关工具和改变窗口都不替换阅读器。
            HStack(spacing: 0) {
                readerSurface
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if let tool = activeTool, let panelWidth, !toolUsesSheet {
                    Divider()
                    readerToolContent(for: tool, isSidebar: true)
                        .frame(width: panelWidth)
                        .background(ReadingSpace.profilePaper)
                        .accessibilityElement(children: .contain)
                        .accessibilityAction(.escape) { setTool(tool, presented: false) }
                        .accessibilityIdentifier("reader.tools.inline")
                }
            }
            .onChange(of: panelWidth, initial: true) { _, width in
                inlineToolWidth = width
                // 缩窄时转为弹层；已打开的弹层扩宽后仍保持，避免中途关闭再呈现。
                if width == nil, activeTool != nil { toolUsesSheet = true }
            }
            .sheet(isPresented: Binding(
                get: { toolUsesSheet && activeTool != nil },
                set: { presented in
                    if !presented, let tool = activeTool { setTool(tool, presented: false) }
                }
            )) {
                Group {
                    if activeTool == .thoughts {
                        readerThoughtPanel()
                    } else {
                        readerToolContent(for: activeTool)
                            .presentationBackground(ReadingSpace.profilePaper)
                    }
                }
                .preferredColorScheme(scheme)
                .presentationDetents(activeTool == .search || dynamicTypeSize.isAccessibilitySize
                    ? [.large] : [.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    private func phoneToolPresented(_ tool: ReaderTool) -> Binding<Bool> {
        Binding(get: { activeTool == tool }, set: { setTool(tool, presented: $0) })
    }

    private var showTOC: Bool {
        get { activeTool == .contents }
        nonmutating set { setTool(.contents, presented: newValue) }
    }

    private var showBodySearch: Bool {
        get { activeTool == .search }
        nonmutating set { setTool(.search, presented: newValue) }
    }

    private var showSettings: Bool {
        get { activeTool == .settings }
        nonmutating set { setTool(.settings, presented: newValue) }
    }

    private var showThoughtPanel: Bool {
        get { activeTool == .thoughts }
        nonmutating set { setTool(.thoughts, presented: newValue) }
    }

    private func setTool(_ tool: ReaderTool, presented: Bool) {
        guard presented || activeTool == tool else { return }
        autoScrollPaused = true
        // 工具呈现本身不改阅读位置；实际正文宽度改变后再统一恢复。
        if ReadingSpaceWindowLayout.usesIPadLayout, presented, activeTool == nil {
            toolUsesSheet = inlineToolWidth == nil
        }
        activeTool = presented ? tool : nil
    }

    @ViewBuilder private func readerToolContent(for tool: ReaderTool?, isSidebar: Bool = false) -> some View {
        switch tool {
        case .contents:
            ChapterListView(
                novel: novel,
                currentOrder: chapterOrder,
                currentID: chapter?.id ?? requestedChapterID,
                initialChapters: chapterMetas,
                offlineOnly: offlineOnly,
                isSidebar: isSidebar,
                onClose: { showTOC = false }
            ) { target, entries in
                guard target.novelId == novel.id, !offlineOnly || offlineStore.isDownloaded(target.id) else { return false }
                directorySelection = UUID()
                chapterMetas = entries
                return go(to: target)
            }
        case .search:
            BookSearchView(novel: novel, state: $bodySearchSnapshot, initialQuery: searchQuery,
                           offline: offlineOnly ? offlineStore : nil,
                           isSidebar: isSidebar,
                           onClose: { showBodySearch = false }) { hit, query in
                autoScrollPaused = true
                saveProgressNow()
                echoTarget = nil
                searchQuery = query
                searchNeedsJump = true
                if chapter?.id == hit.chapterId {
                    paragraphTextCache.removeAll()
                    installSearchTarget()
                } else {
                    requestedChapterID = hit.chapterId
                    chapterOrder = hit.chapterOrder
                }
            }
        case .settings:
            ReaderSettingsView(previewTitle: chapter?.title, previewParagraphs: Array(paragraphs.prefix(2)),
                               isSidebar: isSidebar,
                               onClose: { showSettings = false })
        case .thoughts:
            readerThoughtPanel(isSidebar: isSidebar)
        case nil:
            EmptyView()
        }
    }

    @ViewBuilder private func readerThoughtPanel(isSidebar: Bool = false) -> some View {
        if let index = activeThoughtParagraph,
           paragraphs.indices.contains(index),
           let chapter {
            let context = ReaderThoughtContext(
                accessRevision: ContentAccessStore.shared.revision,
                chapterID: chapter.id, paragraphIndex: index,
                paragraphHash: Self.paragraphHash(paragraphs[index]), selection: activeThoughtSelection
            )
            ThoughtPanelView(
                chapterTitle: chapter.title,
                selectedText: context.selection,
                draft: thoughtDraft(for: context),
                thoughts: thoughtsByParagraph[index] ?? [],
                currentUserID: appState.user?.id,
                defaultDisplayName: currentDisplayName,
                isLoading: isLoadingThoughts,
                isSubmitting: submittingThoughts.contains(context),
                loadError: thoughtsError,
                canCompose: !offlineOnly && appState.user != nil,
                onRetry: { loadThoughts(for: chapter.id) },
                onSubmit: { text, displayName in
                    try await submitThought(text: text, displayName: displayName, context: context)
                },
                onDelete: { id in try await deleteThought(id: id) },
                sourceContext: sourcePanelContext(for: index),
                isSidebar: isSidebar,
                onClose: { showThoughtPanel = false }
            )
            .id(context)
        } else if let chapter, let unmatched = thoughtsByParagraph[-1], !unmatched.isEmpty {
            ThoughtPanelView(
                chapterTitle: chapter.title,
                selectedText: "", draft: .constant(""), thoughts: unmatched, currentUserID: appState.user?.id,
                defaultDisplayName: currentDisplayName, isLoading: isLoadingThoughts, isSubmitting: false,
                loadError: thoughtsError, canCompose: false,
                onRetry: { loadThoughts(for: chapter.id) },
                onSubmit: { _, _ in throw APIError.invalidResponse },
                onDelete: { try await deleteThought(id: $0) },
                panelTitle: "原段落已变更的想法",
                contextNotice: "原段落已变更或暂时无法定位，以下想法保留供查看。",
                isSidebar: isSidebar,
                onClose: { showThoughtPanel = false }
            )
        } else {
            Color.clear
        }
    }

    private func thoughtDraft(for context: ReaderThoughtContext) -> Binding<String> {
        Binding(get: { thoughtDrafts[context] ?? "" }, set: { text in
            if text.isEmpty { thoughtDrafts.removeValue(forKey: context) }
            else { thoughtDrafts[context] = text }
        })
    }

    var body: some View {
        readerWithPanels
        .preferredColorScheme(scheme)
        .alert("章节插图", isPresented: $showIllustrationsNotice) {
            if illustrationsError != nil && !offlineOnly {
                Button("重新加载插图") { illustrationsAttempt += 1 }
            }
            Button("关闭", role: .cancel) {}
        } message: {
            Text(illustrationsError ?? "部分插图与当前正文位置不匹配，暂未显示。")
        }
        .modifier(ReaderStatisticsModifier(owner: statsOwner, novelID: novel.id,
            chapterID: chapter?.id, mode: offlineOnly ? "safe" : ContentAccessStore.shared.mode,
            visible: statisticsVisible))
        .task(id: "\(novel.id)-\(chapterOrder)-\(requestedChapterID)-\(ContentAccessStore.shared.mode)-\(echoNavigationRevision)") { await load() }
        .task(id: ContentAccessStore.shared.revision) {
            let selection = directorySelection
            guard !offlineOnly, preloadedChapters.isEmpty,
                  let list: ChaptersResponse = await APIClient.shared.cachedReaderChapter("/api/chapters?novelId=\(novel.id)"),
                  !list.chapters.isEmpty else { return }
            do {
                let updated: ChaptersResponse = try await APIClient.shared.getReader(
                    "/api/chapters?novelId=\(novel.id)", timeout: ReaderSnapshot.refreshTimeout
                )
                guard !Task.isCancelled, selection == directorySelection,
                      let current = directory.target(id: requestedChapterID, order: chapterOrder),
                      updated.chapters.contains(where: { $0.id == current.id && $0.order == current.order }) else { return }
                chapterMetas = updated.chapters
            } catch { /* 当前目录仍可用于翻章，正文按章节单独校验。 */ }
        }
        .task(id: "\(sourceThoughtsKey):\(sourceThoughtsAttempt)") {
            await sourceThoughts.load(chapterID: chapter?.id ?? "", key: sourceThoughtsKey,
                                      enabled: chapter != nil && !offlineOnly, refresh: sourceThoughtsAttempt > 0)
        }
        .task(id: ContentAccessStore.shared.revision) {
            thoughtDrafts.removeAll()
            showThoughtPanel = false
            recapEnabled = false
            echoEnabled = false
            characterCardsEnabled = false
            showKeepsakes = false
            echoInput = nil
            echoReturnSource = nil
            if echoTarget != nil { echoTarget = nil; searchQuery = ""; searchNeedsJump = false }
            guard !offlineOnly, appState.user != nil else { return }
            let revision = ContentAccessStore.shared.revision
            let status: ReaderAIStatus? = try? await APIClient.shared.get("/api/ai/status", auth: true)
            guard !Task.isCancelled, revision == ContentAccessStore.shared.revision else { return }
            recapEnabled = status?.features.recap == true
            echoEnabled = status?.features.storyEchoes == true
            characterCardsEnabled = status?.features.characterCards == true
        }
        .task(id: "\(chapter?.id ?? "-"):\(ContentAccessStore.shared.revision):\(illustrationsAttempt)") {
            await loadIllustrations()
        }
        .onChange(of: settings.illustrationsEnabled) { _, _ in
            preserveScrollPosition()
        }
        .onReceive(NotificationCenter.default.publisher(for: .catslibraryFontStoreDidChange)) { _ in
            fontRevision &+= 1
        }
        .onChange(of: chapterOrder) { _, _ in
            resetForNewChapter()
        }
        .onChange(of: requestedChapterID) { _, id in
            if let chapter, chapter.id != id { resetForNewChapter() }
        }
        .onChange(of: settings.pageMode) { _, mode in
            autoScrollPaused = true
            prepareForModeChange(to: mode)
        }
        .onChange(of: isSelectingBodyText) { _, selecting in
            if selecting {
                autoScrollPaused = true
                if swiping { swipe.block(); chapterSwipeProgress = 0 }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            edgeStore.setForeground(phase == .active)
            if phase == .background || phase == .inactive {
                autoScrollPaused = true
                saveProgressNow()
            } else if phase == .active {
                flushProgress()
            }
        }
        .onAppear {
            applyWakeLock()
            edgeStore.activate(edgeContext, foreground: scenePhase == .active)
        }
        .onChange(of: edgeContext) { _, context in
            showEdge = false
            edgeStore.activate(context, foreground: scenePhase == .active)
        }
        .onChange(of: settings.wakeLockEnabled) { _, _ in applyWakeLock() }
        .onDisappear {
            showEdge = false
            edgeStore.deactivate()
            autoScrollPaused = true
            UIApplication.shared.isIdleTimerDisabled = false
            saveTask?.cancel()
            thoughtsLoadTask?.cancel()
            saveProgressNow()
        }
        .readerContentAccess(isRestricted: novel.isRestricted)
    }

    /// 阅读区内容：加载中 / 加载失败 / 章节正文（居中标题 + 带首行缩进的段落）。
    @ViewBuilder
    private func readingContent(width: CGFloat) -> some View {
        if isLoading && chapter == nil {
            AppLoadingState("正在读取本章…", tint: ink, skeleton: .text)
                .frame(minHeight: 300)
        } else if let errorMessage, chapter == nil {
            ContentUnavailableView {
                Label("无法打开这一章", systemImage: "exclamationmark.triangle")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("重试") { Task { await load() } }
                    .buttonStyle(ScaleButtonStyle(pressedScale: 0.98))
            }
            .foregroundStyle(ink)
            .frame(maxWidth: .infinity, minHeight: 300)
        } else if let chapter {
            let paragraphThoughts = thoughtsByParagraph
            let mediaByPosition = Dictionary(grouping: resolvedIllustrations, by: \.position).mapValues { $0.map(\.item) }
            let renderKey = paragraphRenderKey
            Color.clear
                .frame(height: 1)
                .id(readerTopScrollID)
            illustrationsNotice
            illustrationViews(items: mediaByPosition[-1] ?? [])
            Text(chapter.title)
                .font(readerTitleFont)
                .accessibilityAddTraits(.isHeader)
                .multilineTextAlignment(.center)
                .foregroundStyle(ink)
                .frame(maxWidth: .infinity)
                .padding(.bottom, 14)
                .contentShape(Rectangle())
                .simultaneousGesture(SpatialTapGesture().onEnded { value in
                    handleScrollTap(x: value.location.x, width: width)
                })
            ForEach(paragraphs.indices, id: \.self) { index in
                let isOpeningTarget = openingScrollTarget == index
                readerParagraph(
                    index: index,
                    text: paragraphs[index],
                    thoughts: paragraphThoughts[index] ?? [],
                    renderKey: renderKey,
                    width: width
                )
                .id(index)
                .onGeometryChange(for: Bool.self) { geometry in
                    guard isOpeningTarget, let bounds = geometry.bounds(of: .scrollView) else { return false }
                    let frame = geometry.frame(in: .scrollView)
                    let visible = frame.intersection(CGRect(origin: .zero, size: bounds.size))
                    return !visible.isNull && frame.height > 0 && visible.height >= min(16, frame.height)
                } action: { visible in
                    guard openingScrollTarget == index else { return }
                    openingTargetIsVisible = visible
                    confirmOpeningScroll()
                }
                illustrationViews(items: mediaByPosition[index] ?? [])
            }
            illustrationViews(items: mediaByPosition[paragraphs.count] ?? [])
            chapterEnding
        }
    }

    private var resolvedIllustrations: [(item: ChapterIllustration, position: Int)] {
        guard settings.illustrationsEnabled, let data = chapterIllustrations, let chapter else { return [] }
        return data.illustrations.filter { !$0.deleted && $0.chapterId == chapter.id }.compactMap { item -> (item: ChapterIllustration, position: Int)? in
            guard let position = illustrationPositions[item.id] else { return nil }
            return (item, position)
        }.sorted {
            $0.item.order == $1.item.order ? $0.item.id < $1.item.id : $0.item.order < $1.item.order
        }
    }

    @ViewBuilder
    private func illustrationViews(items: [ChapterIllustration]) -> some View {
        ForEach(items) { item in
            ReaderMediaView(path: item.imagePath, caption: item.caption,
                            aspectRatio: CGFloat(item.width) / CGFloat(max(1, item.height)))
                .frame(maxWidth: item.size == "medium" ? 440 : .infinity)
                .frame(maxWidth: .infinity)
                .id("illustration:\(item.id)")
        }
    }

    @ViewBuilder
    private var illustrationsNotice: some View {
        if settings.illustrationsEnabled {
            if let illustrationsError {
                VStack(spacing: 8) {
                    Text(illustrationsError).font(.footnote).foregroundStyle(ink)
                    if !offlineOnly {
                        Button("重新加载插图") { illustrationsAttempt += 1 }
                            .buttonStyle(ReaderPanelInlineButtonStyle())
                    }
                }
            } else if let data = chapterIllustrations,
                      data.illustrations.filter({ !$0.deleted }).count > resolvedIllustrations.count {
                Text("部分插图与当前正文位置不匹配，暂未显示。")
                    .font(.footnote).foregroundStyle(ink)
            }
        }
    }

    private func preserveScrollPosition() {
        guard settings.pageMode != "page", chapter != nil,
              pendingScrollRestore == nil, !isPositioningChapter else { return }
        let target = currentReadingParagraphIndex ?? 0
        suppressPercent = true
        pendingScrollRestore = target
    }

    private func loadIllustrations() async {
        guard let chapter else { return }
        guard !offlineOnly else {
            illustrationsError = "离线章节仅包含正文；插图需联网查看。"
            return
        }
        let revision = ContentAccessStore.shared.revision
        do {
            let response = try await ReaderMediaAPI.illustrations(chapterID: chapter.id)
            guard !Task.isCancelled, self.chapter?.id == chapter.id,
                  revision == ContentAccessStore.shared.revision else { return }
            guard response.contentHash == IllustrationAnchor.contentHash(chapter.content) else {
                illustrationsError = "正文版本已更新，重新打开章节后可查看插图。"
                return
            }
            preserveScrollPosition()
            illustrationPositions = Dictionary(uniqueKeysWithValues: response.illustrations.compactMap { item in
                item.anchor.resolve(in: paragraphs, sameRevision: item.chapterRevision == response.chapterRevision).map { (item.id, $0) }
            })
            chapterIllustrations = response
            illustrationsError = nil
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled, self.chapter?.id == chapter.id,
                  revision == ContentAccessStore.shared.revision else { return }
            illustrationsError = "插图暂时无法加载，正文可继续阅读。"
        }
    }

    /// 段落级段评入口：正文保持干净，仅在已有段评时显示轻量标记；选中文字可直接引用。
    private func readerParagraph(
        index: Int,
        text: String,
        thoughts: [Thought],
        renderKey: String,
        width: CGFloat
    ) -> some View {
        SelectableTextView(
            attributedText: paragraphAttributedText(
                index: index,
                text: text,
                thoughts: thoughts,
                renderKey: renderKey
            ),
            textColor: inkUIColor,
            isThoughtActionEnabled: !offlineOnly,
            accessibilityID: "reader.paragraph.\(index)",
            thoughtCount: thoughts.count + sourceCount(for: index),
            thoughtMarkerColor: inkUIColor.withAlphaComponent(0.65),
            onThoughtMarkerTap: { openThoughtPanel(for: index) },
            onBodyTap: { handleScrollTap(x: $0.x, width: width) },
            onSelectionChange: { updateSelection($0, owner: .paragraph(index)) },
            onEcho: echoEnabled && !offlineOnly ? { selectedText, _ in
                openEcho(for: index, selectedText: selectedText)
            } : nil,
            onCharacterCard: characterCardsEnabled && !offlineOnly ? { selectedText, _ in
                openEcho(for: index, selectedText: selectedText, purpose: .character)
            } : nil
        ) { selectedText, _ in
            openThoughtPanel(for: index, selectedText: selectedText)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onDisappear { updateSelection(false, owner: .paragraph(index)) }
        .accessibilityHint(offlineOnly ? "" : "选中文字后，在菜单中选择写段评")
    }

    private func paragraphAttributedText(
        index: Int,
        text: String,
        thoughts: [Thought],
        renderKey: String
    ) -> NSAttributedString {
        let thoughtsKey = thoughts.isEmpty
            ? ""
            : thoughts.map { "\($0.id):\($0.selectedText)" }.joined(separator: "|")
        return paragraphTextCache.value(
            for: index,
            text: text,
            thoughtsKey: thoughtsKey,
            renderKey: renderKey
        ) {
            let style = NSMutableParagraphStyle()
            style.lineSpacing = readerLineSpacing
            style.alignment = .natural
            let renderedText = NSMutableAttributedString(
                string: paragraphIndent + text,
                attributes: [
                    .font: readerBodyUIFont,
                    .foregroundColor: inkUIColor,
                    .paragraphStyle: style,
                ]
            )
            let indentLength = paragraphIndent.utf16.count
            BookTextSearch.highlight(renderedText, query: searchQuery)
            for range in ReaderTextHighlight.ranges(
                in: text,
                matching: thoughts.map(\.selectedText),
                includeParagraph: thoughts.contains { IllustrationAnchor.normalize($0.selectedText).isEmpty }
            ) {
                renderedText.addAttributes(
                    thoughtHighlightAttributes,
                    range: NSRange(
                        location: indentLength + range.location,
                        length: range.length
                    )
                )
            }
            return renderedText
        }
    }

    private var paragraphRenderKey: String {
        [
            chapter?.id ?? "loading",
            String(settings.fontSizeIndex),
            "\(settings.lineHeight)",
            "\(readerLineSpacing)",
            "\(readerParagraphSpacing)",
            settings.useSerif ? "serif" : "system",
            String(describing: dynamicTypeSize),
            String(fontRevision),
            settings.themeName,
            systemIsDark ? "dark" : "light",
            searchQuery,
        ].joined(separator: ":")
    }

    private var thoughtHighlightAttributes: [NSAttributedString.Key: Any] {
        [
            .underlineColor: UIColor(AppTheme.primary).withAlphaComponent(0.78),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
            .readerThoughtWave: true,
        ]
    }

    /// 滚动区。独立成子表达式，避免 body 表达式过复杂导致 Release 下类型检查超时。
    /// 水平安全区在横屏（灵动岛/刘海）下左右不相等，若交给 ScrollView 自动处理，
    /// 正文左右留白会被压得一宽一窄。这里关掉自动水平安全区，
    /// 自己按“两侧取较大值”补一份对称留白，任何方向都左右等宽。
    private func readerScroll(geo: GeometryProxy) -> some View {
        ScrollViewReader { proxy in
            readerScrollSurface(geo: geo, proxy: proxy)
        }
    }

    private func readerScrollSurface(geo: GeometryProxy, proxy: ScrollViewProxy) -> some View {
        let sideInset = max(geo.safeAreaInsets.leading, geo.safeAreaInsets.trailing)
        let contentWidth = max(40, min(geo.size.width, 720) - (sideInset + 22) * 2)
        let scrollIdentity = readerScrollIdentity
        let tracksOpeningPosition = isPositioningChapter
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: readerParagraphSpacing) {
                readingContent(width: contentWidth)
            }
            .scrollTargetLayout()
            .padding(.horizontal, sideInset + 22)
            .padding(.top, 18)
            .padding(.bottom, 24)
            // 固定正文容器宽度，字号变化时只重新排版，不让 SwiftUI 重新猜测横向尺寸。
            .frame(width: min(geo.size.width, 720))
            .frame(maxWidth: .infinity)
            .opacity(isPositioningChapter ? 0 : 1)
            .animation(reduceMotion || isPositioningChapter ? nil : AppMotion.micro, value: isPositioningChapter)
            .allowsHitTesting(!isPositioningChapter)
            .accessibilityHidden(isPositioningChapter)
            .background {
                ReaderAutoScrollDriver(active: autoScrollActive, speed: settings.autoScrollSpeed) {
                    autoScrollPaused = true
                }
                .allowsHitTesting(false)
            }
        }
        // A chapter change must create a fresh UIScrollView. Clearing the
        // binding alone leaves the old content offset attached to the reused
        // scroll container while the next chapter is loading.
        .id(scrollIdentity)
        .accessibilityIdentifier("reader.body.scroll")
        .scrollIndicators(.hidden)
        .ignoresSafeArea(edges: .horizontal)
        .background(paper)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .contentShape(Rectangle())
        .accessibilityHint("正文左滑下一章，右滑上一章；轻点中央显示阅读控制")
        .accessibilityAction(named: showChrome ? "隐藏阅读控制" : "显示阅读控制") {
            toggleChrome()
        }
        // 保留系统边缘手势，纵向滚动和拖动选区不能在抬手时转为切章。
        .simultaneousGesture(
            DragGesture(minimumDistance: 18)
                .updating($swiping) { _, active, _ in active = true }
                .onChanged { value in
                    updateChapterSwipeProgress(value, width: geo.size.width)
                }
                .onEnded { value in
                    updateChapterSwipeProgress(value, width: geo.size.width)
                    if chapterSwipeProgress == -1 { go(to: nextChapter) }
                    else if chapterSwipeProgress == 1 { go(to: previousChapter) }
                    resetSwipe()
                }
        )
        .onChange(of: swiping) { _, active in if !active { resetSwipe() } }
        // 控制区放进 ScrollView 的安全区，滚动到末尾时也不会压住正文。
        .safeAreaInset(edge: .bottom, spacing: 0) {
            readerChrome
        }
        // 阅读时跟踪可见段落，只有显式定位才要求顶端对齐。
        .scrollPosition($scrollPosition)
        .onScrollGeometryChange(for: OpeningViewportPosition?.self) { geometry in
            guard tracksOpeningPosition else { return nil }
            if geometry.contentSize.height > 0 && geometry.visibleRect.maxY >= geometry.contentSize.height - 1 {
                return .end
            }
            return geometry.contentOffset.y + geometry.contentInsets.top > 1 ? .middle : .top
        } action: { _, position in
            guard readerScrollIdentity == scrollIdentity, isPositioningChapter, let position else { return }
            openingViewportPosition = position
            confirmOpeningScroll()
        }
        .task(id: openingScrollTarget) {
            await retryOpeningScroll(identity: scrollIdentity, proxy: proxy)
        }
        .task(id: contentWidth) {
            await restoreAfterReaderWidthChange(identity: scrollIdentity)
        }
        .overlay(alignment: chapterSwipeProgress < 0 ? .trailing : .leading) {
            if chapterSwipeProgress != 0 {
                let isReady = abs(chapterSwipeProgress) >= 1.0
                Image(systemName: chapterSwipeProgress < 0 ? "chevron.left" : "chevron.right")
                    .font(.headline.weight(.semibold))
                    .foregroundStyle(isReady ? AppTheme.primary : ink.opacity(0.36 + abs(chapterSwipeProgress) * 0.38))
                    .frame(width: 44, height: 52)
                    .background(
                        (isReady ? AppTheme.primaryLight.opacity(0.95) : AppTheme.surface.opacity(0.82)),
                        in: Capsule()
                    )
                    .scaleEffect(isReady ? 1.12 : 1.0)
                    .offset(x: (chapterSwipeProgress < 0 ? 1 : -1) * (12 - abs(chapterSwipeProgress) * 12))
                    .padding(.horizontal, 8)
                    .animation(reduceMotion ? nil : AppMotion.state, value: isReady)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .onChange(of: pendingScrollRestore, initial: true) { _, target in
            guard let target else { return }
            pendingScrollRestore = nil
            scrollPosition.scrollTo(id: target == 0 ? readerTopScrollID : target, anchor: .top)
            suppressPercent = false
        }
        // 按段落更新阅读进度，避免滚动过程中每个 offset 变化都让整个阅读器重算。
        .onChange(of: scrolledParagraph) { _, index in
            guard !isPositioningChapter else { return }
            ReadingStatsStore.shared.activity(owner: statsOwner)
            updatePercent(from: index)
        }
        // 拖动正文时自动收起浮层，轻点恢复。
        .onScrollPhaseChange { _, newPhase in
            ReadingStatsStore.shared.activity(owner: statsOwner)
            let phase: ReaderTapGuard.Phase
            switch newPhase {
            case .idle: phase = .idle
            case .tracking: phase = .tracking
            default: phase = .moving
            }
            scrollTapGuard.updatePhase(
                phase,
                at: ProcessInfo.processInfo.systemUptime
            )
            if newPhase == .interacting {
                allowProgressAfterInteraction()
                autoScrollPaused = true
                hideChrome()
            }
        }
        .onDisappear {
            scrollTapGuard = ReaderTapGuard()
        }
    }

    private var readerScrollIdentity: String {
        if let chapter {
            return "chapter:\(chapter.id)"
        }
        return "loading:\(chapterOrder)"
    }

    /// 翻页阅读区（TabView 负责左右滑动，点按左右区域可选）。水平安全区同样用两侧较大值做对称留白。
    private func pagedReader(geo: GeometryProxy) -> some View {
        let sideInset = max(geo.safeAreaInsets.leading, geo.safeAreaInsets.trailing) + 22
        // 与滚动模式一致：内容总宽上限 720，再扣对称留白，宽屏下正文不无脑拉满。
        let contentWidth = max(40, min(geo.size.width, 720) - sideInset * 2)
        // 页面高度固定；底部安全区单独给阅读控制，不参与正文分页。
        let contentHeight = max(120, geo.size.height - 8 - readerChromeHeight)
        let pageSize = CGSize(width: contentWidth, height: contentHeight)
        let thoughtIDs = chapterThoughts.map(\.id).joined(separator: ",") + (currentSourceCounts?.paragraphs.map { "\($0.paragraphIndex):\($0.count)" }.joined(separator: ",") ?? "")
        let mediaKey = resolvedIllustrations.map { "\($0.item.id):\($0.item.version):\($0.position)" }.joined(separator: ",")
        let key = "\(chapter?.id ?? "-"):\(Int(contentWidth)):\(Int(contentHeight)):\(settings.fontSizeIndex):\(settings.lineHeight):\(readerParagraphSpacing):\(settings.useSerif):\(dynamicTypeSize):\(fontRevision):\(thoughtIDs):\(mediaKey):\(isLoading):\(searchQuery):\(pendingSearchCharacter ?? -1)"

        return Group {
            if isLoading && chapter == nil {
                AppLoadingState("正在读取本章…", tint: ink, skeleton: .text)
                    .frame(minHeight: 300)
            } else if let errorMessage, chapter == nil {
                ContentUnavailableView {
                    Label("无法打开这一章", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(errorMessage)
                } actions: {
                    Button("重试") { Task { await load() } }
                        .buttonStyle(ScaleButtonStyle(pressedScale: 0.98))
                }
                .foregroundStyle(ink)
                .frame(maxWidth: .infinity, minHeight: 300)
            } else if pages.isEmpty {
                AppLoadingState("正在排版本章…", tint: ink)
                    .frame(minHeight: 300)
            } else {
                TabView(selection: $currentPage) {
                    ForEach(pages.indices, id: \.self) { index in
                        Group {
                            if let item = pageIllustrations[index] {
                                ScrollView {
                                    ReaderMediaView(path: item.imagePath, caption: item.caption,
                                                    aspectRatio: CGFloat(item.width) / CGFloat(max(1, item.height)),
                                                    maximumHeight: max(60, contentHeight - 90))
                                }
                                .scrollIndicators(.hidden)
                                .scrollEdgeEffectHidden(true, for: .top)
                                .scrollEdgeEffectHidden(true, for: .bottom)
                                .frame(width: contentWidth, height: contentHeight)
                            } else {
                                pagedPage(pages[index], pageIndex: index, width: contentWidth, height: contentHeight)
                            }
                        }
                        .tag(index)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .accessibilityIdentifier("reader.body.pages")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .accessibilityAction(named: showChrome ? "隐藏阅读控制" : "显示阅读控制") {
                    toggleChrome()
                }
            }
        }
        .task(id: key) { await rebuildPages(size: pageSize) }
        .onChange(of: currentPage) { old, page in
            updateSelection(false, owner: .page(old))
            ReadingStatsStore.shared.activity(owner: statsOwner)
            allowProgressAfterInteraction()
            updatePageProgress(page)
        }
        // 与滚动模式一致，控制区占据真实安全区而不是盖在页面上。
        .safeAreaInset(edge: .bottom, spacing: 0) {
            readerChrome
        }
    }

    /// 单页内容：按排版尺寸顶对齐展示；若个别页因测量误差超出一行，内部可纵向滚动兜底。
    private func pagedPage(
        _ text: NSAttributedString,
        pageIndex: Int,
        width: CGFloat,
        height: CGFloat
    ) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                SelectableTextView(
                    attributedText: text,
                    textColor: inkUIColor,
                    isThoughtActionEnabled: !offlineOnly,
                    accessibilityID: "reader.page.\(pageIndex)",
                    onSelectionChange: { selected in
                        if pageIndex == currentPage { updateSelection(selected, owner: .page(pageIndex)) }
                    },
                    onEcho: echoEnabled && !offlineOnly ? { selectedText, selectedRange in
                        guard pageRanges.indices.contains(pageIndex) else { return }
                        let start = pageRanges[pageIndex].location + selectedRange.location
                        guard let index = paragraphIndex(atCharacterLocation: start),
                              paragraphIndex(atCharacterLocation: start + selectedRange.length - 1) == index else {
                            showEvidenceSelectionError(.echo)
                            return
                        }
                        openEcho(for: index, selectedText: selectedText)
                    } : nil,
                    onCharacterCard: characterCardsEnabled && !offlineOnly ? { selectedText, selectedRange in
                        guard pageRanges.indices.contains(pageIndex) else { return }
                        let start = pageRanges[pageIndex].location + selectedRange.location
                        guard let index = paragraphIndex(atCharacterLocation: start),
                              paragraphIndex(atCharacterLocation: start + selectedRange.length - 1) == index else {
                            showEvidenceSelectionError(.character)
                            return
                        }
                        openEcho(for: index, selectedText: selectedText, purpose: .character)
                    } : nil
                ) { selectedText, selectedRange in
                    guard pageRanges.indices.contains(pageIndex) else { return }
                    let location = pageRanges[pageIndex].location + selectedRange.location
                    guard let paragraphIndex = paragraphIndex(atCharacterLocation: location) else { return }
                    openThoughtPanel(for: paragraphIndex, selectedText: selectedText)
                }
                    .frame(width: width, alignment: .topLeading)
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .scrollEdgeEffectHidden(true, for: .top)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .frame(width: width, height: height, alignment: .top)
        .contentShape(Rectangle())
        // 单页内仅有正文；轻点手势不再包住文末按钮或覆盖原生横向滑动。
        .simultaneousGesture(SpatialTapGesture().onEnded { value in
            handlePageTap(x: value.location.x, width: width)
        })
    }

    private func updateSelection(_ selected: Bool, owner: ReaderTextSelection.Owner) {
        guard selected || textSelection.owner == owner else { return }
        textSelection.update(selected, owner: owner, now: ProcessInfo.processInfo.systemUptime)
    }

    private func handlePageTap(x: CGFloat, width: CGFloat) {
        guard allowsBodyGesture, !pages.isEmpty else { return }
        guard settings.clickPagingEnabled else {
            toggleChrome()
            return
        }
        let third = width / 3
        if x < third {
            goPage(currentPage - 1)
        } else if x > width - third {
            goPage(currentPage + 1)
        } else {
            toggleChrome()
        }
    }

    private func handleScrollTap(x: CGFloat, width: CGFloat) {
        guard allowsBodyGesture, !isPositioningChapter else { return }
        guard scrollTapGuard.allowsTap(at: ProcessInfo.processInfo.systemUptime) else { return }
        guard settings.clickPagingEnabled else {
            toggleChrome()
            return
        }
        // 保留较窄的边缘热区，避免普通阅读点按意外切章。
        let edge = width * 0.18
        if x < edge {
            go(to: previousChapter)
        } else if x > width - edge {
            go(to: nextChapter)
        } else {
            toggleChrome()
        }
    }

    private func resetSwipe() {
        swipe = ReaderChapterSwipe()
        chapterSwipeProgress = 0
        hasFiredSwipeHaptic = false
    }

    private func updateChapterSwipeProgress(_ value: DragGesture.Value, width: CGFloat) {
        let dx = value.translation.width
        let enabled = !isLoading && allowsBodyGesture && !isPositioningChapter
            && chapter != nil && (dx < 0 ? hasNextChapter : hasPreviousChapter)
        chapterSwipeProgress = swipe.progress(start: value.startLocation.x, width: width, x: dx,
                                              y: value.translation.height, enabled: enabled)
        if chapterSwipeProgress != 0 { autoScrollPaused = true }
        let ready = abs(chapterSwipeProgress) == 1
        if ready && !hasFiredSwipeHaptic { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
        hasFiredSwipeHaptic = ready
    }

    private func goPage(_ page: Int) {
        guard !pages.isEmpty else { return }
        let target = max(0, min(page, pages.count - 1))
        guard target != currentPage else { return }
        if reduceMotion {
            currentPage = target
        } else {
            withAnimation(.easeOut(duration: 0.25)) {
                currentPage = target
            }
        }
    }

    private var readerChrome: some View {
        readerControlBar
            .frame(maxWidth: min(560, readerControlWidth))
            .padding(.horizontal, 20)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 13)
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGSize.self) { geometry in
                geometry.size
            } action: { size in
                guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return }
                let newHeight = max(78, size.height.rounded(.up))
                let changedLayout = abs(size.width - measuredChromeSize.width) > 1
                    || measuredChromeTypeSize != dynamicTypeSize
                let height = changedLayout ? newHeight : max(measuredChromeSize.height, newHeight)
                if abs(size.width - measuredChromeSize.width) > 0.5 || abs(height - measuredChromeSize.height) > 0.5 {
                    measuredChromeSize = CGSize(width: size.width, height: height)
                }
                if measuredChromeTypeSize != dynamicTypeSize { measuredChromeTypeSize = dynamicTypeSize }
            }
            .frame(height: readerChromeHeight, alignment: .bottom)
            .offset(y: (reduceMotion || showChrome) ? 0 : 20)
            .scaleEffect((reduceMotion || showChrome) ? 1 : 0.96)
            .opacity(showChrome ? 1 : 0)
            .allowsHitTesting(showChrome)
            .accessibilityHidden(!showChrome)
    }

    private var readerControlBar: some View {
        HStack(spacing: 4) {
            chromeSegmentButton(systemName: "chevron.left", label: "上一章", isEnabled: hasPreviousChapter) {
                go(to: previousChapter)
            }
            Button {
                showTOC = true
                interactionFeedback += 1
            } label: {
                readerStatusText
                    .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(ScaleButtonStyle(pressedScale: 0.92))
            .accessibilityLabel("第 \(chapterOrder) / \(totalOrderCount) 章，\(percentText)，\(chapterAvailabilityLabel)，目录")
            .accessibilityValue(chapter?.title ?? "")
            .accessibilityHint("打开章节目录")
            .accessibilityIdentifier("reader.progress")

            chromeSegmentButton(systemName: atChapterEnd ? "arrow.right" : "chevron.right",
                                label: "下一章", isEnabled: hasNextChapter) {
                go(to: nextChapter)
            }
            .accessibilityHint(nextChapter?.title ?? "打开下一章")
            .accessibilityIdentifier(atChapterEnd ? "reader.next-chapter" : "reader.progress.next")
        }
        .padding(4)
        .appGlassEffect(.regular, fallback: paper, in: RoundedRectangle(cornerRadius: 22))
    }

    private var chapterAvailabilityLabel: String {
        if !offlineOnly && ContentAccessStore.shared.mode == "adult" { return chapterIsSaved ? "已缓存" : "阅读缓存" }
        return chapterIsSaved ? "离线可读" : "未缓存"
    }

    private var readerStatusText: some View {
        VStack(spacing: 2) {
            Text("第 \(chapterOrder) / \(totalOrderCount) 章")
                .font(.footnote.weight(.medium))
                .monospacedDigit()
                .contentTransition(.numericText())
                .foregroundStyle(ink)
                .appTextLineLimit(1)
            Group {
                if dynamicTypeSize >= .xxxLarge {
                    VStack(spacing: 2) {
                        Text(percentText).monospacedDigit().contentTransition(.numericText())
                        Text(chapterAvailabilityLabel)
                    }
                } else {
                    HStack(spacing: 5) {
                        Text(percentText).monospacedDigit().contentTransition(.numericText())
                        Text("·").accessibilityHidden(true)
                        Text(chapterAvailabilityLabel)
                    }
                }
            }
            .font(.caption2)
            .foregroundStyle(ink.opacity(0.72))
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 6)
    }

    private var chapterEnding: some View {
        VStack(spacing: 16) {
            Text("本章完")
                .font(.caption)
                .foregroundStyle(ink.opacity(0.65))
                .frame(maxWidth: .infinity)
            if hasNextChapter {
                Button {
                    interactionFeedback += 1
                    go(to: nextChapter)
                } label: {
                    HStack(spacing: 16) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("下一章")
                                .font(.caption)
                                .foregroundStyle(ink.opacity(0.72))
                            if let nextChapter {
                                Text(nextChapter.title)
                                    .font(serifFont(.headline, .medium))
                                    .foregroundStyle(ink)
                                    .appTextLineLimit(2)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "arrow.right")
                            .font(.body.weight(.medium))
                            .foregroundStyle(ink)
                            .accessibilityHidden(true)
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .contentShape(RoundedRectangle(cornerRadius: 18))
                }
                .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
                .appGlassEffect(AppTheme.glassClear, fallback: paper, in: RoundedRectangle(cornerRadius: 18))
                .accessibilityLabel("下一章")
                .accessibilityHint(nextChapter?.title ?? "打开下一章")
                .accessibilityIdentifier("reader.next-chapter")
            } else {
                if !offlineOnly && appState.user != nil && !chapterMetas.isEmpty
                    && !chapterMetas.contains(where: { $0.order > chapterOrder }) {
                    Button("合上书以后 · 留一页余温") { showKeepsakes = true }
                        .buttonStyle(ReaderPanelButtonStyle())
                }
                Text(offlineOnly ? "本机暂无下一章。" : "已到当前目录末尾。")
                    .font(.footnote)
                    .foregroundStyle(ink.opacity(0.72))
            }
        }
        .padding(.top, 20)
    }

    private var readerChromeRevealButton: some View {
        Button {
            guard settings.pageMode == "page"
                || scrollTapGuard.allowsTap(at: ProcessInfo.processInfo.systemUptime)
            else { return }
            toggleChrome()
        } label: {
            AppNavigationIcon("显示阅读控制", systemName: "ellipsis.circle")
                .frame(width: 44, height: 44)
        }
        .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glassClear))
        .foregroundStyle(ink.opacity(0.9))
        .allowsHitTesting(settings.pageMode == "page" || !scrollTapGuard.isScrollInteractionActive)
        .accessibilityHint("显示目录、阅读设置和章节切换")
    }

    private var hasIllustrationNotice: Bool {
        settings.illustrationsEnabled && (illustrationsError != nil
            || (chapterIllustrations?.illustrations.count ?? 0) > illustrationPositions.count)
    }

    private var readerMoreMenu: some View {
        Menu {
            if hasIllustrationNotice {
                Button("查看插图加载状态", systemImage: "photo.badge.exclamationmark") {
                    showIllustrationsNotice = true
                }
                Divider()
            }
            if edgeContext != nil {
                Button("计时：节拍指令", systemImage: "timer", action: openReaderEdge)
            }
            if !offlineOnly {
                if appState.user != nil {
                    Button("合上书以后", systemImage: "book.closed") { autoScrollPaused = true; showKeepsakes = true }
                }
                Button("保存章节书签", systemImage: "bookmark") { showBookmark = true }
                    .disabled(chapter == nil || appState.user == nil)
            }
            Button(bodySearchSnapshot?.hasSearch(for: novel.id, offline: offlineOnly ? offlineStore : nil) == true
                   ? "返回搜索结果" : offlineOnly ? "离线正文搜索" : "书内正文搜索",
                   systemImage: "text.magnifyingglass") { autoScrollPaused = true; showBodySearch = true }
            if chapter != nil && (appState.user != nil || offlineOnly) {
                Button("章节版本历史", systemImage: "clock.arrow.circlepath") {
                    autoScrollPaused = true
                    showChapterHistory = true
                }
            }
            if !searchQuery.isEmpty {
                Button("结束搜索定位", systemImage: "xmark.circle") {
                    searchQuery = ""; pendingSearchCharacter = nil; searchNeedsJump = false; echoTarget = nil
                }
            }
            if !offlineOnly {
                if let origin = echoReturnSource {
                    Button(origin.purpose == .character ? "返回刚才的人名" : "返回回声选段", systemImage: "arrow.uturn.forward") {
                        echoReturnSource = nil
                        navigateToEcho(origin)
                    }
                }
                Button("当前段评", systemImage: "text.bubble") { openCurrentThoughtPanel() }
                    .disabled(currentReadingParagraphIndex == nil)
                if let unmatched = thoughtsByParagraph[-1], !unmatched.isEmpty {
                    Button("原段落已变更的想法（\(unmatched.count)）", systemImage: "text.bubble") {
                        activeThoughtParagraph = nil
                        activeThoughtSelection = ""
                        showThoughtPanel = true
                    }
                }
                if recapEnabled && previousChapter != nil {
                    Button("前情提要", systemImage: "sparkles") { showRecap = true }
                }
            }
            if settings.pageMode == "scroll" {
                Menu("自动滚动", systemImage: "arrow.down") {
                    Button("关闭") { settings.set("readerAutoScrollSpeed", "off"); autoScrollPaused = true }
                    Button("慢速") { settings.set("readerAutoScrollSpeed", "slow"); autoScrollPaused = false }
                    Button("中速") { settings.set("readerAutoScrollSpeed", "medium"); autoScrollPaused = false }
                    Button("快速") { settings.set("readerAutoScrollSpeed", "fast"); autoScrollPaused = false }
                    if settings.autoScrollSpeed != .off {
                        Divider()
                        Button(autoScrollPaused ? "继续自动滚动" : "暂停自动滚动") { autoScrollPaused.toggle() }
                    }
                }
                .disabled(chapter == nil || isLoading)
            }
            if !offlineOnly, appState.user?.isAdmin == true {
                Divider()
                Button("管理这本书", systemImage: "slider.horizontal.3") {
                    autoScrollPaused = true
                    showAdminWorkspace = true
                }
            }
        } label: {
            AppNavigationIcon("更多阅读操作", systemName: hasIllustrationNotice ? "exclamationmark.circle" : "ellipsis.circle")
        }
        .accessibilityValue(hasIllustrationNotice ? "有插图加载提示" : "")
        .accessibilityIdentifier("reader.toolbar.more")
    }

    /// 底部阅读控制组：上一章、章节进度、下一章共享一块轻量分段表面。
    private func chromeSegmentButton(
        systemName: String,
        label: String,
        isEnabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .foregroundStyle(ink.opacity(isEnabled ? 0.9 : 0.28))
        .disabled(!isEnabled)
        .buttonStyle(ScaleButtonStyle(pressedScale: 0.92))
        .accessibilityLabel(label)
    }

    /// 重新排版：按当前字号/行距/视口把章节切成多页，并尽量保持阅读位置不漂移。
    /// 若此前已有分页（用户改了字号/行距），则按“上一页起始字符”在新分页里重新定位，
    /// 而不是按百分比——百分比在文本重排后无法对齐同一段落，会产生正文偏移。
    private func rebuildPages(size: CGSize) async {
        guard !isLoading, let chapter, size.width > 40, size.height > 60 else { return }
        guard paragraphs.count > 0 || !chapter.title.isEmpty else { return }
        // 锚点 = 重排前当前页的起始字符。只有 pageRanges 与当前页有效时才使用。
        let anchorChar: Int? = currentPage < pageRanges.count ? pageRanges[currentPage].location : nil
        let anchorImageID = pageIllustrations[currentPage]?.id
        let wasAtStart = currentPage == 0 && percentBox.value <= 0 && (anchorChar ?? 0) == 0
        let offsets = ChapterPaginator.paragraphOffsets(title: chapter.title, paragraphs: paragraphs)
        let textLength = (offsets.last ?? chapter.title.utf16.count + 1) + (paragraphs.last.map { (paragraphIndent + $0).utf16.count } ?? 0)
        let placements = resolvedIllustrations.map { entry in
            let offset: Int
            if entry.position == -1 { offset = 0 }
            else if entry.position + 1 < offsets.count { offset = offsets[entry.position + 1] }
            else { offset = textLength }
            return ChapterPaginator.IllustrationPlacement(characterOffset: offset, illustration: entry.item)
        }
        let spec = ChapterPaginator.Spec(
            bodyFont: readerBodyUIFont,
            titleFont: readerTitleUIFont,
            lineSpacing: readerLineSpacing,
            paragraphSpacing: readerParagraphSpacing,
            title: chapter.title,
            paragraphs: paragraphs,
            thoughtSelectionsByParagraph: mergedThoughtSelections,
            thoughtUnderlineColor: UIColor(AppTheme.primary).withAlphaComponent(0.78),
            illustrations: placements,
            searchQuery: searchQuery
        )
        let paginationTask = Task.detached(priority: .userInitiated) {
            guard !Task.isCancelled else { return [ChapterPaginator.Page]() }
            let attr = ChapterPaginator.attributedString(for: spec)
            return ChapterPaginator.illustratedPages(
                of: attr,
                placements: spec.illustrations,
                pageSize: size,
                isCancelled: { Task.isCancelled }
            )
        }
        let result = await withTaskCancellationHandler {
            await paginationTask.value
        } onCancel: {
            paginationTask.cancel()
        }
        guard !Task.isCancelled else { return }
        guard chapter.id == self.chapter?.id else { return }
        guard !result.isEmpty else { pages = []; pageRanges = []; pageIllustrations = [:]; return }
        pages = result.map(\.attributed)
        pageRanges = result.map { $0.range }
        pageIllustrations = Dictionary(uniqueKeysWithValues: result.enumerated().compactMap { index, page in
            page.illustration.map { (index, $0) }
        })
        let lastPage = max(result.count - 1, 0)
        if let target = pendingSearchCharacter,
           let index = result.firstIndex(where: { $0.illustration == nil && NSLocationInRange(target, $0.range) }) {
            currentPage = index
            pendingSearchCharacter = nil
            pendingScrollRestore = nil
            suppressPercent = false
            updatePageProgress(currentPage)
        } else if wasAtStart && anchorImageID == nil {
            currentPage = 0
        } else if let anchorImageID, let index = result.firstIndex(where: { $0.illustration?.id == anchorImageID }) {
            currentPage = index
        } else if let anchorChar {
            // 起点 ≤ 锚点的最后一页：该页起点最贴近锚点且不越过它，
            // 锚点字符落在页首而非页身中部——避免露出过多旧文本导致“正文偏移”的观感。
            if let idx = result.lastIndex(where: { $0.illustration == nil && $0.range.location <= anchorChar }) {
                currentPage = idx
            } else {
                currentPage = 0
            }
        } else if lastPage > 0 {
            // 进度只计算正文页，新增图片不会稀释原有阅读进度。
            let restore = pendingRestorePercent ?? percentBox.value
            let textPages = result.indices.filter { result[$0].illustration == nil }
            let target = min(max(0, textPages.count - 1), max(0, Int((restore * Double(max(0, textPages.count - 1))).rounded())))
            currentPage = restore <= 0 ? 0 : (textPages.indices.contains(target) ? textPages[target] : 0)
        } else {
            currentPage = 0
        }
        pendingRestorePercent = nil
        pendingScrollRestore = nil
        suppressPercent = false
    }

    private func updatePageProgress(_ page: Int) {
        guard pageRanges.indices.contains(page) else { return }
        let textPages = pages.indices.filter { pageIllustrations[$0] == nil }
        let index = textPages.lastIndex(where: { $0 <= page }) ?? 0
        let value = textPages.count > 1 ? Double(index) / Double(textPages.count - 1) : 0
        setProgress(value)
        pendingRestorePercent = value
        debounceSaveProgress()
    }

    private func toggleChrome() {
        ReadingStatsStore.shared.activity(owner: statsOwner)
        interactionFeedback += 1
        if reduceMotion {
            showChrome.toggle()
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 1)) { showChrome.toggle() }
        }
    }

    private func hideChrome() {
        guard showChrome else { return }
        if reduceMotion {
            showChrome = false
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 1)) { showChrome = false }
        }
    }

    private func setProgress(_ value: Double) {
        let clamped = min(1, max(0, value))
        percentBox.value = clamped
        progressPercent = clamped
    }

    private func prepareForModeChange(to mode: String) {
        textSelection = ReaderTextSelection()
        resetSwipe()
        if mode == "page" {
            openingScrollTarget = nil
            pages = []
            pageRanges = []
            pageIllustrations = [:]
            currentPage = 0
            pendingRestorePercent = progressPercent
        } else {
            let last = max(paragraphs.count - 1, 0)
            let target = last == 0
                ? 0
                : min(last, max(0, Int((progressPercent * Double(last)).rounded(.down))))
            suppressPercent = true
            pendingScrollRestore = target
        }
    }

    private func applyWakeLock() {
        UIApplication.shared.isIdleTimerDisabled = settings.wakeLockEnabled
    }

    /// 切章前清空旧正文，避免失败时静默显示上一章内容。
    private func resetForNewChapter() {
        progressRestored = false
        restoredProgressSession = nil
        autoScrollPaused = true
        showBookmark = false
        showRecap = false
        showKeepsakes = false
        echoInput = nil
        textSelection = ReaderTextSelection()
        resetSwipe()
        saveTask?.cancel()
        thoughtsLoadTask?.cancel()
        paragraphTextCache.removeAll()
        chapter = nil
        paragraphs = []
        paragraphCount = 0
        setProgress(0)
        scrollPosition = ScrollPosition(idType: Int.self)
        // Keep geometry callbacks from the old scroll container from writing
        // a new chapter's progress before its restore target is installed.
        suppressPercent = true
        errorMessage = nil
        pages = []
        pageRanges = []
        currentPage = 0
        pendingRestorePercent = nil
        pendingScrollRestore = nil
        openingScrollTarget = nil
        chapterIsSaved = false
        chapterThoughts = []
        chapterIllustrations = nil
        illustrationPositions = [:]
        illustrationsError = nil
        pageIllustrations = [:]
        isLoadingThoughts = false
        thoughtsError = nil
        activeThoughtParagraph = nil
        activeThoughtSelection = ""
        showThoughtPanel = false
    }

    private func load() async {
        let session = ReaderProgressStore.shared.sessionID
        if positionSession != session || loadedAccess != ContentAccessStore.shared.revision {
            returnPositions.removeAll()
            positionSession = session
        }
        // Returning from a pushed destination must not reinstall the opening anchor.
        if !isLoading, let chapter, chapter.order == chapterOrder,
           requestedChapterID.isEmpty || chapter.id == requestedChapterID,
           restoredProgressSession == session, loadedAccess == ContentAccessStore.shared.revision,
           !searchNeedsJump, errorMessage == nil {
            if isLoadingThoughts { loadThoughts(for: chapter.id) }
            return
        }
        progressRestored = false
        restoredProgressSession = nil
        guard !offlineOnly || !novel.isRestricted else {
            isLoading = false
            errorMessage = "限制级作品暂不提供离线下载，可正常使用已读章节缓存。"
            return
        }
        isLoading = true
        let targetID = requestedChapterID
        let order = chapterOrder // 快照：防止慢响应覆盖新章状态
        defer {
            // 仅当前章节仍为目标时清除 loading，避免旧请求把新章节的加载态提前关掉
            if order == chapterOrder && requestedChapterID == targetID { isLoading = false }
        }
        do {
            if chapterMetas.isEmpty {
                if !preloadedChapters.isEmpty {
                    chapterMetas = preloadedChapters
                } else if !offlineOnly,
                          let cached: ChaptersResponse = await APIClient.shared.cachedReaderChapter("/api/chapters?novelId=\(novel.id)"),
                          !cached.chapters.isEmpty, cached.chapters.allSatisfy({ $0.novelId == novel.id }) {
                    try Task.checkCancellation()
                    chapterMetas = cached.chapters
                } else if appState.readingLocally, !novel.isRestricted, let entry = entryProgress, entry.novelId == novel.id,
                          (targetID.isEmpty || targetID == entry.chapterId),
                          let saved: ChapterResponse = await APIClient.shared.cachedReaderChapter("/api/chapters/\(entry.chapterId)"),
                          saved.chapter.novelId == novel.id, saved.chapter.id == entry.chapterId,
                          saved.chapter.order == order {
                    // 自动缓存的正文可能比目录保存得更久，按章节 ID 核对后仍可续读。
                    let c = saved.chapter
                    chapterMetas = [ChapterMeta(id: c.id, novelId: c.novelId, title: c.title, order: c.order,
                                                wordCount: c.wordCount, sourceUrl: c.sourceUrl, createdAt: c.createdAt,
                                                contentRevision: c.contentRevision)]
                    chapterMetas += offlineStore.chapters(for: novel.id).filter { $0.id != c.id && $0.order != c.order }
                } else if appState.readingLocally && !novel.isRestricted {
                    chapterMetas = offlineStore.chapters(for: novel.id)
                } else {
                    do {
                        let list: ChaptersResponse = try await APIClient.shared.getReader(
                            "/api/chapters?novelId=\(novel.id)", offline: offlineOnly, timeout: ReaderSnapshot.refreshTimeout
                        )
                        try Task.checkCancellation()
                        chapterMetas = list.chapters
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        if ReaderSnapshot.deniesBook(error) { throw error }
                        let saved = ContentAccessStore.shared.mode == "adult" || novel.isRestricted ? [] : offlineStore.chapters(for: novel.id)
                        guard !saved.isEmpty else {
                            guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
                            errorMessage = AppCopy.friendlyError(error)
                            return
                        }
                        chapterMetas = saved
                    }
                }
            }

            guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return } // 用户已切章，丢弃过期结果

            if appState.readingLocally, targetID.isEmpty, let entryProgress,
               !chapterMetas.contains(where: { $0.id == entryProgress.chapterId && $0.order == order }) {
                errorMessage = "本机目录与上次阅读位置不一致，请从目录选章。"
                return
            }
            guard let meta = directory.target(id: targetID, order: order) else {
                if offlineOnly || appState.readingLocally {
                    errorMessage = "这一章尚未下载，请联网后在详情页下载。"
                    return
                }
                let list: ChaptersResponse = try await APIClient.shared.getReader(
                    "/api/chapters?novelId=\(novel.id)", offline: offlineOnly, refresh: !offlineOnly, timeout: ReaderSnapshot.refreshTimeout
                )
                guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
                chapterMetas = list.chapters
                guard let retry = directory.target(id: targetID, order: order) else {
                    errorMessage = "未找到第 \(chapterOrder) 章"
                    return
                }
                if retry.order != order { chapterOrder = retry.order; return }
                try await loadContent(id: retry.id)
                return
            }

            if meta.order != order { chapterOrder = meta.order; return }
            try await loadContent(id: meta.id)
        } catch is CancellationError {
            return
        } catch {
            // 仅当前章节仍为目标时显示错误，避免切章后旧错误串台
            guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
            errorMessage = AppCopy.friendlyError(error)
        }
    }

    private func loadContent(id: String) async throws {
        let order = chapterOrder
        let targetID = requestedChapterID
        let progressSession = ReaderProgressStore.shared.sessionID
        let useOfflineText = offlineOnly
        async let remoteProgress = readOpeningProgress()
        let r: ChapterResponse
        let path = "/api/chapters/\(id)"
        var restoredBody = false
        if useOfflineText && !searchQuery.isEmpty {
            guard let userID = offlineStore.activeUserID,
                  let stored = try await APIClient.shared.offlineChapterForSearch(id: id, userID: userID),
                  stored.id == id, stored.novelId == novel.id, offlineStore.isDownloaded(id) else {
                throw APIError.network("离线章节已移除或无法读取，请重新下载。")
            }
            r = ChapterResponse(chapter: stored)
        } else if !useOfflineText, searchQuery.isEmpty,
                  let cached: ChapterResponse = await APIClient.shared.cachedReaderChapter(path),
                  cached.chapter.id == id, cached.chapter.novelId == novel.id, cached.chapter.order == order {
            r = cached
            restoredBody = true
        } else {
            try Task.checkCancellation()
            if appState.readingLocally && !useOfflineText && searchQuery.isEmpty && !novel.isRestricted {
                throw APIError.network("本机没有这一章，连接网络后可读。")
            }
            r = try await APIClient.shared.getReader(
                path + (searchQuery.isEmpty ? "" : "?format=text"), offline: useOfflineText,
                refresh: !searchQuery.isEmpty, timeout: ReaderSnapshot.refreshTimeout
            )
        }
        guard r.chapter.id == id, r.chapter.novelId == novel.id else { throw APIError.invalidResponse }
        guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
        if !useOfflineText && r.chapter.order != order {
            // The book may have been reordered between fetching the directory and the body.
            let updated: ChaptersResponse = try await APIClient.shared.getReader(
                "/api/chapters?novelId=\(novel.id)", refresh: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
            guard updated.chapters.contains(where: {
                $0.novelId == novel.id && $0.id == id && $0.order == r.chapter.order
            }) else { throw APIError.network("目录已变化，请刷新后重选章节。") }
            directorySelection = UUID()
            chapterMetas = updated.chapters
            requestedChapterID = id
            chapterOrder = r.chapter.order
            return
        }
        let content = r.chapter.content
        let parsingTask = Task.detached(priority: .utility) {
            guard !Task.isCancelled else { return [String]() }
            return useOfflineText ? OfflineChapterText.paragraphs(in: content) : Self.paragraphs(from: content)
        }
        let parsedParagraphs = await withTaskCancellationHandler {
            await parsingTask.value
        } onCancel: {
            parsingTask.cancel()
        }
        // 本机有正文时先定位，再合并远端进度，不在阅读过程中移动正在看的段落。
        let remote: ProgressResponse?
        if restoredBody { remote = nil } else { remote = await remoteProgress }
        guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
        guard ReaderProgressStore.shared.sessionID == progressSession else { return }
        if let remote {
            ReaderProgressStore.shared.rememberRemote(remote, novelID: novel.id, chapters: chapterMetas, pageMode: settings.pageMode)
        } else if let entryProgress, entryProgress.chapterId == r.chapter.id,
                  entryProgress.updatedAt > (ReaderProgressStore.shared.latestBody(for: novel.id)?.clientUpdatedAt ?? 0) {
            ReaderProgressStore.shared.rememberRemote(ProgressResponse(progress: entryProgress), novelID: novel.id,
                                                      chapters: chapterMetas, pageMode: settings.pageMode)
        }
        entryProgress = nil
        let latest = ReaderProgressStore.shared.latestBody(for: novel.id)
        let restore = latest?.chapterId == r.chapter.id ? (latest?.scrollPercent ?? 0) : (returnPositions[id] ?? 0)
        loadedAccess = ContentAccessStore.shared.revision
        let isOpeningChapter = chapter?.id != r.chapter.id
        let isScrolling = settings.pageMode == "scroll"

        paragraphTextCache.removeAll()
        chapter = r.chapter
        errorMessage = nil
        paragraphs = parsedParagraphs
        paragraphCount = parsedParagraphs.count

        let last = max(paragraphCount - 1, 0)
        let target = Int((restore * Double(last)).rounded())
        setProgress(restore)
        // 无本地位置且远端读取失败时，必须等实际阅读交互后才允许保存初始值。
        restoredProgressSession = progressSession
        progressRestored = remote != nil || latest?.chapterId == r.chapter.id
        pendingRestorePercent = restore > 0 ? restore : nil
        pendingScrollRestore = target
        installSearchTarget()
        if isOpeningChapter && isScrolling {
            let openingTarget = pendingScrollRestore ?? 0
            openingScrollTarget = openingTarget > 0 ? openingTarget : nil
            openingTargetIsVisible = false
            openingViewportPosition = .top
            scrollPosition = openingTarget > 0 ? ScrollPosition(id: openingTarget, anchor: .top) : ScrollPosition(idType: Int.self)
            pendingScrollRestore = nil
        }
        suppressPercent = isPositioningChapter || pendingScrollRestore != nil || !isScrolling
        loadThoughts(for: r.chapter.id)
        prefetchNextChapter()
        let isSaved = await APIClient.shared.hasCachedChapter(
            id: r.chapter.id, mode: offlineOnly ? "safe" : ContentAccessStore.shared.mode
        )
        guard chapterOrder == order, requestedChapterID == targetID, !Task.isCancelled else { return }
        chapterIsSaved = isSaved
        isLoading = false
        if restoredBody && !appState.readingLocally {
            async let refresh: Void = refreshCachedChapter(id: id, order: order)
            let synced = await remoteProgress
            if let synced, !Task.isCancelled, chapter?.id == id, ReaderProgressStore.shared.sessionID == progressSession {
                ReaderProgressStore.shared.rememberRemote(synced, novelID: novel.id, chapters: chapterMetas, pageMode: settings.pageMode)
                // 远端位置晚于本次定位时，未发生阅读交互前不能用初始位置覆盖它。
                if ReaderProgressStore.shared.latestBody(for: novel.id)?.clientUpdatedAt != latest?.clientUpdatedAt {
                    progressRestored = false
                }
            }
            await refresh
        }
    }

    private func refreshCachedChapter(id: String, order: Int) async {
        let revision = ContentAccessStore.shared.revision
        do {
            // 新正文只写回缓存，下次打开时展示，避免当前页重新排版。
            let _: ChapterResponse = try await APIClient.shared.getReader(
                "/api/chapters/\(id)", timeout: ReaderSnapshot.refreshTimeout
            )
        } catch {
            guard !Task.isCancelled, chapter?.id == id, chapterOrder == order,
                  revision == ContentAccessStore.shared.revision, ReaderSnapshot.deniesBook(error) else { return }
            resetForNewChapter()
            errorMessage = AppCopy.friendlyError(error)
        }
    }

    private func readOpeningProgress() async -> ProgressResponse? {
        guard !offlineOnly, !appState.readingLocally, APIClient.shared.isAuthenticated else { return nil }
        let query = ReaderQuery.encode(["novelId": novel.id])
        // 弱网时仍可及时从本机位置或章首打开正文。
        return try? await APIClient.shared.request("GET", "/api/progress?\(query)", auth: true, timeout: 3)
    }

    private func installSearchTarget() {
        guard searchNeedsJump, !searchQuery.isEmpty, let chapter else { return }
        searchNeedsJump = false
        let targetIndex: Int?
        var citationOffset: Int?
        if let citation = initialCitation {
            initialCitation = nil
            guard let range = citation.range(in: chapter.content) else { searchLocationMissing = true; return }
            let body = chapter.content as NSString
            let first = body.range(of: citation.searchLine, options: .literal, range: range)
            guard first.location != NSNotFound else { searchLocationMissing = true; return }
            let line = body.lineRange(for: NSRange(location: first.location, length: 0))
            let index = Self.paragraphs(from: body.substring(to: line.location)).count
            guard paragraphs.indices.contains(index), !paragraphs[index].isEmpty else { searchLocationMissing = true; return }
            let paragraph = body.range(of: paragraphs[index], options: .literal, range: line)
            guard paragraph.location != NSNotFound else { searchLocationMissing = true; return }
            citationOffset = first.location - paragraph.location
            targetIndex = index
        } else if let target = echoTarget, target.chapterId == chapter.id {
            let matching = paragraphs.indices.filter { Self.paragraphHash(paragraphs[$0]) == target.paragraphHash }
            targetIndex = matching.contains(target.paragraphIndex) ? target.paragraphIndex : matching.count == 1 ? matching.first : nil
        } else {
            targetIndex = paragraphs.firstIndex(where: { !BookTextSearch.ranges(in: $0, query: searchQuery).isEmpty })
        }
        guard let index = targetIndex else { searchLocationMissing = true; return }
        let matches = echoTarget == nil ? BookTextSearch.ranges(in: paragraphs[index], query: searchQuery)
            : ReaderTextHighlight.ranges(in: paragraphs[index], matching: [searchQuery])
        guard let range = matches.first(where: { citationOffset == nil || $0.location == citationOffset }) else {
            searchLocationMissing = true
            return
        }
        pendingScrollRestore = settings.pageMode == "page" ? nil : index
        let offsets = ChapterPaginator.paragraphOffsets(title: chapter.title, paragraphs: paragraphs)
        pendingSearchCharacter = offsets[index] + paragraphIndent.utf16.count + range.location
        if settings.pageMode != "page" { pendingSearchCharacter = nil }
    }

    private func openEcho(for index: Int, selectedText: String, purpose: ReaderEvidencePurpose = .echo) {
        guard (purpose == .character ? characterCardsEnabled : echoEnabled), !offlineOnly, let chapter, paragraphs.indices.contains(index) else { return }
        let normalized = selectedText.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if purpose == .character && (normalized.isEmpty || normalized.utf16.count > 40) {
            showEvidenceSelectionError(purpose)
            return
        }
        var quote = ""
        for character in normalized {
            guard quote.utf16.count + String(character).utf16.count <= 200 else { break }
            quote.append(character)
        }
        guard quote.utf16.count >= (purpose == .character ? 1 : 4) else { showEvidenceSelectionError(purpose); return }
        autoScrollPaused = true
        echoInput = StoryEchoInput(chapterId: chapter.id, paragraphIndex: index,
            paragraphHash: Self.paragraphHash(paragraphs[index]), selectedText: quote, purpose: purpose)
        interactionFeedback &+= 1
    }

    private func showEvidenceSelectionError(_ purpose: ReaderEvidencePurpose) {
        evidenceSelectionMessage = purpose == .character
            ? "请在同一段落中选择 1–40 字的人名或称呼。"
            : "请在同一段落中选择至少 4 字，回声会使用选段的前 200 字。"
        echoSelectionError = true
    }

    private func navigateToEcho(_ source: StoryEchoSource) {
        autoScrollPaused = true
        saveProgressNow()
        echoTarget = source
        searchQuery = source.quote
        searchNeedsJump = true
        if chapter?.id == source.chapterId {
            // Reload even within the current chapter before checking the source fingerprint.
            resetForNewChapter()
            echoNavigationRevision &+= 1
        } else {
            requestedChapterID = source.chapterId
            chapterOrder = source.chapterOrder
        }
    }

    private func openThoughtPanel(for index: Int, selectedText: String = "") {
        guard !offlineOnly, paragraphs.indices.contains(index) else { return }
        activeThoughtParagraph = index
        activeThoughtSelection = String(
            selectedText.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)
        )
        showThoughtPanel = true
        interactionFeedback &+= 1
    }

    private func openCurrentThoughtPanel() {
        guard let index = currentReadingParagraphIndex else { return }
        openThoughtPanel(for: index)
    }

    private var currentReadingParagraphIndex: Int? {
        guard !paragraphs.isEmpty else { return nil }
        if settings.pageMode == "page" {
            return paragraphIndex(forPage: currentPage)
        }
        if let scrolledParagraph, paragraphs.indices.contains(scrolledParagraph) {
            return scrolledParagraph
        }
        return paragraphs.indices.first
    }

    /// 翻页模式下，把当前页起始字符映射回正文段落，保证工具栏段评仍然有明确对象。
    private func paragraphIndex(forPage page: Int) -> Int? {
        guard pageRanges.indices.contains(page), !paragraphs.isEmpty else { return nil }
        return paragraphIndex(atCharacterLocation: pageRanges[page].location)
    }

    /// 字符位置使用 TextKit 的 UTF-16 坐标，与 NSRange 和分页结果保持一致。
    private func paragraphIndex(atCharacterLocation location: Int) -> Int? {
        guard !paragraphs.isEmpty else { return nil }
        let titleLength = (chapter?.title ?? "").utf16.count + 1
        var cursor = titleLength

        for (index, paragraph) in paragraphs.enumerated() {
            if index > 0 { cursor += 1 }
            let end = cursor + (paragraphIndent + paragraph).utf16.count
            if location < end { return index }
            cursor = end
        }
        return paragraphs.indices.last
    }

    private func loadThoughts(for chapterID: String) {
        thoughtsLoadTask?.cancel()
        chapterThoughts = []
        thoughtParagraphPositions = [:]
        thoughtsError = nil

        guard !offlineOnly else {
            isLoadingThoughts = false
            return
        }

        isLoadingThoughts = true
        thoughtsLoadTask = Task { @MainActor in
            do {
                let response: PublicThoughtsResponse = try await ThoughtsAPI.list(
                    chapterID: chapterID
                )
                guard !Task.isCancelled, self.chapter?.id == chapterID else { return }
                self.chapterThoughts = response.thoughts.sorted {
                    if $0.paragraphIndex != $1.paragraphIndex {
                        return $0.paragraphIndex < $1.paragraphIndex
                    }
                    return $0.createdAt < $1.createdAt
                }
                self.relocateThoughts()
                self.thoughtsError = nil
            } catch is CancellationError {
                return
            } catch {
                guard self.chapter?.id == chapterID else { return }
                self.thoughtsError = AppCopy.friendlyError(error)
            }

            guard self.chapter?.id == chapterID else { return }
            self.isLoadingThoughts = false
        }
    }

    private func relocateThoughts() {
        let hashes = paragraphs.map(IllustrationAnchor.contentHash)
        let source = chapter?.content ?? ""
        let sourceHash = IllustrationAnchor.contentHash(source)
        thoughtParagraphPositions = Dictionary(uniqueKeysWithValues: chapterThoughts.map { thought in
            let position = ThoughtAnchor.resolve(index: thought.paragraphIndex, hash: thought.paragraphHash,
                                                  selection: thought.selectedText, paragraphs: paragraphs,
                                                  sourceText: source, paragraphHashes: hashes, sourceHash: sourceHash)
            return (thought.id, position ?? -1)
        })
    }

    private func submitThought(text: String, displayName: String, context: ReaderThoughtContext) async throws {
        let index = context.paragraphIndex
        guard let currentChapter = chapter,
              ContentAccessStore.shared.revision == context.accessRevision,
              currentChapter.id == context.chapterID,
              paragraphs.indices.contains(index),
              Self.paragraphHash(paragraphs[index]) == context.paragraphHash
        else {
            throw APIError.invalidResponse
        }

        guard !ThoughtTextLimit.exceeds(text), !submittingThoughts.contains(context) else { throw APIError.invalidResponse }
        submittingThoughts.insert(context)
        defer { submittingThoughts.remove(context) }

        thoughtsLoadTask?.cancel()
        isLoadingThoughts = false

        let payload = ThoughtCreatePayload(
            novelId: currentChapter.novelId,
            chapterId: currentChapter.id,
            paragraphIndex: index,
            paragraphHash: Self.paragraphHash(paragraphs[index]),
            selectedText: ThoughtTextLimit.metadata(context.selection, maximum: 200),
            thoughtText: text.trimmingCharacters(in: .whitespacesAndNewlines),
            displayName: ThoughtTextLimit.metadata(displayName.trimmingCharacters(in: .whitespacesAndNewlines), maximum: 20)
        )
        let thought = try await ThoughtsAPI.create(payload: payload)
        guard ContentAccessStore.shared.revision == context.accessRevision,
              self.chapter?.id == currentChapter.id else { return }
        chapterThoughts.removeAll { $0.id == thought.id }
        chapterThoughts.append(thought)
        relocateThoughts()
        AppFeedback.success("段评已发布")
    }

    private func deleteThought(id: String) async throws {
        thoughtsLoadTask?.cancel()
        isLoadingThoughts = false
        try await ThoughtsAPI.remove(id: id)
        chapterThoughts.removeAll { $0.id == id }
        thoughtParagraphPositions.removeValue(forKey: id)
        AppFeedback.success("段评已删除")
    }

    private func updatePercent(from index: Int?) {
        guard !suppressPercent, let index, paragraphCount > 1 else { return }
        let value = min(1, max(0, Double(index) / Double(paragraphCount - 1)))
        setProgress(value)
        debounceSaveProgress()
    }

    /// 侧栏动画、旋转和分屏会连续改变宽度；等正文行宽稳定后只恢复一次。
    /// task 的 id 使用实际正文宽度，已达到 720pt 上限的窗口缩放无需重复定位。
    private func restoreAfterReaderWidthChange(identity: String) async {
        guard ReadingSpaceWindowLayout.usesIPadLayout, settings.pageMode == "scroll",
              progressRestored, pendingScrollRestore == nil, !isPositioningChapter,
              let target = currentReadingParagraphIndex else { return }
        let progressSession = ReaderProgressStore.shared.sessionID
        autoScrollPaused = true
        do { try await Task.sleep(for: .milliseconds(200)) }
        catch { return }
        guard !Task.isCancelled, readerScrollIdentity == identity,
              ReaderProgressStore.shared.sessionID == progressSession,
              settings.pageMode == "scroll", progressRestored,
              pendingScrollRestore == nil, !isPositioningChapter else { return }
        suppressPercent = true
        pendingScrollRestore = target
    }

    private func confirmOpeningScroll() {
        // 靠前的目标在章首也可能可见。离开章首或整章已显示后，以目标段落的实际位置为准。
        guard isPositioningChapter, openingTargetIsVisible, openingViewportPosition != .top else { return }
        suppressPercent = false
        openingScrollTarget = nil
    }

    /// 用已经挂载的滚动容器补一次定位。未收到确认时仍显示正文，等实际阅读后再保存。
    private func retryOpeningScroll(identity: String, proxy: ScrollViewProxy) async {
        guard let target = openingScrollTarget else { return }
        do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
        guard !Task.isCancelled, readerScrollIdentity == identity, openingScrollTarget == target else { return }
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) { proxy.scrollTo(target, anchor: .top) }
        do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
        guard !Task.isCancelled, readerScrollIdentity == identity, openingScrollTarget == target else { return }
        suppressPercent = true
        progressRestored = false
        openingScrollTarget = nil
    }

    private func debounceSaveProgress() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            guard !Task.isCancelled, APIClient.shared.isAuthenticated else { return }
            saveProgressNow()
        }
    }

    private func saveProgressNow() {
        guard let body = progressBody() else { return }
        returnPositions[body.chapterId] = body.scrollPercent
        guard APIClient.shared.isAuthenticated else { return }
        ReaderProgressStore.shared.enqueue(body, novel: novel)
        flushProgress()
    }

    private func allowProgressAfterInteraction() {
        guard !isLoading, pendingScrollRestore == nil, !isPositioningChapter,
              restoredProgressSession == ReaderProgressStore.shared.sessionID else { return }
        if !progressRestored { suppressPercent = false }
        progressRestored = true
    }

    private func flushProgress() {
        Task { @MainActor in await ReaderProgressStore.shared.flush() }
    }

    private func prefetchNextChapter() {
        guard !offlineOnly, !appState.readingLocally, ContentAccessStore.shared.mode == "safe", !novel.isRestricted else { return }
        guard let next = nextChapter else { return }
        let nextID = next.id
        Task {
            await APIClient.shared.prefetchChapter(id: nextID)
        }
    }

    /// 进度体与当前展示章节强一致：切章失败/错位时不写脏数据。
    private func progressBody() -> SaveProgressBody? {
        guard !isPositioningChapter, pendingScrollRestore == nil, progressRestored,
              restoredProgressSession == ReaderProgressStore.shared.sessionID, let chapter,
              chapter.order == chapterOrder, requestedChapterID.isEmpty || chapter.id == requestedChapterID else { return nil }
        return SaveProgressBody(
            novelId: novel.id,
            chapterId: chapter.id,
            chapterTitle: chapter.title,
            chapterOrder: chapter.order,
            scrollPercent: percentBox.value,
            pageMode: settings.pageMode,
            clientUpdatedAt: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }

    @discardableResult private func go(to target: ChapterMeta?) -> Bool {
        guard let target, target.novelId == novel.id, !target.id.isEmpty,
              directory.target(id: target.id, order: target.order)?.order == target.order else { return false }
        if chapter?.id == target.id && chapterOrder == target.order { return true }
        if requestedChapterID == target.id && chapterOrder == target.order {
            if !isLoading { echoNavigationRevision &+= 1 }
            return true
        }
        // Capture the old position before either half of the chapter identity changes.
        saveTask?.cancel()
        saveProgressNow()
        entryProgress = nil
        echoTarget = nil
        searchQuery = ""
        pendingSearchCharacter = nil
        searchNeedsJump = false
        requestedChapterID = target.id
        chapterOrder = target.order
        return true
    }

    /// 章节段落切分：静态纯函数，仅在加载时执行一次。
    nonisolated private static func paragraphs(from content: String) -> [String] {
        // Web 的纯文本阅读器将每个非空行视作一个段落；避免单换行与空行混用时锚点错位。
        return content
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    nonisolated private static func normalizedParagraphText(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// 与 Web 段评使用相同的 FNV-1a + base36 段落指纹，方便正文变更时定位段落。
    nonisolated private static func paragraphHash(_ text: String) -> String {
        IllustrationAnchor.contentHash(text)
    }
}
