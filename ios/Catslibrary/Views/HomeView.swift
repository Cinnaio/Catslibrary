import SwiftUI
import CatslibraryCore

/// 发现页以封面浏览和分类检索组织书库，iPad 使用稳定导航栈进入完整详情和阅读页面。
struct HomeView: View {
    private static let recentCoverSize = CGSize(width: 72, height: 104)

    @Environment(AppState.self) private var appState
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale
    @State private var novels: [Novel] = []
    @State private var categories: [String] = []
    @State private var selectedCategory: String?
    @State private var selectedStatus = ""
    @State private var selectedSort = "updated_at"
    @State private var navigationPath: [HomeRoute] = []
    @State private var search = ""
    @State private var isSearchOpen = false
    @State private var searchFieldFocused = false
    @State private var searchScope: SearchScope = .catalog
    @State private var sourcesRequest = UUID()
    @State private var searchSources: [SourceSearchOptions.Source] = []
    @State private var sourceSearchSubmission: UUID?
    @State private var sourceSearchBook: SourceSearchBookPresentation?
    @State private var page = 1
    @State private var totalPages = 1
    @State private var totalNovelCount = 0
    @State private var catalogScope: ContentScope?
    @State private var recentReading: RecentReadingPresentation?
    @State private var recentReadingScope: ContentScope?
    @State private var recentReadingRequest: UUID?
    @State private var isLoading = false
    @State private var isLoadingMore = false
    @State private var errorMessage: String?
    @State private var loadMoreError: String?
    @State private var reloadTask: Task<Void, Never>?
    @State private var requests = ListRequestGuard<[String]>()
    @State private var displayedQuery: [String]?
    @State private var interactionFeedback = 0
    @State private var rankingPreview: SourceRankingResponse?
    @State private var rankingPreviewScope: ContentScope?
    @State private var rankingPreviewRequest: UUID?
    @State private var rankingsPresentation: SourceRankingsPresentation?
    @Namespace private var categoryNamespace

    private struct ContentScope: Equatable {
        let account: UUID
        let revision: UUID
        let mode: String

        func canDisplay(_ loaded: Self?) -> Bool {
            guard let loaded, loaded.account == account else { return false }
            return loaded == self || (loaded.mode == "safe" && mode == "adult")
        }
    }

    private enum HomeRoute: Hashable {
        case novel(Novel)
        case reader(ReaderLaunch)
    }

    private enum SearchScope: String, CaseIterable, Hashable {
        case catalog, sources

        var title: String { self == .catalog ? "书库" : "书源" }
        var symbol: String { self == .catalog ? "books.vertical" : "globe" }
    }

    private var searchTerm: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var showsSearchScopes: Bool { isSearchOpen && !searchSources.isEmpty }
    private var isSearchingSources: Bool { showsSearchScopes && searchScope == .sources }
    private var showsTabBar: Bool {
        navigationPath.isEmpty && rankingsPresentation == nil && sourceSearchBook == nil
    }

    private var contentScope: ContentScope {
        let access = ContentAccessStore.shared
        return ContentScope(account: access.accountRevision, revision: access.revision, mode: access.mode)
    }

    private var recentRefreshScope: [String] {
        RecentReadingPresentation.scope + [ReaderProgressStore.shared.recentRevision.uuidString,
                                           String(showsTabBar), appState.refreshRevision.uuidString]
    }

    private var rankingPreferenceKey: String? {
        guard let userID = appState.readerID else { return nil }
        return "sourceRanking.selection.\(ServerConfig.serverURL)|\(userID)"
    }

    private var catalogQuery: [String] {
        [searchTerm, selectedCategory ?? "", selectedStatus, selectedSort]
    }

    private var usesCoverGrid: Bool {
        horizontalSizeClass != .regular && dynamicTypeSize < .xxxLarge
    }

    private var isFilteringCatalog: Bool {
        !catalogQuery[0].isEmpty || selectedCategory != nil || !selectedStatus.isEmpty
    }

    private var filterSummary: String {
        var parts = [String]()
        if let selectedCategory { parts.append(selectedCategory) }
        if !selectedStatus.isEmpty { parts.append(selectedStatus == "completed" ? "已完结" : "连载中") }
        if selectedSort != "updated_at" { parts.append(selectedSort == "title" ? "书名 A–Z" : "章节最多") }
        return parts.joined(separator: " · ")
    }

    private var visibleNovels: [Novel] {
        let scope = contentScope
        guard catalogScope?.account == scope.account else { return [] }
        return scope.mode == "adult" && scope.canDisplay(catalogScope) ? novels : novels.filter { !$0.isRestricted }
    }

    private var catalogTitle: String {
        if !catalogQuery[0].isEmpty { return "搜索结果" }
        switch selectedSort {
        case "title": return "按书名浏览"
        case "chapter_count": return "章节最多"
        default: return "最近更新"
        }
    }

    // 所有设备共用稳定路径，旋转和窗口变化只影响内容布局。
    var body: some View {
        NavigationStack(path: $navigationPath) {
            homeList
                .navigationDestination(for: HomeRoute.self) { route in
                    switch route {
                    case .novel(let novel):
                        NovelDetailView(novel: novel)
                    case .reader(let launch):
                        ReaderView(
                            novel: launch.novel,
                            chapterOrder: launch.chapterOrder,
                            preloadedChapters: launch.preloadedChapters,
                            entryProgress: launch.entryProgress
                        )
                    }
                }
        }
        .toolbarVisibility(showsTabBar ? .visible : .hidden, for: .tabBar)
    }

    private var homeScrollContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !isSearchOpen {
                    Text("发现")
                        .font(serifFont(.largeTitle, .medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.bottom, 20)
                }

                if isSearchingSources {
                    SourceSearchResults(sources: searchSources, query: searchTerm, submission: sourceSearchSubmission, onSubmit: {
                        searchFieldFocused = false
                    }) { entry in
                        sourceSearchBook = SourceSearchBookPresentation(entry: entry, revision: ContentAccessStore.shared.revision)
                    }
                    .readingSpaceEntrance()
                } else if isSearchOpen && searchTerm.isEmpty {
                    ContentUnavailableView(
                        "搜索书库",
                        systemImage: "books.vertical",
                        description: Text("输入书名或作者，查找已收录的作品。")
                    )
                    .frame(maxWidth: .infinity)
                    .readingSpaceEntrance()
                } else {
                    catalogSections
                }
            }
            .padding(.horizontal, 22)
            .padding(.top, 16)
            .padding(.bottom, 24)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .scrollBounceBehavior(.always, axes: .vertical)
        // Liquid Glass TabBar floats over the scroll content on iOS 26;
        // reserve a small tail so the final row can rest clear of the bar.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Color.clear
                .frame(height: 24)
        }
    }

    private var searchHeader: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                ReadingSpaceSearchField(
                    text: Binding(get: { search }, set: { value in
                        if isSearchOpen || searchFieldFocused { search = value }
                    }),
                    isFocused: $searchFieldFocused,
                    prompt: "搜索书名或作者",
                    accessibilityID: "discovery.search",
                    onSubmit: submitSearch
                )
                if isSearchOpen {
                    Button(action: closeSearch) {
                        Image(systemName: "xmark")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ReadingSpace.ink)
                            .frame(width: AppLayout.minimumTouchTarget, height: AppLayout.minimumTouchTarget)
                            .background(ReadingSpace.profileFill, in: Circle())
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(ScaleButtonStyle(pressedScale: 0.98))
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("关闭搜索")
                    .accessibilityIdentifier("discovery.search.close")
                }
            }
            if showsSearchScopes {
                HStack(spacing: 16) {
                    ForEach(SearchScope.allCases, id: \.self) { scope in
                        searchScopeButton(scope)
                    }
                }
                .background(alignment: .bottom) {
                    Rectangle().fill(ReadingSpace.profileLine).frame(height: 1)
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("搜索范围")
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 8)
        .padding(.bottom, isSearchOpen ? 4 : 8)
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
    }

    private func searchScopeButton(_ scope: SearchScope) -> some View {
        let selected = searchScope == scope
        return Button {
            guard !selected else { return }
            searchScope = scope
            interactionFeedback &+= 1
        } label: {
            HStack(spacing: 6) {
                if !dynamicTypeSize.isAccessibilitySize {
                    Image(systemName: scope.symbol)
                        .accessibilityHidden(true)
                }
                Text(scope.title)
            }
            .font(.subheadline.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? AppTheme.primary : ReadingSpace.profileMuted)
            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
                if selected {
                    Capsule().fill(AppTheme.primary).frame(width: 24, height: 2)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityIdentifier("discovery.scope.\(scope.rawValue)")
    }

    private func openSearch() {
        isSearchOpen = true
        searchFieldFocused = true
    }

    private func closeSearch() {
        isSearchOpen = false
        searchFieldFocused = false
        search = ""
        searchScope = .catalog
        sourceSearchSubmission = nil
    }

    private func submitSearch() {
        if isSearchingSources { sourceSearchSubmission = UUID() }
    }

    private var homeList: some View {
        VStack(spacing: 0) {
            if isSearchOpen || ReadingSpaceWindowLayout.usesIPadLayout {
                searchHeader
            }
            homeScrollContent
        }
        .background(ReadingSpace.profilePaper)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(isSearchOpen && navigationPath.isEmpty ? .hidden : .visible, for: .navigationBar)
        .onChange(of: searchFieldFocused) { _, focused in
            if focused { isSearchOpen = true }
        }
        .toolbar {
            if !isSearchOpen {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    categoryMenu
                    if !ReadingSpaceWindowLayout.usesIPadLayout {
                        Button(action: openSearch) {
                            AppNavigationIcon("搜索", systemName: "magnifyingglass")
                        }
                        .accessibilityIdentifier("discovery.search.open")
                    }
                }
            }
        }
        .refreshable {
            if appState.sessionRestoreFailed { await appState.bootstrap() }
            if isSearchingSources {
                sourceSearchSubmission = UUID()
            } else {
                async let rankings: Void = loadRankingPreview()
                async let sources: Void = loadSearchSources()
                async let recent: Void = loadReadingContext()
                await reload()
                await rankings
                await sources
                await recent
            }
        }
        .task(id: recentRefreshScope) {
            if showsTabBar { await loadReadingContext() }
        }
        .onChange(of: ContentAccessStore.shared.revision) { _, _ in
            rankingsPresentation = nil
            sourceSearchBook = nil
            searchSources = []
        }
        .sheet(item: $sourceSearchBook) { presentation in
            if presentation.revision == ContentAccessStore.shared.revision {
                NavigationStack {
                    SourceRankingDetail(entry: presentation.entry) {
                        sourceSearchBook = nil
                        sourceSearchSubmission = UUID()
                    }
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { sourceSearchBook = nil }
                        }
                    }
                }
            }
        }
        .sheet(item: $rankingsPresentation, onDismiss: {
            Task { await loadRankingPreview() }
        }) { presentation in
            if presentation.revision == ContentAccessStore.shared.revision {
                let preferenceKey = rankingPreferenceKey
                SourceRankingsView(presentation: presentation) { rankingID in
                    guard presentation.revision == ContentAccessStore.shared.revision,
                          let preferenceKey, preferenceKey == rankingPreferenceKey else { return }
                    UserDefaults.standard.set(rankingID, forKey: preferenceKey)
                } updatePreview: { preview in
                    guard presentation.revision == ContentAccessStore.shared.revision else { return }
                    rankingPreviewRequest = nil
                    setRankingPreview(preview, scope: contentScope)
                }
            }
        }
        .task(id: [contentScope.revision, appState.refreshRevision]) {
            if ContentAccessStore.shared.mode == "safe" {
                novels.removeAll { $0.isRestricted }
            }
            async let rankings: Void = loadRankingPreview()
            async let sources: Void = loadSearchSources()
            // 恢复网络时不以第一页覆盖已翻页的列表。主动下拉仍重新查询。
            if page <= 1 || catalogScope != contentScope || displayedQuery != catalogQuery {
                await reload()
            } else if loadMoreError != nil {
                loadMoreIfNeeded()
            }
            await rankings
            await sources
        }
        .onChange(of: searchTerm) { _, _ in
            if !isSearchingSources { scheduleReload() }
        }
        .onChange(of: isSearchingSources) { _, searchesSources in
            if searchesSources { reloadTask?.cancel() }
            else if catalogQuery != displayedQuery { scheduleReload() }
        }
        .onChange(of: selectedCategory) { _, _ in
            scheduleReload()
        }
        .onChange(of: selectedStatus) { _, _ in scheduleReload() }
        .onChange(of: selectedSort) { _, _ in scheduleReload() }
        .sensoryFeedback(.selection, trigger: interactionFeedback)
    }

    @ViewBuilder
    private var catalogSections: some View {
        discoveryHighlights

        if contentScope.canDisplay(catalogScope), !categories.isEmpty {
            categoryChipsBar
                .padding(.bottom, 18)
        }

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                sectionHeader(catalogTitle, trailing: contentScope.canDisplay(catalogScope) && displayedQuery == catalogQuery
                    ? "\(totalNovelCount) 本" : nil)
                if isSearchOpen {
                    categoryMenu
                }
            }
            if !filterSummary.isEmpty {
                AppAdaptiveRow(spacing: 8) {
                    Text(filterSummary)
                        .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        selectedCategory = nil
                        selectedStatus = ""
                        selectedSort = "updated_at"
                    } label: {
                        Label("重置", systemImage: "xmark.circle")
                            .font(.subheadline).foregroundStyle(AppTheme.primary)
                            .frame(minHeight: AppLayout.minimumTouchTarget)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("重置筛选和排序")
                    .accessibilityIdentifier("discovery.filters.reset")
                }
                .readingSpaceEntrance()
            }
        }
        .padding(.bottom, 16)
        catalogContent
    }

    private var discoveryHighlights: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !isFilteringCatalog, contentScope.canDisplay(recentReadingScope), let recentReading {
                continueReadingHero(recentReading)
                    .padding(.bottom, 24)
                    .transition(.opacity)
            }

            if !isFilteringCatalog, contentScope.canDisplay(rankingPreviewScope),
               let rankingPreview, let rankingID = rankingPreview.selectedId {
                SourceRankingPreview(response: rankingPreview) { entry in
                    rankingsPresentation = SourceRankingsPresentation(rankingID: rankingID, entry: entry,
                        revision: ContentAccessStore.shared.revision)
                }
                .padding(.bottom, 24)
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var catalogContent: some View {
        if visibleNovels.isEmpty && (isLoading || (catalogScope == nil && errorMessage == nil)) {
            AppLoadingState("正在读取书库…", skeleton: .covers)
                .frame(minHeight: 220)
        } else if visibleNovels.isEmpty, appState.readingLocally, errorMessage != nil {
            ContentUnavailableView("本机暂无匹配的作品", systemImage: "books.vertical",
                                   description: Text("连接网络后下拉刷新"))
                .frame(maxWidth: .infinity, minHeight: 220)
        } else if let errorMessage, visibleNovels.isEmpty {
            ContentUnavailableView {
                Label("加载失败", systemImage: "wifi.slash")
            } description: {
                Text(errorMessage)
            } actions: {
                Button {
                    Task { await reload() }
                } label: {
                    Text("重试").foregroundStyle(AppTheme.onPrimary)
                }
                .buttonStyle(.borderedProminent)
                .tint(AppTheme.primary)
            }
            .frame(maxWidth: .infinity, minHeight: 220)
        } else if visibleNovels.isEmpty {
            emptyState
                .frame(maxWidth: .infinity, minHeight: 220)
        } else {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let errorMessage {
                    LoadErrorNotice(message: errorMessage, isLoading: isLoading) {
                        Task { await reload(retrying: true) }
                    }
                }
                if isLoading && displayedQuery != catalogQuery && errorMessage == nil {
                    AppLoadingState("正在载入结果…", placement: .inline)
                        .padding(.bottom, 8)
                }
                Group {
                    if usesCoverGrid {
                        LazyVGrid(columns: [
                            GridItem(.flexible(minimum: 0), spacing: 20, alignment: .top),
                            GridItem(.flexible(minimum: 0), alignment: .top)
                        ], spacing: 26) {
                            catalogItems
                        }
                    } else {
                        LazyVStack(spacing: 0) {
                            catalogItems
                        }
                    }
                }
                .id((displayedQuery ?? []) + [catalogScope?.revision.uuidString ?? ""])
                .transition(reduceMotion ? .identity : .opacity)
                .disabled(displayedQuery != catalogQuery)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: displayedQuery != catalogQuery)

                if isLoadingMore {
                    AppLoadingState("正在加载更多作品…", placement: .inline)
                } else if let loadMoreError, displayedQuery == catalogQuery {
                    Button(action: loadMoreIfNeeded) {
                        Text(loadMoreError)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(AppTheme.danger)
                            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(ScaleButtonStyle(pressedScale: 0.98))
                    .accessibilityLabel("重试加载更多作品")
                }
            }
        }
    }

    private var catalogItems: some View {
        ForEach(Array(visibleNovels.enumerated()), id: \.element.id) { index, novel in
            novelRow(novel)
                .readingSpaceEntrance(index)
                .onAppear {
                    if novel.id == visibleNovels.last?.id { loadMoreIfNeeded() }
                }
        }
    }

    /// iPad 和紧凑布局直接入栈；其余分栏布局才更新详情选择。
    @ViewBuilder
    private func novelRow(_ novel: Novel) -> some View {
        Button {
            searchFieldFocused = false
            navigationPath.append(.novel(novel))
        } label: {
            NovelCardView(
                novel: novel,
                isCoverLayout: usesCoverGrid
            )
        }
        .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
        .contentShape(Rectangle())
        .accessibilityIdentifier("catalog.\(novel.id)")
    }

    @ViewBuilder
    private var emptyState: some View {
        let trimmed = search.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty {
            ContentUnavailableView.search(text: trimmed)
        } else if selectedCategory != nil || !selectedStatus.isEmpty {
            ContentUnavailableView(
                "没有匹配的作品",
                systemImage: "tray",
                description: Text("换个分类或状态试试")
            )
        } else {
            ContentUnavailableView(
                "暂时没有作品",
                systemImage: "books.vertical"
            )
        }
    }

    private func sectionHeader(_ title: String, trailing: String? = nil) -> some View {
        AppAdaptiveRow(spacing: 8) {
            Text(title)
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let trailing {
                Text(trailing)
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
        }
    }

    private func continueReadingHero(_ reading: RecentReadingPresentation) -> some View {
        let item = reading.item
        let progress = item.scrollPercent.isFinite ? min(max(item.scrollPercent, 0), 1) : 0
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 16))
        return Button {
            openRecent(item)
        } label: {
            layout {
                NovelCoverView(
                    novelID: item.novelId,
                    updatedAt: reading.cover?.version,
                    size: Self.recentCoverSize,
                    preparedImage: reading.cover?.image
                )
                .shadow(color: AppTheme.cardShadow, radius: 8, y: 4)

                VStack(alignment: .leading, spacing: 7) {
                    Text("继续阅读")
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.summarySecondary)
                    Text(item.novelTitle)
                        .font(serifFont(.headline, .medium))
                        .foregroundStyle(ReadingSpace.onSummary)
                        .appTextLineLimit(2)

                    if let chapterTitle = continueReadingChapterTitle(item) {
                        Text(chapterTitle)
                            .font(.footnote)
                            .foregroundStyle(ReadingSpace.summarySecondary)
                            .appTextLineLimit(1)
                    }

                    continueReadingProgress(item, progress: progress)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ReadingSpace.summary, in: RoundedRectangle(cornerRadius: ReadingSpace.panelRadius))
            .contentShape(Rectangle())
        }
        .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
        .accessibilityLabel("继续阅读《\(item.novelTitle)》")
        .accessibilityValue("第 \(item.chapterOrder) 章，本章已读 \(Int((progress * 100).rounded()))%")
        .accessibilityHint("打开并从上次位置继续")
        .accessibilityIdentifier("discovery.continue-reading")
    }

    private func continueReadingProgress(_ item: RecentItem, progress: Double) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            GeometryReader { geometry in
                Capsule()
                    .fill(ReadingSpace.summarySecondary.opacity(0.24))
                    .overlay(alignment: .leading) {
                        Capsule()
                            .fill(ReadingSpace.profileToday)
                            .frame(width: geometry.size.width * CGFloat(progress))
                    }
            }
            .frame(height: 4)
            .accessibilityHidden(true)

            Text("第 \(item.chapterOrder) 章 · 本章已读 \(Int((progress * 100).rounded()))%")
                .font(.caption.monospacedDigit())
                .foregroundStyle(ReadingSpace.summarySecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .readingProgressMotion(for: item)
    }

    private func continueReadingChapterTitle(_ item: RecentItem) -> String? {
        let title = item.chapterTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return nil }

        let normalizedTitle = title.components(separatedBy: .whitespacesAndNewlines).joined()
        let normalizedOrder = "第\(item.chapterOrder)章"
        return normalizedTitle == normalizedOrder ? nil : title
    }

    private var categoryChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                categoryChip(title: "全部", category: nil)
                ForEach(categories, id: \.self) { cat in
                    categoryChip(title: cat, category: cat)
                }
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 4)
        }
        .padding(.horizontal, -22)
    }

    private func categoryChip(title: String, category: String?) -> some View {
        let isSelected = (selectedCategory == category)
        return Button {
            withAnimation(reduceMotion ? nil : AppMotion.structural) {
                setCategory(category)
            }
            UISelectionFeedbackGenerator().selectionChanged()
        } label: {
            Text(title)
                .font(.subheadline.weight(isSelected ? .semibold : .regular))
                .foregroundStyle(isSelected ? ReadingSpace.ink : ReadingSpace.profileMuted)
                .padding(.horizontal, 14)
                .frame(minHeight: AppLayout.minimumTouchTarget)
                .background {
                    if isSelected {
                        Capsule()
                            .fill(ReadingSpace.profileFill)
                            .matchedGeometryEffect(id: "activeCategoryPill", in: categoryNamespace)
                    } else {
                        Capsule()
                            .fill(Color.clear)
                    }
                }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }

    private var categoryMenu: some View {
        Menu {
            Picker("状态", selection: $selectedStatus) {
                Text("全部状态").tag("")
                Text("连载中").tag("ongoing")
                Text("已完结").tag("completed")
            }
            Picker("排序", selection: $selectedSort) {
                Text("最近更新").tag("updated_at")
                Text("书名 A–Z").tag("title")
                Text("章节最多").tag("chapter_count")
            }
            Divider()
            Button {
                setCategory(nil)
            } label: {
                if selectedCategory == nil {
                    Label("全部", systemImage: "checkmark")
                } else {
                    Text("全部")
                }
            }

            if !categories.isEmpty {
                Divider()
                ForEach(categories, id: \.self) { category in
                    Button {
                        setCategory(category)
                    } label: {
                        if selectedCategory == category {
                            Label(category, systemImage: "checkmark")
                        } else {
                            Text(category)
                        }
                    }
                }
            }
        } label: {
            Image(systemName: selectedCategory == nil && selectedStatus.isEmpty && selectedSort == "updated_at"
                ? "line.3.horizontal.decrease.circle"
                : "line.3.horizontal.decrease.circle.fill")
                .scaleEffect(AppNavigationIcon.symbolScale)
                .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                .frame(width: isSearchOpen ? AppLayout.minimumTouchTarget : nil,
                       height: isSearchOpen ? AppLayout.minimumTouchTarget : nil)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("筛选与排序")
        .accessibilityValue(filterSummary)
    }

    private func setCategory(_ category: String?) {
        guard selectedCategory != category else { return }
        selectedCategory = category
        interactionFeedback &+= 1
    }

    private func openRecent(_ item: RecentItem) {
        let launch = item.asLaunch
        navigationPath.append(.reader(launch))
    }

    /// 搜索与分类共用同一条防抖加载通道，避免并发 reload 竞态。
    private func scheduleReload() {
        reloadTask?.cancel()
        reloadTask = Task {
            try? await Task.sleep(nanoseconds: 400_000_000)
            guard !Task.isCancelled else { return }
            await reload()
        }
    }

    private func reload(retrying: Bool = false) async {
        if retrying && isLoading { return }
        if !retrying { errorMessage = nil }
        loadMoreError = nil
        let ticket = requests.begin(catalogQuery)
        isLoading = true
        isLoadingMore = false
        await fetchPage(1, append: false, ticket: ticket, scope: contentScope)
    }

    @MainActor private func loadReadingContext() async {
        guard APIClient.shared.isAuthenticated else { return }
        let scope = contentScope
        let requestScope = RecentReadingPresentation.scope
        let request = UUID()
        recentReadingRequest = request
        let cache = ReaderSnapshot()
        if let saved = await cache?.recentReading(),
           let item = saved.visible.first,
           recentReadingScope != scope || recentReading?.item != item {
            guard !Task.isCancelled, recentReadingRequest == request, RecentReadingPresentation.scope == requestScope else { return }
            let previous = recentReading?.item.novelId == item.novelId ? recentReading?.cover : nil
            let cover = saved.versions[item.novelId].map { RecentReadingPresentation.Cover(version: $0, image: nil) }
            setRecentReading(RecentReadingPresentation(item: item, cover: cover ?? previous), scope: scope)
        }
        guard !Task.isCancelled, recentReadingRequest == request, RecentReadingPresentation.scope == requestScope else { return }
        if appState.pathUnavailable { return }
        do {
            let response: BookshelfResponse = try await APIClient.shared.getReader(
                "/api/bookshelf?sort=manual&limit=50&offset=0",
                auth: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard !Task.isCancelled, recentReadingRequest == request, RecentReadingPresentation.scope == requestScope else { return }
            let latest = RecentSnapshot(response)
            await cache?.saveRecent(latest)
            if cache?.isCurrent == true {
                let key = ReaderSnapshot.pageKey("shelf", query: ["", "manual", "", scope.mode, ""], page: 0, after: nil)
                let page = BookshelfResponse(favorites: response.favorites, recent: [], thoughts: [], totals: response.totals)
                await cache?.save(page, key: key)
            }
            guard !Task.isCancelled, recentReadingRequest == request, RecentReadingPresentation.scope == requestScope else { return }
            let visibleItems = latest.visible
            guard let item = visibleItems.first else {
                setRecentReading(nil, scope: scope)
                return
            }
            let displayed = scope.canDisplay(recentReadingScope) ? recentReading : nil
            let sameBook = displayed?.item.novelId == item.novelId
            let canKeepPrevious = displayed.map { prior in visibleItems.contains { $0.novelId == prior.item.novelId } } ?? false
            if sameBook || !canKeepPrevious {
                setRecentReading(RecentReadingPresentation(item: item, cover: sameBook ? displayed?.cover : nil), scope: scope)
            }
            let favoriteVersion = response.favorites.first { $0.novelId == item.novelId }?.novelUpdatedAt
            if sameBook, let cover = displayed?.cover, cover.image != nil, cover.version == favoriteVersion { return }
            let prepared = try await RecentReadingPresentation.prepare(
                item, favoriteVersion: favoriteVersion, coverSize: Self.recentCoverSize, scale: displayScale
            )
            guard !Task.isCancelled, recentReadingRequest == request, RecentReadingPresentation.scope == requestScope else { return }
            setRecentReading(prepared, scope: scope)
        } catch {
            if ReaderSnapshot.accessDenied(error), recentReadingRequest == request, scope == contentScope {
                setRecentReading(nil, scope: scope)
                await cache?.clear()
            }
        }
    }

    private func setRecentReading(_ reading: RecentReadingPresentation?, scope: ContentScope) {
        let wasVisible = scope.canDisplay(recentReadingScope) && recentReading != nil
        let animate = wasVisible != (reading != nil) && !isFilteringCatalog && showsTabBar && !reduceMotion
        withAnimation(animate ? AppMotion.state : nil) {
            recentReadingScope = scope
            recentReading = reading
        }
    }

    private func loadRankingPreview() async {
        let scope = contentScope
        let rankingID = rankingPreferenceKey.flatMap { UserDefaults.standard.string(forKey: $0) }
        let request = UUID()
        rankingPreviewRequest = request
        let cache = ReaderSnapshot()
        let key = SourceRankingResponse.key(rankingID, preview: true)
        @MainActor func current() -> Bool {
            !Task.isCancelled && request == rankingPreviewRequest && scope == contentScope && cache?.isCurrent != false
        }
        if rankingPreviewScope != scope || rankingPreview == nil || rankingPreview?.entries.isEmpty == true
            || (rankingID != nil && rankingPreview?.selectedId != rankingID),
           let saved = await cache?.read(SourceRankingResponse.self, key: key), current() {
            setRankingPreview(saved.preview(), scope: scope)
        }
        guard current() else { return }
        do {
            var response = try await SourceRankingResponse.load(rankingID: rankingID, preview: true)
            guard current() else { return }
            if let rankingID, response.selectedId == nil {
                rankingPreview = nil
                await cache?.invalidateLibrary(SourceRankingResponse.key(rankingID, preview: false))
                await cache?.invalidateLibrary(key)
                guard current() else { return }
                response = try await SourceRankingResponse.load()
                guard current() else { return }
                if let preference = rankingPreferenceKey { UserDefaults.standard.removeObject(forKey: preference) }
                setRankingPreview(response.preview(), scope: scope)
                await cache?.save(response.preview(), key: SourceRankingResponse.key(nil, preview: true))
                return
            }
            setRankingPreview(response.preview(), scope: scope)
            await cache?.save(response.preview(), key: key)
        } catch {
            guard current(), ReaderSnapshot.deniesBook(error) else { return }
            rankingPreview = nil
            await cache?.invalidateLibrary(key)
        }
    }

    private func setRankingPreview(_ preview: SourceRankingResponse, scope: ContentScope) {
        let displayed = scope.canDisplay(rankingPreviewScope) ? rankingPreview : nil
        let changesLayout = (displayed?.selectedId != nil) != (preview.selectedId != nil)
            || (displayed?.entries.count ?? 0) != preview.entries.count
        withAnimation(changesLayout && !isFilteringCatalog && showsTabBar && !reduceMotion ? AppMotion.state : nil) {
            rankingPreviewScope = scope
            rankingPreview = preview
        }
    }

    private func loadSearchSources() async {
        let scope = contentScope
        let ticket = UUID()
        sourcesRequest = ticket
        let cache = ReaderSnapshot()
        let key = "source-options"
        @MainActor func current() -> Bool {
            !Task.isCancelled && scope == contentScope && sourcesRequest == ticket && cache?.isCurrent != false
        }
        if searchSources.isEmpty, let saved = await cache?.read(SourceSearchOptions.self, key: key), current() {
            searchSources = saved.sources
        }
        guard current() else { return }
        do {
            let options = try await SourceSearchOptions.load()
            guard current() else { return }
            searchSources = options.sources
            if searchSources.isEmpty { searchScope = .catalog }
            await cache?.save(options, key: key)
        } catch {
            guard current(), ReaderSnapshot.deniesBook(error) else { return }
            searchSources = []
            searchScope = .catalog
            await cache?.invalidateLibrary(key)
        }
    }

    private func loadMoreIfNeeded() {
        let scope = contentScope
        guard catalogScope == scope, !isLoading, !isLoadingMore, displayedQuery == catalogQuery,
              page < totalPages,
              let ticket = requests.beginNext(catalogQuery) else { return }
        isLoadingMore = true
        let target = page + 1
        Task { await fetchPage(target, append: true, ticket: ticket, scope: scope) }
    }

    private func fetchPage(_ target: Int, append: Bool, ticket: ListRequestGuard<[String]>.Ticket, scope: ContentScope) async {
        defer {
            if requests.accepts(ticket, query: ticket.query) {
                requests.finish(ticket)
                isLoading = false
                isLoadingMore = false
            }
        }
        let cache = ReaderSnapshot()
        let prefix = append ? novels : []
        let key = ReaderSnapshot.pageKey("catalog", query: ticket.query, page: target, after: prefix.last?.id)
        var restored = false
        if !append, catalogScope == scope, displayedQuery == ticket.query, !novels.isEmpty {
            // 后台刷新不阻塞翻页。用户点按重试时保留按钮进度，直至请求结束。
            if errorMessage == nil {
                requests.finish(ticket, succeeded: true)
                isLoading = false
            }
            restored = true
        } else if let cached = await cache?.read(NovelListResponse.self, key: key), cached.page == target {
            guard !Task.isCancelled, scope == contentScope, requests.accepts(ticket, query: catalogQuery) else { return }
            applyPage(cached, prefix: prefix, ticket: ticket, scope: scope)
            restored = true
        } else if !append, scope.mode == "safe", let cache,
                  let local = await LocalLibrary.catalog(cache: cache, query: ticket.query) {
            guard !Task.isCancelled, scope == contentScope, requests.accepts(ticket, query: catalogQuery) else { return }
            applyPage(local, prefix: [], ticket: ticket, scope: scope)
            restored = true
        }
        guard !Task.isCancelled, scope == contentScope, requests.isLatest(ticket, query: catalogQuery) else { return }
        if restored && appState.pathUnavailable { return }
        do {
            var params: [String: String] = [
                "page": String(target),
                "limit": "20",
                "sort": ticket.query[3],
                "order": ticket.query[3] == "title" ? "asc" : "desc",
                "contentMode": scope.mode,
            ]
            let trimmed = ticket.query[0]
            if !trimmed.isEmpty { params["search"] = trimmed }
            if !ticket.query[1].isEmpty { params["category"] = ticket.query[1] }
            if !ticket.query[2].isEmpty { params["status"] = ticket.query[2] }

            let r: NovelListResponse = try await APIClient.shared.getReader("/api/novels?" + Self.query(params), timeout: ReaderSnapshot.refreshTimeout)
            guard !Task.isCancelled, scope == contentScope, requests.isLatest(ticket, query: catalogQuery) else { return }
            applyPage(r, prefix: prefix, ticket: ticket, scope: scope)
            await cache?.save(r, key: key)
            await CoverPrefetcher.shared.prefetch(r.novels)
        } catch {
            guard !Task.isCancelled, scope == contentScope, requests.isLatest(ticket, query: catalogQuery) else { return }
            if ReaderSnapshot.accessDenied(error) {
                novels = []
                categories = []
                errorMessage = AppCopy.friendlyError(error)
                await cache?.clear()
            } else if append {
                if !restored { loadMoreError = "加载失败，点按重试" }
            } else if !restored || !appState.readingLocally {
                let reason = AppCopy.friendlyError(error)
                errorMessage = restored ? "刷新失败，仍显示上次载入的书目。\(reason)" : reason
            }
        }
    }

    private func applyPage(_ result: NovelListResponse, prefix: [Novel],
                           ticket: ListRequestGuard<[String]>.Ticket, scope: ContentScope) {
        let firstPresentation = catalogScope == nil || (catalogScope?.mode == "safe" && scope.mode == "adult")
        withAnimation(firstPresentation && !reduceMotion ? AppMotion.state : nil) {
            let existing = Set(prefix.map(\.id))
            novels = prefix + result.novels.filter { !existing.contains($0.id) }
            if result.page == 1 {
                categories = result.availableCategories
                totalNovelCount = result.total
                displayedQuery = ticket.query
                catalogScope = scope
            }
            page = result.page
            totalPages = result.totalPages
            errorMessage = nil
            loadMoreError = nil
            requests.finish(ticket, succeeded: true)
            isLoading = false
            isLoadingMore = false
        }
    }

    static func query(_ params: [String: String]) -> String {
        ReaderQuery.encode(params)
    }
}
