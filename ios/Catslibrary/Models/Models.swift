import Foundation

// MARK: - 服务端模型
// 字段与Cat’s Library仓库 shared/types.ts 一一对应（API 返回 camelCase，JSONDecoder 直接解码）。

struct User: Codable, Identifiable, Equatable {
    let id: String
    let username: String
    let displayName: String
    let role: String
    let status: String
    let createdAt: Int64
    let updatedAt: Int64
    let lastLoginAt: Int64?
    let bio: String?
    let avatarUrl: String?

    var email: String? = nil
    var emailVerified: Bool? = nil
    var isAdmin: Bool { role == "admin" || role == "super_admin" }
    var isSuperAdmin: Bool { role == "super_admin" }
    var roleLabel: String { isSuperAdmin ? "超级管理员" : isAdmin ? "管理员" : "读者" }

    var displayBio: String {
        let value = bio ?? ""
        return value.isEmpty ? "这个人很懒，什么都没写。" : value
    }
}

struct Novel: Codable, Identifiable, Hashable {
    let id: String
    let title: String
    let author: String
    let description: String
    let coverUrl: String
    let categories: [String]
    let status: String
    let sourceUrl: String
    let chapterCount: Int
    let remoteChapterCount: Int
    let updateCheckedAt: Int64
    let createdAt: Int64
    let updatedAt: Int64

    var statusLabel: String? {
        switch status.lowercased() {
        case "completed", "finished", "完结": return "完结"
        case "ongoing", "serializing", "连载": return "连载"
        case "paused", "hiatus", "暂停": return "暂停"
        case "": return nil
        default: return status
        }
    }

    // Only a reading record is available. Its timestamp is not a book revision.
    var progressTimestamp: Int64? = nil

    var hasUpdate: Bool {
        remoteChapterCount > chapterCount && remoteChapterCount > 0
    }

    var contentRating: String? = nil
    var isRestricted: Bool { contentRating == "restricted" }
}

/// 从书架 / 详情一拍进入阅读器。
struct ReaderLaunch: Hashable {
    var novel: Novel
    var chapterOrder: Int
    var preloadedChapters: [ChapterMeta] = []
    var entryProgress: ReadingProgress? = nil

    func hash(into hasher: inout Hasher) {
        hasher.combine(novel.id)
        hasher.combine(chapterOrder)
    }

    static func == (lhs: ReaderLaunch, rhs: ReaderLaunch) -> Bool {
        lhs.novel.id == rhs.novel.id && lhs.chapterOrder == rhs.chapterOrder
    }
}

enum BookshelfRoute: Hashable {
    case read(ReaderLaunch)
    case detail(Novel)
}

struct NovelListResponse: Codable {
    let novels: [Novel]
    let total: Int
    let page: Int
    let limit: Int
    let totalPages: Int
    let hasMore: Bool
    let availableCategories: [String]
}

struct ChapterMeta: Codable, Identifiable, Hashable {
    let id: String
    let novelId: String
    let title: String
    let order: Int
    let wordCount: Int
    let sourceUrl: String
    let createdAt: Int64
    var contentRevision: Int? = nil

    var directoryNumber: String { (1...9).contains(order) ? "0\(order)" : String(order) }

    /// 只有目录另排章序时使用。书内检索、正文及导出仍使用原始标题。
    var directoryTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard order > 0, trimmed.first == "第", let end = trimmed.firstIndex(of: "章") else { return title }
        let number = trimmed[trimmed.index(after: trimmed.startIndex)..<end]
            .trimmingCharacters(in: .whitespaces)
            .folding(options: .widthInsensitive, locale: nil)
        if let decimal = Int(number) {
            guard decimal == order, number.allSatisfy(\.isNumber) else { return title }
        } else {
            guard !number.isEmpty, Self.spelledNumber.string(from: NSNumber(value: order)) == number else { return title }
        }
        let rest = trimmed[trimmed.index(after: end)...].drop(while: { $0.isWhitespace || ":：".contains($0) })
        return rest.isEmpty ? title : String(rest)
    }

    private static let spelledNumber: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.numberStyle = .spellOut
        return formatter
    }()
}

struct ChapterFull: Codable {
    var revision: String? = nil
    var contentRevision: Int? = nil
    let id: String
    let novelId: String
    let title: String
    let order: Int
    let wordCount: Int
    let sourceUrl: String
    let createdAt: Int64
    let content: String
}

struct ChaptersResponse: Codable { let chapters: [ChapterMeta] }
struct ChapterResponse: Codable { let chapter: ChapterFull }

struct LocalChapterCopy {
    let chapter: ChapterFull
    let replacedAt: Date?
}

struct ChapterBodyVersion: Decodable, Identifiable {
    let revision: Int
    let title: String
    let current: Bool
    let savedAt: Int64?
    let replacedAt: Int64?

    var id: Int { revision }
}

struct ChapterBodyHistoryResponse: Decodable {
    let items: [ChapterBodyVersion]
    let nextBefore: Int?
}

struct ChapterBodyVersionResponse: Decodable {
    let version: ChapterBodyVersion
    let content: String
}

struct LoginResponse: Codable { let user: User; let token: String }
struct MeResponse: Codable { let user: User }
struct RegisterStatusResponse: Codable { let mode: String }
struct HealthResponse: Codable { let ok: Bool; let name: String }

/// GET /api/progress?novelId= 的返回（progress 可能为 null）
struct ReadingProgress: Codable {
    let novelId: String
    let chapterId: String
    let scrollPercent: Double
    let updatedAt: Int64
}

struct ReadingProgressTombstone: Codable {
    let novelId: String
    let deletedAt: Int64
}

struct ProgressResponse: Codable {
    let progress: ReadingProgress?
    var tombstone: ReadingProgressTombstone? = nil
}

struct BookshelfResponse: Codable {
    let favorites: [FavoriteItem]
    let recent: [RecentItem]
    let thoughts: [ThoughtItem]
    var totals: BookshelfTotals? = nil
}

struct BookshelfTotals: Codable {
    let favorites: Int
    let thoughts: Int
}

struct FavoriteItem: Codable, Hashable, Identifiable {
    var id: String { novelId }
    let novelId: String
    let title: String
    let author: String
    let description: String
    let status: String
    let chapterCount: Int
    let remoteChapterCount: Int
    let novelUpdatedAt: Int64
    let chapterId: String?
    let chapterTitle: String?
    let chapterOrder: Int?
    let scrollPercent: Double?
    let progressUpdatedAt: Int64?
    var contentRating: String? = nil

    var note: String? = nil
    var pinned: Bool? = nil
    var position: Int64? = nil
    var organizationVersion: Int? = nil
    var groupIds: [String]? = nil

    var asNovel: Novel {
        Novel(
            id: novelId, title: title, author: author, description: description,
            coverUrl: "", categories: [], status: status, sourceUrl: "",
            chapterCount: chapterCount, remoteChapterCount: remoteChapterCount,
            updateCheckedAt: 0, createdAt: 0, updatedAt: novelUpdatedAt, contentRating: contentRating
        )
    }

    var asLaunch: ReaderLaunch? {
        guard let chapterOrder, chapterOrder > 0 else { return nil }
        let entryProgress: ReadingProgress?
        if let chapterId, let scrollPercent, let progressUpdatedAt {
            entryProgress = ReadingProgress(novelId: novelId, chapterId: chapterId,
                                            scrollPercent: scrollPercent, updatedAt: progressUpdatedAt)
        } else {
            entryProgress = nil
        }
        return ReaderLaunch(novel: asNovel, chapterOrder: chapterOrder, entryProgress: entryProgress)
    }
}

struct RecentItem: Codable, Hashable, Identifiable {
    var id: String { novelId }
    let novelId: String
    let chapterId: String
    let novelTitle: String
    let chapterTitle: String
    let chapterOrder: Int
    let scrollPercent: Double
    let updatedAt: Int64
    var contentRating: String? = nil

    var asNovel: Novel { progressNovel(coverVersion: nil) }

    func progressNovel(coverVersion: Int64?) -> Novel {
        Novel(
            id: novelId, title: novelTitle, author: "", description: "",
            coverUrl: "", categories: [], status: "", sourceUrl: "",
            chapterCount: 0, remoteChapterCount: 0,
            updateCheckedAt: 0, createdAt: 0, updatedAt: coverVersion ?? 0, progressTimestamp: updatedAt, contentRating: contentRating
        )
    }

    var asLaunch: ReaderLaunch {
        ReaderLaunch(novel: asNovel, chapterOrder: chapterOrder,
                     entryProgress: ReadingProgress(novelId: novelId, chapterId: chapterId,
                                                    scrollPercent: scrollPercent, updatedAt: updatedAt))
    }
}

struct ThoughtItem: Codable, Identifiable, Equatable {
    let id: String
    let novelId: String
    let chapterId: String
    let novelTitle: String?
    let chapterTitle: String?
    let selectedText: String
    let thoughtText: String
    let createdAt: Int64
    var imageUrl: String? = nil
}

/// 公开阅读页段评（GET/POST/DELETE /api/thoughts）。
/// 与 AdminThought 分开命名，避免把管理后台的扩展字段带进阅读器。
struct Thought: Codable, Identifiable, Hashable {
    var imageUrl: String? = nil
    let id: String
    let novelId: String
    let chapterId: String
    let paragraphIndex: Int
    let paragraphHash: String
    let selectedText: String
    let thoughtText: String
    let displayName: String
    let status: String
    let reportCount: Int
    let createdAt: Int64
    let updatedAt: Int64
    let userId: String
    let avatarUrl: String
}

struct PublicThoughtsResponse: Codable {
    let thoughts: [Thought]
    let counts: [String: Int]
    let chapterId: String
    let total: Int
}

struct ThoughtResponse: Codable {
    let thought: Thought
}

struct ThoughtCreatePayload: Encodable {
    let novelId: String
    let chapterId: String
    let paragraphIndex: Int
    let paragraphHash: String
    let selectedText: String
    let thoughtText: String
    let displayName: String
}

/// 阅读设置同步负载（LWW 合并结构，与后端 /api/auth/reader-settings 对齐）
enum ReaderDevice: String, Codable, Sendable {
    case desktop
    case mobile
    case ios
}

struct ReaderSettingsPayload: Codable {
    var settings: [String: String]
    var updatedAt: [String: Int64]
    var device: ReaderDevice
}

/// 忽略具体内容、只看状态码的响应（如 { success: true } 这类）
struct OkEnvelope: Codable { let success: Bool?; let ok: Bool? }
