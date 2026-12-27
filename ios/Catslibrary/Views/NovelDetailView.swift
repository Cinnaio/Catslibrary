import SwiftUI
import CatslibraryCore

/// 封面与书目信息并排，简介和目录沿暖纸排版，底部独立呈现阅读操作。
struct NovelDetailView: View {
    let novel: Novel
    var showsCloseButton = false
    @Environment(AppState.self) private var appState
    @Environment(OfflineReadingStore.self) private var offlineStore
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .caption) private var chapterNumberWidth: CGFloat = 24

    @State private var chapters: [ChapterMeta] = []
    @State private var isLoading = true
    @State private var loadID = UUID()
    @State private var bookshelfStatus: Bool?
    @State private var errorMessage: String?
    @State private var progress: ReadingProgress?
    @State private var isLoadingProgress = false
    @State private var chaptersDescending = false
    @State private var showChapterSearch = false
    @State private var displayNovel: Novel?
    @State private var bookshelfBusy = false
    @State private var isLoadingBookshelf = false
    @State private var bookshelfReadID = UUID()
    @State private var bookshelfError: String?
    @State private var showRemoveConfirm = false
    private enum SynopsisAnchor: Hashable { case synopsis }
    private enum DetailSpace: Hashable { case viewport }
    @State private var directoryInToolbar = false
    @State private var atDetailTop = true
    @State private var animateChapterEntrance = true
    @State private var expandDescription = false
    @State private var synopsisFullHeight: CGFloat = 0
    @State private var collapseHeight: CGFloat = 44
    @State private var synopsisCollapsedHeight: CGFloat = 0
    @State private var interactionFeedback = 0
    @State private var isShowingOffline = false
    @State private var showOfflineOptions = false
    @State private var showAdminWorkspace = false
    @State private var showKeepsakes = false
    @State private var showBodySearch = false
    @State private var bodySearchSnapshot: BookSearchSnapshot?
    // 阅读目标属于详情页面，不依附会刷新、复用或离屏的按钮和章节行。
    @State private var readerRequest: DetailReaderRequest?
    @State private var pendingReaderRequest: DetailReaderRequest?
    @State private var isSelectingOffline = false
    @State private var selectedChapterIDs: Set<String> = []
    @State private var selectionRowFrames: [String: CGRect] = [:]
    @State private var selectionDragMode: OfflineSelectionDragMode?
    @State private var selectionDragLastIndex: Int?

    var body: some View {
        let isRestricted = currentNovel.isRestricted
        GeometryReader { geometry in
            let sideInset = max(22, AppLayout.readableInset(for: geometry.size.width))
            ScrollViewReader { proxy in
                detailList(sideInset: sideInset, contentWidth: geometry.size.width - sideInset * 2, proxy: proxy, topInset: geometry.safeAreaInsets.top)
                    .accessibilityIdentifier("detail.chapters")
                    .onChange(of: isSelectingOffline) { _, isSelecting in
                        if isSelecting, let chapter = downloadableChapters.first {
                            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                                proxy.scrollTo(chapter.id, anchor: .top)
                            }
                        }
                    }
                    .onScrollGeometryChange(for: Bool.self) { geometry in
                        geometry.contentOffset.y + geometry.contentInsets.top <= 2
                    } action: { _, atTop in atDetailTop = atTop }
                    .onChange(of: chaptersDescending) { animateChapterEntrance = true }
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        bottomBar(sideInset: sideInset)
                    }
            }
        }
        .coordinateSpace(name: DetailSpace.viewport)
        .onPreferenceChange(OfflineChapterFramePreferenceKey.self) { frames in
            selectionRowFrames = frames
        }
        .background { ReadingSpace.profilePaper.ignoresSafeArea() }
        .refreshable {
            if appState.sessionRestoreFailed { await appState.bootstrap() }
            await load(refresh: true)
        }
        .onChange(of: appState.refreshRevision) { _, _ in
            guard !isSelectingOffline, !showOfflineOptions, readerRequest == nil else { return }
            Task { await load(refresh: true) }
        }
        .readingSpaceNavigation()
        .toolbar { detailToolbar }
        .sheet(isPresented: $showKeepsakes) {
            ReadingKeepsakesView(novelId: currentNovel.id)
        }
        .sheet(isPresented: $showBodySearch, onDismiss: presentPendingReader) {
            let offline = isShowingOffline
            let searchChapters = offline ? chapters : []
            BookSearchView(novel: currentNovel, state: $bodySearchSnapshot,
                           offline: offline ? offlineStore : nil,
                           onClose: { showBodySearch = false }) { hit, query in
                // 搜索面板只关闭一次，关闭动画完成后再进入固定的阅读目的地。
                pendingReaderRequest = DetailReaderRequest(
                    launch: ReaderLaunch(novel: currentNovel, chapterOrder: hit.chapterOrder, preloadedChapters: searchChapters),
                    offlineOnly: offline,
                    searchQuery: query, initialChapterID: hit.chapterId,
                    searchSnapshot: bodySearchSnapshot
                )
            }
        }
        .sheet(isPresented: $showChapterSearch, onDismiss: presentPendingReader) {
            let offline = isShowingOffline
            let directory = chapters
            ChapterListView(
                novel: currentNovel,
                currentOrder: directory.first { $0.id == progress?.chapterId }?.order,
                currentID: progress?.chapterId,
                initialChapters: directory,
                offlineOnly: offline,
                directorySort: $chaptersDescending,
                onClose: { showChapterSearch = false }
            ) { target, entries in
                pendingReaderRequest = DetailReaderRequest(
                    launch: ReaderLaunch(novel: currentNovel, chapterOrder: target.order, preloadedChapters: entries),
                    offlineOnly: offline, initialChapterID: target.id
                )
                return true
            }
        }
        .sheet(isPresented: $showOfflineOptions) {
            offlineDownloadSheet
        }
        .sheet(isPresented: $showAdminWorkspace, onDismiss: { Task { await load(refresh: true) } }) {
            AdminNovelWorkspaceSheet(novel: currentNovel)
        }
        .task(id: "\(novel.id):\(ContentAccessStore.shared.mode)") {
            async let validation: Void = offlineStore.refresh()
            await load()
            await validation
        }
        .alert("操作未完成", isPresented: Binding(
            get: { bookshelfError != nil }, set: { if !$0 { bookshelfError = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(bookshelfError ?? "")
        }
        .confirmationDialog("从书架移除这本书？", isPresented: $showRemoveConfirm, titleVisibility: .visible) {
            Button("移除", role: .destructive) { setBookshelf(false) }
            Button("取消", role: .cancel) {}
        }
        .alert(
            "离线下载未完成",
            isPresented: Binding(
                get: { offlineStore.lastError != nil && !showOfflineOptions },
                set: { if !$0 { offlineStore.clearError() } }
            )
        ) {
            Button("好", role: .cancel) {
                offlineStore.clearError()
            }
        } message: {
            Text(offlineStore.lastError ?? "")
        }
        .sensoryFeedback(.selection, trigger: interactionFeedback)
        .readerContentAccess(isRestricted: currentNovel.isRestricted)
        // 作品详情只保留阅读操作；返回发现或书架根页后由根页恢复主导航。
        .toolbar(ReadingSpaceWindowLayout.usesIPadLayout ? .visible : .automatic, for: .navigationBar)
        // 注册在完整页面外层，异步详情更新或内容门禁切换都不会移除目的地注册。
        // 同时应用最新作品分级，详情异步补全不能绕过门禁；返回时由系统清除请求。
        .navigationDestination(item: $readerRequest) { request in
            DetailReaderDestination(request: request)
                .readerContentAccess(isRestricted: isRestricted)
        }
    }

    private func presentPendingReader() {
        guard let request = pendingReaderRequest else { return }
        pendingReaderRequest = nil
        readerRequest = request
    }

    private func openReader(_ chapter: ChapterMeta) {
        readerRequest = DetailReaderRequest(
            launch: ReaderLaunch(novel: currentNovel, chapterOrder: chapter.order, preloadedChapters: chapters),
            offlineOnly: isShowingOffline, initialChapterID: chapter.id
        )
    }

    @ToolbarContentBuilder
    private var detailToolbar: some ToolbarContent {
        if showsCloseButton {
            ToolbarItem(placement: .cancellationAction) { NovelDetailCloseButton() }
        }
        if directoryInToolbar {
            ToolbarItem(placement: .principal) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) {
                        Text(directoryTitle).font(.headline)
                        Text(directoryCount).font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    }
                    .fixedSize()
                    Text(directoryTitle).font(.headline)
                }
                .lineLimit(1)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(directoryTitle)，\(directoryCount)")
                .accessibilityAddTraits(.isHeader)
            }
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if directoryInToolbar {
                if !isSelectingOffline {
                    Button(action: toggleChapterOrder) {
                        AppNavigationIcon(orderLabel, systemName: orderIcon)
                    }
                    if !chapters.isEmpty {
                        Button { showChapterSearch = true } label: {
                            AppNavigationIcon("搜索目录", systemName: "magnifyingglass")
                        }
                        .accessibilityHint("按章名或章号查找")
                        .accessibilityIdentifier("detail.toolbarChapterSearch")
                    }
                }
                Menu {
                    bookActions(inMenu: true)
                } label: {
                    AppNavigationIcon("更多书籍操作", systemName: "ellipsis")
                }
            } else {
                bookActions(inMenu: false)
            }
        }
    }

    @ViewBuilder
    private func bookActions(inMenu: Bool) -> some View {
        if appState.user != nil && !isShowingOffline {
            Button { showKeepsakes = true } label: {
                bookActionLabel("合上书以后", "book.closed", inMenu: inMenu)
            }
        }
        Button { showBodySearch = true } label: {
            bookActionLabel(isShowingOffline ? "离线正文搜索" : "正文搜索", "text.magnifyingglass", inMenu: inMenu)
        }
        if appState.user?.isAdmin == true {
            Button { showAdminWorkspace = true } label: {
                bookActionLabel("管理这本书", "slider.horizontal.3", inMenu: inMenu)
            }
            .accessibilityIdentifier("detail.manage")
        }
        Button { showOfflineOptions = true } label: {
            bookActionLabel("离线下载", "arrow.down.circle", inMenu: inMenu)
        }
        .disabled(chapters.isEmpty || isSelectingOffline || currentNovel.isRestricted)
        .help(currentNovel.isRestricted ? "限制级作品暂不提供离线下载" : "离线下载")
    }

    @ViewBuilder
    private func bookActionLabel(_ title: String, _ symbol: String, inMenu: Bool) -> some View {
        if inMenu {
            Label(title, systemImage: symbol)
        } else {
            AppNavigationIcon(title, systemName: symbol)
        }
    }

    private func detailList(sideInset: CGFloat, contentWidth: CGFloat, proxy: ScrollViewProxy, topInset: CGFloat) -> some View {
        ScrollView {
            // The directory follows the measured viewport. Never animate the
            // positions of lazy rows as they enter or leave the visible region.
            VStack(alignment: .leading, spacing: 0) {
                bookHeader(availableWidth: contentWidth)
                    .padding(.top, 24)
                    .padding(.bottom, 28)
                if !currentNovel.description.isEmpty {
                    synopsisBlock(proxy)
                        .padding(.bottom, 24)
                        .id(SynopsisAnchor.synopsis)
                }
                // 标题始终参与布局，交接时不移动章节。回滚 6pt 后再恢复，避免边界抖动。
                chapterSectionHeader
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 8)
                    .opacity(directoryInToolbar ? 0 : 1)
                    .allowsHitTesting(!directoryInToolbar)
                    .accessibilityHidden(directoryInToolbar)
                    .onGeometryChange(for: Bool?.self) { geometry in
                        let y = geometry.frame(in: .named(DetailSpace.viewport)).midY - topInset
                        if y <= 0 { return true }
                        if y >= 6 { return false }
                        return nil
                    } action: { inToolbar in
                        guard let inToolbar, directoryInToolbar != inToolbar else { return }
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                            directoryInToolbar = inToolbar
                        }
                    }
                chapterDirectory
                    .clipped()
                    .transaction(value: expandDescription) { transaction in
                        transaction.animation = nil
                        transaction.disablesAnimations = true
                    }
            }
            .padding(.horizontal, sideInset)
        }
        .background(ReadingSpace.profilePaper)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .bottom)
    }

    private var chapterDirectory: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ReaderCatchupEntry(novelID: currentNovel.id, progress: progress)
            if currentNovel.isRestricted {
                Label("限制级作品 · 支持阅读缓存", systemImage: "network")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
                    .padding(.vertical, 10)
            }
            if offlineStore.batchNovelID == currentNovel.id {
                downloadStatusRow.padding(.vertical, 10)
            }
            if isShowingOffline {
                Label("当前显示已下载的章节", systemImage: "wifi.slash")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
                    .padding(.vertical, 10)
            }
            if chapters.isEmpty {
                chapterEmptyState.padding(.vertical, 10)
            }
            ForEach(visibleChapters) { chapter in
                chapterRow(chapter)
                    .padding(.vertical, 10)
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(ReadingSpace.profileLine).frame(height: 0.5)
                            .allowsHitTesting(false)
                    }
                    .id(chapter.id)
            }
        }
    }

    @ViewBuilder
    private var chapterEmptyState: some View {
        if isLoading {
            AppLoadingState("正在读取章节目录…", skeleton: .chapters)
        } else if let errorMessage {
            ContentUnavailableView {
                Label("章节加载失败", systemImage: "wifi.slash")
            } description: {
                Text(errorMessage)
            } actions: {
                Button {
                    Task { await load() }
                } label: {
                    Text("重试").foregroundStyle(AppTheme.onPrimary)
                }
                .buttonStyle(.borderedProminent)
                .tint(AppTheme.primary)
            }
        } else {
            ContentUnavailableView("暂无章节", systemImage: "text.book.closed")
        }
    }

    private var currentNovel: Novel { displayNovel ?? novel }

    private var visibleChapters: [ChapterMeta] {
        chaptersDescending && !isSelectingOffline ? Array(chapters.reversed()) : chapters
    }

    private var continueChapter: ChapterMeta? {
        if let progress, let match = chapters.first(where: { $0.id == progress.chapterId }) {
            return match
        }
        return chapters.first
    }

    private var continueTitle: String {
        guard let chapter = continueChapter else { return "开始阅读" }
        if progress?.chapterId == chapter.id {
            return "继续阅读"
        }
        return "开始阅读"
    }

    private var downloadableChapters: [ChapterMeta] {
        guard !currentNovel.isRestricted else { return [] }
        return chapters.filter { !offlineStore.isDownloaded($0.id) }
    }

    private var selectedDownloadChapters: [ChapterMeta] {
        downloadableChapters.filter { selectedChapterIDs.contains($0.id) }
    }

    private var isAllDownloadableSelected: Bool {
        let downloadableIDs = Set(downloadableChapters.map(\.id))
        return !downloadableIDs.isEmpty && downloadableIDs.isSubset(of: selectedChapterIDs)
    }

    private var offlineDownloadSheet: some View {
        NavigationStack {
            ReaderPanelPage {
                ReaderPanelHeading("离线下载", detail: currentNovel.title)
                ReaderPanelSection("已保存章节") {
                    let layout = dynamicTypeSize >= .xxxLarge
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                    layout {
                        Text(offlineStore.downloadedCount(for: currentNovel.id), format: .number)
                            .font(serifFont(.largeTitle, .medium)).monospacedDigit()
                            .foregroundStyle(ReadingSpace.ink)
                        Text("/ \(chapters.count) 章")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(ReadingSpace.profileMuted)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("已保存章节")
                    .accessibilityValue("\(offlineStore.downloadedCount(for: currentNovel.id)) / \(chapters.count) 章")
                }
                if offlineStore.batchNovelID == currentNovel.id {
                    ReaderPanelSection("下载进度") {
                        ProgressView(value: offlineStore.batchProgress)
                            .tint(AppTheme.primary)
                            .accessibilityLabel("下载进度")
                            .accessibilityValue("已处理 \(offlineStore.batchCompleted) / \(offlineStore.batchTotal) 章")
                        ReaderPanelFact(title: "已处理", value: "\(offlineStore.batchCompleted) / \(offlineStore.batchTotal) 章")
                        ReaderPanelNote("已保存 \(offlineStore.batchCompleted - offlineStore.batchFailed) 章 · 失败 \(offlineStore.batchFailed) 章")
                        Button("停止下载", systemImage: "stop.circle") {
                            offlineStore.cancelBatch()
                        }
                        .buttonStyle(ReaderPanelButtonStyle())
                    }
                } else if downloadableChapters.isEmpty {
                    Label("全部章节已保存", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(AppTheme.success)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    VStack(alignment: .leading, spacing: 12) {
                        Button("下载全部章节", systemImage: "arrow.down.circle") {
                            showOfflineOptions = false
                            startAllDownload()
                        }
                        .buttonStyle(ReaderPanelButtonStyle(prominent: true, usesThemeColor: true))
                        .disabled(offlineStore.isBatchDownloading)

                        Button("选择章节", systemImage: "checklist") {
                            showOfflineOptions = false
                            enterOfflineSelection()
                        }
                        .buttonStyle(ReaderPanelButtonStyle())
                        .disabled(offlineStore.isBatchDownloading)

                        if offlineStore.isBatchDownloading {
                            ReaderPanelNote("另一本书正在下载")
                        }
                    }
                }
                if let failed = offlineStore.failedBatch, failed.novel.id == currentNovel.id, !offlineStore.isBatchDownloading {
                    Button("重试失败的 \(failed.chapters.count) 章", systemImage: "arrow.clockwise") {
                        Task { await offlineStore.retryFailed() }
                    }
                    .buttonStyle(ReaderPanelButtonStyle())
                }
                if let error = offlineStore.lastError {
                    VStack(alignment: .leading, spacing: 12) {
                        ReaderPanelNote(error, color: AppTheme.danger)
                        Button("好") { offlineStore.clearError() }
                            .buttonStyle(ReaderPanelButtonStyle())
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { showOfflineOptions = false } label: {
                        AppNavigationIcon("关闭", systemName: "xmark")
                    }
                    .help("关闭下载面板")
                }
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var downloadStatusRow: some View {
        Button {
            showOfflineOptions = true
        } label: {
            HStack(spacing: 10) {
                ProgressView()
                    .controlSize(.small)
                Text("正在下载 · \(offlineStore.batchCompleted)/\(offlineStore.batchTotal)")
                    .font(.footnote)
                    .contentTransition(reduceMotion ? .identity : .numericText())
                    .monospacedDigit()
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(AppTheme.textSecondary)
            .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .accessibilityHint("查看下载进度或停止下载")
    }

    @ViewBuilder
    private func chapterRow(_ chapter: ChapterMeta) -> some View {
        if isSelectingOffline {
            Button {
                toggleOfflineSelection(chapter)
            } label: {
                chapterRowLabel(chapter, selectionMode: true)
            }
            .buttonStyle(.plain)
            .contentShape(Rectangle())
            .background(
                GeometryReader { proxy in
                    Color.clear.preference(
                        key: OfflineChapterFramePreferenceKey.self,
                        value: [
                                chapter.id: proxy.frame(in: .global)
                        ]
                    )
                }
            )
            .disabled(offlineStore.isDownloaded(chapter.id))
            .accessibilityLabel("第 \(chapter.order) 章，\(chapter.title)")
            .accessibilityValue(
                offlineStore.isDownloaded(chapter.id)
                    ? "已下载"
                    : selectedChapterIDs.contains(chapter.id) ? "已选择" : "未选择"
            )
            .accessibilityHint("点按选择或取消选择")
        } else {
            let entryIndex = chaptersDescending
                ? (chapters.last?.order ?? chapter.order) - chapter.order
                : chapter.order - (chapters.first?.order ?? chapter.order)
            if ReadingSpaceWindowLayout.usesIPadLayout {
                Button { openReader(chapter) } label: {
                    chapterRowLabel(chapter, selectionMode: false)
                        .readingSpaceEntrance(max(0, entryIndex), enabled: animateChapterEntrance)
                        .id(chaptersDescending)
                }
                .buttonStyle(.plain)
                .accessibilityHint("点按进入阅读")
                .accessibilityIdentifier("detail.chapter.\(chapter.order)")
            } else {
                NavigationLink {
                    ReaderView(
                        novel: currentNovel,
                        chapterOrder: chapter.order,
                        preloadedChapters: chapters,
                        offlineOnly: isShowingOffline, initialChapterID: chapter.id
                    )
                } label: {
                    chapterRowLabel(chapter, selectionMode: false)
                        .readingSpaceEntrance(max(0, entryIndex), enabled: animateChapterEntrance)
                        .id(chaptersDescending)
                }
                .buttonStyle(.plain)
                .navigationLinkIndicatorVisibility(.hidden)
                .accessibilityHint("点按进入阅读")
            }
        }
    }

    private func chapterRowLabel(_ chapter: ChapterMeta, selectionMode: Bool) -> some View {
        let isCurrent = chapter.id == progress?.chapterId
        return HStack(alignment: .center, spacing: selectionMode ? 14 : 10) {
            if selectionMode {
                selectionIndicator(for: chapter)
                    .highPriorityGesture(selectionGesture(for: chapter))
            } else {
                Text(chapter.directoryNumber)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(isCurrent ? AppTheme.primaryDeep : ReadingSpace.profileMuted)
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(minWidth: chapterNumberWidth, alignment: .leading)
                    .accessibilityLabel("第 \(chapter.order) 章")
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(selectionMode ? chapter.title : chapter.directoryTitle)
                    .font(serifFont(.body, .medium))
                    .appTextLineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .foregroundStyle(isCurrent ? AppTheme.primaryDeep : ReadingSpace.ink)
                AppAdaptiveRow(spacing: 8) {
                    Text("\(chapter.wordCount) 字")
                    if isCurrent {
                        Label("上次读到", systemImage: "bookmark.fill")
                            .foregroundStyle(AppTheme.primaryDeep)
                    }
                }
                .font(.caption)
                .foregroundStyle(ReadingSpace.profileMuted)
            }

            if !selectionMode && offlineStore.isDownloaded(chapter.id) {
                Image(systemName: "arrow.down.circle.fill")
                    .font(.caption)
                    .foregroundStyle(AppTheme.success)
                    .accessibilityLabel("已保存离线内容")
            }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private func selectionIndicator(for chapter: ChapterMeta) -> some View {
        Image(
            systemName: selectedChapterIDs.contains(chapter.id)
                ? "checkmark.circle.fill"
                : offlineStore.isDownloaded(chapter.id)
                    ? "arrow.down.circle.fill"
                    : "circle"
        )
        .font(.title3)
        .foregroundStyle(
            offlineStore.isDownloaded(chapter.id)
                ? AppTheme.success
                : selectedChapterIDs.contains(chapter.id)
                    ? AppTheme.primary
                    : AppTheme.textMuted
        )
        .frame(width: 44, height: 44)
        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
        .contentShape(Rectangle())
        .accessibilityHidden(true)
    }

    private func selectionGesture(for chapter: ChapterMeta) -> some Gesture {
        DragGesture(
            minimumDistance: 10,
            coordinateSpace: .global
        )
            .onChanged { drag in
                handleSelectionDrag(drag, startingAt: chapter)
            }
            .onEnded { _ in
                selectionDragMode = nil
                selectionDragLastIndex = nil
            }
    }

    private func handleSelectionDrag(
        _ drag: DragGesture.Value,
        startingAt chapter: ChapterMeta
    ) {
        guard isSelectingOffline else { return }

        if selectionDragMode == nil {
            guard !offlineStore.isDownloaded(chapter.id),
                  let startIndex = chapters.firstIndex(where: { $0.id == chapter.id })
            else { return }

            selectionDragMode = selectedChapterIDs.contains(chapter.id) ? .deselect : .select
            selectionDragLastIndex = startIndex
            if selectedChapterIDs.contains(chapter.id) {
                selectedChapterIDs.remove(chapter.id)
            } else {
                selectedChapterIDs.insert(chapter.id)
            }
            interactionFeedback += 1
        }

        guard let mode = selectionDragMode,
              let targetIndex = chapterIndex(at: drag.location)
        else { return }

        let previousIndex = selectionDragLastIndex ?? targetIndex
        let range = min(previousIndex, targetIndex)...max(previousIndex, targetIndex)
        for chapter in chapters[range] where !offlineStore.isDownloaded(chapter.id) {
            switch mode {
            case .select:
                selectedChapterIDs.insert(chapter.id)
            case .deselect:
                selectedChapterIDs.remove(chapter.id)
            }
        }
        selectionDragLastIndex = targetIndex
    }

    private func chapterIndex(at location: CGPoint) -> Int? {
        let visibleRows = selectionRowFrames.compactMap { id, frame -> (index: Int, frame: CGRect)? in
            guard let index = chapters.firstIndex(where: { $0.id == id }) else { return nil }
            return (index, frame)
        }
        .sorted { $0.frame.midY < $1.frame.midY }
        guard !visibleRows.isEmpty else { return nil }

        return visibleRows.min {
            abs($0.frame.midY - location.y) < abs($1.frame.midY - location.y)
        }?.index
    }

    private func enterOfflineSelection() {
        withSelectionModeAnimation {
            isSelectingOffline = true
            selectedChapterIDs.removeAll()
            selectionRowFrames.removeAll()
            selectionDragMode = nil
            selectionDragLastIndex = nil
        }
    }

    private func cancelOfflineSelection() {
        withSelectionModeAnimation {
            isSelectingOffline = false
            selectedChapterIDs.removeAll()
            selectionRowFrames.removeAll()
            selectionDragMode = nil
            selectionDragLastIndex = nil
        }
    }

    private func toggleOfflineSelection(_ chapter: ChapterMeta) {
        guard !offlineStore.isDownloaded(chapter.id) else { return }
        withAnimation(reduceMotion ? nil : AppMotion.state) {
            if selectedChapterIDs.contains(chapter.id) {
                selectedChapterIDs.remove(chapter.id)
            } else {
                selectedChapterIDs.insert(chapter.id)
            }
        }
        interactionFeedback += 1
    }

    private func toggleOfflineSelectAll() {
        let downloadableIDs = Set(downloadableChapters.map(\.id))
        withAnimation(reduceMotion ? nil : AppMotion.state) {
            if downloadableIDs.isSubset(of: selectedChapterIDs) {
                selectedChapterIDs.subtract(downloadableIDs)
            } else {
                selectedChapterIDs.formUnion(downloadableIDs)
            }
        }
        interactionFeedback += 1
    }

    private func withSelectionModeAnimation(_ update: () -> Void) {
        withAnimation(reduceMotion ? nil : AppMotion.structural, update)
    }

    private func startAllDownload() {
        let chaptersToDownload = downloadableChapters
        guard !chaptersToDownload.isEmpty, !offlineStore.isBatchDownloading else { return }
        let novelToDownload = currentNovel
        Task {
            await offlineStore.downloadAll(novel: novelToDownload, chapters: chaptersToDownload)
            if offlineStore.lastBatchWasCancelled {
                AppFeedback.warning("下载已停止")
            } else if offlineStore.lastError == nil {
                AppFeedback.success("章节已保存到本机")
            } else {
                AppFeedback.error()
            }
        }
    }

    private func startSelectedDownload() {
        let chaptersToDownload = selectedDownloadChapters
        guard !chaptersToDownload.isEmpty, !offlineStore.isBatchDownloading else { return }
        let novelToDownload = currentNovel
        withSelectionModeAnimation {
            isSelectingOffline = false
            selectedChapterIDs.removeAll()
        }
        Task {
            await offlineStore.downloadAll(novel: novelToDownload, chapters: chaptersToDownload)
            if offlineStore.lastBatchWasCancelled {
                AppFeedback.warning("下载已停止")
            } else if offlineStore.lastError == nil {
                AppFeedback.success("所选章节已保存到本机")
            } else {
                AppFeedback.error()
            }
        }
    }

    private func bookHeader(availableWidth: CGFloat) -> some View {
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 20))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 20))
        let coverSize = availableWidth < 320 ? CGSize(width: 92, height: 132) : AppLayout.coverDetail

        return layout {
            bookCover(size: coverSize)
            bookInformation
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func bookCover(size: CGSize) -> some View {
        CachedAsyncImage(
            isCover: true,
            url: APIClient.shared.coverURL(novelId: currentNovel.id, updatedAt: currentNovel.updatedAt),
            targetSize: size,
            previewTitle: currentNovel.title
        ) { image in
            image.resizable()
                .scaledToFill()
                .frame(width: size.width, height: size.height)
                .clipped()
        } placeholder: {
            ZStack {
                ReadingSpace.paper
                Image(systemName: "book.closed")
                    .font(.largeTitle)
                    .foregroundStyle(AppTheme.primary)
            }
            .accessibilityHidden(true)
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .shadow(color: AppTheme.cardShadow, radius: 10, y: 5)
    }

    private var bookInformation: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(currentNovel.title)
                .font(serifFont(.title2, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if !currentNovel.author.isEmpty {
                Text(currentNovel.author)
                    .font(.subheadline)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !bookMetadata.isEmpty {
                Text(bookMetadata)
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            AppAdaptiveRow(spacing: 8) {
                if currentNovel.updatedAt > 0 {
                    let date = Date(timeIntervalSince1970: Double(currentNovel.updatedAt) / 1000)
                    Text("更新于 \(date.formatted(.dateTime.year().month().day()))")
                        .fixedSize(horizontal: false, vertical: true)
                }
                if currentNovel.hasUpdate {
                    Text("有更新")
                        .fontWeight(.medium)
                        .foregroundStyle(AppTheme.primary)
                }
            }
            .font(.caption)
            .foregroundStyle(ReadingSpace.profileMuted)
        }
        .multilineTextAlignment(.leading)
    }

    private var bookMetadata: String {
        var parts = Array(currentNovel.categories.prefix(2))
        if let status = currentNovel.statusLabel {
            parts.append(status)
        }
        return parts.joined(separator: " · ")
    }

    private func bottomBar(sideInset: CGFloat) -> some View {
        GlassEffectContainer(spacing: 12) {
            if isSelectingOffline {
                offlineSelectionBar
                    .transition(selectionModeTransition)
            } else {
                readingBar
                    .transition(selectionModeTransition)
            }
        }
        .padding(.horizontal, sideInset)
        .padding(.vertical, isSelectingOffline ? 12 : 6)
        .frame(maxWidth: .infinity)
        .background {
            if isSelectingOffline {
                ReadingSpace.profilePaper
                    .ignoresSafeArea(.container, edges: .bottom)
            }
        }
    }

    private var selectionModeTransition: AnyTransition {
        if reduceMotion {
            return .identity
        }
        return .move(edge: .bottom).combined(with: .opacity)
    }

    private var readingBar: some View {
        // 收藏按钮沿用阅读操作的实际高度，进度文字换行时仍保持等高。
        readButton
            .buttonStyle(ScaleButtonStyle())
            .padding(.trailing, AppLayout.minimumTouchTarget + 8)
            .overlay(alignment: .trailing) {
                bookshelfButton
            }
    }

    private func continueReadingLabel(_ chapter: ChapterMeta) -> some View {
        let waitingForProgress = isLoadingProgress && !isShowingOffline
        return readingActionLabel(
            continueTitle,
            subtitle: waitingForProgress ? "正在读取阅读位置…" : readingSubtitle(for: chapter),
            enabled: !waitingForProgress
        )
    }

    private func readingSubtitle(for chapter: ChapterMeta) -> String {
        let chapterLabel = "第 \(chapter.order) 章"
        guard let progress, progress.chapterId == chapter.id, progress.scrollPercent.isFinite else {
            return chapterLabel
        }
        let value = min(max(progress.scrollPercent, 0), 1)
        return "\(chapterLabel) · 本章已读 \(Int((value * 100).rounded()))%"
    }

    @ViewBuilder
    private var readButton: some View {
        if let chapter = continueChapter {
            Group {
                if ReadingSpaceWindowLayout.usesIPadLayout {
                    Button { openReader(chapter) } label: {
                        continueReadingLabel(chapter)
                    }
                } else {
                    NavigationLink {
                        ReaderView(
                            novel: currentNovel,
                            chapterOrder: chapter.order,
                            preloadedChapters: chapters,
                            offlineOnly: isShowingOffline, initialChapterID: chapter.id
                        )
                    } label: {
                        continueReadingLabel(chapter)
                    }
                }
            }
            .accessibilityHint("从第 \(chapter.order) 章开始，\(chapter.title)")
            .accessibilityIdentifier("detail.read")
            .disabled(isLoadingProgress && !isShowingOffline)
        } else {
            Button {} label: {
                readingActionLabel(
                    "开始阅读",
                    subtitle: isLoading ? "正在加载章节" : "章节暂不可用",
                    enabled: false
                )
            }
            .disabled(true)
        }
    }

    private func readingActionLabel(_ title: String, subtitle: String, enabled: Bool) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .font(.caption)
                    .opacity(0.8)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if enabled && !dynamicTypeSize.isAccessibilitySize {
                Image(systemName: "arrow.right")
                    .font(.subheadline.weight(.medium))
                    .accessibilityHidden(true)
            }
        }
        .multilineTextAlignment(.leading)
        .foregroundStyle(enabled ? AppTheme.onPrimary : Color(uiColor: .secondaryLabel))
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .frame(minHeight: AppLayout.minimumTouchTarget)
        .background(enabled ? AppTheme.primary : Color(uiColor: .tertiarySystemFill), in: Capsule())
        .contentShape(Capsule())
        .accessibilityElement(children: .combine)
    }

    private var bookshelfButton: some View {
        Button {
            guard appState.user != nil, !appState.readingLocally else {
                AppFeedbackCenter.shared.show("连接网络后可管理收藏", kind: .info)
                return
            }
            if bookshelfStatus == nil {
                Task { await loadBookshelf(reportError: true) }
            } else if bookshelfStatus == true {
                showRemoveConfirm = true
            } else {
                setBookshelf(true)
            }
        } label: {
            Group {
                if bookshelfBusy || (bookshelfStatus == nil && isLoadingBookshelf) {
                    ProgressView()
                } else {
                    Image(systemName: bookshelfStatus == true ? "bookmark.fill" : bookshelfStatus == false ? "bookmark" : "arrow.clockwise")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(AppTheme.primary)
                        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace.downUp))
                }
            }
            .frame(width: AppLayout.minimumTouchTarget)
            .frame(minHeight: AppLayout.minimumTouchTarget, maxHeight: .infinity)
            .contentShape(Capsule())
        }
        .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass))
        .disabled(bookshelfBusy || (bookshelfStatus == nil && isLoadingBookshelf))
        .accessibilityLabel(bookshelfActionTitle)
        .help(bookshelfActionTitle)
    }

    private var bookshelfActionTitle: String {
        if bookshelfStatus == nil { return isLoadingBookshelf ? "正在读取收藏状态" : "重新读取收藏状态" }
        return bookshelfStatus == true ? "已在书架，点按移除" : "加入书架"
    }

    private var offlineSelectionBar: some View {
        HStack(spacing: 12) {
            Button {
                cancelOfflineSelection()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 18, weight: .medium))
                    .frame(width: 52, height: 52)
            }
            .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass))
            .accessibilityLabel("取消选择")
            .help("取消选择")

            Button {
                startSelectedDownload()
            } label: {
                primaryActionLabel(
                    "下载",
                    systemImage: "arrow.down",
                    subtitle: "已选 \(selectedDownloadChapters.count) 章"
                )
            }
            .buttonStyle(AppGlassButtonStyle(
                glass: AppTheme.glassProminent,
                fallback: Color(uiColor: .secondarySystemBackground)
            ))
            .disabled(selectedDownloadChapters.isEmpty || offlineStore.isBatchDownloading)

            Button {
                toggleOfflineSelectAll()
            } label: {
                Image(systemName: isAllDownloadableSelected ? "checkmark.circle.fill" : "checkmark.circle")
                    .font(.system(size: 22, weight: .medium))
                    .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                    .frame(width: 52, height: 52)
            }
            .buttonStyle(AppGlassButtonStyle(glass: AppTheme.glass))
            .disabled(downloadableChapters.isEmpty)
            .accessibilityLabel(isAllDownloadableSelected ? "取消全选" : "全选可下载章节")
            .help(isAllDownloadableSelected ? "取消全选" : "全选可下载章节")
        }
        .foregroundStyle(.tint)
    }

    private func primaryActionLabel(_ title: String, systemImage: String, subtitle: String) -> some View {
        VStack(spacing: 2) {
            Label(title, systemImage: systemImage)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.tint)
            Text(subtitle)
                .font(.caption2)
                .foregroundStyle(AppTheme.textSecondary)
                .monospacedDigit()
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 52)
        .accessibilityElement(children: .combine)
    }

    private func synopsisBlock(_ proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("简介")
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            SynopsisReveal(animatableData: expandDescription ? 1 : 0) { progress in
                VStack(alignment: .leading, spacing: 0) {
                    synopsisContent(progress: progress)
                        .accessibilityHidden(canExpandSynopsis && !expandDescription)
                        .overlay {
                            if canExpandSynopsis && !expandDescription {
                                Button {
                                    interactionFeedback += 1
                                    animateChapterEntrance = false
                                    expandDescription = true
                                } label: {
                                    Color.clear.contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("展开简介")
                                .accessibilityValue(Text(verbatim: currentNovel.description))
                                .accessibilityIdentifier("detail.synopsis.toggle")
                            }
                        }
                    if canExpandSynopsis && !isSelectingOffline {
                        collapseButton(proxy)
                            .padding(.top, 10)
                            .fixedSize(horizontal: false, vertical: true)
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { collapseHeight = $0 }
                            .frame(height: collapseHeight * progress, alignment: .top)
                            .clipped()
                            .opacity(progress)
                            .allowsHitTesting(expandDescription)
                            .accessibilityHidden(!expandDescription)
                    }
                }
            }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.30), value: expandDescription)
        }
    }

    private var canExpandSynopsis: Bool {
        synopsisCollapsedHeight > 0 && synopsisFullHeight > synopsisCollapsedHeight + 1
    }

    private func collapseButton(_ proxy: ScrollViewProxy) -> some View {
        Button {
            interactionFeedback += 1
            if atDetailTop || reduceMotion {
                if !atDetailTop { proxy.scrollTo(SynopsisAnchor.synopsis, anchor: .top) }
                expandDescription = false
            } else {
                // Return while the text still occupies its full height. Shrinking
                // first would force the scroll view to clamp its offset mid-flight.
                withAnimation(.easeOut(duration: 0.22), completionCriteria: .removed) {
                    proxy.scrollTo(SynopsisAnchor.synopsis, anchor: .top)
                } completion: {
                    expandDescription = false
                }
            }
        } label: {
            Text("收起")
                .font(.body.weight(.medium))
                .foregroundStyle(AppTheme.primary)
                .frame(minWidth: 64, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("收起简介")
        .accessibilityIdentifier("detail.synopsis.collapse")
    }

    private func synopsisContent(progress: CGFloat) -> some View {
        // Keep both text layouts stable and animate only the clipped viewport.
        synopsisText
            .lineLimit(4)
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { geometry in
                geometry.size.height
            } action: { height in
                synopsisCollapsedHeight = height
            }
            .hidden()
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: synopsisVisibleHeight(progress), alignment: .topLeading)
            .overlay(alignment: .topLeading) {
                ZStack(alignment: .topLeading) {
                    synopsisText
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self) { geometry in
                            geometry.size.height
                        } action: { height in
                            synopsisFullHeight = height
                        }

                    if canExpandSynopsis {
                        GeometryReader { geometry in
                            SynopsisPreview(text: currentNovel.description, width: geometry.size.width,
                                            height: synopsisCollapsedHeight, typeSize: dynamicTypeSize)
                                .equatable()
                                .frame(width: geometry.size.width, height: synopsisCollapsedHeight)
                                .background(ReadingSpace.profilePaper)
                        }
                        .frame(height: synopsisCollapsedHeight)
                        .opacity(progress == 0 ? 1 : 0)
                    }
                }
                .allowsHitTesting(false)
            }
            .clipped()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(currentNovel.description)
            .accessibilityIdentifier("detail.synopsis")
    }

    private func synopsisVisibleHeight(_ progress: CGFloat) -> CGFloat? {
        let height = synopsisCollapsedHeight + progress * (synopsisFullHeight - synopsisCollapsedHeight)
        return height > 0 ? height : nil
    }

    private var synopsisText: some View {
        Text(currentNovel.description)
            .font(.body)
            .foregroundStyle(ReadingSpace.ink)
            .lineSpacing(6)
    }

    private var directoryTitle: String { isSelectingOffline ? "选择章节" : "目录" }
    private var directoryCount: String { isLoading && chapters.isEmpty ? "加载中" : "\(chapters.count) 章" }
    private var orderIcon: String { chaptersDescending ? "arrow.up" : "arrow.down" }
    private var orderLabel: String { chaptersDescending ? "目录倒序，点按改为正序" : "目录正序，点按改为倒序" }

    private func toggleChapterOrder() {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            chaptersDescending.toggle()
        }
    }

    private var chapterSectionHeader: some View {
        let headerLayout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 12))

        return headerLayout {
            HStack(spacing: 8) {
                Text(directoryTitle)
                    .font(serifFont(.title3, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .accessibilityAddTraits(.isHeader)
                Text(directoryCount)
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
            HStack(spacing: 4) {
                if !isSelectingOffline {
                    Button(action: toggleChapterOrder) {
                        Label(chaptersDescending ? "倒序" : "正序", systemImage: orderIcon)
                            .labelStyle(.iconOnly)
                            .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(Text(orderLabel))

                    if !chapters.isEmpty {
                        Button {
                            showChapterSearch = true
                        } label: {
                            Label("搜索目录", systemImage: "magnifyingglass")
                                .labelStyle(.iconOnly)
                                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityHint("按章名或章号查找")
                        .accessibilityIdentifier("detail.chapterSearch")
                    }
                }
            }
            .font(.subheadline.weight(.medium))
            .tint(AppTheme.primaryDeep)
            .frame(maxWidth: .infinity, alignment: dynamicTypeSize >= .xxxLarge ? .leading : .trailing)
        }
    }

    private func setBookshelf(_ isFavorited: Bool) {
        guard !bookshelfBusy, let bookshelfStatus, bookshelfStatus != isFavorited,
              let token = APIClient.shared.token else { return }
        let scope = RecentReadingPresentation.scope
        bookshelfReadID = UUID()
        isLoadingBookshelf = false
        bookshelfBusy = true
        Task {
            defer { bookshelfBusy = false }
            do {
                if isFavorited {
                    let body = try APIClient.shared.jsonBody(["novelId": novel.id])
                    let _: OkEnvelope = try await APIClient.shared.request(
                        "POST", "/api/bookshelf", body: body, auth: true, expectedToken: token
                    )
                } else {
                    let query = ReaderQuery.encode(["novelId": novel.id])
                    let _: OkEnvelope = try await APIClient.shared.request(
                        "DELETE", "/api/bookshelf?" + query, auth: true, expectedToken: token
                    )
                }
                guard scope == RecentReadingPresentation.scope else { return }
                self.bookshelfStatus = isFavorited
                await ReaderSnapshot()?.save(isFavorited, key: "favorite-" + novel.id)
                UIImpactFeedbackGenerator(style: isFavorited ? .medium : .light).impactOccurred()
                interactionFeedback += 1
                AppFeedback.success(isFavorited ? "已加入书架" : "已移出书架")
            } catch {
                guard scope == RecentReadingPresentation.scope else { return }
                AppFeedback.error()
                bookshelfError = isFavorited ? "加入书架失败，请检查网络后重试。" : "移出书架失败，请检查网络后重试。"
            }
        }
    }

    private func load(refresh: Bool = false) async {
        let ticket = UUID()
        loadID = ticket
        let cache = ReaderSnapshot()
        let scope = RecentReadingPresentation.scope
        isLoading = true
        progress = localReadingProgress
        isLoadingProgress = appState.user != nil && !appState.readingLocally && progress == nil && chapters.isEmpty
        defer { if loadID == ticket { isLoading = false } }
        if !refresh {
            let detail = await cache?.read(Novel.self, key: "detail-" + novel.id)
            let saved: ChaptersResponse? = await APIClient.shared.cachedReaderChapter("/api/chapters?novelId=\(novel.id)")
            guard !Task.isCancelled, loadID == ticket, scope == RecentReadingPresentation.scope else { return }
            if let detail, detail.id == novel.id, !novel.isRestricted || detail.isRestricted {
                displayNovel = detail
            } else if !novel.isRestricted, let download = offlineStore.books.first(where: { $0.id == novel.id }),
                      !download.novel.isRestricted {
                displayNovel = download.novel
            }
            if let saved, !saved.chapters.isEmpty, saved.chapters.allSatisfy({ $0.novelId == novel.id }) {
                chapters = saved.chapters
                isShowingOffline = false
                errorMessage = nil
            } else if !currentNovel.isRestricted, ContentAccessStore.shared.mode == "safe" {
                let downloaded = offlineStore.chapters(for: novel.id)
                if !downloaded.isEmpty {
                    chapters = downloaded
                    isShowingOffline = true
                    errorMessage = nil
                }
            }
        }
        if appState.readingLocally && !refresh {
            isLoadingProgress = false
            if chapters.isEmpty { errorMessage = "本机没有保存目录，连接网络后可查看。" }
            return
        }
        async let detailRequest: Void = loadDetail(cache: cache, ticket: ticket)
        async let chaptersRequest: Void = loadChapters(refresh: refresh, ticket: ticket)
        if appState.user != nil {
            async let progressRequest: Void = loadProgress(ticket: ticket)
            async let bookshelfRequest: Void = loadBookshelf()
            _ = await (progressRequest, bookshelfRequest)
        }
        _ = await (detailRequest, chaptersRequest)
    }

    private func loadDetail(cache: ReaderSnapshot?, ticket: UUID) async {
        do {
            let detail: NovelDetailResponse = try await APIClient.shared.getReader(
                "/api/novels/\(novel.id)", timeout: ReaderSnapshot.refreshTimeout
            )
            guard !Task.isCancelled, loadID == ticket, detail.novel.id == novel.id else { return }
            displayNovel = detail.novel
            await cache?.save(detail.novel, key: "detail-" + novel.id)
        } catch {
            guard !Task.isCancelled, loadID == ticket, ReaderSnapshot.deniesBook(error) else { return }
            await denyBook(error, cache: cache)
        }
    }

    private func denyBook(_ error: Error, cache: ReaderSnapshot?) async {
        loadID = UUID()
        displayNovel = nil
        chapters = []
        isLoading = false
        isLoadingProgress = false
        errorMessage = AppCopy.friendlyError(error)
        await cache?.remove(key: "detail-" + novel.id)
    }

    private func loadChapters(refresh: Bool, ticket: UUID) async {
        let cache = ReaderSnapshot()
        do {
            let r: ChaptersResponse = try await APIClient.shared.getReader(
                "/api/chapters?novelId=\(novel.id)", refresh: refresh, timeout: ReaderSnapshot.refreshTimeout
            )
            guard !Task.isCancelled, loadID == ticket, !isSelectingOffline else { return }
            chapters = r.chapters
            selectedChapterIDs.removeAll()
            isShowingOffline = false
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, loadID == ticket else { return }
            if ReaderSnapshot.deniesBook(error) {
                await denyBook(error, cache: cache)
            } else if chapters.isEmpty {
                errorMessage = AppCopy.friendlyError(error)
            }
        }
    }

    private func loadProgress(ticket: UUID) async {
        let sessionID = ReaderProgressStore.shared.sessionID
        defer { if loadID == ticket { isLoadingProgress = false } }
        progress = localReadingProgress
        let remote: ProgressResponse? = try? await APIClient.shared.request(
            "GET", "/api/progress?novelId=\(novel.id)", auth: true, timeout: 3
        )
        guard !Task.isCancelled, loadID == ticket, ReaderProgressStore.shared.sessionID == sessionID else { return }
        if let remote {
            ReaderProgressStore.shared.rememberRemote(remote, novelID: novel.id, chapters: chapters, pageMode: "scroll")
        }
        progress = localReadingProgress
    }

    private var localReadingProgress: ReadingProgress? {
        guard let latest = ReaderProgressStore.shared.latestBody(for: novel.id) else { return nil }
        return ReadingProgress(novelId: novel.id, chapterId: latest.chapterId,
                               scrollPercent: latest.scrollPercent, updatedAt: latest.clientUpdatedAt)
    }

    private func loadBookshelf(reportError: Bool = false) async {
        guard !bookshelfBusy else { return }
        let scope = RecentReadingPresentation.scope
        let ticket = UUID()
        bookshelfReadID = ticket
        isLoadingBookshelf = true
        defer { if bookshelfReadID == ticket { isLoadingBookshelf = false } }
        let cache = ReaderSnapshot()
        let key = "favorite-" + novel.id
        if bookshelfStatus == nil, let saved = await cache?.read(Bool.self, key: key) {
            guard !Task.isCancelled, bookshelfReadID == ticket, RecentReadingPresentation.scope == scope else { return }
            bookshelfStatus = saved
        }
        do {
            let result: BookshelfResponse = try await APIClient.shared.getReader(
                "/api/bookshelf?" + ReaderQuery.encode(["novelId": novel.id, "limit": "1"]), auth: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard !Task.isCancelled, bookshelfReadID == ticket, RecentReadingPresentation.scope == scope else { return }
            let status = result.favorites.contains { $0.novelId == novel.id }
            bookshelfStatus = status
            await cache?.save(status, key: key)
        } catch {
            guard reportError, !Task.isCancelled, bookshelfReadID == ticket, RecentReadingPresentation.scope == scope else { return }
            bookshelfError = "读取收藏状态失败，请检查网络后重试。"
        }
    }
}

/// 一次点击保存一份不可变阅读参数，列表与详情刷新不改变已打开的阅读目标。
private struct DetailReaderRequest: Hashable {
    let id = UUID()
    let launch: ReaderLaunch
    let offlineOnly: Bool
    let searchQuery: String
    let initialChapterID: String
    let searchSnapshot: BookSearchSnapshot?

    init(launch: ReaderLaunch, offlineOnly: Bool, searchQuery: String = "", initialChapterID: String = "", searchSnapshot: BookSearchSnapshot? = nil) {
        self.launch = launch
        self.offlineOnly = offlineOnly
        self.searchQuery = searchQuery
        self.initialChapterID = initialChapterID
        self.searchSnapshot = searchSnapshot
    }

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// 目的地仅接收打开时的参数，不捕获详情页面的状态或 dismiss 环境。
private struct DetailReaderDestination: View {
    let request: DetailReaderRequest

    var body: some View {
        ReaderView(
            novel: request.launch.novel,
            chapterOrder: request.launch.chapterOrder,
            preloadedChapters: request.launch.preloadedChapters,
            offlineOnly: request.offlineOnly,
            searchQuery: request.searchQuery,
            initialChapterID: request.initialChapterID,
            searchSnapshot: request.searchSnapshot
        )
    }
}

private struct NovelDetailCloseButton: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Button { dismiss() } label: {
            AppNavigationIcon("关闭", systemName: "xmark")
        }
        .help("关闭详情")
    }
}

private struct NovelDetailResponse: Decodable {
    let novel: Novel
}

private enum OfflineSelectionDragMode {
    case select
    case deselect
}

private struct OfflineChapterFramePreferenceKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]

    static func reduce(
        value: inout [String: CGRect],
        nextValue: () -> [String: CGRect]
    ) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}


/// Interpolate one scalar locally, including when a tap reverses an unfinished
/// reveal. Each frame supplies concrete heights to the parent scroll layout.
private struct SynopsisReveal<Content: View>: View, Animatable {
    var animatableData: CGFloat
    @ViewBuilder let content: (CGFloat) -> Content

    var body: some View {
        content(min(1, max(0, animatableData)))
            .transaction { $0.animation = nil }
    }
}

/// Fit the disclosure in the last visible line, including newlines and composed characters.
private struct SynopsisPreview: UIViewRepresentable, Equatable {
    let text: String
    let width: CGFloat
    let height: CGFloat
    let typeSize: DynamicTypeSize

    func makeUIView(context: Context) -> UILabel {
        let label = UILabel()
        label.numberOfLines = 0
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        return label
    }

    func updateUIView(_ label: UILabel, context: Context) {
        guard width > 0, height > 0 else { return }
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: label.traitCollection)
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 6
        style.lineBreakMode = .byWordWrapping
        let regular: [NSAttributedString.Key: Any] = [
            .font: font, .foregroundColor: UIColor(ReadingSpace.ink), .paragraphStyle: style
        ]
        let more = NSAttributedString(string: "显\u{2060}示\u{2060}更\u{2060}多", attributes: [
            .font: UIFont.systemFont(ofSize: font.pointSize, weight: .medium),
            .foregroundColor: UIColor(AppTheme.primary), .paragraphStyle: style
        ])
        // Bound the search to a preview even for unusually long imported descriptions.
        let characters = Array(text.prefix(1024))
        let constraint = CGSize(width: width, height: .greatestFiniteMagnitude)
        var low = 0, high = characters.count
        var best: NSAttributedString = more
        while low <= high {
            let mid = (low + high) / 2
            let prefix = String(characters.prefix(mid)).trimmingCharacters(in: .whitespacesAndNewlines)
            let candidate = NSMutableAttributedString(string: prefix + "… ", attributes: regular)
            candidate.append(more)
            label.attributedText = candidate
            if label.sizeThatFits(constraint).height <= ceil(height) {
                best = candidate
                low = mid + 1
            } else {
                high = mid - 1
            }
        }
        label.attributedText = best
    }
}
