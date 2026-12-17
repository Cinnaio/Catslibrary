import SwiftUI
import Network

/// 会话暂时无法验证时只展示安全模式的本机资料，不建立在线用户或管理入口。
struct OfflineShelfView: View {
    @Environment(AppState.self) private var appState
    @Environment(OfflineReadingStore.self) private var downloads
    @Environment(\.scenePhase) private var scenePhase
    @State private var books: [Novel] = []
    @State private var recent: [RecentItem] = []
    @State private var path: [Novel] = []
    @State private var loading = true
    @State private var reconnecting = false
    @State private var retryOnReturn = false
    @State private var retryFailed = false
    @State private var showLogin = false

    var body: some View {
        NavigationStack(path: $path) {
            List {
                ReaderPanelHeading("本机书架", detail: "暂时无法连接书库。这里显示上次保存的在读、收藏和已下载作品，只能阅读保存在本机的章节。")
                if loading {
                    AppLoadingState("正在读取本机书目…", placement: .inline)
                } else if books.isEmpty {
                    ContentUnavailableView("本机暂无书目", systemImage: "books.vertical",
                                           description: Text("联网后打开书架或下载章节，就可以在这里查看。"))
                }
                ForEach(Array(books.enumerated()), id: \.element.id) { index, book in
                    NavigationLink(value: book) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(book.title).font(serifFont(.headline, .medium))
                            if let item = recent.first(where: { $0.novelId == book.id }) {
                                Text(item.chapterTitle).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                            } else if !book.author.isEmpty {
                                Text(book.author).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                            }
                        }
                        .frame(minHeight: 44, alignment: .leading)
                    }
                    .readingSpaceEntrance(index)
                    .disabled(reconnecting)
                }
                Button("切换账号") { showLogin = true }.disabled(reconnecting)
            }
            .modifier(ReadingSpaceRoomListStyle())
            .readingSpaceNavigation()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(reconnecting ? "连接中…" : "重新连接") { Task { await reconnect() } }
                        .disabled(reconnecting)
                }
            }
            .navigationDestination(for: Novel.self) { book in
                OfflineBookView(book: book, recent: recent.first { $0.novelId == book.id })
            }
            .task { await restore() }
        }
        .onChange(of: path.isEmpty) { _, atRoot in
            if atRoot && retryOnReturn { Task { await reconnect(automatic: true) } }
        }
        .sheet(isPresented: $showLogin) { LoginView() }
        .alert("仍然无法连接书库", isPresented: $retryFailed) {
            Button("继续离线阅读", role: .cancel) {}
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await reconnect(automatic: true) } }
        }
        .task {
            let monitor = NWPathMonitor()
            let changes = AsyncStream<Bool> { stream in
                monitor.pathUpdateHandler = { stream.yield($0.status == .satisfied) }
                monitor.start(queue: DispatchQueue(label: "catslibrary.offline.reconnect"))
                stream.onTermination = { _ in monitor.cancel() }
            }
            var disconnected = false
            for await online in changes {
                if online && disconnected { await reconnect(automatic: true) }
                disconnected = !online
            }
        }
    }

    private func reconnect(automatic: Bool = false) async {
        guard !reconnecting, !showLogin, appState.user == nil, appState.sessionRestoreFailed else { return }
        guard path.isEmpty, scenePhase == .active else { retryOnReturn = true; return }
        retryOnReturn = false
        reconnecting = true
        defer { reconnecting = false }
        await appState.bootstrap()
        retryFailed = !automatic && appState.sessionRestoreFailed
    }

    private func restore() async {
        defer { loading = false }
        guard downloads.isOfflineSession, let cache = ReaderSnapshot() else { return }
        let saved = await cache.read(RecentSnapshot.self, key: ReaderSnapshot.recentKey)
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
        books = Self.merge(recent: recent.map(\.asNovel), saved: favorites.map(\.asNovel) + downloaded)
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
        guard !book.isRestricted, let cache = ReaderSnapshot(), let userID = downloads.activeUserID else { return }
        let saved = await cache.read(Novel.self, key: "detail-" + book.id)
        guard saved?.isRestricted != true, cache.isCurrent else { return }
        if saved?.id == book.id { detail = saved }
        let catalog: ChaptersResponse? = await APIClient.shared.cachedReaderChapter("/api/chapters?novelId=\(book.id)")
        var candidates = (catalog?.chapters ?? []) + downloads.chapters(for: book.id)
        if let resumeID, !candidates.contains(where: { $0.id == resumeID }),
           let body: ChapterResponse = await APIClient.shared.cachedReaderChapter("/api/chapters/\(resumeID)"),
           body.chapter.novelId == book.id, body.chapter.id == resumeID {
            let c = body.chapter
            candidates.append(ChapterMeta(id: c.id, novelId: c.novelId, title: c.title, order: c.order,
                                          wordCount: c.wordCount, sourceUrl: c.sourceUrl, createdAt: c.createdAt))
        }
        var available: [ChapterMeta] = []
        var ids = Set<String>()
        for chapter in candidates where chapter.novelId == book.id && ids.insert(chapter.id).inserted {
            guard !Task.isCancelled else { return }
            if await APIClient.shared.hasCachedChapter(id: chapter.id, userID: userID) { available.append(chapter) }
        }
        guard cache.isCurrent, !Task.isCancelled else { return }
        chapters = available.sorted { $0.order < $1.order }
    }
}
