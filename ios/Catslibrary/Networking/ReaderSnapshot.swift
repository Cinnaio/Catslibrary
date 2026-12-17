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
        let identity = [site, account, token, mode].map { "\($0.utf8.count):\($0)" }.joined()
        namespace = Data(SHA256.hash(data: Data(identity.utf8))).base64EncodedString()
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
}

private struct SnapshotRecord<Value: Codable>: Codable {
    let started: Date
    let value: Value
}

private extension ChapterDiskCache {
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
        let record = SnapshotRecord(started: started, value: value)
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
    let items: [RecentItem]
    let versions: [String: Int64]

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
