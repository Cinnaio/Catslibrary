import CryptoKit
import Foundation
import Observation
import CatslibraryCore

/// 离线阅读下载目录：记录用户主动保存的章节，并协调章节缓存的下载与删除。
@Observable
@MainActor
final class OfflineReadingStore {
    static let shared = OfflineReadingStore()

    struct DownloadedBook: Codable, Equatable, Identifiable {
        var novel: Novel
        var chapters: [ChapterMeta]
        var updatedAt: Int64

        var id: String { novel.id }
    }

    // 旧版本没有账号维度，无法安全迁移到某一个用户；新版本只读取按用户拆分的键。
    private static let storageKeyPrefix = "catslibrary.offlineReading.user.v2."
    private static let lastUserKey = "catslibrary.offlineReading.lastUser.v2"
    private static let lastTokenFingerprintKey = "catslibrary.offlineReading.lastTokenFingerprint.v2"

    private struct Session: Equatable {
        let userID: String
        let generation: UUID
    }

    private let defaults: UserDefaults
    private let preserveChapter: (String, String) async throws -> Bool
    private let removeChapter: (String, String) async -> Bool
    private let downloadChapter: (String, String) async throws -> Void
    private let hasChapter: (String, String) async -> Bool
    private let savedBodyRevision: (String, String) async -> Int?
    private let fetchDirectory: (String) async throws -> [ChapterMeta]
    private struct DownloadJob {
        let session: Session
        let chapterID: String
        let task: Task<Void, Error>
    }
    private var downloadJobs: [UUID: DownloadJob] = [:]
    private var clearingUserIDs: Set<String> = []
    var isRemovingAll: Bool { activeUserID.map { clearingUserIDs.contains($0) } ?? false }
    private(set) var sessionGeneration = UUID()
    private var removingSelection: Session?
    var isRemovingBooks: Bool { removingSelection != nil && removingSelection == currentSession }
    private(set) var manifestRevision = UUID()
    private(set) var activeUserID: String?
    private(set) var isOfflineSession = false
    private(set) var books: [DownloadedBook]
    private(set) var downloadingChapterIDs: Set<String> = []
    private(set) var batchNovelID: String?
    private(set) var batchCompleted = 0
    private(set) var batchTotal = 0
    private(set) var batchFailed = 0
    private(set) var failedBatch: DownloadedBook?
    private(set) var lastBatchWasCancelled = false
    var lastError: String?
    private var batchCancellationRequested = false

    init(
        defaults: UserDefaults = .standard,
        preserveChapter: @escaping (String, String) async throws -> Bool = { chapterID, userID in
            try await APIClient.shared.preserveOfflineChapter(id: chapterID, userID: userID)
        },
        removeChapter: @escaping (String, String) async -> Bool = { chapterID, userID in
            await APIClient.shared.removeCachedChapter(id: chapterID, userID: userID)
        },
        downloadChapter: @escaping (String, String) async throws -> Void = { chapterID, userID in
            try await APIClient.shared.downloadChapter(id: chapterID, userID: userID)
        },
        hasChapter: @escaping (String, String) async -> Bool = { chapterID, userID in
            await APIClient.shared.hasCachedChapter(id: chapterID, userID: userID)
        },
        savedBodyRevision: @escaping (String, String) async -> Int? = { chapterID, userID in
            try? await APIClient.shared.offlineChapterForSearch(id: chapterID, userID: userID)?.contentRevision
        },
        fetchDirectory: @escaping (String) async throws -> [ChapterMeta] = { novelID in
            try await APIClient.shared.downloadChapterDirectory(for: novelID)
        }
    ) {
        self.defaults = defaults
        self.preserveChapter = preserveChapter
        self.removeChapter = removeChapter
        self.downloadChapter = downloadChapter
        self.hasChapter = hasChapter
        self.savedBodyRevision = savedBodyRevision
        self.fetchDirectory = fetchDirectory
        self.books = []
    }

    var totalChapterCount: Int {
        books.reduce(0) { $0 + $1.chapters.count }
    }

    var isBatchDownloading: Bool { batchNovelID != nil }

    var batchProgress: Double {
        guard batchTotal > 0 else { return 0 }
        return Double(batchCompleted) / Double(batchTotal)
    }

    /// 激活一个账号的离线目录。目录按用户持久化，切换账号只改变当前可见命名空间。
    func activate(userID: String, token: String? = nil) {
        guard let userID = normalizedUserID(userID) else {
            deactivate()
            return
        }

        isOfflineSession = false
        if activeUserID == userID {
            defaults.set(userID, forKey: Self.lastUserKey)
            if let token = normalizedUserID(token ?? "") {
                defaults.set(tokenFingerprint(token), forKey: Self.lastTokenFingerprintKey)
            }
            return
        }

        batchCancellationRequested = true
        persist()
        sessionGeneration = UUID()
        activeUserID = userID
        books = loadBooks(userID: userID)
        resetTransientState()
        defaults.set(userID, forKey: Self.lastUserKey)
        if let token = normalizedUserID(token ?? "") {
            defaults.set(tokenFingerprint(token), forKey: Self.lastTokenFingerprintKey)
        }
    }

    func matchesOfflineToken(_ token: String?) -> Bool {
        guard let token, let normalized = normalizedUserID(token) else { return false }
        return defaults.string(forKey: Self.lastTokenFingerprintKey) == tokenFingerprint(normalized)
    }

    /// 启动时仅恢复与现有令牌匹配的本机命名空间。
    /// 这不会恢复 AppState.user，因此调用方仍应把应用视为未登录状态。
    @discardableResult
    func activateLastKnownAccountForOffline(token: String) -> String? {
        guard matchesOfflineToken(token),
              let userID = defaults.string(forKey: Self.lastUserKey),
              let normalized = normalizedUserID(userID)
        else { return nil }
        activate(userID: normalized)
        isOfflineSession = true
        return activeUserID
    }

    /// 结束当前本地会话，使旧任务无法向新会话回写。
    /// 显式登出或 401 时同时清除冷启动离线入口；账号自己的离线数据仍保留，便于重新登录后继续阅读。
    func deactivate(clearOfflineFallback: Bool = false) {
        batchCancellationRequested = true
        persist()
        sessionGeneration = UUID()
        activeUserID = nil
        isOfflineSession = false
        books = []
        resetTransientState()
        if clearOfflineFallback {
            defaults.removeObject(forKey: Self.lastUserKey)
            defaults.removeObject(forKey: Self.lastTokenFingerprintKey)
        }
    }

    func downloadedCount(for novelID: String) -> Int {
        books.first(where: { $0.novel.id == novelID })?.chapters.count ?? 0
    }

    func chapters(for novelID: String) -> [ChapterMeta] {
        books.first(where: { $0.novel.id == novelID })?.chapters ?? []
    }

    func isDownloaded(_ chapterID: String) -> Bool {
        books.contains { book in
            book.chapters.contains { $0.id == chapterID }
        }
    }

    func isDownloading(_ chapterID: String) -> Bool {
        downloadingChapterIDs.contains(chapterID)
    }

    func clearError() {
        lastError = nil
    }

    func download(novel: Novel, chapter: ChapterMeta) async {
        guard let session = currentSession else { return }
        lastError = nil
        _ = await performDownload(novel: novel, chapter: chapter, session: session)
    }

    func downloadAll(novel: Novel, chapters: [ChapterMeta]) async {
        guard !novel.isRestricted else {
            lastError = "限制级作品仅支持在线阅读，暂不支持离线下载。"
            return
        }
        guard let session = currentSession, !isRemovingAll, !isRemovingBooks, batchNovelID == nil else { return }

        batchNovelID = novel.id
        batchCompleted = 0
        batchTotal = chapters.count
        batchFailed = 0
        failedBatch = nil
        batchCancellationRequested = false
        lastBatchWasCancelled = false
        lastError = nil
        defer { finishBatch(session) }

        var hadFailure = false
        var failed: [ChapterMeta] = []
        var wasCancelled = false
        for chapter in chapters {
            guard isCurrent(session), !batchCancellationRequested, !Task.isCancelled else {
                wasCancelled = true
                break
            }

            let needsBody: Bool
            if !isDownloaded(chapter.id) {
                needsBody = true
            } else if let remote = chapter.contentRevision {
                let current = await savedBodyRevision(chapter.id, session.userID)
                needsBody = current.map { $0 < remote } ?? true
            } else {
                needsBody = false
            }
            guard isCurrent(session), !batchCancellationRequested, !Task.isCancelled else { wasCancelled = true; break }
            if needsBody {
                let success = await performDownload(novel: novel, chapter: chapter, session: session)
                guard isCurrent(session) else { return }
                if !success, !Task.isCancelled, !batchCancellationRequested {
                    hadFailure = true
                    batchFailed += 1
                    failed.append(chapter)
                }
            }

            guard isCurrent(session) else { return }
            batchCompleted += 1
        }

        guard isCurrent(session) else { return }
        lastBatchWasCancelled = wasCancelled || batchCancellationRequested || Task.isCancelled
        await refresh(session: session)
        guard isCurrent(session) else { return }
        if !hadFailure {
            lastError = nil
        } else {
            failedBatch = DownloadedBook(novel: novel, chapters: failed, updatedAt: nowMilliseconds())
            lastError = "有 \(failed.count) 章下载失败，可在离线下载中重试。"
        }
    }

    func updateDownloadedChapters(for novel: Novel) async {
        guard let session = currentSession, !isBatchDownloading, !isRemovingAll else { return }
        let saved = Set(chapters(for: novel.id).map(\.id))
        guard !saved.isEmpty else { return }
        do {
            let catalog = try await fetchDirectory(novel.id)
            guard isCurrent(session), !Task.isCancelled else { return }
            guard catalog.contains(where: { $0.contentRevision != nil }) else {
                lastError = "服务器暂未提供章节版本。"
                return
            }
            await downloadAll(novel: novel, chapters: catalog.filter { saved.contains($0.id) })
        } catch is CancellationError {
        } catch {
            if isCurrent(session) { lastError = "检查章节更新失败：\(AppCopy.friendlyError(error))" }
        }
    }

    func retryFailed() async {
        guard let failedBatch, !isBatchDownloading else { return }
        await downloadAll(novel: failedBatch.novel, chapters: failedBatch.chapters)
    }

    func cancelBatch() {
        batchCancellationRequested = true
    }

    @discardableResult
    func remove(novelID: String, chapterID: String) async -> Bool {
        guard let session = currentSession, !isRemovingBooks, !isRemovingAll,
              books.contains(where: { $0.id == novelID && $0.chapters.contains { $0.id == chapterID } }),
              await removeChapter(chapterID, session.userID) else { return false }
        guard isCurrent(session) else { return false }
        guard let bookIndex = books.firstIndex(where: { $0.novel.id == novelID }) else { return false }
        guard books[bookIndex].chapters.contains(where: { $0.id == chapterID }) else { return false }

        books[bookIndex].chapters.removeAll { $0.id == chapterID }
        if books[bookIndex].chapters.isEmpty {
            books.remove(at: bookIndex)
        }
        persist()
        return true
    }

    /// Commit only verified removals. A retry sees just the remaining chapters.
    @discardableResult
    func removeBooks(novelIDs: Set<String>) async -> Bool {
        guard let session = currentSession, !novelIDs.isEmpty, !isRemovingBooks, !isRemovingAll,
              !isBatchDownloading, downloadingChapterIDs.isEmpty else { return false }
        removingSelection = session
        defer { if removingSelection == session { removingSelection = nil } }
        let ids = Set(books.filter { novelIDs.contains($0.id) }.flatMap { $0.chapters.map(\.id) })
        return await removeChapters(ids, session: session)
    }

    private func removeChapters(_ ids: Set<String>, session: Session) async -> Bool {
        var removed = Set<String>()
        for id in ids {
            if Task.isCancelled { break }
            if await removeChapter(id, session.userID) { removed.insert(id) }
            guard isCurrent(session) else { return false }
        }
        guard isCurrent(session) else { return false }
        var remaining = books
        for index in remaining.indices {
            remaining[index].chapters.removeAll { removed.contains($0.id) }
        }
        remaining.removeAll { $0.chapters.isEmpty }
        books = remaining
        persist()
        return removed.count == ids.count
    }

    /// 删除离线目录中的全部章节；不影响尚未登记的普通阅读缓存。
    @discardableResult
    func removeAll() async -> Bool {
        guard let previousSession = currentSession, !isRemovingAll, !isRemovingBooks else { return false }
        let pending = downloadJobs.values.filter { $0.session.userID == previousSession.userID }
        let chapterIDs = Set(books.flatMap { $0.chapters.map(\.id) } + pending.map(\.chapterID))
        clearingUserIDs.insert(previousSession.userID)
        defer { clearingUserIDs.remove(previousSession.userID) }

        // Invalidate old batch/refresh callbacks before suspending, including same-account work.
        sessionGeneration = UUID()
        let session = Session(userID: previousSession.userID, generation: sessionGeneration)
        resetTransientState()
        for job in pending { job.task.cancel() }
        // Cancellation alone is insufficient: a disk write may already be running.
        for job in pending { _ = await job.task.result }
        guard isCurrent(session) else { return false }
        return await removeChapters(chapterIDs, session: session)
    }

    /// Protect every account's legacy downloads before clearing or shrinking shared caches.
    func migrateLegacyDownloads() async throws {
        for (key, value) in defaults.dictionaryRepresentation() where key.hasPrefix(Self.storageKeyPrefix) {
            guard let data = value as? Data,
                  let saved = try? JSONDecoder().decode([DownloadedBook].self, from: data) else { continue }
            var encoded = String(key.dropFirst(Self.storageKeyPrefix.count))
                .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
            guard let userData = Data(base64Encoded: encoded), let userID = String(data: userData, encoding: .utf8) else { continue }
            for book in saved where !book.novel.isRestricted {
                for chapter in book.chapters {
                    _ = try await preserveChapter(chapter.id, userID)
                }
            }
        }
    }

    /// 迁移旧下载，并清理文件已不存在的离线记录。
    func refresh() async {
        guard let session = currentSession else { return }
        await refresh(session: session)
    }

    private func refresh(session: Session) async {
        guard !isRemovingAll, !isRemovingBooks, isCurrent(session) else { return }
        let revision = manifestRevision

        var refreshed: [DownloadedBook] = []
        for book in books {
            var validChapters: [ChapterMeta] = []
            for chapter in book.chapters {
                guard isCurrent(session) else { return }
                let exists: Bool
                do {
                    exists = try await preserveChapter(chapter.id, session.userID)
                } catch {
                    lastError = "离线章节保存失败，请检查可用存储空间后重试。"
                    exists = await APIClient.shared.hasCachedChapter(id: chapter.id, userID: session.userID)
                }
                if exists {
                    validChapters.append(chapter)
                }
            }
            guard isCurrent(session) else { return }
            guard !validChapters.isEmpty else { continue }

            var copy = book
            copy.chapters = validChapters
            refreshed.append(copy)
        }

        // 同账号的下载/删除也能在 await 期间改变清单，不能提交旧快照。
        guard isCurrent(session), !isRemovingBooks, manifestRevision == revision else { return }
        if refreshed != books {
            books = refreshed
            persist()
        }
    }

    private func performDownload(novel: Novel, chapter: ChapterMeta, session: Session) async -> Bool {
        guard !novel.isRestricted else {
            lastError = "限制级作品仅支持在线阅读，暂不支持离线下载。"
            return false
        }
        guard isCurrent(session), !isRemovingAll, !isRemovingBooks, !Task.isCancelled,
              !chapter.id.isEmpty, !isDownloading(chapter.id) else { return false }
        let jobID = UUID()
        let task = Task { try await downloadChapter(chapter.id, session.userID) }
        downloadJobs[jobID] = DownloadJob(session: session, chapterID: chapter.id, task: task)
        downloadingChapterIDs.insert(chapter.id)
        defer {
            downloadJobs.removeValue(forKey: jobID)
            if isCurrent(session) {
                downloadingChapterIDs.remove(chapter.id)
            }
        }

        do {
            try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                task.cancel()
            }
            guard isCurrent(session), !Task.isCancelled else { return false }
            guard await hasChapter(chapter.id, session.userID) else {
                if isCurrent(session) {
                    lastError = "《\(novel.title)》第 \(chapter.order) 章无法保存到本机。"
                }
                return false
            }
            guard isCurrent(session) else { return false }
            upsert(novel: novel, chapter: chapter)
            return true
        } catch is CancellationError {
            return false
        } catch {
            if isCurrent(session) {
                lastError = "《\(novel.title)》第 \(chapter.order) 章下载失败：\(AppCopy.friendlyError(error))"
            }
            return false
        }
    }

    private func upsert(novel: Novel, chapter: ChapterMeta) {
        guard activeUserID != nil else { return }
        if let bookIndex = books.firstIndex(where: { $0.novel.id == novel.id }) {
            books[bookIndex].novel = novel
            books[bookIndex].chapters.removeAll { $0.id == chapter.id }
            books[bookIndex].chapters.append(chapter)
            books[bookIndex].chapters.sort { $0.order < $1.order }
            books[bookIndex].updatedAt = nowMilliseconds()
        } else {
            books.append(
                DownloadedBook(
                    novel: novel,
                    chapters: [chapter],
                    updatedAt: nowMilliseconds()
                )
            )
        }
        persist()
    }

    private var currentSession: Session? {
        guard let activeUserID else { return nil }
        return Session(userID: activeUserID, generation: sessionGeneration)
    }

    private func isCurrent(_ session: Session) -> Bool {
        activeUserID == session.userID && sessionGeneration == session.generation
    }

    private func finishBatch(_ session: Session) {
        guard isCurrent(session) else { return }
        batchNovelID = nil
        batchCompleted = 0
        batchTotal = 0
        batchCancellationRequested = false
    }

    private func resetTransientState() {
        downloadingChapterIDs = []
        batchNovelID = nil
        batchCompleted = 0
        batchTotal = 0
        batchFailed = 0
        failedBatch = nil
        lastBatchWasCancelled = false
        lastError = nil
        batchCancellationRequested = false
    }

    private func normalizedUserID(_ userID: String) -> String? {
        let normalized = userID.trimmingCharacters(in: .whitespacesAndNewlines)
        return normalized.isEmpty ? nil : normalized
    }

    private func loadBooks(userID: String) -> [DownloadedBook] {
        guard let data = defaults.data(forKey: storageKey(userID: userID)),
              let saved = try? JSONDecoder().decode([DownloadedBook].self, from: data)
        else { return [] }
        return saved
    }

    private func storageKey(userID: String) -> String {
        let encoded = Data(userID.utf8)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return Self.storageKeyPrefix + encoded
    }

    private func tokenFingerprint(_ token: String) -> String {
        Data(SHA256.hash(data: Data(token.utf8))).base64EncodedString()
    }

    private func persist() {
        manifestRevision = UUID()
        guard let activeUserID,
              let data = try? JSONEncoder().encode(books)
        else { return }
        defaults.set(data, forKey: storageKey(userID: activeUserID))
    }

    private func nowMilliseconds() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }
}
