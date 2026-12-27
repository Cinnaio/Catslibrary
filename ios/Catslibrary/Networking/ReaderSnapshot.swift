import Foundation
import CryptoKit
import CatslibraryCore

/// Only for display data from an active reader session. Never restores credentials or access rights.
struct ReaderSnapshot: Sendable {
    static let disk = ChapterDiskCache(
        directoryURL: URL.cachesDirectory.appendingPathComponent("ReaderSnapshots", isDirectory: true),
        maxBytes: CacheStoragePolicy.load().snapshotBytes
    )

    private let namespace: String
    private let otherModeNamespace: String
    private let revision: UUID
    private let started: Date

    @MainActor init?() {
        guard let site = ServerConfig.shared.baseURL?.absoluteString,
              let account = ReaderProgressStore.shared.activeUserID,
              let token = APIClient.shared.token, !token.isEmpty else { return nil }
        let access = ContentAccessStore.shared
        self.init(site: site, account: account, token: token, mode: access.mode, revision: access.revision)
    }

    init(site: String, account: String, token: String, mode: String, revision: UUID, started: Date = Date()) {
        func digest(_ mode: String) -> String {
            let identity = [site, account, token, mode].map { "\($0.utf8.count):\($0)" }.joined()
            return Data(SHA256.hash(data: Data(identity.utf8))).base64EncodedString()
        }
        namespace = digest(mode)
        otherModeNamespace = digest(mode == "adult" ? "safe" : "adult")
        self.revision = revision
        self.started = started
    }

    @MainActor var isCurrent: Bool {
        guard let current = ReaderSnapshot() else { return false }
        return current.revision == revision && current.namespace == namespace
    }

    func read<T: Codable>(_ type: T.Type, key: String, from disk: ChapterDiskCache = ReaderSnapshot.disk) async -> T? {
        await disk.readSnapshot(type, key: key, namespace: namespace, now: started)
    }

    func save<T: Codable>(_ value: T, key: String, to disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.saveSnapshot(value, key: key, namespace: namespace, started: started)
    }

    func remove(key: String) async {
        await Self.disk.remove(key, scope: namespace)
    }

    static func deniesBook(_ error: Error) -> Bool {
        if let api = error as? APIError, case .http(let status, _) = api, [404, 410].contains(status) { return true }
        return accessDenied(error)
    }

    func clear() async {
        await Self.disk.removeAll(scope: namespace)
    }

    static let refreshTimeout: TimeInterval = 8
    static let recentKey = "recent"

    /// 续读的更新时间属于进度。收藏分页没有提供封面版本时，从书籍详情恢复原图片地址。
    @MainActor func recentReading(allCovers: Bool = false) async -> RecentSnapshot? {
        guard var result = await read(RecentSnapshot.self, key: Self.recentKey), isCurrent else { return nil }
        let visible = result.visible.prefix(allCovers ? result.items.count : 1)
        guard visible.contains(where: { result.versions[$0.novelId] == nil }) else { return result }
        let key = Self.pageKey("catalog", query: ["", "", "", "updated_at"], page: 1, after: nil)
        let catalog = await read(NovelListResponse.self, key: key)
        guard isCurrent, !Task.isCancelled else { return nil }
        let books = (catalog?.novels ?? []) + OfflineReadingStore.shared.books.map(\.novel)
        let versions = Dictionary(books.filter { !$0.isRestricted }.map { ($0.id, $0.updatedAt) }, uniquingKeysWith: max)
        for item in visible where result.versions[item.novelId] == nil {
            if let version = versions[item.novelId] {
                result.versions[item.novelId] = version
            } else if let detail = await read(Novel.self, key: "detail-" + item.novelId),
                      detail.id == item.novelId, !detail.isRestricted || ContentAccessStore.shared.mode == "adult" {
                result.versions[item.novelId] = detail.updatedAt
            }
            guard isCurrent, !Task.isCancelled else { return nil }
        }
        return result
    }

    // A filtered shelf page can omit favorites without invalidating their cover versions.
    func saveRecent(_ recent: RecentSnapshot, on disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.saveRecent(recent, namespace: namespace, started: started)
    }

    func recordReading(_ item: RecentItem, version: Int64?, on disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.recordReading(item, version: version, namespace: namespace, started: started)
    }

    static let bookmarksKey = "bookmarks"
    static let thoughtsKey = "my-thoughts"

    // 同一条记录可能在两种模式中都可见。写入后不能将当前模式的完整列表复制给另一模式。
    func invalidateLibrary(_ key: String, on disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.invalidateLibrary(key, namespaces: [namespace, otherModeNamespace], now: Date())
    }

    func confirmMessagesRead(id: String?, count: Int, on disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.confirmMessagesRead(namespace: namespace, other: otherModeNamespace, id: id, count: count, now: Date())
    }

    func updateBookmarks(novelID: String, chapterID: String, saved: ReaderBookmark?,
                         on disk: ChapterDiskCache = ReaderSnapshot.disk) async {
        await disk.updateBookmarks(namespace: namespace, other: otherModeNamespace,
                                   novelID: novelID, chapterID: chapterID, saved: saved, now: Date())
    }

    static func statsKey(_ period: ReadingStatPeriod, start: Int64, customEnd: Date = Date()) -> String {
        // 服务端查询的结束时间会被截到当前毫秒，不能直接用作当前周期的键。
        let key = "\(period.rawValue)-\(start)"
        guard period == .custom else { return key }
        let day = ReadingStatPeriod.calendar.startOfDay(for: customEnd)
        return "\(key)-\(Int64(day.timeIntervalSince1970))"
    }
}

private struct SnapshotRecord<Value: Codable>: Codable {
    let started: Date
    // 空值仅保留失效时间，防止变更前发出的请求重新写回旧内容。
    let value: Value?
}

private extension ChapterDiskCache {
    func saveRecent(_ recent: RecentSnapshot, namespace: String, started: Date) {
        let key = ReaderSnapshot.recentKey
        var merged = recent
        if let saved = readSnapshot(RecentSnapshot.self, key: key, namespace: namespace, now: started) {
            for item in recent.items where merged.versions[item.novelId] == nil {
                merged.versions[item.novelId] = saved.versions[item.novelId]
            }
        }
        saveSnapshot(merged, key: key, namespace: namespace, started: started)
    }

    // 在磁盘 actor 内合并，避免两个快速切章任务互相覆盖。
    func recordReading(_ item: RecentItem, version: Int64?, namespace: String, started: Date) {
        let key = ReaderSnapshot.recentKey
        var recent = readSnapshot(RecentSnapshot.self, key: key, namespace: namespace, now: started)
            ?? RecentSnapshot(BookshelfResponse(favorites: [], recent: [], thoughts: []))
        if let old = recent.items.first(where: { $0.novelId == item.novelId }),
           old.updatedAt > item.updatedAt || (old.asNovel.isRestricted && !item.asNovel.isRestricted) { return }
        recent.items.removeAll { $0.novelId == item.novelId }
        recent.items.insert(item, at: 0)
        if let version { recent.versions[item.novelId] = version }
        saveSnapshot(recent, key: key, namespace: namespace, started: started)
    }

    func invalidateLibrary(_ key: String, namespaces: [String], now: Date) {
        guard let marker = try? JSONEncoder().encode(SnapshotRecord<String>(started: now, value: nil)) else { return }
        for namespace in namespaces {
            remove(key, scope: namespace)
            store(marker, for: key, scope: namespace)
        }
    }

    // 服务端确认后原子更新两个筛选及角标，另一模式的可见集合可能不同，只标记失效。
    func confirmMessagesRead(namespace: String, other: String, id: String?, count: Int, now: Date) {
        for onlyUnread in [false, true] {
            let key = LibraryMessagePage.key(onlyUnread)
            var page = readSnapshot(LibraryMessagePage.self, key: key, namespace: namespace, now: now)
            invalidateLibrary(key, namespaces: [namespace, other], now: now)
            if onlyUnread && id == nil { page = LibraryMessagePage(items: [], unread: 0, hasMore: false) }
            guard var page else { continue }
            page.confirmRead(id: id, onlyUnread: onlyUnread, at: now.timeIntervalSince1970 * 1000)
            page.unread = count
            saveSnapshot(page, key: key, namespace: namespace, started: now)
        }
        invalidateLibrary(LibraryMessagePage.badge, namespaces: [namespace, other], now: now)
        saveSnapshot(count, key: LibraryMessagePage.badge, namespace: namespace, started: now)
    }

    func updateBookmarks(namespace: String, other: String, novelID: String, chapterID: String,
                         saved: ReaderBookmark?, now: Date) {
        let key = ReaderSnapshot.bookmarksKey
        let existing = readSnapshot([ReaderBookmark].self, key: key, namespace: namespace, now: now)
        invalidateLibrary(key, namespaces: [namespace, other], now: now)
        guard var items = existing else { return }
        items.removeAll { $0.novelId == novelID && $0.chapterId == chapterID }
        if let saved { items.insert(saved, at: 0) }
        saveSnapshot(items, key: key, namespace: namespace, started: now)
    }

    func readSnapshot<T: Codable>(_ type: T.Type, key: String, namespace: String, now: Date) -> T? {
        guard let bytes = data(for: key, scope: namespace) else { return nil }
        guard let record = try? JSONDecoder().decode(SnapshotRecord<T>.self, from: bytes),
              now.timeIntervalSince(record.started) < 7 * 86400 else {
            remove(key, scope: namespace)
            return nil
        }
        return record.value
    }

    // 发现、书架和我的共用续读记录，较早发出的请求不能覆盖较新的结果。
    func saveSnapshot<T: Codable>(_ value: T, key: String, namespace: String, started: Date) {
        guard !Task.isCancelled else { return }
        if let bytes = data(for: key, scope: namespace),
           let prior = try? JSONDecoder().decode(SnapshotRecord<T>.self, from: bytes),
           prior.started > started { return }
        let record = SnapshotRecord<T>(started: started, value: value)
        guard let bytes = try? JSONEncoder().encode(record) else { return }
        store(bytes, for: key, scope: namespace)
    }
}

extension ReaderSnapshot {
    static func pageKey(_ list: String, query: [String], page: Int, after id: String?) -> String {
        ([list, String(page), id ?? ""] + query).map { "\($0.utf8.count):\($0)" }.joined()
    }

    static func accessDenied(_ error: Error) -> Bool {
        guard let error = error as? APIError else { return false }
        switch error {
        case .unauthorized, .http(401, _), .http(403, _): return true
        default: return false
        }
    }
}

/// /bookshelf 的 recent 不随收藏分页或筛选变化，三个入口共享一份，不缓存想法正文。
struct RecentSnapshot: Codable {
    var items: [RecentItem]
    var versions: [String: Int64]

    init(_ response: BookshelfResponse) {
        items = response.recent
        let ids = Set(items.map(\.novelId))
        versions = Dictionary(response.favorites.filter { ids.contains($0.novelId) }
            .map { ($0.novelId, $0.novelUpdatedAt) }, uniquingKeysWith: max)
    }

    @MainActor var visible: [RecentItem] {
        let progress = ReaderProgressStore.shared
        return items.compactMap { item -> RecentItem? in
            guard ContentAccessStore.shared.mode == "adult" || !item.asNovel.isRestricted else { return nil }
            let local = progress.latestBody(for: item.novelId)
            let deleted = progress.deletedAt(for: item.novelId)
            if let local, local.clientUpdatedAt > max(item.updatedAt, deleted),
               local.chapterOrder > 0, !local.chapterTitle.isEmpty {
                return RecentItem(novelId: item.novelId, chapterId: local.chapterId, novelTitle: item.novelTitle,
                                  chapterTitle: local.chapterTitle, chapterOrder: local.chapterOrder,
                                  scrollPercent: local.scrollPercent, updatedAt: local.clientUpdatedAt,
                                  contentRating: item.contentRating)
            }
            return deleted >= item.updatedAt ? nil : item
        }.sorted { $0.updatedAt > $1.updatedAt }
    }
}
