import XCTest
@testable import Catslibrary

final class ReadingSpaceWindowLayoutTests: XCTestCase {
    func testReaderUsesSheetInNarrowWindowsAndAccessibilitySizes() {
        XCTAssertNil(ReadingSpaceWindowLayout.readerToolWidth(for: 959, accessibility: false))
        XCTAssertNil(ReadingSpaceWindowLayout.readerToolWidth(for: 1366, accessibility: true))
    }

    func testSidebarFitsControlsWithoutCrowdingBody() throws {
        for width: CGFloat in [960, 980, 1024, 1194, 1366, 2048] {
            let panel = try XCTUnwrap(ReadingSpaceWindowLayout.readerToolWidth(for: width, accessibility: false))
            XCTAssertTrue((320...360).contains(panel))
            XCTAssertGreaterThanOrEqual(width - panel - 1, 600)
        }
    }
}
