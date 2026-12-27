import XCTest
@testable import Catslibrary

final class ReaderNavigationTests: XCTestCase {
    private func chapter(_ id: String, _ order: Int) -> ChapterMeta {
        ChapterMeta(id: id, novelId: "book", title: id, order: order, wordCount: 10, sourceUrl: "", createdAt: 0)
    }

    func testUpdatedDirectoryPrefersIdentityAndNeverSubstitutesAnotherChapter() {
        let updated = ReaderDirectory([chapter("new", 103), chapter("moved", 101), chapter("other", 100)])
        XCTAssertEqual(updated.target(id: "new", order: 103)?.order, 103)
        XCTAssertEqual(updated.target(id: "moved", order: 100)?.order, 101)
        XCTAssertNil(updated.target(id: "removed", order: 100))
        XCTAssertEqual(updated.target(id: "", order: 100)?.id, "other")
        XCTAssertEqual(updated.neighbor(order: 101, offset: 1, offline: false)?.id, "new")
        XCTAssertEqual(updated.neighbor(order: 103, offset: -1, offline: false)?.id, "moved")
        XCTAssertNil(updated.neighbor(order: 103, offset: 1, offline: false))
        XCTAssertNil(updated.neighbor(order: 101, offset: 1, offline: true))
        XCTAssertEqual(updated.neighbor(order: 101, offset: -1, offline: true)?.id, "other")
    }

    func testSelectionDismissalDoesNotTurnPageOrClearNewSelection() {
        var selection = ReaderTextSelection()
        selection.update(true, owner: .paragraph(1), now: 1)
        selection.update(true, owner: .paragraph(2), now: 2)
        selection.update(false, owner: .paragraph(1), now: 3)
        XCTAssertFalse(selection.allowsTap(at: 4))
        selection.update(false, owner: .paragraph(2), now: 5)
        XCTAssertFalse(selection.allowsTap(at: 5.1))
        XCTAssertTrue(selection.allowsTap(at: 5.3))
        selection.update(true, owner: .page(0), now: 6)
        XCTAssertFalse(selection.allowsTap(at: 7))
        selection.update(false, owner: .page(0), now: 8)
        XCTAssertFalse(selection.allowsTap(at: 8))
        XCTAssertTrue(selection.allowsTap(at: 8.3))
    }

    func testBodySwipeThresholdAndDirection() {
        var swipe = ReaderChapterSwipe()
        XCTAssertLessThan(swipe.progress(start: 100, width: 390, x: 59, y: 0, enabled: true), 1)
        XCTAssertEqual(swipe.progress(start: 100, width: 390, x: 60, y: 36, enabled: true), 1)
        var left = ReaderChapterSwipe()
        XCTAssertEqual(left.progress(start: 300, width: 390, x: -80, y: 0, enabled: true), -1)
    }

    func testSelectionEdgeAndVerticalDragCannotTurnIntoChapterSwipe() {
        for (start, y, enabled) in [(10, 0, true), (380, 0, true), (150, 60, true), (150, 0, false)] {
            var swipe = ReaderChapterSwipe()
            XCTAssertEqual(swipe.progress(start: CGFloat(start), width: 390, x: 20, y: CGFloat(y), enabled: enabled), 0)
            XCTAssertEqual(swipe.progress(start: 150, width: 390, x: 120, y: 1, enabled: true), 0)
        }
        var selection = ReaderChapterSwipe()
        selection.block()
        XCTAssertEqual(selection.progress(start: 150, width: 390, x: -80, y: 0, enabled: true), 0)
    }
}
