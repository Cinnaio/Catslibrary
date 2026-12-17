import Foundation
import XCTest
import CatslibraryCore
@testable import Catslibrary

final class ReaderSnapshotTests: XCTestCase {
    private func scope(site: String = "site", account: String = "reader", token: String = "session",
                       mode: String = "safe", at seconds: TimeInterval = 0) -> ReaderSnapshot {
        ReaderSnapshot(site: site, account: account, token: token, mode: mode, revision: UUID(),
                       started: Date(timeIntervalSince1970: seconds))
    }

    func testRestartIsolationExpiryAndClear() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = ChapterDiskCache(directoryURL: root)
        await scope().save(["第一本"], key: "list", to: disk)
        let reopened = ChapterDiskCache(directoryURL: root)
        for other in [scope(site: "other"), scope(account: "another"), scope(token: "new"), scope(mode: "adult")] {
            let value = await other.read([String].self, key: "list", from: reopened)
            XCTAssertNil(value)
        }
        let cached = await scope(at: 100).read([String].self, key: "list", from: reopened)
        XCTAssertEqual(cached, ["第一本"])
        let expired = await scope(at: 7 * 86400).read([String].self, key: "list", from: reopened)
        XCTAssertNil(expired)
        await scope().save("test", key: "text", to: reopened)
        await reopened.removeAll()
        let cleared = await scope().read(String.self, key: "text", from: reopened)
        XCTAssertNil(cleared)
    }

    func testLateResponseCannotRestoreRemovedRecentItem() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = ChapterDiskCache(directoryURL: root)
        await scope(at: 20).save([String](), key: "recent", to: disk)
        await scope(at: 10).save(["removed"], key: "recent", to: disk)
        let latest = await scope(at: 30).read([String].self, key: "recent", from: disk)
        XCTAssertEqual(latest, [])
    }

    func testCacheKeysDistinguishPageBoundaryAndSearchFields() {
        let key = ReaderSnapshot.pageKey("shelf", query: ["a:b", "c"], page: 50, after: "1")
        XCTAssertNotEqual(key, ReaderSnapshot.pageKey("shelf", query: ["a", "b:c"], page: 50, after: "1"))
        XCTAssertNotEqual(key, ReaderSnapshot.pageKey("shelf", query: ["a:b", "c"], page: 50, after: "2"))
        XCTAssertNotEqual(key, ReaderSnapshot.pageKey("shelf", query: ["a:b", "c"], page: 100, after: "1"))
    }

    func testStatisticsKeysFollowCalendarBoundariesAndKeepWeeklyCompatibility() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let day = ReadingStatPeriod.calendar.startOfDay(for: now)
        func key(_ period: ReadingStatPeriod, at date: Date, end: Date) -> String {
            let range = period.range(now: date, customStart: day, customEnd: end)
            return ReaderSnapshot.statsKey(period, start: range.start, customEnd: end)
        }
        let morning = day.addingTimeInterval(3600)
        let evening = day.addingTimeInterval(72000)
        let tomorrow = morning.addingTimeInterval(86400)
        let keys = ReadingStatPeriod.allCases.map { key($0, at: morning, end: morning) }
        XCTAssertEqual(Set(keys).count, ReadingStatPeriod.allCases.count)
        for period in ReadingStatPeriod.allCases {
            XCTAssertEqual(key(period, at: morning, end: morning), key(period, at: evening, end: evening))
        }
        XCTAssertEqual(key(.week, at: morning, end: morning), "week-\(ReadingStatPeriod.week.range(now: morning).start)")
        XCTAssertNotEqual(key(.custom, at: tomorrow, end: evening), key(.custom, at: tomorrow, end: tomorrow))
        XCTAssertNotEqual(key(.seven, at: morning, end: morning), key(.seven, at: tomorrow, end: tomorrow))
        XCTAssertEqual(key(.all, at: morning, end: morning), key(.all, at: tomorrow, end: tomorrow))
    }

    func testThoughtPreviewPreservesPagesAndRawOffset() {
        func page(_ ids: [String], total: Int) -> BookshelfResponse {
            let items = ids.map {
                ThoughtItem(id: $0, novelId: "n", chapterId: "c", novelTitle: nil, chapterTitle: nil,
                            selectedText: "", thoughtText: $0, createdAt: 1)
            }
            return BookshelfResponse(favorites: [], recent: [], thoughts: items,
                                     totals: BookshelfTotals(favorites: 0, thoughts: total))
        }
        var preview = ThoughtHistory()
        preview.append(page(["a", "b", "c"], total: 5), limit: 3)
        var history = preview
        history.append(page(["c", "d"], total: 5), limit: 2)
        XCTAssertEqual(history.items.map(\.id), ["a", "b", "c", "d"])
        XCTAssertEqual(history.offset, 5)
        XCTAssertFalse(history.hasMore)
        XCTAssertTrue(history.covers(preview))
        var changed = ThoughtHistory()
        changed.append(page(["a", "b", "c"], total: 4), limit: 3)
        XCTAssertFalse(history.covers(changed))
    }

    func testMutationBlocksLateWritesInBothModesAndPreservesOtherAccounts() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = ChapterDiskCache(directoryURL: root)
        let key = ReaderSnapshot.thoughtsKey
        let other = scope(account: "other")
        await other.save(["other"], key: key, to: disk)
        await scope().invalidateLibrary(key, on: disk)
        for old in [scope(), scope(mode: "adult")] {
            await old.save(["removed"], key: key, to: disk)
            let actual = await old.read([String].self, key: key, from: disk)
            XCTAssertNil(actual)
        }
        let separate = await other.read([String].self, key: key, from: disk)
        XCTAssertEqual(separate, ["other"])
    }

    func testConfirmedBookmarkEditsAndRemovalUpdateOnlyExistingLists() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = ChapterDiskCache(directoryURL: root)
        let key = ReaderSnapshot.bookmarksKey
        let cache = scope(at: Date().timeIntervalSince1970)
        let bookmark = ReaderBookmark(id: "b", novelId: "n", novelTitle: "书", chapterId: "c", chapterTitle: "章",
                                      chapterOrder: 1, note: "备注", timestamp: 1)
        await cache.save([ReaderBookmark](), key: key, to: disk)
        await cache.updateBookmarks(novelID: "n", chapterID: "c", saved: bookmark, on: disk)
        let changed = await cache.read([ReaderBookmark].self, key: key, from: disk)
        XCTAssertEqual(changed?.first?.note, "备注")
        await cache.updateBookmarks(novelID: "n", chapterID: "c", saved: nil, on: disk)
        await cache.save([bookmark], key: key, to: disk)
        let removed = await cache.read([ReaderBookmark].self, key: key, from: disk)
        XCTAssertEqual(removed?.count, 0)
        let adult = scope(mode: "adult", at: Date().timeIntervalSince1970)
        let hidden = await adult.read([ReaderBookmark].self, key: key, from: disk)
        XCTAssertNil(hidden)
    }
}
