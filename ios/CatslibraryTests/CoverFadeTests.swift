import XCTest
@testable import Catslibrary

final class CoverFadeTests: XCTestCase {
    func testNetworkCoversStaggerWithoutUnboundedDelay() {
        XCTAssertEqual(CoverFade.duration, 0.22)
        for (index, expected) in [(-1, 0.0), (0, 0), (1, 0.05), (2, 0.10), (3, 0.15), (4, 0.20), (500, 0.20)] {
            let delay = CoverFade.delay(index: index, cached: false, reduceMotion: false)
            XCTAssertEqual(delay ?? -1, expected, accuracy: 0.0001)
        }
    }

    func testCachedOrReducedMotionCoversSkipFade() {
        XCTAssertNil(CoverFade.delay(index: 3, cached: true, reduceMotion: false))
        XCTAssertNil(CoverFade.delay(index: 3, cached: false, reduceMotion: true))
        XCTAssertNil(CoverFade.delay(index: 3, cached: true, reduceMotion: true))
    }
}
