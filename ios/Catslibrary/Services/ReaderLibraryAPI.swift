import Foundation
import Observation

struct ReaderBookmark: Codable, Identifiable {
    let id: String
    let novelId: String
    let novelTitle: String
    let chapterId: String
    let chapterTitle: String
    let chapterOrder: Int
    let note: String
    let timestamp: Int64
}

struct ReaderBookmarksResponse: Decodable { let bookmarks: [ReaderBookmark] }
private struct ReaderBookmarkResponse: Decodable { let bookmark: ReaderBookmark }
private struct BookmarkKey: Encodable { let novelId: String; let chapterId: String }
private struct BookmarkWrite: Encodable { let novelId: String; let chapterId: String; let note: String }

/// 不把书架响应中的收藏、续读一并持久化。分页偏移按服务端返回的原始行数计算。
struct ThoughtHistory: Codable {
    var items: [ThoughtItem] = []
    var offset = 0
    var hasMore = true
    private(set) var total: Int?

    func covers(_ preview: ThoughtHistory) -> Bool {
        items.count > preview.items.count && preview.hasMore && total == preview.total
            && items.prefix(preview.items.count).elementsEqual(preview.items)
    }

    mutating func append(_ response: BookshelfResponse, limit: Int) {
        var seen = Set(items.map(\.id))
        items += response.thoughts.filter { seen.insert($0.id).inserted }
        offset += response.thoughts.count
        total = response.totals?.thoughts
        hasMore = !response.thoughts.isEmpty &&
            (total.map { offset < $0 } ?? (response.thoughts.count == limit))
    }
}

@MainActor @Observable
final class LibraryChanges {
    static let bookmarks = LibraryChanges()
    static let thoughts = LibraryChanges()
    private var version = UUID()
    var scope: [UUID] { [ContentAccessStore.shared.revision, version] }

    func didChange() { version = UUID() }
}

/// Atomic writes preserve changes made by the other client. PUT replaces the complete library and must not be used here.
@MainActor
enum ReaderLibraryAPI {
    static func bookmarks() async throws -> [ReaderBookmark] {
        let cache = ReaderSnapshot()
        let scope = LibraryChanges.bookmarks.scope
        do {
            let response: ReaderBookmarksResponse = try await APIClient.shared.getReader(
                "/api/bookmarks", auth: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard scope == LibraryChanges.bookmarks.scope, cache?.isCurrent != false else { throw CancellationError() }
            await cache?.save(response.bookmarks, key: ReaderSnapshot.bookmarksKey)
            guard scope == LibraryChanges.bookmarks.scope, cache?.isCurrent != false else { throw CancellationError() }
            return response.bookmarks
        } catch {
            if ReaderSnapshot.accessDenied(error) { await cache?.invalidateLibrary(ReaderSnapshot.bookmarksKey) }
            throw error
        }
    }

    static func thoughts(limit: Int, offset: Int) async throws -> BookshelfResponse {
        try await APIClient.shared.getReader(
            "/api/bookshelf?limit=\(limit)&offset=\(offset)", auth: true, timeout: ReaderSnapshot.refreshTimeout
        )
    }

    static func recentThoughts() async throws -> [ThoughtItem] {
        let cache = ReaderSnapshot()
        let scope = LibraryChanges.thoughts.scope
        do {
            let result = try await thoughts(limit: 3, offset: 0)
            let previous = await cache?.read(ThoughtHistory.self, key: ReaderSnapshot.thoughtsKey)
            guard !Task.isCancelled, scope == LibraryChanges.thoughts.scope,
                  cache?.isCurrent != false else { throw CancellationError() }
            var preview = ThoughtHistory()
            preview.append(result, limit: 3)
            // 摘录刷新不能缩短已浏览的历史，也不能延长未重新验证的后续页的有效期。
            if previous?.covers(preview) == true { return preview.items }
            await cache?.save(preview, key: ReaderSnapshot.thoughtsKey)
            return preview.items
        } catch {
            if ReaderSnapshot.accessDenied(error) { await cache?.invalidateLibrary(ReaderSnapshot.thoughtsKey) }
            throw error
        }
    }

    static func save(novelID: String, chapterID: String, note: String) async throws -> ReaderBookmark {
        guard let token = APIClient.shared.token else { throw APIError.unauthorized }
        let cache = ReaderSnapshot()
        let body = try APIClient.shared.jsonBody(BookmarkWrite(novelId: novelID, chapterId: chapterID, note: note))
        let response: ReaderBookmarkResponse = try await APIClient.shared.request(
            "POST", "/api/bookmarks", body: body, auth: true, expectedToken: token
        )
        await cache?.updateBookmarks(novelID: novelID, chapterID: chapterID, saved: response.bookmark)
        LibraryChanges.bookmarks.didChange()
        return response.bookmark
    }

    static func remove(novelID: String, chapterID: String) async throws {
        guard let token = APIClient.shared.token else { throw APIError.unauthorized }
        let cache = ReaderSnapshot()
        let body = try APIClient.shared.jsonBody(BookmarkKey(novelId: novelID, chapterId: chapterID))
        let _: EmptyResponse = try await APIClient.shared.request(
            "DELETE", "/api/bookmarks", body: body, auth: true, expectedToken: token
        )
        await cache?.updateBookmarks(novelID: novelID, chapterID: chapterID, saved: nil)
        LibraryChanges.bookmarks.didChange()
    }
}
