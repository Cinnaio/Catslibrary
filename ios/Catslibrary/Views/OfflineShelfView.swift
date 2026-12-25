import SwiftUI
import Network

/// 各标签共享重连任务。阅读、设置和登录期间不替换正在使用的导航栈。
@MainActor @Observable
final class LocalHome {
    var active = false
    var retryOnReturn = false
    var paths: [LocalPage: NavigationPath] = [:]
    var presenting = false
    var retryFailed = false
    private var canResume: Bool { active && !presenting && paths.values.allSatisfy(\.isEmpty) }
    var readyToRetry: Bool { retryOnReturn && canResume }

    func reconnect(_ app: AppState, manual: Bool = false) {
        guard app.user == nil, !app.restoring, APIClient.shared.isAuthenticated else { return }
        guard canResume else { retryOnReturn = true; return }
        retryOnReturn = false
        retryFailed = false
        Task {
            await app.bootstrap {
                if !self.canResume { self.retryOnReturn = true }
                return self.canResume
            }
            retryFailed = manual && app.sessionRestoreFailed
        }
    }

    func monitor(_ app: AppState) async {
        guard APIClient.shared.isAuthenticated else { return }
        if !app.sessionRestoreFailed { reconnect(app) }
        let monitor = NWPathMonitor()
        let changes = AsyncStream<Bool> { stream in
            monitor.pathUpdateHandler = { stream.yield($0.status == .satisfied) }
            monitor.start(queue: DispatchQueue(label: "catslibrary.offline.reconnect"))
            stream.onTermination = { _ in monitor.cancel() }
        }
        var disconnected = false
        for await online in changes {
            if online && disconnected { reconnect(app) }
            disconnected = !online
        }
    }
}

enum LocalPage: String { case discover = "发现", shelf = "书架", profile = "我的" }
private enum LocalRoute: Hashable {
    case book(Novel), resume(RecentItem), storage, bookmarks, statistics
}

/// 与在线主页共用标签栏。即使令牌仍在，也只读安全模式下匹配账号的本机数据。
struct OfflineShelfView: View {
    let home: LocalHome
    let page: LocalPage
    @Environment(AppState.self) private var app
    @Environment(OfflineReadingStore.self) private var downloads
    @State private var books: [Novel] = []
    @State private var recent: [RecentItem] = []
    @State private var resume: RecentItem?
    @State private var loading = true
    @State private var search = ""
    @State private var showLogin = false
    @State private var showSettings = false

    private var guest: Bool { !APIClient.shared.isAuthenticated }
    private var connecting: Bool { !guest && (app.restoring || !app.sessionRestoreFailed) }
    private var showsConnectionStatus: Bool { !guest && (!books.isEmpty || page == .profile) }
    private var path: Binding<NavigationPath> {
        Binding(get: { home.paths[page] ?? NavigationPath() }, set: { home.paths[page] = $0 })
    }

    var body: some View {
        NavigationStack(path: path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    heading
                    if page == .profile {
                        profile
                    } else if books.isEmpty {
                        libraryPlaceholder
                    } else {
                        library
                    }
                }
                .padding(.horizontal, 22).padding(.vertical, 18)
                .frame(maxWidth: 700)
                .frame(maxWidth: .infinity)
            }
            .background(ReadingSpace.profilePaper)
            .readingSpaceNavigation()
            .toolbar {
                if showsConnectionStatus {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { home.reconnect(app, manual: true) } label: {
                            AppNavigationIcon("重新连接", systemName: "arrow.clockwise")
                        }
                        .disabled(app.restoring)
                        .accessibilityIdentifier("session.retry")
                    }
                }
            }
            .navigationDestination(for: LocalRoute.self) { route in
                switch route {
                case .book(let book):
                    OfflineBookView(book: book, recent: recent.first { $0.novelId == book.id })
                case .resume(let item):
                    SavedChapterDestination(novelID: item.novelId, chapterID: item.chapterId, localOnly: true,
                                            progress: item.asLaunch.entryProgress)
                case .storage: StorageManagerView()
                case .bookmarks: ReaderBookmarksView(localOnly: true)
                case .statistics: ReadingStatsView(localOnly: true)
                }
            }
            .task(id: downloads.manifestRevision) {
                if page != .profile { await restore() }
            }
        }
        .toolbarVisibility(path.wrappedValue.isEmpty ? .visible : .hidden, for: .tabBar)
        .disabled(app.activatingSession)
        .sheet(isPresented: $showLogin, onDismiss: { home.presenting = false }) { LoginView() }
        .sheet(isPresented: $showSettings, onDismiss: { home.presenting = false }) { ReaderSettingsView() }
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(page.rawValue).font(serifFont(.largeTitle, .medium))
                .foregroundStyle(ReadingSpace.ink).accessibilityAddTraits(.isHeader)
            if showsConnectionStatus {
                if connecting {
                    AppLoadingState("正在连接书库…", placement: .inline)
                } else {
                    Label(home.retryFailed ? "仍然无法连接，请稍后重试" : "暂时离线 · 仅显示本机内容",
                          systemImage: "cloud.slash")
                        .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                }
            }
        }
    }

    private func login() {
        home.presenting = true
        showLogin = true
    }

    // 用可滚动区域定位，短屏和大字号下由内容撑开，避免截断重试入口。
    private var libraryPlaceholder: some View {
        let waitingForBooks = loading || connecting
        return ZStack {
            Color.clear
                .containerRelativeFrame(.vertical) { height, _ in height * 0.68 }
                .accessibilityHidden(true)
            VStack(spacing: waitingForBooks ? 0 : 16) {
                BrandMark(size: 68)
                if waitingForBooks {
                    AppLoadingState(connecting ? "正在连接书库…" : "正在读取本机书目…")
                        .accessibilityIdentifier("local.library.loading")
                } else {
                    emptyState
                }
            }
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder private var emptyState: some View {
        Text(guest ? "欢迎来到 Cat’s Library" : "本机还没有保存的书目")
            .font(serifFont(.title3, .medium)).foregroundStyle(ReadingSpace.ink)
        Text(guest ? "登录后，在这里发现作品、继续阅读。"
             : home.retryFailed ? "仍然无法连接书库，请稍后重试。" : "暂时离线，连接书库后即可查看书目。")
            .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
        Button(guest ? "登录或注册" : "重新连接") {
            if guest { login() } else { home.reconnect(app, manual: true) }
        }
        .buttonStyle(.borderedProminent).controlSize(.large)
        .accessibilityIdentifier(guest ? "home.login" : "session.retry")
    }

    @ViewBuilder private var profile: some View {
        if app.localAccountID != nil {
            Button { home.presenting = true; showSettings = true } label: {
                localRow("阅读设置", "textformat.size")
            }
            NavigationLink(value: LocalRoute.bookmarks) { localRow("我的书签", "bookmark") }
            NavigationLink(value: LocalRoute.statistics) { localRow("阅读统计", "chart.bar") }
            NavigationLink(value: LocalRoute.storage) { localRow("存储管理", "internaldrive") }
        }
        Button(action: login) { localRow(guest ? "登录或注册" : "切换账号", "person.crop.circle") }
            .disabled(app.restoring)
    }

    private func localRow(_ title: String, _ icon: String) -> some View {
        Label(title, systemImage: icon).foregroundStyle(ReadingSpace.ink)
            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .contentShape(Rectangle())
    }

    @ViewBuilder private var library: some View {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let results = books.filter { query.isEmpty || $0.title.localizedStandardContains(query) || $0.author.localizedStandardContains(query) }
        TextField("搜索本机书名或作者", text: $search)
            .textFieldStyle(.roundedBorder).submitLabel(.search)
        if query.isEmpty, page == .discover, let resume {
            NavigationLink(value: LocalRoute.resume(resume)) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("继续阅读").font(.caption).foregroundStyle(ReadingSpace.summarySecondary)
                    Text(resume.novelTitle).font(serifFont(.title2, .medium))
                    Text(resume.chapterTitle).font(.subheadline)
                    ProgressView(value: min(1, max(0, resume.scrollPercent))).tint(ReadingSpace.onSummary)
                        .readingProgressMotion(for: resume)
                }
                .foregroundStyle(ReadingSpace.onSummary).padding(20)
                .background(ReadingSpace.summary, in: RoundedRectangle(cornerRadius: ReadingSpace.panelRadius))
            }.buttonStyle(.plain)
        }
        if results.isEmpty {
            Text("没有匹配的本机书目").foregroundStyle(ReadingSpace.profileMuted)
        } else {
            Text(page == .shelf ? "在读与收藏 · \(results.count)" : "本机书目 · \(results.count)")
                .font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
            ForEach(Array(results.enumerated()), id: \.element.id) { index, book in
                NavigationLink(value: LocalRoute.book(book)) {
                    HStack(spacing: 14) {
                        Image(systemName: "book.closed").foregroundStyle(AppTheme.primary)
                            .frame(width: 46, height: 64).background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 7))
                        VStack(alignment: .leading, spacing: 5) {
                            Text(book.title).font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                            if !book.author.isEmpty { Text(book.author).font(.subheadline) }
                            let count = downloads.downloadedCount(for: book.id)
                            Text(count > 0 ? "已下载 \(count) 章" : "查看本机章节").font(.footnote)
                        }
                        .foregroundStyle(ReadingSpace.profileMuted)
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    }.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("local.book.\(book.id)")
                .readingSpaceEntrance(index)
            }
        }
    }

    private func restore() async {
        defer { loading = false }
        guard let account = app.localAccountID, let cache = ReaderSnapshot() else { return }
        let saved = await cache.read(RecentSnapshot.self, key: ReaderSnapshot.recentKey)
        var catalog: [Novel] = []
        if page == .discover {
            let key = ReaderSnapshot.pageKey("catalog", query: ["", "", "", "updated_at"], page: 1, after: nil)
            catalog = await cache.read(NovelListResponse.self, key: key)?.novels ?? []
        }
        var favorites: [FavoriteItem] = []
        var seen = Set<String>()
        while !Task.isCancelled {
            let key = ReaderSnapshot.pageKey("shelf", query: ["", "manual", "", "safe", ""],
                                             page: favorites.count, after: favorites.last?.novelId)
            guard let page = await cache.read(BookshelfResponse.self, key: key),
                  !page.favorites.isEmpty, page.favorites.allSatisfy({ seen.insert($0.novelId).inserted }) else { break }
            favorites += page.favorites
            if favorites.count >= (page.totals?.favorites ?? Int.max) { break }
        }
        guard cache.isCurrent, !Task.isCancelled else { return }
        recent = saved?.visible ?? []
        let downloaded = downloads.books.map(\.novel)
        let savedBooks = favorites.map(\.asNovel)
        let sources = page == .discover ? downloaded + savedBooks + catalog : savedBooks + downloaded
        books = Self.merge(recent: recent.map(\.asNovel), saved: sources + (saved?.items.map(\.asNovel).filter(\.isRestricted) ?? []))
        loading = false
        guard page == .discover else { return }
        resume = nil
        let ids = Set(books.map(\.id))
        for item in recent where ids.contains(item.novelId) {
            guard !Task.isCancelled else { return }
            if await APIClient.shared.hasCachedChapter(id: item.chapterId, userID: account),
               cache.isCurrent, !Task.isCancelled {
                resume = item
                break
            }
        }
    }

    /// 目录快照只提供候选项。合并单章缓存与下载后，逐章核实正文仍在当前账号的磁盘中。
    static func readableChapters(_ candidates: [ChapterMeta], novelID: String, account: String) async -> [ChapterMeta] {
        var ids = Set<String>()
        var available: [ChapterMeta] = []
        for chapter in candidates where chapter.novelId == novelID && ids.insert(chapter.id).inserted {
            guard !Task.isCancelled else { return [] }
            if await APIClient.shared.hasCachedChapter(id: chapter.id, userID: account) { available.append(chapter) }
        }
        return available.sorted { $0.order < $1.order }
    }

    static func merge(recent: [Novel], saved: [Novel]) -> [Novel] {
        var seen = Set<String>()
        let metadata = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let blocked = Set((recent + saved).filter(\.isRestricted).map(\.id))
        return (recent + saved).compactMap { book in
            guard !blocked.contains(book.id), seen.insert(book.id).inserted else { return nil }
            return metadata[book.id] ?? book
        }
    }
}

private struct OfflineBookView: View {
    let book: Novel
    let recent: RecentItem?
    @Environment(OfflineReadingStore.self) private var downloads
    @State private var detail: Novel?
    @State private var chapters: [ChapterMeta] = []
    @State private var loading = true

    var body: some View {
        List {
            Group {
                ReaderPanelHeading(book.title, detail: (detail ?? book).description)
                if loading {
                    AppLoadingState("正在核对本机章节…", placement: .inline)
                } else if chapters.isEmpty {
                    ContentUnavailableView("本机没有可读章节", systemImage: "wifi.slash",
                                           description: Text("联网后打开作品或下载章节。"))
                } else {
                    if let resume = chapters.first(where: { $0.id == resumeID }) {
                        NavigationLink {
                            ReaderView(novel: detail ?? book, chapterOrder: resume.order, preloadedChapters: chapters,
                                       offlineOnly: true, initialChapterID: resume.id, entryProgress: recent?.asLaunch.entryProgress)
                        } label: {
                            Label("继续阅读 · " + resume.title, systemImage: "book")
                                .foregroundStyle(AppTheme.primary)
                                .frame(minHeight: 44)
                        }
                    }
                    ForEach(Array(chapters.enumerated()), id: \.element.id) { index, chapter in
                        NavigationLink {
                            ReaderView(novel: detail ?? book, chapterOrder: chapter.order, preloadedChapters: chapters,
                                       offlineOnly: true, initialChapterID: chapter.id, entryProgress: recent?.asLaunch.entryProgress)
                        } label: {
                            Text(chapter.title).font(serifFont(.body)).frame(minHeight: 44)
                        }
                        .readingSpaceEntrance(index)
                    }
                }
            }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
        .modifier(ReadingSpaceRoomListStyle())
        .readingSpaceNavigation(title: "本机章节")
        .task { await load() }
    }

    private var resumeID: String? {
        if let local = ReaderProgressStore.shared.latestBody(for: book.id), local.clientUpdatedAt >= (recent?.updatedAt ?? 0) {
            return local.chapterId
        }
        return recent?.chapterId
    }

    private func load() async {
        defer { loading = false }
        guard !book.isRestricted, let cache = ReaderSnapshot(), let userID = AppState.shared.localAccountID else { return }
        let saved = await cache.read(Novel.self, key: "detail-" + book.id)
        guard saved?.isRestricted != true, cache.isCurrent else { return }
        if saved?.id == book.id { detail = saved }
        let directory = "/api/chapters?" + HomeView.query(["novelId": book.id])
        let catalog: ChaptersResponse? = await APIClient.shared.cachedReaderChapter(directory)
        var candidates = (catalog?.chapters ?? []) + downloads.chapters(for: book.id)
        if let resumeID, !candidates.contains(where: { $0.id == resumeID }),
           let body: ChapterResponse = await APIClient.shared.cachedReaderChapter("/api/chapters/\(resumeID)"),
           body.chapter.novelId == book.id, body.chapter.id == resumeID {
            let c = body.chapter
            candidates.append(ChapterMeta(id: c.id, novelId: c.novelId, title: c.title, order: c.order,
                                          wordCount: c.wordCount, sourceUrl: c.sourceUrl, createdAt: c.createdAt))
        }
        let available = await OfflineShelfView.readableChapters(candidates, novelID: book.id, account: userID)
        guard cache.isCurrent, !Task.isCancelled else { return }
        chapters = available
    }
}
