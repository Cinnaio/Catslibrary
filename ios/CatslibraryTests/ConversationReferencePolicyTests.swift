import XCTest
@testable import Catslibrary

final class ConversationReferencePolicyTests: XCTestCase {
    func testUsesFirstNonblankLine() {
        XCTAssertEqual(ConversationReferencePolicy.title(for: " \n  伞下\n巷口起雨"), "伞下")
        XCTAssertEqual(ConversationReferencePolicy.title(for: "  \n\t"), "")
    }

    func testTitleRespectsCharacterAndServerLimits() {
        XCTAssertEqual(ConversationReferencePolicy.title(for: String(repeating: "雨", count: 25)).count, 24)
        let family = "👨‍👩‍👧‍👦"
        let title = ConversationReferencePolicy.title(for: String(repeating: family, count: 24))
        XCTAssertEqual(title, String(repeating: family, count: 100 / family.utf16.count))
    }

    func testNotebookCountsUTF16() {
        let full = String(repeating: "📚", count: 600)
        XCTAssertTrue(ConversationReferencePolicy.fitsNotebook(full))
        XCTAssertFalse(ConversationReferencePolicy.fitsNotebook(full + "字"))
        XCTAssertTrue(ConversationReferencePolicy.fitsPersonalLibrary(full + "字"))
    }

    func testPersonalReferenceCountsUTF16() {
        let full = String(repeating: "雨", count: 7998) + "📚"
        XCTAssertTrue(ConversationReferencePolicy.fitsPersonalLibrary(full))
        XCTAssertFalse(ConversationReferencePolicy.fitsPersonalLibrary(full + "字"))
    }

    func testQuotePreservesUnsentDraftAndBlankLines() {
        let result = ConversationReferencePolicy.appending("雨\r\n\r\n伞", label: "回复", to: "改写最后一段")
        XCTAssertEqual(result, "改写最后一段\n\n【回复】\n> 雨\n> \n> 伞\n\n")
    }

    func testEmptyDraftDoesNotAddLeadingBlankLines() {
        let result = ConversationReferencePolicy.appending("伞下", label: "文档", to: "")
        XCTAssertEqual(result, "【文档】\n> 伞下\n\n")
    }

    func testInsertIncludesExistingTextAndQuoteMarkupInBudget() {
        let excerpt = "📚"
        let sample = ConversationReferencePolicy.appending(excerpt, label: "参考", to: "字")
        let existing = String(repeating: "字", count: 8001 - sample.utf16.count)
        let full = ConversationReferencePolicy.appending(excerpt, label: "参考", to: existing)
        XCTAssertEqual(full.utf16.count, 8000)
        XCTAssertTrue(ConversationReferencePolicy.canInsert(excerpt, result: full))
        XCTAssertFalse(ConversationReferencePolicy.canInsert(excerpt, result: full + "字"))
    }

    func testRejectEmptyAndBinaryExcerpts() {
        XCTAssertFalse(ConversationReferencePolicy.canInsert(" \t\n", result: "草稿"))
        XCTAssertFalse(ConversationReferencePolicy.canInsert("雨\0伞", result: "草稿"))
    }
}
