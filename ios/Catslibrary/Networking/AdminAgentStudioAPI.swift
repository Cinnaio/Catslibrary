import Foundation
import CatslibraryCore

extension AdminAgentAPI {
    func writingStudio(_ id: String) async throws -> AIAgentWritingStudio {
        try await AdminAPI.parityRequest("GET", Self.path(id) + "/writing-studio", token: token)
    }
    func saveWritingCard(_ sessionID: String, card: AIAgentWritingCard) async throws -> AIAgentWritingCard {
        struct Response: Decodable { let card: AIAgentWritingCard }
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(card))
        let existing = !card.id.isEmpty
        var body: [String: Any] = ["card": encoded]
        if existing { body["expectedRevision"] = card.revision }
        let response: Response = try await AdminAPI.parityRequest(existing ? "PATCH" : "POST",
            Self.path(sessionID) + "/writing-studio/cards" + (existing ? "/" + ReaderMediaAPI.pathSegment(card.id) : ""), body: body, token: token)
        return response.card
    }
    func changeWritingCard(_ sessionID: String, card: AIAgentWritingCard, operation: String, version: Int? = nil) async throws -> AIAgentWritingCard {
        struct Response: Decodable { let card: AIAgentWritingCard }
        var body: [String: Any] = ["operation": operation, "expectedRevision": card.revision]
        if let version { body["version"] = version }
        let response: Response = try await AdminAPI.parityRequest("POST", Self.path(sessionID) + "/writing-studio/cards/" + ReaderMediaAPI.pathSegment(card.id) + "/change", body: body, token: token)
        return response.card
    }
    func writingCardVersions(_ sessionID: String, cardID: String) async throws -> [AIAgentWritingVersion] {
        struct Response: Decodable { let versions: [AIAgentWritingVersion] }
        let response: Response = try await AdminAPI.parityRequest("GET", Self.path(sessionID) + "/writing-studio/cards/" + ReaderMediaAPI.pathSegment(cardID) + "/versions", token: token)
        return response.versions
    }
    func assembleWritingScenes(_ sessionID: String, title: String, scenes: [AIAgentWritingCard], seam: AgentStudioSeam? = nil) async throws {
        struct Response: Decodable { let draftId: String; let taskId: String }
        var body: [String: Any] = ["title": title, "scenes": scenes.map { ["id": $0.id, "revision": $0.revision] as [String: Any] }]
        if let seam { body["seam"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(seam)) }
        let _: Response = try await AdminAPI.parityRequest("POST", Self.path(sessionID) + "/writing-studio/assemble",
            body: body, token: token)
    }

    func previewSeam(_ sessionID: String, left: AIAgentWritingCard, right: AIAgentWritingCard) async throws -> AgentStudioSeam {
        try await AdminAPI.parityRequest("POST", Self.path(sessionID) + "/writing-studio/seam", body: [
            "left": ["id": left.id, "revision": left.revision] as [String: Any],
            "right": ["id": right.id, "revision": right.revision] as [String: Any],
        ], token: token, timeout: 110)
    }
}

struct AgentStudioSeam: Codable {
    struct Scene: Codable { let id: String; let revision: Int }
    let left: Scene
    let right: Scene
    let beforeLeft: String
    let beforeRight: String
    var leftText: String
    var rightText: String
}
