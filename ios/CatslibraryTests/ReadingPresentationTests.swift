import XCTest
@testable import Catslibrary

final class ReadingPresentationTests: XCTestCase {
    private func chapter(_ title: String, order: Int = 3) -> ChapterMeta {
        ChapterMeta(id: "one", novelId: "book", title: title, order: order,
                    wordCount: 50, sourceUrl: "", createdAt: 0)
    }

    func testDirectoryRemovesOnlyTheMatchingNumber() {
        for title in ["第 3 章 江上", "第０３章：江上", "第三章 江上"] {
            let item = chapter(title)
            XCTAssertEqual(item.directoryNumber, "03")
            XCTAssertEqual(item.directoryTitle, "江上")
            XCTAssertEqual(item.title, title)
        }
        XCTAssertEqual(chapter("第12章 风声", order: 12).directoryNumber, "12")
        for title in ["番外 第3章 江上", "序章", "第 3 章", "第3章：", "第4章 江上", "第30章 江上", "第三卷 第三章"] {
            XCTAssertEqual(chapter(title).directoryTitle, title)
        }
    }

}
