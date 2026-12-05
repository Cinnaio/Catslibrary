import XCTest
@testable import Catslibrary

final class AdminFollowupDecodingTests: XCTestCase {
    private let legacy = #"{"enabled":false,"intervalHours":6,"nextCheckAt":0,"checkedAt":0,"result":"idle","message":"","addedCount":0,"hasConfig":true,"ongoing":true}"#

    func testOlderServerPreservesSettingsWithoutClaimingAnEmptyPathHistory() throws {
        let value = try JSONDecoder().decode(NovelFollowup.self, from: Data(legacy.utf8))
        XCTAssertNil(value.paths)
        XCTAssertNil(value.backupLabel)
        XCTAssertFalse(value.isRunning)
        XCTAssertTrue(value.hasConfig)
    }

    func testBackupKeepsRefreshingAfterPrimaryHasCompleted() throws {
        var payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(legacy.utf8)) as? [String: Any])
        payload["result"] = "success"
        payload["backupRunning"] = true
        payload["paths"] = []
        let value = try JSONDecoder().decode(NovelFollowup.self, from: JSONSerialization.data(withJSONObject: payload))
        XCTAssertTrue(value.isRunning)
        XCTAssertEqual(value.paths?.count, 0)
    }

    func testEachSourceRetainsItsChaptersAndLibraryCountsTheirSum() throws {
        let path = try decodePath(backupStatus: "added", backupCount: 2)
        XCTAssertEqual(path.primary.chapters.first?.order, 101)
        XCTAssertEqual(path.backup.chapters.first?.order, 102)
        XCTAssertEqual(path.addedCount, 3)
        XCTAssertEqual(path.libraryStatusLabel, "本次入库 3 章")
        XCTAssertFalse(path.isRunning)
        XCTAssertFalse(path.taskAvailable)
    }

    func testWaitingBackupAndManualReviewHaveDifferentCompletionStates() throws {
        let waiting = try decodePath(backupStatus: "waiting", backupCount: 0)
        XCTAssertTrue(waiting.isRunning)
        XCTAssertEqual(waiting.backupStatusLabel, "等待检查目录")
        XCTAssertEqual(waiting.libraryStatusLabel, "更新进行中")
        let review = try decodePath(backupStatus: "review", backupCount: 0, previewID: "preview-1")
        XCTAssertFalse(review.isRunning)
        XCTAssertTrue(review.backup.needsReview)
        XCTAssertEqual(review.backup.previewId, "preview-1")
        XCTAssertEqual(review.addedCount, 1)
    }

    func testWithdrawnBackupDoesNotCountPreviouslyImportedChapters() throws {
        let path = try decodePath(backupStatus: "rolled-back", backupCount: 2)
        XCTAssertEqual(path.addedCount, 1)
        XCTAssertEqual(path.backupStatusLabel, "本批次已撤回")
    }

    private func decodePath(backupStatus: String, backupCount: Int, previewID: String? = nil) throws -> NovelFollowupPath {
        var backup: [String: Any] = [
            "label": "蓝奏共享目录", "status": backupStatus, "addedCount": backupCount,
            "chapters": [["order": 102, "title": "备用源补章"]],
        ]
        if let previewID { backup["previewId"] = previewID }
        let payload: [String: Any] = [
            "jobId": "job-1", "startedAt": 1796479263000 as Int64, "taskAvailable": false,
            "primary": ["label": "example.com", "status": "completed", "message": "", "addedCount": 1,
                        "chapters": [["order": 101, "title": "网页新章"]]],
            "backup": backup,
        ]
        return try JSONDecoder().decode(NovelFollowupPath.self, from: JSONSerialization.data(withJSONObject: payload))
    }
}
