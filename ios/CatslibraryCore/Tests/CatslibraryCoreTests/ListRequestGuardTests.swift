import XCTest
@testable import CatslibraryCore

final class ListRequestGuardTests: XCTestCase {
    func testCachedPageUnlocksNextPageAndItsRefreshCannotRewindPagination() {
        var requests = ListRequestGuard<String>()
        let first = requests.begin("all")
        requests.finish(first, succeeded: true)
        XCTAssertTrue(requests.isLatest(first, query: "all"))
        XCTAssertFalse(requests.isLatest(first, query: "filtered"))
        XCTAssertNotNil(requests.beginNext("all"))
        XCTAssertFalse(requests.isLatest(first, query: "all"))
    }

    func testMarkAllInvalidatesCachedInboxRefreshAndAllowsPaginationRetry() throws {
        var requests = ListRequestGuard<String>()
        let cached = requests.begin("inbox")
        requests.finish(cached, succeeded: true)
        requests.invalidate()
        XCTAssertFalse(requests.isLatest(cached, query: "inbox"))
        let failed = try XCTUnwrap(requests.beginNext("inbox"))
        requests.finish(failed)
        let retry = try XCTUnwrap(requests.beginNext("inbox"))
        requests.finish(failed)
        XCTAssertTrue(requests.accepts(retry, query: "inbox"))
        XCTAssertFalse(requests.accepts(retry, query: "unread"))
    }

    func testReturningToSameBookStillRejectsItsEarlierResponse() {
        var requests = ListRequestGuard<String>()
        let first = requests.begin("book-a")
        _ = requests.begin("book-b")
        let latest = requests.begin("book-a")
        XCTAssertFalse(requests.accepts(first, query: "book-a"))
        requests.finish(first)
        XCTAssertTrue(requests.accepts(latest, query: "book-a"))
    }

    func testOlderSearchCannotReplaceNewSearchOrClearItsLoadingState() {
        var requests = ListRequestGuard<String>()
        let old = requests.begin("old")
        let current = requests.begin("new")
        XCTAssertFalse(requests.accepts(old, query: "new"))
        requests.finish(old)
        XCTAssertTrue(requests.isLoading)
        XCTAssertTrue(requests.accepts(current, query: "new"))
    }

    func testFilterChangeRejectsResponseEvenDuringDebounce() {
        var requests = ListRequestGuard<String>()
        let old = requests.begin("all")
        XCTAssertFalse(requests.accepts(old, query: "completed"))
        requests.finish(old)
        XCTAssertNil(requests.beginNext("completed"))
    }

    func testPaginationRequiresSuccessfulMatchingQueryAndOnlyOneRequest() throws {
        var requests = ListRequestGuard<String>()
        XCTAssertNil(requests.beginNext("all"))
        let first = requests.begin("all")
        requests.finish(first, succeeded: true)
        let next = try XCTUnwrap(requests.beginNext("all"))
        XCTAssertNil(requests.beginNext("all"))
        XCTAssertNil(requests.beginNext("other"))
        requests.finish(next)
        XCTAssertNotNil(requests.beginNext("all"), "A failed next page remains retryable")
    }

    func testRefreshSupersedesInFlightPagination() throws {
        var requests = ListRequestGuard<String>()
        let first = requests.begin("all")
        requests.finish(first, succeeded: true)
        let next = try XCTUnwrap(requests.beginNext("all"))
        let refresh = requests.begin("all")
        XCTAssertFalse(requests.accepts(next, query: "all"))
        requests.finish(next, succeeded: true)
        XCTAssertTrue(requests.accepts(refresh, query: "all"))
    }

    func testFailedFilterReloadCannotPageIntoPreviousResults() {
        var requests = ListRequestGuard<String>()
        let first = requests.begin("all")
        requests.finish(first, succeeded: true)
        let filtered = requests.begin("completed")
        requests.finish(filtered)
        XCTAssertNil(requests.beginNext("completed"))
        let retry = requests.begin("completed")
        requests.finish(retry, succeeded: true)
        XCTAssertNotNil(requests.beginNext("completed"))
    }
    func testLeavingAndReturningRejectsPreviousPageRequest() {
        var requests = ListRequestGuard<String>()
        let previousVisit = requests.begin("unread")
        requests.invalidate()
        XCTAssertFalse(requests.isLoading)
        let currentVisit = requests.begin("unread")
        XCTAssertFalse(requests.accepts(previousVisit, query: "unread"))
        requests.finish(previousVisit, succeeded: true)
        XCTAssertTrue(requests.accepts(currentVisit, query: "unread"))
        XCTAssertTrue(requests.isLoading)
    }

}
