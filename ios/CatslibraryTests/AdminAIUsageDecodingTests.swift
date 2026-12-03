import XCTest
import CatslibraryCore
@testable import Catslibrary

final class AdminAIUsageDecodingTests: XCTestCase {
    func testSummaryDecodesIntegerAndFractionalCosts() throws {
        let response = try JSONDecoder().decode(AiUsageResponse.self, from: Data(#"""
        {"today":{"costMillicents":100},"last30d":{"costMillicents":123456.75}}
        """#.utf8))

        XCTAssertEqual(response.today?.costMillicents, 100)
        XCTAssertEqual(response.last30d?.costMillicents, 123456.75)
        XCTAssertEqual(AdminFormat.aiCost(response.last30d?.costMillicents), "¥1.2346")
    }

    func testAuditDecodesFractionalCostsAcrossSections() throws {
        let decoder = JSONDecoder()
        let users = try decoder.decode(AiAuditUsersResponse.self, from: Data(#"""
        {"users":[{"id":"user-1","totalCostMillicents":234.125}]}
        """#.utf8))
        let calls = try decoder.decode(AiAuditCallsResponse.self, from: Data(#"""
        {"calls":[{"id":"call-1","costMillicents":31.4}]}
        """#.utf8))
        let trend = try decoder.decode(AiAuditTrendResponse.self, from: Data(#"""
        {"trend":[{"date":"2026-01-01","costMillicents":21.25}]}
        """#.utf8))

        XCTAssertEqual(users.users.first?.totalCostMillicents, 234.125)
        XCTAssertEqual(calls.calls.first?.costMillicents, 31.4)
        XCTAssertEqual(trend.trend.first?.costMillicents, 21.25)
    }

    func testMissingAndNullCostsRemainOptional() throws {
        let response = try JSONDecoder().decode(AiUsageResponse.self, from: Data(#"""
        {"today":{"calls":0},"last30d":{"costMillicents":null}}
        """#.utf8))

        XCTAssertEqual(response.today?.calls, 0)
        XCTAssertNil(response.today?.costMillicents)
        XCTAssertNil(response.last30d?.costMillicents)
        XCTAssertEqual(AdminFormat.aiCost(nil), "—")
        XCTAssertEqual(AdminFormat.aiCost(0), "—")
    }
}
