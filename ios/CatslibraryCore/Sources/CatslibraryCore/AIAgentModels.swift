import Foundation

public struct AIAgentPreferences: Codable, Equatable, Sendable {
    public var version = 1
    public var automaticScale: Bool?
    public var adultContentMode = "off"
    public var intimacyWeight = "none"
    public var adultCharactersConfirmed = false
    public var consentRuleTier: String? = "default"
    public init() {}

    public var normalized: Self {
        if automaticScale == true {
            var value = Self()
            value.automaticScale = true
            value.adultCharactersConfirmed = adultCharactersConfirmed
            return value
        }
        guard adultContentMode == "explicit" else { return Self() }
        var value = self
        value.automaticScale = nil
        value.version = 1
        value.adultCharactersConfirmed = true
        if value.intimacyWeight == "none" { value.intimacyWeight = "medium" }
        return value
    }
}

public struct AIAgentSession: Codable, Identifiable, Equatable, Sendable {
    public let automaticScaleAvailable: Bool?
    public let id: String
    public let novelId: String
    public let novelTitle: String
    public let title: String
    public let afterChapterId: String
    public let anchorTitle: String
    public let brief: String
    public let contentPreferences: AIAgentPreferences
    public let bookReferenceRevision: Int?
    public let bookSettingsRevision: Int?
    public let continuationNotes: [AIAgentContinuationNote]?
    public struct DiscussionExcerpt: Codable, Equatable, Sendable {
        public let cursor, question, answer: String
    }
    public var libraryDiscussion: [DiscussionExcerpt]? = nil
    public var librarySessionId: String? = nil
    public var continuationNotesStale: Bool? = nil
    public let activeTaskId: String
    public let createdAt: Int64
    public let updatedAt: Int64
}

public enum AIAgentContinuationNoteKind: String, Codable, Sendable {
    case question, note
    case nextStep = "next_step"
    case authorMessage = "author_message"

    public var title: String {
        switch self {
        case .question: "摘要里的待讨论问题"
        case .nextStep: "摘要里的后续安排"
        case .authorMessage: "作者原话"
        case .note: "补充给下一章"
        }
    }
}

public struct AIAgentContinuationNote: Codable, Equatable, Sendable {
    public let kind: AIAgentContinuationNoteKind
    public let text: String
}

public struct AIAgentContinuationPreview: Decodable, Sendable {
    public struct Chapter: Decodable, Sendable {
        public let id: String
        public let title: String
    }

    public struct Candidate: Decodable, Identifiable, Sendable {
        public struct Source: Decodable, Sendable { public let quote: String }
        public let id: String
        public let kind: AIAgentContinuationNoteKind
        public let text: String
        public let checkKind: String?
        public let source: Source?

        public var title: String {
            switch checkKind {
            case "chapter_change": "本章已发生的变化"
            case "outline_adjustment": "下一章计划调整"
            default: kind.title
            }
        }
    }

    public static let selectionLimit = 6
    public static let noteLimit = 1_200
    public let chapter: Chapter
    public let candidates: [Candidate]
    public let revision: String
    public let existingSession: AIAgentSession?
    public let reviewAvailable: Bool?
    public let reviewed: Bool?
    public let reviewStale: Bool?
}

public struct AgentCommentary: Codable, Equatable, Sendable {
    public let afterStep: Int
    public let text: String
}

public struct AgentLiveActivity: Codable, Equatable, Sendable {
    public let commentary: [AgentCommentary]?
    public let contextSummary: String?
    public let steps: [String]
    public let reasoningCharacters: Int
}

public struct AIAgentTask: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let status: String
    public let step: String
    public let current: Int
    public let total: Int
    public let error: String
    public var result: String?
    public var activity: AgentLiveActivity? = nil
    public var isTerminal: Bool { ["completed", "failed", "cancelled", "partial"].contains(status) }
    public var isRunning: Bool { !isTerminal }
    public var progress: AIAgentTextProgress? { AIAgentTextProgress.parse(result) }

    public func preservingNewerPreview(from previous: Self?) -> Self {
        guard status != "completed", let before = previous?.progress, let after = progress,
              before.startedAt == after.startedAt, before.round == after.round,
              before.generatedCharacters > after.generatedCharacters || before.reasoningCharacters > after.reasoningCharacters
        else { return self }
        var next = self
        next.result = previous?.result
        return next
    }
}

public struct AIAgentTextProgress: Codable, Equatable, Sendable {
    public let kind: String
    public let phase: String
    public let preview: String
    public let generatedCharacters: Int
    public let reasoningCharacters: Int
    public let startedAt: Int64
    public let updatedAt: Int64
    public let round: Int?

    public static func parse(_ raw: String?) -> Self? {
        guard let raw, raw.utf16.count <= 160_000, let data = raw.data(using: .utf8),
              let value = try? JSONDecoder().decode(Self.self, from: data), value.kind == "text-progress",
              ["thinking", "writing"].contains(value.phase), value.preview.utf16.count <= 24_000,
              value.generatedCharacters >= 0, value.reasoningCharacters >= 0,
              value.startedAt >= 0, value.updatedAt >= 0,
              value.round.map({ (0...8).contains($0) }) ?? true
        else { return nil }
        return value
    }
}

/// Material saved when an Agent tool read a chapter, report, or historical archive.
public struct AIAgentEvidence: Codable, Identifiable, Equatable, Sendable {
    public struct Chapter: Codable, Equatable, Sendable {
        public let title: String
    }

    public let number: Int?
    public let offset: Int?
    public let endOffset: Int?
    public let id: String
    public let kind: String
    public let novelId: String
    public let title: String
    public let chapterId: String?
    public let reportId: String?
    public let reportRevision: Int?
    public let origin: String
    public let excerpt: String
    public let truncated: Bool
    public let fromChapter: Chapter?
    public let throughChapter: Chapter?
}

public struct AgentExecution: Codable, Equatable, Sendable {
    public let commentary: [AgentCommentary]?
    public let durationMs: Int
    public let contextSummary: String?
    public let requested: String
    public let modes, steps: [String]
}

public struct AIAgentEvent: Codable, Identifiable, Equatable, Sendable {
    public struct DraftRead: Codable, Identifiable, Equatable, Sendable {
        public let kind: String
        public let title: String
        public let draftId: String
        public let revision: String
        public let taskId: String?
        public let createdAt: Int64?
        public let truncated: Bool?
        public var id: String { "\(draftId)-\(taskId ?? "")-\(revision)" }
    }

    public struct Metadata: Codable, Equatable, Sendable {
        public let tool: String?
        public let artifactTaskId: String?
        public let actionId: String?
        public let memoryId: String?
        public struct ReferenceReceipt: Codable, Equatable, Identifiable, Sendable {
            public let id, title: String
            public let revision: Int
        }
        public let writingReferences: [ReferenceReceipt]?
        public let externalSources: [AIAgentEvidence]?
        public let sources: [AIAgentEvidence]?
        public let draftReads: [DraftRead]?
        public let error: Bool?
        public let providerPresetId: String?
        public let model: String?
        public let round: Int?
        public let execution: AgentExecution?
    }
    public let id: Int64
    public let role: String
    public let content: String
    public let taskId: String
    public let requestId: String?
    public let metadata: Metadata
    public let createdAt: Int64

    public static func merged(_ old: [Self], _ incoming: [Self]) -> [Self] {
        var items = Dictionary(old.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        incoming.forEach { items[$0.id] = $0 }
        return items.values.sorted { $0.id < $1.id }
    }

    public static func containsPreview(_ events: [Self], task: AIAgentTask) -> Bool {
        guard let progress = task.progress else { return false }
        return events.contains { $0.role == "assistant" && $0.taskId == task.id && $0.metadata.round == progress.round }
    }
}

public enum AIAgentActionKind: String, Codable, Sendable {
    case applyRewrite = "apply_rewrite"
    case publishDraft = "publish_draft"
    case adoptCover = "adopt_cover"
    case restoreDraft = "restore_draft"
    case applyChapterEdit = "apply_chapter_edit"
    case restoreChapter = "restore_chapter"
}

public struct AIAgentAction: Codable, Identifiable, Equatable, Sendable {
    public struct Preview: Codable, Equatable, Sendable {
        public let description: String
        public let before: String?
        public let after: String?
        public let candidateId: String?
        public let draftId: String?
        public let chapterId: String?
        public let chapterTitle: String?
        public let sourceTaskId: String?
        public let selection: AIAgentRewriteSelection?
    }
    public let id: String
    public let kind: AIAgentActionKind
    public let title: String
    public let status: String
    public let preview: Preview
    public let error: String
    public let createdAt: Int64
    public let canResume: Bool?
    public let chapterImpactAvailable: Bool?
    public let continuationAvailable: Bool?
    public var canConfirm: Bool { status == "pending" || (status == "executing" && canResume == true) }
}

public struct AIAgentChapterImpactReport: Decodable, Sendable {
    public struct Chapter: Decodable, Sendable {
        public let id: String
        public let title: String
    }

    public struct Finding: Decodable, Sendable {
        public let chapterId: String
        public let chapterTitle: String
        public let description: String
        public let beforeQuote: String
        public let afterQuote: String
        public let chapterQuote: String
    }

    public let checkedChapters: [Chapter]
    public let findings: [Finding]
    public let rejectedFindings: Int
}

public struct AIAgentArtifact: Codable, Identifiable, Equatable, Sendable {
    public struct WritingInputReceipt: Codable, Equatable, Sendable {
        public struct Material: Codable, Equatable, Sendable {
            public let id: String
            public let label: String
            public let revision: String?
            public let fingerprint: String
            public let preview: String
        }
        public struct Source: Codable, Identifiable, Equatable, Sendable {
            public let id: String
            public let title: String
            public let revision: Int
        }
        public let model: String
        public let promptFingerprint: String
        public let materials: [Material]
        public let chapters: [Source]
        public let cards: [Source]
    }
    public struct Draft: Codable, Identifiable, Equatable, Sendable {
        public struct Quality: Codable, Equatable, Sendable {
            public struct Warning: Codable, Equatable, Sendable {
                public let code: String
                public let message: String
            }
            public let warnings: [Warning]
        }
        public struct LengthCheck: Codable, Equatable, Sendable {
            public let actualWords: Int
            public let minimumWords: Int?
            public let targetWords: Int?
        }
        public let id: String
        public let title: String
        public let content: String
        public let status: String
        public let revision: String
        public let inputReceipt: WritingInputReceipt?
        public let minimumLengthWarning: String?
        public let lengthCheck: LengthCheck?
        public let quality: Quality?
        public let deliveryLabel: String?
    }
    public struct Cover: Codable, Identifiable, Equatable, Sendable {
        public let id: String
        public let prompt: String
        public let imageUrl: String
    }
    public struct Rewrite: Codable, Equatable, Sendable {
        public let draftId: String
        public let before: String
        public let after: String
        public let baseRevision: String
        public let selectionRevision: String?
        public let differences: [AIAgentTextDifference]?
        public let minimumLengthWarning: String?
    }
    public struct ChapterEdit: Codable, Equatable, Sendable {
        public let chapterId: String
        public let chapterTitle: String
        public let before: String
        public let after: String
        public let baseRevision: String
        public let selectionRevision: String?
        public let differences: [AIAgentTextDifference]?
    }
    public struct AnalysisReport: Codable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let url: String
    }
    public struct FocusedChange: Codable, Equatable, Sendable {
        public let before: String
        public let after: String
    }
    public let task: AIAgentTask
    public let drafts: [Draft]
    public let covers: [Cover]
    public let rewrite: Rewrite?
    public let chapterEdit: ChapterEdit?
    public let analysisReport: AnalysisReport?
    public let referenceWarnings: [String]?
    public let focusedChange: FocusedChange?
    public var id: String { task.id }
}

public struct AIAgentRecovery: Codable, Equatable, Sendable {
    public let taskId: String
    public let phase: String
    public let canResume: Bool
    public let canRetryPlanning: Bool?
    public let message: String
}

public struct AIAgentDetail: Decodable, Sendable {
    public struct MessageReceipt: Codable, Sendable {
        public let requestId: String
        public let taskId: String
    }

    public let session: AIAgentSession
    public let events: [AIAgentEvent]
    public let hasEarlier: Bool
    public let activeTask: AIAgentTask?
    public let artifacts: [AIAgentArtifact]
    public let actions: [AIAgentAction]
    public let memories: [AIAgentMemory]?
    public let summary: AIAgentSummary?
    public let messageReceipt: MessageReceipt?
    public let recovery: AIAgentRecovery?
    public let chapterPlan: AIAgentChapterPlan?
    public let supportsChapterPlan: Bool
    public let planInputsAvailable: Bool?
    public let manuscriptAvailable: Bool?
    public let inspirationsAvailable: Bool?
    public let focusedRewriteAvailable: Bool?
    public let chapterPlanBranchesAvailable: Bool?
    public let outlineAvailable: Bool?
    public let outlineWorkflowAvailable: Bool?
    public let storyThreadPlansAvailable: Bool?
    public let writingStudioAvailable: Bool?
    public let crossBookAvailable: Bool?
    public let projectReferences: [AIAgentWritingReference]?
    public let writingReferencesAvailable: Bool?
    public let writingReferences: [AIAgentWritingReference]?

    private enum CodingKeys: String, CodingKey {
        case session, events, hasEarlier, activeTask, artifacts, actions, memories, summary, messageReceipt, recovery
        case writingStudioAvailable, crossBookAvailable
        case planInputsAvailable, focusedRewriteAvailable, manuscriptAvailable, inspirationsAvailable
        case chapterPlan, chapterPlanBranchesAvailable, outlineAvailable, outlineWorkflowAvailable, storyThreadPlansAvailable, writingReferencesAvailable, writingReferences, projectReferences
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        session = try values.decode(AIAgentSession.self, forKey: .session)
        events = try values.decode([AIAgentEvent].self, forKey: .events)
        hasEarlier = try values.decode(Bool.self, forKey: .hasEarlier)
        activeTask = try values.decodeIfPresent(AIAgentTask.self, forKey: .activeTask)
        artifacts = try values.decode([AIAgentArtifact].self, forKey: .artifacts)
        actions = try values.decode([AIAgentAction].self, forKey: .actions)
        memories = try values.decodeIfPresent([AIAgentMemory].self, forKey: .memories)
        summary = try values.decodeIfPresent(AIAgentSummary.self, forKey: .summary)
        messageReceipt = try values.decodeIfPresent(MessageReceipt.self, forKey: .messageReceipt)
        recovery = try values.decodeIfPresent(AIAgentRecovery.self, forKey: .recovery)
        chapterPlan = try values.decodeIfPresent(AIAgentChapterPlan.self, forKey: .chapterPlan)
        supportsChapterPlan = values.contains(.chapterPlan)
        planInputsAvailable = try values.decodeIfPresent(Bool.self, forKey: .planInputsAvailable)
        manuscriptAvailable = try values.decodeIfPresent(Bool.self, forKey: .manuscriptAvailable)
        inspirationsAvailable = try values.decodeIfPresent(Bool.self, forKey: .inspirationsAvailable)
        focusedRewriteAvailable = try values.decodeIfPresent(Bool.self, forKey: .focusedRewriteAvailable)
        chapterPlanBranchesAvailable = try values.decodeIfPresent(Bool.self, forKey: .chapterPlanBranchesAvailable)
        outlineAvailable = try values.decodeIfPresent(Bool.self, forKey: .outlineAvailable)
        outlineWorkflowAvailable = try values.decodeIfPresent(Bool.self, forKey: .outlineWorkflowAvailable)
        storyThreadPlansAvailable = try values.decodeIfPresent(Bool.self, forKey: .storyThreadPlansAvailable)
        writingStudioAvailable = try values.decodeIfPresent(Bool.self, forKey: .writingStudioAvailable)
        crossBookAvailable = try values.decodeIfPresent(Bool.self, forKey: .crossBookAvailable)
        projectReferences = try values.decodeIfPresent([AIAgentWritingReference].self, forKey: .projectReferences)
        writingReferencesAvailable = try values.decodeIfPresent(Bool.self, forKey: .writingReferencesAvailable)
        writingReferences = try values.decodeIfPresent([AIAgentWritingReference].self, forKey: .writingReferences)
    }

    public func confirmsDelivery(of requestID: String) -> Bool {
        messageReceipt?.requestId == requestID || events.contains { $0.role == "user" && $0.requestId == requestID }
    }
}

public struct AIAgentSessions: Decodable, Sendable {
    public let sessions: [AIAgentSession]
    public let hasMore: Bool
}
public struct AIAgentSessionResponse: Decodable, Sendable { public let session: AIAgentSession }
public struct AIAgentEvents: Decodable, Sendable { public let events: [AIAgentEvent]; public let hasEarlier: Bool }
public struct AIAgentActionResponse: Decodable, Sendable { public let action: AIAgentAction }
public struct AIAgentTurn: Decodable, Sendable { public let taskId: String; public let created: Bool }
public struct AIAgentTaskEvent: Decodable, Sendable { public let type: String?; public let task: AIAgentTask }
public struct AIAgentTaskResponse: Decodable, Sendable { public let task: AIAgentTask }

public struct AIAgentPreset: Decodable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let scope: String
    public let model: String
    public let hasApiKey: Bool
    public let active: Bool
}
public struct AIAgentPresets: Decodable, Sendable { public let presets: [AIAgentPreset] }

/// The pending request survives navigation/relaunch and is resent only by an explicit user action.
public struct AIAgentPendingMessage: Codable, Equatable, Sendable {
    public enum ChapterPlanIntent: Codable, Equatable, Sendable {
        case planning
        case writing(revision: Int)
    }

    public let requestId: String
    public let content: String
    public let providerPresetId: String
    public let reasoningMode: String?
    public let chapterPlanIntent: ChapterPlanIntent?
    public let referenceSelection: AIAgentReferenceSelection?
    public let planInputsVersion: String?
    // Only for local recovery. The request still sends the exact staged content and ID.
    public let originalInput: String?
    public let originalQuote: AIAgentQuote?

    public init(content: String, providerPresetId: String, reasoningMode: String? = nil, chapterPlanIntent: ChapterPlanIntent? = nil,
                referenceSelection: AIAgentReferenceSelection? = nil, planInputsVersion: String? = nil,
                originalInput: String? = nil, originalQuote: AIAgentQuote? = nil) {
        self.originalInput = originalInput
        self.originalQuote = originalQuote
        requestId = "ios_agent_" + UUID().uuidString
        self.content = content
        self.providerPresetId = providerPresetId
        self.reasoningMode = reasoningMode
        self.chapterPlanIntent = chapterPlanIntent
        self.referenceSelection = referenceSelection
        self.planInputsVersion = planInputsVersion
    }
}

public struct AIAgentQuote: Codable, Equatable, Sendable {
    public let label: String
    public var text: String

    public init(label: String, text: String) {
        self.label = label
        self.text = text
    }
}

public struct AIAgentLocalDraft: Codable, Equatable, Sendable {
    public var quote: AIAgentQuote?
    public var input = ""
    public var providerPresetId = ""
    public var pending: AIAgentPendingMessage?
    public var referenceSelection: AIAgentReferenceSelection?
    public var selectedReferences: [AIAgentWritingReference]?
    public init() {}

    public mutating func recoverPending() {
        guard let pending else { return }
        self.pending = nil
        guard pending.chapterPlanIntent == nil else { return }
        if input.isEmpty && quote == nil {
            input = pending.originalInput ?? pending.content
            quote = pending.originalQuote
        } else {
            input = pending.content + (input.isEmpty ? "" : "\n\n" + input)
        }
    }
}

/// A separate namespace prevents chat inputs from appearing as writing-workbench drafts.
public struct AIAgentDraftStore {
    private let defaults: UserDefaults
    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }
    private func key(site: String, userID: String, sessionID: String) -> String {
        let scope = [site, userID, sessionID].map { Data($0.utf8).base64EncodedString() }.joined(separator: ".")
        return "catslibrary.agentDraft.v1." + scope
    }
    public func read(site: String, userID: String, sessionID: String) -> AIAgentLocalDraft {
        guard !userID.isEmpty, !sessionID.isEmpty,
              let data = defaults.data(forKey: key(site: site, userID: userID, sessionID: sessionID)),
              let draft = try? JSONDecoder().decode(AIAgentLocalDraft.self, from: data) else { return .init() }
        return draft
    }
    public func save(_ draft: AIAgentLocalDraft, site: String, userID: String, sessionID: String) {
        guard !userID.isEmpty, !sessionID.isEmpty, let data = try? JSONEncoder().encode(draft) else { return }
        defaults.set(data, forKey: key(site: site, userID: userID, sessionID: sessionID))
    }
    public func remove(site: String, userID: String, sessionID: String) {
        defaults.removeObject(forKey: key(site: site, userID: userID, sessionID: sessionID))
    }
}
