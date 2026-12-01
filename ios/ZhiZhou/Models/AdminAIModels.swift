import Foundation

// MARK: - AI 服务模型
// 字段与Cat’s Library仓库 web/src/lib/api.ts 的 aiApi 返回一一对应（camelCase）。

// MARK: 状态与配额（GET /api/ai/status）

struct AiFeatures: Codable {
    let recap: Bool?
    let catchup: Bool?
}

struct AiQuota: Codable {
    let used: Int?
    /// -1 表示不限额（管理员）
    let limit: Int?
    let resetAt: Int64?
}

struct AiStatus: Codable {
    let configured: Bool?
    let features: AiFeatures?
    let model: String?
    let quota: AiQuota?
    let catchupStaleDays: Int?
}

// MARK: 用量（GET /api/ai/usage）

struct AiUsageSummary: Codable {
    let calls: Int?
    let promptTokens: Int?
    let completionTokens: Int?
    let costMillicents: Double?
}

struct AiUsageResponse: Codable {
    let today: AiUsageSummary?
    let last30d: AiUsageSummary?
}

// MARK: 设置（GET/PUT /api/ai/settings）

struct AiSettings: Codable {
    // 前情提要
    let recapEnabled: Bool?
    let dailyQuota: Int?
    let maxChapterChars: Int?
    let recapTemperature: Double?
    let recapMaxTokens: Int?
    let recapSystemPrompt: String?
    // 回顾总结
    let catchupEnabled: Bool?
    let catchupStaleDays: Int?
    let catchupMaxChapters: Int?
    let catchupTemperature: Double?
    let catchupMaxTokens: Int?
    // AI 创作
    let writingTemperature: Double?
    let writingMaxTokens: Int?
    let writingSystemPrompt: String?
    let styleProfileMaxTokens: Int?
    let plotStateMaxTokens: Int?
    let relationshipProfileMaxTokens: Int?
    let titleMaxTokens: Int?
    let maxConcurrentWritingTasks: Int?
    // AI 封面
    let imageSize: String?
    let imageQuality: String?
    let imageResponseFormat: String?
    let coverImageSize: String?
    let coverRenderTitle: Bool?
    let coverPlatform: String?
    let coverPromptMaxChars: Int?
    // 运维与审计
    let taskRetentionDays: Int?
    let logIpAddress: Bool?
    let logUserAgent: Bool?
}

struct AiProviderInfo: Codable {
    let configured: Bool?
    let host: String?
    let model: String?
    let hasKey: Bool?
}

struct AiProviderConfig: Codable {
    let baseUrl: String?
    let model: String?
    let hasApiKey: Bool?
}

struct AiSettingsResponse: Codable {
    let settings: AiSettings?
    let provider: AiProviderInfo?
    let providerConfig: AiProviderConfig?
    let imageProvider: AiProviderInfo?
    let imageProviderConfig: AiProviderConfig?
}

/// PUT /api/ai/settings 的返回：{ settings: AiSettings }
struct AiSettingsSaveResponse: Codable {
    let settings: AiSettings
}

struct AiProviderSaveResponse: Codable {
    let ok: Bool?
    let provider: AiProviderInfo?
    let providerConfig: AiProviderConfig?
    let imageProvider: AiProviderInfo?
    let imageProviderConfig: AiProviderConfig?
}

struct AiTestResponse: Codable {
    let ok: Bool?
    let model: String?
    let reply: String?
    let error: String?
    let code: String?
    let elapsedMs: Int?
}

// MARK: 任务（GET /api/ai/tasks）

struct AiTaskInfo: Codable, Identifiable, Hashable {
    let id: String
    let userId: String?
    let novelId: String?
    let kind: String?
    let status: String?
    let current: Int?
    let total: Int?
    let step: String?
    let prompt: String?
    /// 任务产物 JSON；封面描述词任务完成后包含 prompt + metadata。
    let result: String?
    let batchId: String?
    /// 创建时的请求参数（JSON），非空才支持重试
    let params: String?
    let error: String?
    let createdAt: Int64?
    let updatedAt: Int64?
    let finishedAt: Int64?

    var isRunning: Bool {
        ["queued", "running"].contains(status ?? "")
    }
}

extension AiTaskInfo {
    /// 请求刚返回 taskId、尚未取到首个服务端快照时使用的本地占位状态。
    static func pending(
        id: String,
        kind: String,
        novelId: String? = nil,
        total: Int = 1,
        prompt: String? = nil
    ) -> AiTaskInfo {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return AiTaskInfo(
            id: id,
            userId: nil,
            novelId: novelId,
            kind: kind,
            status: "queued",
            current: 0,
            total: max(1, total),
            step: "任务已提交，等待队列…",
            prompt: prompt,
            result: nil,
            batchId: nil,
            params: nil,
            error: nil,
            createdAt: now,
            updatedAt: now,
            finishedAt: nil
        )
    }
}

struct AiTasksResponse: Codable {
    let items: [AiTaskInfo]
    let total: Int?
    let limit: Int?
    let offset: Int?
}

/// GET /api/ai/tasks/:id 的返回（后台任务轮询）。
struct AiTaskDetailResponse: Codable {
    let task: AiTaskInfo
}

/// 单任务 SSE 实时快照。
struct AiTaskStreamEvent: Codable {
    let type: String?
    let task: AiTaskInfo
}

/// 封面描述词后台任务的 result JSON。
struct AiCoverPromptTaskResult: Codable, Hashable {
    let prompt: String
    let metadata: AiCoverMetadata?
}

// MARK: 审计（GET /api/ai/audit/users、/api/ai/audit/calls）

struct AiAuditUser: Codable, Identifiable, Hashable {
    let id: String
    let username: String?
    let displayName: String?
    let callCount: Int?
    let totalPromptTokens: Int?
    let totalCompletionTokens: Int?
    let totalCostMillicents: Double?
    let lastCallAt: Int64?
}

struct AiAuditUsersResponse: Codable {
    let users: [AiAuditUser]
    let total: Int?
    let limit: Int?
    let offset: Int?
}

struct AiAuditCall: Codable, Identifiable, Hashable {
    let id: String
    let type: String?
    let model: String?
    let promptTokens: Int?
    let completionTokens: Int?
    let imageCount: Int?
    let costMillicents: Double?
    let createdAt: Int64?
    let userId: String?
    let username: String?
    let displayName: String?
    let novelId: String?
    let novelTitle: String?
    let chapterId: String?
    let chapterTitle: String?
    let ipAddress: String?
    let userAgent: String?
}

struct AiAuditCallsResponse: Codable {
    let calls: [AiAuditCall]
    let total: Int?
    let limit: Int?
    let offset: Int?
}

// MARK: 审计趋势（GET /api/ai/audit/trend）

struct AiAuditTrendPoint: Codable, Identifiable, Hashable {
    var id: String { date }
    let date: String
    let calls: Int?
    let promptTokens: Int?
    let completionTokens: Int?
    let costMillicents: Double?
}

struct AiAuditTrendResponse: Codable {
    let trend: [AiAuditTrendPoint]
    let days: Int?
}

// MARK: 封面候选（GET /api/ai/cover/candidates 等）

struct AiCoverMetadata: Codable, Hashable {
    var lettering: AdminCoverLettering? = nil
    let genre: String?
    let genres: [String]?
    let stylePreset: String?
    let composition: String?
    let variationId: String?
    let promptMode: String?
    let configurationApplied: Bool?
    let romanceSubtype: String?
    let romanceEmotion: String?
    let visualConcept: String?
    let visualAnchor: String?
    let storySetting: String?
}

struct AdminCoverLettering: Codable, Hashable {
    var title: String
    var author: String
    var layout = "bottom"
    var style = "bold"
    var ink = "light"
    var size = 100
}

struct AdminCoverExcerpt: Codable, Equatable {
    let chapterId: String
    let quote: String
    var payload: [String: String] { ["chapterId": chapterId, "quote": quote] }
    var signature: String { "\(chapterId)|\(quote)" }
}

struct AiCoverCandidate: Codable, Identifiable, Hashable {
    let id: String
    let novelId: String
    let contentType: String?
    let prompt: String?
    let taskId: String?
    let createdAt: Int64?
    let metadata: AiCoverMetadata?
    /// 图片 data URL（可直接用于展示）。
    let dataUrl: String
}

struct AiCoverHistoryItem: Codable, Identifiable, Hashable {
    let id: String
    let novelId: String
    let contentType: String?
    let source: String?
    let prompt: String?
    let metadata: AiCoverMetadata?
    let imageHash: String?
    let createdAt: Int64?
    let reason: String?
    let actorId: String?
}

struct AiCurrentCoverState: Codable, Hashable {
    let version: String
    let source: String?
    let prompt: String?
    let metadata: AiCoverMetadata?
    let updatedAt: Int64?
    let hasImage: Bool?
}

struct AiCoverHistoryResponse: Codable {
    let items: [AiCoverHistoryItem]
    let total: Int?
    let current: AiCurrentCoverState?
}

struct AiCoverReplaceResponse: Codable {
    let ok: Bool?
    let current: AiCurrentCoverState?
}

struct AiCoverCandidatesResponse: Codable {
    let items: [AiCoverCandidate]
    let total: Int?
}

/// POST /api/ai/cover/generate 与创作类接口的通用返回（后台任务模式）。
struct AiTaskStartResponse: Codable {
    let ok: Bool?
    let taskId: String
    let batchId: String
    let total: Int
}

// MARK: - 结构化创作要求（POST /api/ai/writing/* 的 writingBrief）

struct AiWritingBriefGoal: Codable, Hashable {
    let index: Int
    let goal: String
}

struct AiWritingBrief: Codable, Hashable {
    let version: Int
    let viewpoint: String
    let pace: String
    let objective: String
    let requiredFacts: String
    let forbiddenEvents: String
    let chapterGoals: [AiWritingBriefGoal]

    init(viewpoint: String, pace: String, objective: String, requiredFacts: String, forbiddenEvents: String, chapterGoals: [AiWritingBriefGoal]) {
        self.version = 1
        self.viewpoint = viewpoint
        self.pace = pace
        self.objective = objective
        self.requiredFacts = requiredFacts
        self.forbiddenEvents = forbiddenEvents
        self.chapterGoals = chapterGoals
    }
}

/// POST /api/ai/writing/plot-suggestions 返回的单条续写方向。
struct AiPlotSuggestion: Codable, Hashable, Identifiable {
    let direction: String
    let effect: String

    /// 服务端没有单独返回候选 ID；用完整内容作为稳定的 ForEach 标识。
    var id: String { "\(direction)\n\(effect)" }
}

/// 推荐情节与续写大纲接口共用的本次调用用量摘要。
struct AiWritingUsage: Codable, Hashable {
    let model: String?
    let promptTokens: Int?
    let completionTokens: Int?
}

/// POST /api/ai/writing/plot-suggestions。
struct AiPlotSuggestionsResponse: Codable {
    let suggestions: [AiPlotSuggestion]
    let outline: String?
    let usage: AiWritingUsage?
}

/// POST /api/ai/cover/prompt 的返回。
struct AiCoverPromptResponse: Codable {
    let prompt: String
    let metadata: AiCoverMetadata?
}

// MARK: 已生成内容（GET /api/ai/generations 等）

struct AiWritingQualityWarning: Codable, Hashable {
    let code: String
    let source: String
    let message: String
}

struct AiWritingQuality: Codable, Hashable {
    let warnings: [AiWritingQualityWarning]
    let bodyCharacters: Int
    let targetWords: Int
    let finishReason: String?
    let editedSinceGeneration: Bool?

    var needsShortening: Bool {
        targetWords > 0 && warnings.contains { $0.code == "long_chapter" }
    }
}

struct AiGeneration: Codable, Identifiable, Hashable {
    let id: String
    let novelId: String?
    let novelTitle: String?
    let chapterId: String?
    let chapterTitle: String?
    let kind: String?
    let model: String?
    let result: String?
    let status: String?
    let createdAt: Int64?
    let prompt: String?
    let batchId: String?
    let batchIndex: Int?
    let batchCount: Int?
    /// 续写时从 AI 输出解析出的章节标题（发布时自动填写）。
    let draftTitle: String?
    /// 服务端正文 UTF-8 SHA-256，用于选段改写的乐观并发校验。
    let contentRevision: String?
    let quality: AiWritingQuality?

    var isDraft: Bool { status == "draft" }
    var isPublished: Bool { status == "published" }
    var isRejected: Bool { status == "rejected" }
}

struct AiGenerationsResponse: Codable {
    let items: [AiGeneration]
    let total: Int?
    let limit: Int?
    let offset: Int?
    var novelId: String? = nil
}

/// GET /api/ai/tasks/:id/generations：按真实任务关联的结果。
struct AiTaskGenerationsResponse: Codable {
    let items: [AiGeneration]
    /// exact / legacy_batch / unavailable
    let linkage: String?
}

/// GET /api/ai/generations/:id 的单条详情。
struct AiGenerationDetailResponse: Codable {
    let item: AiGeneration
}

struct AiGenerationsBatchResponse: Codable {
    let ok: Bool?
    let deleted: Int?
    let restored: Int?
}

struct AiRewriteTaskResult: Codable, Hashable {
    let version: Int?
    let draftId: String?
    let baseRevision: String?
    let startUTF16: Int?
    let endUTF16: Int?
    let selectedText: String?
    let mode: String?
    let suggestion: String?
}

struct AiRewriteApplyResponse: Codable {
    let ok: Bool?
    let id: String?
    let result: String?
    let contentRevision: String?
    let quality: AiWritingQuality?
}

// MARK: 草稿发布（POST /api/ai/writing/drafts/:id/publish 等）

struct AiPublishedChapter: Codable, Hashable {
    let id: String
    let title: String
    let order: Int
}

struct AiPublishDraftResponse: Codable {
    let ok: Bool?
    let chapter: AiPublishedChapter?
}

struct AiPublishBatchResponse: Codable {
    let ok: Bool?
    let published: [AiPublishedChapter]?
    let novelId: String?
}

struct AiUnpublishBatchResponse: Codable {
    let ok: Bool?
    let restored: Int?
}

/// PUT /api/ai/writing/drafts/:id 的返回。
struct AiDraftUpdateResponse: Codable {
    let ok: Bool?
    let id: String?
    let result: String?
    let contentRevision: String?
    let quality: AiWritingQuality?
}

// MARK: 画像提取（POST/GET /api/ai/writing/style-profile 等）

struct AiProfileResponse: Codable {
    let ok: Bool?
    let profile: String?
    let model: String?
    let source: AiProfileSource?
    let updatedAt: Int64?
}

struct AiProfileGetResponse: Codable {
    let hasContent: Bool?
    let hasEffectiveContent: Bool?
    let profile: String?
    let source: AiProfileSource?
    let updatedAt: Int64?
    let eligibility: String?
    let isOlderThanAnchor: Bool?
    let manualOverride: AiManualProfileOverride?
    let effectiveContent: String?
    let effectiveOrigin: String?
    let exclusionReason: String?
    let baseProfileRevision: String?
    let progress: AiMemoryProgress?
    let memoryTask: AiMemoryTask?
}

/// 已保存的章节覆盖与本轮任务分开解码，阶段预览不能当作完整画像注入。
struct AiMemoryProgress: Codable {
    let processedChapters: Int?
    let totalChapters: Int?
    let targetChapterId: String?
    let complete: Bool?
    let paused: Bool?
    let running: Bool?
    let previewContent: String?
}

struct AiMemoryTask: Codable {
    let id: String
    let status: String?
    let current: Int?
    let total: Int?
    let step: String?
    let error: String?
    let updatedAt: Int64?
    let livePreview: AiMemoryLivePreview?

    var isRunning: Bool { status == "queued" || status == "running" }
}

struct AiMemoryLivePreview: Codable {
    let phase: String?
    let preview: String?
    let startedAt: Int64?
}

struct AiMemoryStartResponse: Codable {
    let task: AiMemoryTask?
}

struct AiManualProfileOverride: Codable, Hashable {
    let content: String?
    let source: AiProfileSource?
    let revision: Int?
    let baseProfileRevision: String?
    let updatedBy: String?
    let updatedAt: Int64?
}

struct AiProfileOverrideResponse: Codable {
    let ok: Bool?
    let override: AiManualProfileOverride?
    let effectiveContent: String?
    let effectiveOrigin: String?
    let exclusionReason: String?
    let baseProfileRevision: String?
}

struct AiProfileSource: Codable, Hashable {
    let version: Int?
    let chapterId: String?
    let chapterTitle: String?
    let sortOrder: Int?
    let chapterOrdinal: Int?
    let sampleCount: Int?
    let samplePolicyVersion: Int?
    let fingerprint: String?
}

struct AiPlotStateResponse: Codable {
    let ok: Bool?
    let state: String?
    let chaptersThrough: Int?
    let model: String?
    let source: AiProfileSource?
    let updatedAt: Int64?
}

struct AiPlotStateGetResponse: Codable {
    let hasContent: Bool?
    let hasEffectiveContent: Bool?
    let state: String?
    let chaptersThrough: Int?
    let chapterCount: Int?
    let source: AiProfileSource?
    let updatedAt: Int64?
    let eligibility: String?
    let isOlderThanAnchor: Bool?
    let manualOverride: AiManualProfileOverride?
    let effectiveContent: String?
    let effectiveOrigin: String?
    let exclusionReason: String?
    let baseProfileRevision: String?
    let progress: AiMemoryProgress?
    let memoryTask: AiMemoryTask?
}

/// Metadata is sufficient for the writing form; full text is read only by the reader/editor.
struct AiProfileSummary {
    let hasContent: Bool
    let hasEffectiveContent: Bool
    let effectiveOrigin: String

    init(hasContent: Bool?, hasEffectiveContent: Bool?, content: String?, effective: String?, origin: String?) {
        self.hasContent = hasContent ?? (!(content ?? "").isEmpty || !(effective ?? "").isEmpty)
        self.hasEffectiveContent = hasEffectiveContent ?? !(effective ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.effectiveOrigin = origin ?? (self.hasEffectiveContent ? "automatic" : "none")
    }
}

struct AiProfileDocument {
    let content: String
    let manualOverride: AiManualProfileOverride?
    let baseRevision: String
    let effectiveOrigin: String?
}

/// POST /api/ai/writing/titles 的返回。
struct AiTitlesResponse: Codable {
    let titles: [String]?
}
