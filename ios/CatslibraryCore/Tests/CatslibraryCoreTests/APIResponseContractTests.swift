import Foundation
import XCTest
import CatslibraryCore

final class APIResponseContractTests: XCTestCase {
    private struct TaskCase: Decodable {
        struct Expected: Decodable { let status: String; let terminal: Bool; let result: String? }
        let name: String
        let response: AIAgentTaskResponse
        let expected: Expected
    }

    private struct ProgressCase: Decodable {
        struct Request: Decodable { let userId: String; let novelId: String; let clientUpdatedAt: Int64; let deleting: Bool? }
        let name: String
        let request: Request
        let response: ProgressWriteAcknowledgement
        let accepted: Bool
    }

    private struct UsageCase: Decodable {
        struct Expected: Decodable { let todayCost: Double?; let last30dCost: Double? }
        let name: String
        let response: AiUsageResponse
        let expected: Expected
    }

    private struct Fixtures: Decodable {
        let tasks: [TaskCase]
        let progress: [ProgressCase]
        let usage: [UsageCase]
    }

    private func fixtures() throws -> Fixtures {
        let root = (0..<5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent("shared/api-client-cases.json"))
        return try JSONDecoder().decode(Fixtures.self, from: data)
    }

    func testTaskStatusAndOptionalResults() throws {
        for fixture in try fixtures().tasks {
            let task = fixture.response.task
            XCTAssertEqual(task.status, fixture.expected.status, fixture.name)
            XCTAssertEqual(task.isTerminal, fixture.expected.terminal, fixture.name)
            XCTAssertEqual(task.result, fixture.expected.result, fixture.name)
        }
    }

    func testProgressWriteAcknowledgements() throws {
        for fixture in try fixtures().progress {
            let request = fixture.request
            let accepted = (try? fixture.response.validate(
                userID: request.userId, novelID: request.novelId,
                clientUpdatedAt: request.clientUpdatedAt, deleting: request.deleting ?? false
            )) != nil
            XCTAssertEqual(accepted, fixture.accepted, fixture.name)
        }
    }

    func testUsageKeepsFractionalAndUnknownCosts() throws {
        for fixture in try fixtures().usage {
            XCTAssertEqual(fixture.response.today?.costMillicents, fixture.expected.todayCost, fixture.name)
            XCTAssertEqual(fixture.response.last30d?.costMillicents, fixture.expected.last30dCost, fixture.name)
        }
    }
}
