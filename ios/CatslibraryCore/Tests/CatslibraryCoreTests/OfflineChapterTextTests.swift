import XCTest
@testable import CatslibraryCore

final class OfflineChapterTextTests: XCTestCase {
    func testLegacyHTMLMatchesTheSameParagraphShownByTheOfflineReader() {
        let paragraphs = OfflineChapterText.paragraphs(in: "<p>海<em>风</em>&amp;光</p><p>&#x732b;Cat cat</p><script>海风</script>")
        XCTAssertEqual(paragraphs, ["海风&光", "猫Cat cat"])
        XCTAssertEqual(OfflineChapterText.match(in: paragraphs, query: "海风&光")?.snippet, "海风&光")
        XCTAssertEqual(OfflineChapterText.match(in: paragraphs, query: "CAT")?.count, 2)
        XCTAssertNil(OfflineChapterText.match(in: paragraphs, query: "<em>"))
    }

    func testLiteralMatchesKeepPlainTextAndUseWholeCharactersInTheExcerpt() {
        let text = String(repeating: "🐈", count: 35) + "%_" + String(repeating: "🐈", count: 35)
        let paragraphs = OfflineChapterText.paragraphs(in: "\r\n  \(text)\r\n < 5 ")
        XCTAssertEqual(paragraphs, [text, "< 5"])
        XCTAssertEqual(OfflineChapterText.match(in: paragraphs, query: "%_")?.count, 1)
        XCTAssertTrue(OfflineChapterText.match(in: paragraphs, query: "%_")?.snippet.hasPrefix("…🐈") == true)
        XCTAssertNil(OfflineChapterText.match(in: paragraphs, query: "*"))
    }
}
