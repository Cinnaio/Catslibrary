import Foundation
import XCTest
import SwiftUI
@testable import Catslibrary

@MainActor
final class OfflineReadingStoreTests: XCTestCase {
    func testColdStartNeedsMatchingSessionAndLogoutClearsFallback() async throws {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = OfflineReadingStore(defaults: defaults)
        first.activate(userID: "reader", token: "original")
        let reopened = OfflineReadingStore(defaults: defaults)
        XCTAssertNil(reopened.activateLastKnownAccountForOffline(token: "different"))
        XCTAssertFalse(reopened.isOfflineSession)
        XCTAssertEqual(reopened.activateLastKnownAccountForOffline(token: "original"), "reader")
        XCTAssertTrue(reopened.isOfflineSession)
        reopened.activate(userID: "reader", token: "rotated")
        XCTAssertFalse(reopened.isOfflineSession)
        reopened.deactivate(clearOfflineFallback: true)
        XCTAssertNil(reopened.activateLastKnownAccountForOffline(token: "rotated"))
    }

    func testOfflineShelfKeepsReadingOrderAndFiltersRestrictedCopies() async {
        func book(_ id: String, _ title: String, restricted: Bool = false) -> Novel {
            Novel(id: id, title: title, author: "", description: "", coverUrl: "", categories: [],
                  status: "", sourceUrl: "", chapterCount: 0, remoteChapterCount: 0, updateCheckedAt: 0,
                  createdAt: 0, updatedAt: 0, contentRating: restricted ? "restricted" : "general")
        }
        let result = LocalLibrary.merge(
            recent: [book("a", "旧标题"), book("b", "旧副本")],
            saved: [book("c", "已下载"), book("a", "完整资料"), book("b", "已限制", restricted: true)]
        )
        XCTAssertEqual(result.map(\.title), ["完整资料", "已下载"])
        let matches = LocalLibrary.filter(result + [book("d", "受限资料", restricted: true)],
                                          query: ["资料", "", "", "title"])
        XCTAssertEqual(matches.map(\.id), ["a"])
        XCTAssertTrue(LocalLibrary.filter(result, query: ["", "历史", "", "updated_at"]).isEmpty)
    }

    func testPartialRemovalRetainsOnlyFailedChaptersAndRetryDoesNotRepeatSuccesses() async throws {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var attempts: [String: Int] = [:]
        let store = OfflineReadingStore(defaults: defaults, removeChapter: { id, _ in
            attempts[id, default: 0] += 1
            return id != "A2" || attempts[id] == 2
        }, downloadChapter: { _, _ in }, hasChapter: { _, _ in true })
        store.activate(userID: "alice")
        for id in ["A", "B", "C"] {
            let novel = Novel(id: id, title: id, author: "", description: "", coverUrl: "",
                              categories: [], status: "", sourceUrl: "", chapterCount: 2,
                              remoteChapterCount: 2, updateCheckedAt: 0, createdAt: 0, updatedAt: 0)
            for order in 1...2 {
                await store.download(novel: novel, chapter: ChapterMeta(id: id + String(order), novelId: id,
                    title: "", order: order, wordCount: 1, sourceUrl: "", createdAt: 0))
            }
        }
        let first = await store.removeBooks(novelIDs: ["A", "B"])
        XCTAssertFalse(first)
        let reopened = OfflineReadingStore(defaults: defaults)
        reopened.activate(userID: "alice")
        XCTAssertEqual(reopened.chapters(for: "A").map(\.id), ["A2"])
        XCTAssertTrue(reopened.chapters(for: "B").isEmpty)
        XCTAssertEqual(reopened.chapters(for: "C").count, 2)
        let retry = await store.removeBooks(novelIDs: ["A"])
        XCTAssertTrue(retry)
        XCTAssertEqual(attempts, ["A1": 1, "A2": 2, "B1": 1, "B2": 1])
        XCTAssertEqual(store.books.map(\.id), ["C"])
    }

    func testChecksOnlySavedChaptersAndDownloadsOnlyTheChangedBody() async {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let novel = Novel(id: "book", title: "测试", author: "", description: "", coverUrl: "",
                          categories: [], status: "", sourceUrl: "", chapterCount: 3,
                          remoteChapterCount: 3, updateCheckedAt: 0, createdAt: 0, updatedAt: 0)
        let catalog = (1...3).map { ChapterMeta(id: "c\($0)", novelId: novel.id, title: "第\($0)章", order: $0,
                                              wordCount: 10, sourceUrl: "", createdAt: 0, contentRevision: 1) }
        var disk = [String: Int]()
        var downloads = [String]()
        let store = OfflineReadingStore(defaults: defaults, preserveChapter: { id, _ in disk[id] != nil },
            downloadChapter: { id, _ in downloads.append(id); disk[id] = 1 },
            hasChapter: { id, _ in disk[id] != nil },
            savedBodyRevision: { id, _ in disk[id] },
            fetchDirectory: { _ in catalog })
        store.activate(userID: "alice")
        await store.downloadAll(novel: novel, chapters: Array(catalog.prefix(2)))
        disk["c2"] = 0
        downloads.removeAll()
        await store.updateDownloadedChapters(for: novel)
        XCTAssertEqual(downloads, ["c2"])
        XCTAssertEqual(store.chapters(for: novel.id).map(\.id), ["c1", "c2"])
    }

    func testRefreshCannotRestoreAChapterDeletedDuringFileValidation() async throws {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let novel = Novel(id: "book", title: "测试", author: "", description: "", coverUrl: "",
                          categories: [], status: "", sourceUrl: "", chapterCount: 1,
                          remoteChapterCount: 1, updateCheckedAt: 0, createdAt: 0, updatedAt: 0)
        let chapter = ChapterMeta(id: "chapter", novelId: "book", title: "第一章", order: 1,
                                  wordCount: 10, sourceUrl: "", createdAt: 0)
        let book = OfflineReadingStore.DownloadedBook(novel: novel, chapters: [chapter], updatedAt: 1)
        let account = Data("alice".utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
        defaults.set(try JSONEncoder().encode([book]), forKey: "catslibrary.offlineReading.user.v2.\(account)")
        let validationStarted = expectation(description: "refresh is waiting for the disk actor")
        var validation: CheckedContinuation<Bool, Never>?
        let store = OfflineReadingStore(defaults: defaults, preserveChapter: { _, _ in
            await withCheckedContinuation { continuation in
                validation = continuation
                validationStarted.fulfill()
            }
        }, removeChapter: { _, _ in true })
        store.activate(userID: "alice")
        let refresh = Task { await store.refresh() }
        await fulfillment(of: [validationStarted], timeout: 1)
        guard let validation else {
            refresh.cancel()
            return
        }
        let removed = await store.remove(novelID: "book", chapterID: "chapter")
        XCTAssertTrue(removed)
        validation.resume(returning: true)
        await refresh.value
        XCTAssertTrue(store.books.isEmpty)
        let reopened = OfflineReadingStore(defaults: defaults)
        reopened.activate(userID: "alice")
        XCTAssertTrue(reopened.books.isEmpty)
    }

    func testRemoveAllWaitsForInflightWritesAndStopsBatchAndSingleDownloads() async throws {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let novel = Novel(id: "book", title: "测试", author: "", description: "", coverUrl: "",
                          categories: [], status: "", sourceUrl: "", chapterCount: 3,
                          remoteChapterCount: 3, updateCheckedAt: 0, createdAt: 0, updatedAt: 0)
        let chapters = (1...3).map { ChapterMeta(id: "c\($0)", novelId: "book", title: "第\($0)章", order: $0,
                                                wordCount: 10, sourceUrl: "", createdAt: 0) }
        let started = expectation(description: "both disk writes started")
        started.expectedFulfillmentCount = 2
        let cancelled = expectation(description: "both pending writes were cancelled")
        cancelled.expectedFulfillmentCount = 2
        var writes: [CheckedContinuation<Void, Never>] = []
        var disk: Set<String> = []
        var calls: [String] = []
        var holdWrites = true
        let store = OfflineReadingStore(defaults: defaults,
            preserveChapter: { id, _ in disk.contains(id) },
            removeChapter: { id, _ in disk.remove(id); return true },
            downloadChapter: { id, _ in
                calls.append(id)
                if holdWrites {
                    await withTaskCancellationHandler {
                        await withCheckedContinuation { continuation in
                            writes.append(continuation)
                            started.fulfill()
                        }
                    } onCancel: {
                        cancelled.fulfill()
                    }
                }
                // Simulate a disk actor already writing: cancellation cannot undo this write.
                disk.insert(id)
            },
            hasChapter: { id, _ in disk.contains(id) })
        store.activate(userID: "alice")
        let batch = Task { await store.downloadAll(novel: novel, chapters: Array(chapters.prefix(2))) }
        let single = Task { await store.download(novel: novel, chapter: chapters[2]) }
        await fulfillment(of: [started], timeout: 1)
        var clearFinished = false
        let clear = Task { let result = await store.removeAll(); clearFinished = true; return result }
        await fulfillment(of: [cancelled], timeout: 1)
        XCTAssertTrue(store.isRemovingAll)
        XCTAssertFalse(clearFinished)
        await store.download(novel: novel, chapter: chapters[1])
        await store.downloadAll(novel: novel, chapters: [chapters[1]])
        XCTAssertEqual(Set(calls), ["c1", "c3"])
        writes.forEach { $0.resume() }
        let removed = await clear.value
        await batch.value
        await single.value
        XCTAssertTrue(removed)
        XCTAssertTrue(disk.isEmpty)
        XCTAssertTrue(store.books.isEmpty)
        XCTAssertFalse(store.isBatchDownloading)
        XCTAssertTrue(store.downloadingChapterIDs.isEmpty)
        let reopened = OfflineReadingStore(defaults: defaults)
        reopened.activate(userID: "alice")
        XCTAssertTrue(reopened.books.isEmpty)
        // A later, intentional download is allowed after clearing completes.
        holdWrites = false
        await store.download(novel: novel, chapter: chapters[1])
        XCTAssertTrue(store.isDownloaded("c2"))
        XCTAssertEqual(disk, ["c2"])
    }

    func testClearAllCannotClearAnAccountActivatedWhileWaitingForDownload() async throws {
        let suite = "OfflineReadingStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let novel = Novel(id: "book", title: "测试", author: "", description: "", coverUrl: "",
                          categories: [], status: "", sourceUrl: "", chapterCount: 1,
                          remoteChapterCount: 1, updateCheckedAt: 0, createdAt: 0, updatedAt: 0)
        let chapter = ChapterMeta(id: "c1", novelId: "book", title: "第一章", order: 1,
                                  wordCount: 10, sourceUrl: "", createdAt: 0)
        let started = expectation(description: "alice download started")
        let cancelled = expectation(description: "alice pending write was cancelled")
        var write: CheckedContinuation<Void, Never>?
        var removedUsers: [String] = []
        let store = OfflineReadingStore(defaults: defaults,
            preserveChapter: { _, _ in true },
            removeChapter: { _, user in removedUsers.append(user); return true },
            downloadChapter: { _, user in
                if user == "alice" {
                    await withTaskCancellationHandler {
                        await withCheckedContinuation { write = $0; started.fulfill() }
                    } onCancel: {
                        cancelled.fulfill()
                    }
                }
            }, hasChapter: { _, _ in true })
        store.activate(userID: "alice")
        let download = Task { await store.download(novel: novel, chapter: chapter) }
        await fulfillment(of: [started], timeout: 1)
        let clear = Task { await store.removeAll() }
        await fulfillment(of: [cancelled], timeout: 1)
        XCTAssertTrue(store.isRemovingAll)
        store.activate(userID: "bob")
        await store.download(novel: novel, chapter: chapter)
        write?.resume()
        let result = await clear.value
        await download.value
        XCTAssertFalse(result)
        XCTAssertEqual(store.activeUserID, "bob")
        XCTAssertTrue(store.isDownloaded("c1"))
        XCTAssertTrue(removedUsers.isEmpty)
    }

}
