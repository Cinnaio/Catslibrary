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
}
