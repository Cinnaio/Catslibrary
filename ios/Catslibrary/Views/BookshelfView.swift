import SwiftUI
import CatslibraryCore
import UIKit

/// iPhone 与 iPad 共用稳定导航栈，内容按窗口宽度扩展暖纸布局。
struct BookshelfView: View {
    private static let gridCoverSize = CGSize(width: 180, height: 258)
    private static let featuredCoverSize = CGSize(width: 78, height: 112)

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.displayScale) private var displayScale
    @Environment(AppState.self) private var appState
    @State private var editMode: EditMode = .inactive
    @State private var shelfSection: ShelfSection?
    @State private var displayedQuery: [String]?
    @State private var response: BookshelfResponse?
    @State private var receivedRecent: RecentRows?
    @State private var presentedRecent: RecentRows?
    @State private var recentRequest = UUID()
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var actionError: String?
    @State private var isPerformingAction = false
    @State private var actionFeedback = AppFeedbackCenter()
    @State private var navigationPath: [BookshelfRoute] = []
    @State private var compactDetailNovel: Novel?
    @State private var pendingRemove: FavoriteItem?
    @State private var pendingRecentRemove: RecentItem?
    @State private var requests = ListRequestGuard<[String]>()
    @State private var search = ""
    @State private var searchFocused = false
    @State private var sort = "manual"
    @State private var groupID = ""
    @State private var privateGroups: [PrivateShelfGroup] = []
    @State private var showOrganizer = false
    @State private var reading = ""
    @State private var isLoadingMore = false
    @State private var loadMoreError: String?
    @State private var nextOffset = 0
    @State private var hasMore = false
    private let pageSize = 50

    private struct RecentRows {
        let id = UUID()
        let scope: [String]
        var items: [RecentItem]
        var coverVersions: [String: Int64]
        var featured: RecentReadingPresentation? = nil
    }

    private enum ShelfSection: String, CaseIterable {
        case recent, favorites

        var title: String {
            switch self {
            case .recent: return "在读"
            case .favorites: return "收藏"
            }
        }
    }

    private var searchTerm: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var filtersFavorites: Bool { !searchTerm.isEmpty || !reading.isEmpty || !groupID.isEmpty }

    private var visibleSection: ShelfSection {
        if filtersFavorites { return .favorites }
        if let shelfSection { return shelfSection }
        if let response = visibleResponse, currentRecent?.items.first == nil, !response.favorites.isEmpty {
            return .favorites
        }
        return .recent
    }

    private var showsRecent: Bool { !filtersFavorites && visibleSection == .recent }
    private var showsFavorites: Bool { visibleSection == .favorites }

    private var hasEditableItems: Bool {
        guard displayedQuery == shelfQuery, let response = visibleResponse else { return false }
        return (showsRecent && !response.recent.isEmpty) || (showsFavorites && !response.favorites.isEmpty)
    }

    private var showsCoverGrid: Bool {
        dynamicTypeSize < .xxxLarge && !editMode.isEditing
    }

    private var usesAdaptiveCoverGrid: Bool {
        showsCoverGrid && (ReadingSpaceWindowLayout.usesIPadLayout || showsFavorites)
    }

    private var recentCoverSize: CGSize {
        ReadingSpaceWindowLayout.usesIPadLayout ? Self.gridCoverSize : Self.featuredCoverSize
    }

    private var currentRecent: RecentRows? {
        guard receivedRecent?.scope == RecentReadingPresentation.scope else { return nil }
        return receivedRecent
    }

    private var visibleRecent: RecentRows? {
        guard let rows = currentRecent, !rows.items.isEmpty else { return nil }
        return presentedRecent?.id == rows.id ? presentedRecent : rows
    }

    private var shelfQuery: [String] {
        [searchTerm, sort, reading, ContentAccessStore.shared.mode, groupID]
    }

    private var showsTabBar: Bool {
        navigationPath.isEmpty && compactDetailNovel == nil && !showOrganizer
    }

    var body: some View {
        adaptiveBookshelf
            .toolbarVisibility(showsTabBar ? .visible : .hidden, for: .tabBar)
            .sheet(isPresented: $showOrganizer, onDismiss: {
                shelfSection = .favorites
                Task { await load(); await loadPrivateGroups() }
            }) {
                PrivateBookshelfView()
            }
            .task(id: [ContentAccessStore.shared.mode, appState.refreshRevision.uuidString]) { await loadPrivateGroups() }
    }

    private var adaptiveBookshelf: some View {
        NavigationStack(path: $navigationPath) {
            GeometryReader { geometry in
                let columns = ReadingSpaceWindowLayout.usesIPadLayout
                    ? ReadingSpaceWindowLayout.coverColumns(for: geometry.size.width) : 2
                bookshelfList(columns: columns)
                    .frame(maxWidth: ReadingSpaceWindowLayout.bookshelfWidth)
                    .frame(maxWidth: .infinity)
                    .background(ReadingSpace.profilePaper)
            }
            .toolbar(.visible, for: .navigationBar)
            .navigationDestination(for: BookshelfRoute.self) { route in
                Self.destination(for: route)
            }
        }
        .sheet(item: $compactDetailNovel) { novel in
            NavigationStack {
                NovelDetailView(novel: novel, showsCloseButton: true)
            }
        }
        .task(id: shelfQuery + [ContentAccessStore.shared.revision.uuidString, appState.refreshRevision.uuidString]) {
            if nextOffset > pageSize && displayedQuery == shelfQuery {
                await refreshRecent()
                if loadMoreError != nil { loadNextPage() }
            } else {
                await load(debounce: true)
            }
        }
        .task(id: currentRecent?.id) {
            if let currentRecent { await prepareRecent(currentRecent) }
        }
        .onChange(of: ReaderProgressStore.shared.recentRevision) { _, _ in
            if navigationPath.isEmpty { Task { await refreshRecent() } }
        }
        .onChange(of: navigationPath) { oldPath, newPath in
            if !oldPath.isEmpty, newPath.isEmpty {
                Task { await load() }
            }
        }
    }

    // Keep data filtering outside the large SwiftUI result builder.
    private var visibleResponse: BookshelfResponse? {
        guard let response else { return nil }
        let favorites = ContentAccessStore.shared.mode == "adult"
            ? response.favorites : response.favorites.filter { !$0.asNovel.isRestricted }
        return BookshelfResponse(
            favorites: favorites,
            recent: visibleRecent?.items ?? [],
            thoughts: response.thoughts,
            totals: response.totals
        )
    }

    @ViewBuilder
    private func searchableBookshelfContent(columns: Int) -> some View {
        if ReadingSpaceWindowLayout.usesIPadLayout {
            bookshelfContent(columns: columns)
        } else {
            bookshelfContent(columns: columns)
                .searchable(text: $search, prompt: "搜索收藏的书名或作者")
        }
    }

    private func bookshelfList(columns: Int) -> some View {
        searchableBookshelfContent(columns: columns)
            .modifier(ReadingSpaceRoomListStyle())
            .safeAreaBar(edge: .bottom, spacing: 0) {
                AppFeedbackOverlay(center: actionFeedback, edge: .bottom)
            }
            .readingSpaceNavigation()
            .toolbar { bookshelfToolbar }
            .environment(\.editMode, $editMode)
            .refreshable {
                if appState.sessionRestoreFailed { await appState.bootstrap() }
                await load()
            }
            .onChange(of: sort) { _, _ in shelfSection = .favorites }
            .onChange(of: ContentAccessStore.shared.mode) { _, mode in
                if mode == "safe" { response = nil }
            }
            .onDisappear { actionFeedback.dismiss() }
            .confirmationDialog(
                "从书架移除这本书？",
                isPresented: Binding(
                    get: { pendingRemove != nil },
                    set: { if !$0 { pendingRemove = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingRemove
            ) { favorite in
                Button("移除", role: .destructive) {
                    Task { await removeFavorite(favorite) }
                }
                Button("取消", role: .cancel) {}
            } message: { favorite in
                Text("将把《\(favorite.title)》移出书架")
            }
            .confirmationDialog(
                "删除这条阅读记录？",
                isPresented: Binding(
                    get: { pendingRecentRemove != nil },
                    set: { if !$0 { pendingRecentRemove = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingRecentRemove
            ) { recent in
                Button("删除记录", role: .destructive) {
                    Task { await removeRecent(recent) }
                }
                Button("取消", role: .cancel) {}
            } message: { recent in
                Text("将删除《\(recent.novelTitle)》的最近阅读记录")
            }
            .alert("操作未完成", isPresented: Binding(
                get: { actionError != nil },
                set: { if !$0 { actionError = nil } }
            )) {
                Button("好", role: .cancel) {}
            } message: {
                Text(actionError ?? "")
            }
    }

    // 封面网格脱离 List 行；编辑与大字号仍保留原生列表和删除操作。
    @ViewBuilder
    private func bookshelfContent(columns: Int) -> some View {
        if usesAdaptiveCoverGrid {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    bookshelfRows(columns: columns)
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 24)
            }
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.interactively)
        } else {
            List {
                bookshelfRows(columns: columns)
            }
        }
    }

    @ViewBuilder
    private func bookshelfRows(columns: Int) -> some View {
        if ReadingSpaceWindowLayout.usesIPadLayout {
            ReadingSpaceSearchField(
                text: $search,
                isFocused: $searchFocused,
                prompt: "搜索收藏的书名或作者",
                accessibilityID: "bookshelf.search"
            )
            .padding(.top, 8)
            .padding(.bottom, 16)
            .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
        shelfHeading
        if (response == nil && errorMessage == nil) || (isLoading && (displayedQuery != shelfQuery || errorMessage != nil)) {
            AppLoadingState(
                errorMessage != nil ? "正在重试…" : response == nil ? "正在读取书架…" : "正在载入结果…",
                placement: response == nil ? .page : .inline, skeleton: .books
            )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
        if appState.readingLocally, errorMessage != nil, (response == nil || displayedQuery != shelfQuery), !isLoading {
            ContentUnavailableView("本机暂无匹配的书架记录", systemImage: "books.vertical",
                                   description: Text("连接网络后下拉刷新"))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        } else if let errorMessage, (response == nil || displayedQuery != shelfQuery), !isLoading {
            ContentUnavailableView {
                Label("加载失败", systemImage: "wifi.slash")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("重试") { Task { await load() } }
                    .buttonStyle(ReaderPanelInlineButtonStyle())
            }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        } else if let response = visibleResponse, displayedQuery == shelfQuery {
            loadedContent(response, columns: columns)
        }
    }

    private var shelfHeading: some View {
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 20))
        return layout {
            Text("书架")
                .font(serifFont(.largeTitle, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            if !filtersFavorites {
                shelfSectionPicker
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 12)
        // 标题的上下留白由 padding 统一管理，List 与封面网格保持一致。
        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var shelfSectionPicker: some View {
        HStack(spacing: 16) {
            ForEach(ShelfSection.allCases, id: \.self) { section in
                let selected = visibleSection == section
                Button {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                        shelfSection = section
                    }
                } label: {
                    Text(section.title)
                        .font(.subheadline.weight(selected ? .medium : .regular))
                        .foregroundStyle(selected ? ReadingSpace.ink : ReadingSpace.profileMuted)
                        .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                        .background(alignment: .bottom) {
                            Capsule()
                                .fill(selected ? AppTheme.primary : .clear)
                                .frame(height: 2)
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? [.isSelected] : [])
                .accessibilityIdentifier("bookshelf.section.\(section.rawValue)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("书架分区")
    }

    @ViewBuilder
    private func loadedContent(_ response: BookshelfResponse, columns: Int) -> some View {
        let recent = showsRecent ? visibleRecent : nil
        let hasFavorites = showsFavorites && !response.favorites.isEmpty
        if recent == nil && !hasFavorites && errorMessage == nil && !isLoading {
            shelfEmptyState
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
        if let errorMessage {
            LoadErrorNotice(message: errorMessage, isLoading: isLoading) {
                Task { await load() }
            }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
        if let recent {
            recentSection(recent, columns: columns)
        }

        if hasFavorites || (showsFavorites && hasMore) {
            favoritesSection(response, columns: columns)
        }
    }

    @ViewBuilder
    private var shelfEmptyState: some View {
        if filtersFavorites {
            ContentUnavailableView("没有匹配的收藏", systemImage: "books.vertical",
                                   description: Text("换个关键词或筛选条件试试"))
        } else if visibleSection == .recent {
            ContentUnavailableView("还没有阅读记录", systemImage: "book.pages",
                                   description: Text("打开一本书，阅读记录会出现在这里"))
        } else {
            ContentUnavailableView("还没有收藏", systemImage: "books.vertical",
                                   description: Text("去发现页找一本喜欢的书吧"))
        }
    }

    @ViewBuilder
    private func recentSection(_ rows: RecentRows, columns: Int) -> some View {
        let recent = rows.items
        if usesAdaptiveCoverGrid {
            if let first = recent.first {
                recentLink(first, rows: rows, featured: true)
                    .readingSpaceEntrance(enabled: !appState.readingLocally)
                    .padding(.vertical, 8)
            }
            ReadingSpaceCoverGrid(items: Array(recent.dropFirst()), columns: columns, animate: !appState.readingLocally) { item in
                recentLink(item, rows: rows, cover: true)
            }
            .padding(.vertical, 12)
        } else {
            Section {
                ForEach(Array(recent.enumerated()), id: \.element.id) { index, item in
                    shelfRow("删除记录", title: item.novelTitle, request: { pendingRecentRemove = item }) {
                        recentLink(item, rows: rows, featured: showsCoverGrid && index == 0)
                    }
                    .readingSpaceEntrance(index, enabled: !appState.readingLocally)
                    .listRowInsets(EdgeInsets(top: 8, leading: 22, bottom: 8, trailing: 22))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
            }
        }
    }

    @ViewBuilder
    private func favoritesSection(_ response: BookshelfResponse, columns: Int) -> some View {
        if usesAdaptiveCoverGrid {
            Text("\(response.totals?.favorites ?? response.favorites.count) 本收藏")
                .font(.footnote)
                .foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityAddTraits(.isHeader)
                .padding(.vertical, 12)
            ReadingSpaceCoverGrid(items: response.favorites, columns: columns, animate: !appState.readingLocally) { favorite in
                favoriteLink(favorite, cover: true)
            }
            .padding(.bottom, 12)
            if hasMore { loadMoreButton }
        } else {
            favoriteListSection(response)
        }
    }

    // A swipe only requests confirmation. Native destructive swipes and onDelete
    // collapse the row immediately, before the user has decided to remove it.
    private func shelfRow<Row: View>(_ action: LocalizedStringKey, title: String,
                                     request: @escaping () -> Void, @ViewBuilder row: () -> Row) -> some View {
        HStack(spacing: 4) {
            if editMode.isEditing {
                Button(action: request) {
                    Label(action, systemImage: "minus.circle.fill")
                        .labelStyle(.iconOnly)
                        .font(.title2)
                        .foregroundStyle(AppTheme.danger)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(Text(verbatim: title))
                .disabled(isPerformingAction)
            }
            row()
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(action, action: request)
                .tint(AppTheme.danger)
                .disabled(isPerformingAction)
        }
    }

    private func favoriteListSection(_ response: BookshelfResponse) -> some View {
        Section("\(response.totals?.favorites ?? response.favorites.count) 本收藏") {
            ForEach(Array(response.favorites.enumerated()), id: \.element.id) { index, favorite in
                shelfRow("移出书架", title: favorite.title, request: { pendingRemove = favorite }) {
                    favoriteLink(favorite)
                }
                .readingSpaceEntrance(index, enabled: !appState.readingLocally)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            if hasMore {
                loadMoreButton.listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
        }
    }

    private var loadMoreButton: some View {
        Button {
            loadNextPage()
        } label: {
            HStack {
                if isLoadingMore { ProgressView() }
                Text(loadMoreError ?? "加载更多收藏")
                    .foregroundStyle(AppTheme.primary)
            }
            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget)
        }
        .disabled(isLoading || isLoadingMore)
        .accessibilityIdentifier("bookshelf.loadMore")
    }

    @ToolbarContentBuilder
    private var bookshelfToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Button("整理书架", systemImage: "folder.badge.gearshape") { showOrganizer = true }
                Picker("私人分组", selection: $groupID) {
                    Text("全部收藏").tag("")
                    ForEach(privateGroups) { Text($0.name).tag($0.id) }
                }
                Picker("排序", selection: $sort) {
                    Text("我的顺序").tag("manual")
                    Text("收藏时间").tag("added")
                    Text("最近阅读").tag("recent_read")
                    Text("最近更新").tag("updated")
                    Text("书名").tag("title")
                }
                Picker("阅读状态", selection: $reading) {
                    Text("全部").tag("")
                    Text("未开始").tag("unread")
                    Text("已开始").tag("started")
                }
            } label: {
                AppNavigationIcon("筛选与排序", systemName: sort == "manual" && reading.isEmpty && groupID.isEmpty
                    ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
            }
        }
        if hasEditableItems || editMode.isEditing || isPerformingAction {
            if isPerformingAction {
                ToolbarItem(placement: .topBarTrailing) {
                    ProgressView()
                        .accessibilityLabel("正在更新书架")
                }
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    EditButton()
                }
            }
        }
    }

    // 目的地只依赖路由，避免闭包捕获整个书架及其动态环境和状态。
    @ViewBuilder
    private static func destination(for route: BookshelfRoute) -> some View {
        switch route {
        case .read(let launch):
            ReaderView(
                novel: launch.novel,
                chapterOrder: launch.chapterOrder,
                preloadedChapters: launch.preloadedChapters,
                entryProgress: launch.entryProgress
            )
            .id("reader:\(launch.novel.id):\(launch.chapterOrder)")
        case .detail(let novel):
            NovelDetailView(novel: novel)
                .id(novel.id)
        }
    }

    @ViewBuilder
    private func recentLink(_ item: RecentItem, rows: RecentRows, featured: Bool = false, cover: Bool = false) -> some View {
        let route = BookshelfRoute.read(item.asLaunch)
        let version = rows.coverVersions[item.novelId] ?? 0
        let image = rows.featured?.item.novelId == item.novelId ? rows.featured?.cover?.image : nil
        Button {
            searchFocused = false
            navigationPath.append(route)
        } label: {
            if cover { recentCover(item, version: version, image: image) }
            else { recentRow(item, version: version, image: image, featured: featured) }
        }
        .buttonStyle(.plain)
        .contentShape(.contextMenuPreview, BookshelfContextMenuShape(cover: cover, cornerRadius: featured ? ReadingSpace.panelRadius : 12))
        .contextMenu {
            Button { compactDetailNovel = item.asNovel } label: {
                Label("书籍详情", systemImage: "info.circle")
            }
            Button(role: .destructive) { pendingRecentRemove = item } label: {
                Label("删除阅读记录", systemImage: "trash")
            }
        }
        .accessibilityHint("打开后接着读")
        .accessibilityIdentifier("bookshelf.recent.\(item.novelId)")
    }

    @ViewBuilder
    private func favoriteLink(_ favorite: FavoriteItem, cover: Bool = false) -> some View {
        let route = favorite.asLaunch.map { BookshelfRoute.read($0) } ?? .detail(favorite.asNovel)
        Button {
            searchFocused = false
            navigationPath.append(route)
        } label: {
            favoriteLabel(favorite, cover: cover)
        }
        .buttonStyle(.plain)
        .contentShape(.contextMenuPreview, BookshelfContextMenuShape(cover: cover))
        .contextMenu {
            Button { compactDetailNovel = favorite.asNovel } label: {
                Label("书籍详情", systemImage: "info.circle")
            }
            Button(role: .destructive) { pendingRemove = favorite } label: {
                Label("移出书架", systemImage: "trash")
            }
        }
        .accessibilityHint(favorite.asLaunch == nil ? "打开书籍详情" : "打开后接着读")
        .accessibilityIdentifier("bookshelf.favorite.\(favorite.asNovel.id)")
    }

    private func recentCover(_ item: RecentItem, version: Int64, image: UIImage?) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            bookCover(novelID: item.novelId, updatedAt: version, preparedImage: image)
            Text(item.novelTitle)
                .font(serifFont(.headline, .semibold))
                .foregroundStyle(ReadingSpace.ink).appTextLineLimit(2)
            Text(item.chapterTitle)
                .font(.caption).foregroundStyle(ReadingSpace.profileMuted).appTextLineLimit(2)
            Text("本章 \(Self.percentValue(item.scrollPercent))%")
                .font(.caption.monospacedDigit()).foregroundStyle(AppTheme.primary)
                .readingProgressMotion(for: item)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func recentRow(_ item: RecentItem, version: Int64, image: UIImage?, featured: Bool) -> some View {
        let titleColor = featured ? ReadingSpace.onSummary : ReadingSpace.ink
        let detailColor = featured ? ReadingSpace.summarySecondary : ReadingSpace.profileMuted
        let progress = Self.percentValue(item.scrollPercent)

        return HStack(spacing: featured ? 16 : 12) {
            CachedAsyncImage(
                isCover: true,
                url: APIClient.shared.coverURL(novelId: item.novelId, updatedAt: version),
                targetSize: recentCoverSize,
                preparedImage: image
            ) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                featured ? ReadingSpace.profileReadDay : AppTheme.primaryLight
            }
            .frame(width: featured ? 78 : 60, height: featured ? 112 : 86)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 7) {
                if featured {
                    Text("继续阅读").font(.caption.weight(.medium)).foregroundStyle(detailColor)
                }
                Text(item.novelTitle)
                    .font(serifFont(.headline, .semibold))
                    .foregroundStyle(titleColor)
                    .appTextLineLimit(2)
                Text(item.chapterTitle)
                    .font(.footnote)
                    .foregroundStyle(detailColor)
                    .appTextLineLimit(1)
                VStack(alignment: .leading, spacing: 7) {
                    if featured {
                        ProgressView(value: Double(progress), total: 100)
                            .tint(ReadingSpace.profileToday)
                            .accessibilityHidden(true)
                    }
                    Text("本章 \(progress)%")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(detailColor)
                        .accessibilityLabel("本章阅读进度")
                        .accessibilityValue("百分之 \(progress)")
                }
                .readingProgressMotion(for: item)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(featured ? 18 : 0)
        .background {
            if featured { RoundedRectangle(cornerRadius: ReadingSpace.panelRadius).fill(ReadingSpace.summary) }
        }
        .padding(.vertical, featured ? 6 : 4)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func favoriteLabel(_ favorite: FavoriteItem, cover: Bool) -> some View {
        if cover { favoriteCover(favorite) }
        else { favoriteRow(favorite) }
    }

    private func favoriteCover(_ favorite: FavoriteItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            bookCover(novelID: favorite.novelId, updatedAt: favorite.novelUpdatedAt)
                .overlay(alignment: .topTrailing) {
                    if favorite.pinned == true {
                        Image(systemName: "pin.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ReadingSpace.ink)
                            .padding(7)
                            .background(ReadingSpace.profilePaper, in: Circle())
                            .padding(8)
                            .accessibilityLabel("已置顶")
                    }
                }
            Text(favorite.title)
                .font(serifFont(.headline, .semibold))
                .foregroundStyle(ReadingSpace.ink).appTextLineLimit(2)
            Text(favorite.author)
                .font(.caption).foregroundStyle(AppTheme.textSecondary).appTextLineLimit(1)
            if let note = favorite.note, !note.isEmpty { Text(note).font(.caption).foregroundStyle(ReadingSpace.profileMuted).appTextLineLimit(2) }
            Text(favoriteProgress(favorite))
                .font(.caption.monospacedDigit())
                .foregroundStyle(favorite.asLaunch == nil ? ReadingSpace.profileMuted : AppTheme.primary)
                .appTextLineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func bookCover(novelID: String, updatedAt: Int64, preparedImage: UIImage? = nil) -> some View {
        Color.clear
            .aspectRatio(BookshelfContextMenuShape.coverAspectRatio, contentMode: .fit)
            .overlay {
                CachedAsyncImage(
                    isCover: true,
                    url: APIClient.shared.coverURL(novelId: novelID, updatedAt: updatedAt),
                    targetSize: Self.gridCoverSize,
                    preparedImage: preparedImage
                ) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    ZStack {
                        AppTheme.primaryLight
                        Image(systemName: "book.closed").font(.largeTitle).foregroundStyle(AppTheme.primary)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: BookshelfContextMenuShape.coverCornerRadius, style: .continuous))
            .shadow(color: AppTheme.cardShadow, radius: 8, x: 0, y: 4)
            .accessibilityHidden(true)
    }

    private func favoriteProgress(_ favorite: FavoriteItem) -> String {
        guard let order = favorite.asLaunch?.chapterOrder else { return "尚未开始" }
        guard let percent = favorite.scrollPercent, percent.isFinite else { return "第 \(order) 章" }
        return "第 \(order) 章 · 本章 \(Self.percentText(percent))"
    }

    private func favoriteRow(_ favorite: FavoriteItem) -> some View {
        HStack(spacing: 10) {
            CachedAsyncImage(
                isCover: true,
                url: APIClient.shared.coverURL(novelId: favorite.novelId, updatedAt: favorite.novelUpdatedAt),
                targetSize: CGSize(width: 60, height: 86)
            ) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                AppTheme.primaryLight
            }
            .frame(width: 60, height: 86)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(favorite.title)
                    .font(serifFont(.headline, .semibold))
                    .foregroundStyle(AppTheme.textPrimary)
                    .appTextLineLimit(2)
                Text(favorite.author)
                    .font(.subheadline)
                    .foregroundStyle(AppTheme.textSecondary)
                    .appTextLineLimit(1)
                if let title = favorite.chapterTitle, !title.isEmpty {
                    Text(title)
                        .font(.caption)
                        .foregroundStyle(AppTheme.textSecondary)
                        .appTextLineLimit(1)
                }
                if favorite.pinned == true {
                    Label("已置顶", systemImage: "pin.fill").font(.caption).foregroundStyle(AppTheme.primary)
                }
                Text(favoriteProgress(favorite))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(favorite.asLaunch == nil ? ReadingSpace.profileMuted : AppTheme.primary)
            }
            Spacer()
        }
        .accessibilityElement(children: .combine)
    }

    /// 进度百分比 clamp 到 0...100，防止服务端异常值显示 >100%。
    private static func percentValue(_ raw: Double) -> Int {
        guard raw.isFinite else { return 0 }
        return Int((min(1, max(0, raw)) * 100).rounded())
    }

    private static func percentText(_ raw: Double) -> String {
        "\(percentValue(raw))%"
    }

    private func loadPrivateGroups() async {
        let token = APIClient.shared.token, mode = ContentAccessStore.shared.mode
        let cache = ReaderSnapshot()
        if let groups = await cache?.read(PrivateShelfGroups.self, key: "groups"),
           !Task.isCancelled, cache?.isCurrent == true {
            privateGroups = groups.groups
        }
        do {
            let result: PrivateShelfGroups = try await APIClient.shared.getReader("/api/bookshelf/organization/groups", auth: true, timeout: ReaderSnapshot.refreshTimeout)
            guard token == APIClient.shared.token, mode == ContentAccessStore.shared.mode, !Task.isCancelled else { return }
            privateGroups = result.groups
            if !groupID.isEmpty && !privateGroups.contains(where: { $0.id == groupID }) { groupID = "" }
            await cache?.save(result, key: "groups")
        } catch {
            if ReaderSnapshot.accessDenied(error), cache?.isCurrent == true {
                privateGroups = []
                await cache?.clear()
            }
        }
    }

    private func load(animate: Bool = false, debounce: Bool = false) async {
        guard APIClient.shared.isAuthenticated else { return }
        let ticket = requests.begin(shelfQuery)
        isLoading = true
        isLoadingMore = false
        if debounce && !searchTerm.isEmpty {
            do { try await Task.sleep(nanoseconds: 300_000_000) } catch {
                if requests.accepts(ticket, query: shelfQuery) {
                    requests.finish(ticket)
                    isLoading = false
                }
                return
            }
        }
        await fetchPage(offset: 0, ticket: ticket, animate: animate)
    }

    private func loadNextPage() {
        guard hasMore, !isLoading, !isLoadingMore,
              let ticket = requests.beginNext(shelfQuery) else { return }
        isLoadingMore = true
        Task { await fetchPage(offset: nextOffset, ticket: ticket) }
    }

    private func fetchPage(offset: Int, ticket: ListRequestGuard<[String]>.Ticket, animate: Bool = false) async {
        let scope = RecentReadingPresentation.scope
        let recentTicket = UUID()
        if offset == 0 { recentRequest = recentTicket }
        defer {
            if requests.accepts(ticket, query: shelfQuery) {
                requests.finish(ticket)
                isLoading = false
                isLoadingMore = false
            }
        }
        let cache = ReaderSnapshot()
        if offset == 0, let recent = await cache?.recentReading(allCovers: true) {
            guard !Task.isCancelled, requests.accepts(ticket, query: shelfQuery), RecentReadingPresentation.scope == scope else { return }
            if recentRequest == recentTicket { receiveRecent(recent, scope: scope) }
        }
        let prefix = offset == 0 ? [] : (response?.favorites ?? [])
        let key = ReaderSnapshot.pageKey("shelf", query: ticket.query, page: offset, after: prefix.last?.novelId)
        var restored = false
        if offset == 0, response != nil, displayedQuery == ticket.query {
            requests.finish(ticket, succeeded: true)
            isLoading = false
            errorMessage = nil
            restored = true
        } else if offset > 0 || response == nil || displayedQuery != ticket.query {
            let cached = await cache?.read(BookshelfResponse.self, key: key)
            guard !Task.isCancelled, requests.accepts(ticket, query: shelfQuery), RecentReadingPresentation.scope == scope else { return }
            if let cached {
                applyPage(cached, prefix: prefix, offset: offset, ticket: ticket, animate: false)
                restored = true
            } else if offset == 0, !searchTerm.isEmpty, reading.isEmpty, groupID.isEmpty,
                      sort == "manual", ContentAccessStore.shared.mode == "safe", let cache {
                let items = await LocalLibrary.favorites(cache: cache)
                guard cache.isCurrent, !Task.isCancelled, requests.accepts(ticket, query: shelfQuery) else { return }
                if !items.isEmpty {
                    let matches = items.filter { $0.title.localizedStandardContains(searchTerm) || $0.author.localizedStandardContains(searchTerm) }
                    let page = BookshelfResponse(favorites: matches, recent: [], thoughts: [],
                                                 totals: BookshelfTotals(favorites: matches.count, thoughts: 0))
                    applyPage(page, prefix: [], offset: 0, ticket: ticket, animate: false)
                    restored = true
                }
            } else if offset == 0, currentRecent?.items.isEmpty == false, !filtersFavorites {
                let page = BookshelfResponse(favorites: [], recent: [], thoughts: [])
                applyPage(page, prefix: [], offset: 0, ticket: ticket, animate: false)
                restored = true
            }
        }
        if restored && appState.pathUnavailable { return }
        do {
            let params = ["limit": String(pageSize), "offset": String(offset),
                          "search": ticket.query[0], "sort": ticket.query[1], "reading": ticket.query[2], "groupId": ticket.query[4]]
            let r: BookshelfResponse = try await APIClient.shared.getReader(
                "/api/bookshelf?" + ReaderQuery.encode(params), auth: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard !Task.isCancelled, requests.isLatest(ticket, query: shelfQuery), RecentReadingPresentation.scope == scope else { return }
            let recent = RecentSnapshot(r)
            if offset == 0, recentRequest == recentTicket { receiveRecent(recent, scope: scope) }
            let page = BookshelfResponse(favorites: r.favorites, recent: [], thoughts: [], totals: r.totals)
            applyPage(page, prefix: prefix, offset: offset, ticket: ticket, animate: animate)
            if offset == 0 { await cache?.saveRecent(recent) }
            if cache?.isCurrent == true { await cache?.save(page, key: key) }
        } catch {
            guard !Task.isCancelled, requests.isLatest(ticket, query: shelfQuery), RecentReadingPresentation.scope == scope else { return }
            if ReaderSnapshot.accessDenied(error) {
                response = nil
                receivedRecent = nil
                presentedRecent = nil
                errorMessage = AppCopy.friendlyError(error)
                await cache?.clear()
            } else if !restored {
                if offset > 0 { loadMoreError = "加载失败，点按重试" }
                else { errorMessage = AppCopy.friendlyError(error) }
            }
        }
    }

    private func applyPage(_ page: BookshelfResponse, prefix: [FavoriteItem], offset: Int,
                           ticket: ListRequestGuard<[String]>.Ticket, animate: Bool) {
        let ids = Set(prefix.map(\.novelId))
        withAnimation(animate && !reduceMotion ? AppMotion.state : nil) {
            response = BookshelfResponse(favorites: prefix + page.favorites.filter { !ids.contains($0.novelId) },
                                         recent: [], thoughts: [], totals: page.totals)
        }
        displayedQuery = ticket.query
        nextOffset = offset + page.favorites.count
        hasMore = page.favorites.count == pageSize && nextOffset < (page.totals?.favorites ?? Int.max)
        errorMessage = nil
        loadMoreError = nil
        requests.finish(ticket, succeeded: true)
        isLoading = false
        isLoadingMore = false
    }

    private func refreshRecent() async {
        guard APIClient.shared.isAuthenticated else { return }
        let scope = RecentReadingPresentation.scope
        let ticket = UUID()
        recentRequest = ticket
        let cache = ReaderSnapshot()
        if let recent = await cache?.recentReading(allCovers: true),
           recentRequest == ticket, RecentReadingPresentation.scope == scope {
            receiveRecent(recent, scope: scope)
        }
        guard !appState.readingLocally else { return }
        do {
            let result: BookshelfResponse = try await APIClient.shared.getReader("/api/bookshelf?limit=1&offset=0", auth: true, timeout: ReaderSnapshot.refreshTimeout)
            guard !Task.isCancelled, recentRequest == ticket, RecentReadingPresentation.scope == scope else { return }
            let latest = RecentSnapshot(result)
            receiveRecent(latest, scope: scope)
            await cache?.saveRecent(latest)
        } catch {
            if ReaderSnapshot.accessDenied(error), recentRequest == ticket, RecentReadingPresentation.scope == scope {
                receivedRecent = nil
                presentedRecent = nil
                await cache?.clear()
            }
        }
    }

    private func receiveRecent(_ recent: RecentSnapshot, scope: [String]) {
        let items = recent.visible
        var versions = recent.versions
        for item in items where versions[item.novelId] == nil {
            versions[item.novelId] = currentRecent?.coverVersions[item.novelId]
        }
        if currentRecent?.items == items, currentRecent?.coverVersions == versions { return }
        receivedRecent = RecentRows(scope: scope, items: items, coverVersions: versions)
    }

    private func prepareRecent(_ input: RecentRows) async {
        guard !Task.isCancelled, currentRecent?.id == input.id else { return }
        guard let first = input.items.first else { presentedRecent = nil; return }
        do {
            let prepared = try await RecentReadingPresentation.prepare(
                first, favoriteVersion: input.coverVersions[first.novelId], coverSize: recentCoverSize, scale: displayScale
            )
            guard !Task.isCancelled, currentRecent?.id == input.id else { return }
            let previous = presentedRecent?.scope == input.scope ? presentedRecent?.coverVersions ?? [:] : [:]
            var output = input
            for item in input.items where output.coverVersions[item.novelId] == nil {
                output.coverVersions[item.novelId] = previous[item.novelId] ?? 0
            }
            if let cover = prepared.cover { output.coverVersions[first.novelId] = cover.version }
            output.featured = prepared
            presentedRecent = output
        } catch {
            // 准备封面与收藏查询独立，旧封面只在对应记录仍可见时保留。
        }
    }

    private func removeFavorite(_ favorite: FavoriteItem) async {
        guard appState.user != nil, !appState.readingLocally else {
            AppFeedbackCenter.shared.show("连接网络后可管理收藏", kind: .info)
            return
        }
        guard !isPerformingAction else { return }
        isPerformingAction = true
        defer { isPerformingAction = false }
        do {
            let _: OkEnvelope = try await APIClient.shared.delete(
                "/api/bookshelf?novelId=\(favorite.novelId)", auth: true
            )
            await load(animate: true)
            AppFeedback.success("已移出书架", using: actionFeedback)
        } catch {
            AppFeedback.error()
            actionError = "移出书架失败，请检查网络后重试。"
        }
    }

    private func removeRecent(_ recent: RecentItem) async {
        guard !isPerformingAction else { return }
        isPerformingAction = true
        defer { isPerformingAction = false }
        let outcome = await ReaderProgressStore.shared.delete(novelID: recent.novelId)
        if case .pending = outcome {
            if appState.readingLocally {
                await refreshRecent()
                AppFeedbackCenter.shared.show("已从本机移除，联网后同步", kind: .info)
            } else {
                AppFeedback.error()
                actionError = "阅读记录删除请求尚未同步，请稍后重试。"
            }
            return
        }
        await load(animate: true)
        if case .retained = outcome {
            AppFeedback.success("阅读位置已更新，已保留较新的记录", using: actionFeedback)
        } else {
            AppFeedback.success("已删除阅读记录", using: actionFeedback)
        }
    }
}

/// 仅将封面作为系统抬起预览，书名和进度仍属于完整的点击与长按区域。
private struct BookshelfContextMenuShape: Shape {
    static let coverAspectRatio: CGFloat = 0.7
    static let coverCornerRadius: CGFloat = 8

    let cover: Bool
    var cornerRadius: CGFloat = 12

    func path(in rect: CGRect) -> Path {
        var previewRect = rect
        if cover {
            previewRect.size.height = min(rect.height, rect.width / Self.coverAspectRatio)
        }
        return RoundedRectangle(
            cornerRadius: cover ? Self.coverCornerRadius : cornerRadius,
            style: .continuous
        ).path(in: previewRect)
    }
}
