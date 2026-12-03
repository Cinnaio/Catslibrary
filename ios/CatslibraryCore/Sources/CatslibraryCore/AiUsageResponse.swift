public struct AiUsageSummary: Codable, Sendable {
    public let calls: Int?
    public let promptTokens: Int?
    public let completionTokens: Int?
    public let costMillicents: Double?
}

public struct AiUsageResponse: Codable, Sendable {
    public let today: AiUsageSummary?
    public let last30d: AiUsageSummary?
}
