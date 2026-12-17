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
}
