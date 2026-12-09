import Foundation

public struct AIAgentPlanInputs: Decodable, Sendable {
    public struct ContinuityPoint: Decodable, Sendable {
        public let chapterId: String
        public let title: String
        public let statement: String
        public let quote: String
        public let stale: Bool
    }
    public struct Material: Decodable, Identifiable, Sendable {
        public let id: String
        public let title: String
        public let revision: Int
    }
    public struct ChapterChange: Decodable, Identifiable, Sendable {
        public struct Comparison: Decodable, Sendable {
            public let before: Int
            public let after: Int
        }
        public let id: String
        public let title: String
        public let missing: Bool
        public let comparison: Comparison?
    }
    public let revision: Int
    public let version: String
    public let brief: String
    public let anchor: Material?
    public let agreements: [Material]
    public let references: [Material]
    public let changedChapters: [ChapterChange]
    public let continuityPoints: [ContinuityPoint]?
}

public struct AIAgentChapterPlanInput: Codable, Equatable, Sendable {
    public var title = ""
    public var goal = ""
    public var beats = ""
    public var characters = ""
    public var ending = ""
    public var constraints = ""
    public var targetWords = 2000

    public init() {}
}

public struct AIAgentChapterPlan: Decodable, Sendable {
    public struct SourceBranch: Decodable, Sendable {
        public let name: String
    }

    public let input: AIAgentChapterPlanInput
    public let revision: Int
    public let sourceBranch: SourceBranch?
    public let sourceOutline: AIAgentOutlineSource?
    public let storyThreads: [AIAgentStoryThreadPlan]?
    public let handoffStale: Bool?

    private enum CodingKeys: String, CodingKey { case revision, sourceBranch, sourceOutline, storyThreads, handoffStale }

    public init(from decoder: Decoder) throws {
        input = try AIAgentChapterPlanInput(from: decoder)
        let values = try decoder.container(keyedBy: CodingKeys.self)
        revision = try values.decode(Int.self, forKey: .revision)
        sourceBranch = try values.decodeIfPresent(SourceBranch.self, forKey: .sourceBranch)
        sourceOutline = try values.decodeIfPresent(AIAgentOutlineSource.self, forKey: .sourceOutline)
        storyThreads = try values.decodeIfPresent([AIAgentStoryThreadPlan].self, forKey: .storyThreads)
        handoffStale = try values.decodeIfPresent(Bool.self, forKey: .handoffStale)
    }
}

public struct AIAgentPlanBranch: Decodable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let plan: AIAgentChapterPlan
    public let source: String
}

public struct AIAgentPlanBranches: Decodable, Sendable {
    public let plan: AIAgentChapterPlan?
    public let branches: [AIAgentPlanBranch]
}

public struct AIAgentOutlineChapter: Codable, Sendable {
    public var id: String?
    public var progress: AIAgentOutlineProgress?
    public var title = ""
    public var goal = ""
    public var beats = ""

    public init() {}
}

public struct AIAgentOutline: Decodable, Sendable {
    public let revision: Int
    public let chapters: [AIAgentOutlineChapter]
}
