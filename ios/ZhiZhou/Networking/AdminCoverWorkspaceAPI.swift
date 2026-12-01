import Foundation

struct AdminCoverLetteringPreview: Decodable {
    let dataUrl: String
    let thumbnailUrl: String
}

struct AdminCoverCandidateReceipt: Decodable { let candidateId: String }
struct AdminCoverVisualReview: Decodable { let review: String }

extension AdminAPI {
    static func coverWorkspacePost<T: Decodable>(_ path: String, body: [String: Any], token: String, operationID: String? = nil, timeout: TimeInterval = 30) async throws -> T {
        var payload = body
        if let operationID { payload["operationId"] = operationID }
        return try await parityRequest("POST", "/api/ai/cover/" + path, body: payload, token: token, idempotencyKey: operationID, timeout: timeout)
    }
}
