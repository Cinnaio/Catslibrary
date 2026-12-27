import XCTest
@testable import Catslibrary

final class EditingProtectionTests: XCTestCase {
    func testChapterDraftIsolationAndCleanup() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        func file(_ site: String, _ user: String, _ novel: String, _ chapter: String?) throws -> ChapterDraftFile {
            try XCTUnwrap(ChapterDraftFile(site: site, user: user, novel: novel, chapter: chapter, directory: directory))
        }
        let current = try file("site", "author", "novel", "chapter")
        let draft = ChapterEditDraft(order: 3, title: "第三章", content: String(repeating: "第一行\n🐾", count: 2000), revision: "v1")
        try current.write(draft)
        XCTAssertEqual(try file("site", "author", "novel", "chapter").read(), draft)
        XCTAssertNil(try file("other", "author", "novel", "chapter").read())
        XCTAssertNil(try file("site", "other", "novel", "chapter").read())
        XCTAssertNil(try file("site", "author", "other", "chapter").read())
        XCTAssertNil(try file("site", "author", "novel", "other").read())
        XCTAssertNil(try file("site", "author", "novel", nil).read())
        XCTAssertNil(ChapterDraftFile(site: "site", user: "", novel: "novel", chapter: nil))
        try current.write(nil)
        XCTAssertNil(try current.read())
    }

    func testConflictKeepsLocalChangesAndRemoteAdditions() {
        let original = ShelfEntryDraft(note: "旧理由", groups: ["A", "B"])
        let remote = ShelfEntryDraft(note: "另一台设备", groups: ["A", "C"])
        var input = ShelfEntryDraft(note: "本机草稿", groups: ["B", "D", "已删除"])
        let available: Set<String> = ["A", "B", "C", "D"]
        XCTAssertEqual(input.reconciled(from: original, with: remote, available: available),
                       ShelfEntryDraft(note: "本机草稿", groups: ["C", "D"]))
        input.note = original.note
        XCTAssertEqual(input.reconciled(from: original, with: remote, available: available).note, remote.note)
    }

    func testServerLengthBoundary() {
        let valid = String(repeating: "🐾", count: 10) + String(repeating: "字", count: 280)
        XCTAssertFalse(ThoughtTextLimit.exceeds(valid))
        XCTAssertTrue(ThoughtTextLimit.exceeds(valid + "尾"))
        XCTAssertTrue(ThoughtTextLimit.exceeds(valid + "这里不能静默丢失文字"))
        XCTAssertFalse(ThoughtTextLimit.exceeds(String(repeating: "字", count: 300)))
    }

    func testMetadataPreservesWholeCharacters() {
        XCTAssertEqual(ThoughtTextLimit.metadata("猫🐾字", maximum: 2), "猫")
        XCTAssertEqual(ThoughtTextLimit.metadata("猫🐾字", maximum: 3), "猫🐾")
        XCTAssertEqual(ThoughtTextLimit.metadata("猫👨‍👩‍👧‍👦", maximum: 6), "猫")
    }
}
