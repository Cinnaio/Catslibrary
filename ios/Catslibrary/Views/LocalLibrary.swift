import SwiftUI
import Network

@MainActor
enum LocalLibrary {
    static func monitor(_ app: AppState) async {
        let monitor = NWPathMonitor()
        let changes = AsyncStream<Bool> { stream in
            monitor.pathUpdateHandler = { stream.yield($0.status == .satisfied) }
            monitor.start(queue: DispatchQueue(label: "catslibrary.offline.reconnect"))
            stream.onTermination = { _ in monitor.cancel() }
        }
        var previous: Bool?
        for await online in changes {
            guard !Task.isCancelled else { return }
            let wasUnavailable = app.pathUnavailable
            app.pathUnavailable = !online
            if online && (wasUnavailable || previous == false || (previous == nil && app.sessionRestoreFailed)) {
                await app.refreshConnection()
            } else if !online && previous == true && app.user != nil {
                AppFeedbackCenter.shared.show("当前离线，已显示本地内容", kind: .info)
            }
            previous = online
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

    /// 按已缓存的分页链读取收藏，遇到缺页或重复页即停，不把下载误标为收藏。
    static func favorites(cache: ReaderSnapshot) async -> [FavoriteItem] {
        var items = [FavoriteItem]()
        var seen = Set<String>()
        while cache.isCurrent && !Task.isCancelled {
            let key = ReaderSnapshot.pageKey("shelf", query: ["", "manual", "", "safe", ""],
                                             page: items.count, after: items.last?.novelId)
            guard let page = await cache.read(BookshelfResponse.self, key: key),
                  !page.favorites.isEmpty, page.favorites.allSatisfy({ seen.insert($0.novelId).inserted }) else { break }
            items += page.favorites
            if items.count >= (page.totals?.favorites ?? Int.max) { break }
        }
        return items
    }

    static func catalog(cache: ReaderSnapshot, query: [String]) async -> NovelListResponse? {
        let recent = await cache.read(RecentSnapshot.self, key: ReaderSnapshot.recentKey)
        let shelf = await favorites(cache: cache)
        var books = [Novel]()
        var page = 1
        while !Task.isCancelled && cache.isCurrent {
            let key = ReaderSnapshot.pageKey("catalog", query: ["", "", "", "updated_at"], page: page, after: books.last?.id)
            guard let result = await cache.read(NovelListResponse.self, key: key),
                  result.page == page, !result.novels.isEmpty else { break }
            books += result.novels
            if !result.hasMore || page >= result.totalPages { break }
            page += 1
        }
        guard cache.isCurrent, !Task.isCancelled, ContentAccessStore.shared.mode == "safe" else { return nil }
        let downloaded = OfflineReadingStore.shared.books.map(\.novel)
        var details = [Novel]()
        for item in recent?.visible ?? [] {
            if let detail = await cache.read(Novel.self, key: "detail-" + item.novelId), detail.id == item.novelId {
                details.append(detail)
            }
            guard cache.isCurrent, !Task.isCancelled else { return nil }
        }
        let blocked = recent?.items.map(\.asNovel).filter(\.isRestricted) ?? []
        let reading = recent?.visible.map { item in
            item.progressNovel(coverVersion: recent?.versions[item.novelId])
        } ?? []
        let all = merge(recent: reading,
                        saved: details + books + downloaded + shelf.map(\.asNovel) + blocked)
        guard !all.isEmpty else { return nil }
        let matches = filter(all, query: query)
        return NovelListResponse(novels: matches, total: matches.count, page: 1, limit: matches.count,
                                 totalPages: 1, hasMore: false, availableCategories: Set(all.flatMap(\.categories)).sorted())
    }

    static func filter(_ books: [Novel], query: [String]) -> [Novel] {
        guard query.count == 4 else { return [] }
        var matches = books.filter { book in
            !book.isRestricted &&
            (query[0].isEmpty || book.title.localizedStandardContains(query[0]) || book.author.localizedStandardContains(query[0])) &&
            (query[1].isEmpty || book.categories.contains(query[1])) &&
            (query[2].isEmpty || book.status == query[2])
        }
        switch query[3] {
        case "title": matches.sort { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        case "chapter_count": matches.sort { $0.chapterCount > $1.chapterCount }
        default: matches.sort { ($0.progressTimestamp ?? $0.updatedAt) > ($1.progressTimestamp ?? $1.updatedAt) }
        }
        return matches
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
