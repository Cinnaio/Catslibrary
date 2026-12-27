import Foundation
import Observation
import CatslibraryCore

/// App 层的进度上传适配器；持久化与 outbox 状态机由 Core module 负责。
@Observable @MainActor
final class ReaderProgressStore {
    static let shared = ReaderProgressStore()

    private let outbox: ReaderProgressOutbox
    private(set) var recentRevision = UUID()

    init(localStore: ReaderLocalStore = ReaderLocalStore()) {
        outbox = ReaderProgressOutbox(
            localStore: localStore,
            uploader: { body, userID in
                let encoded = try APIClient.shared.jsonBody(body)
                _ = try await Self.write("POST", "/api/progress", body: encoded,
                                     userID: userID, novelID: body.novelId, clientUpdatedAt: body.clientUpdatedAt)
            },
            deleteWithResult: { novelID, clientUpdatedAt, userID in
                let query = ReaderQuery.encode([
                    "novelId": novelID,
                    "clientUpdatedAt": String(clientUpdatedAt),
                ])
                let receipt = try await Self.write("DELETE", "/api/progress?\(query)",
                                     userID: userID, novelID: novelID, clientUpdatedAt: clientUpdatedAt)
                return try receipt.deletionResult(userID: userID, novelID: novelID, clientUpdatedAt: clientUpdatedAt)
            }
        )
        outbox.onChangeConfirmed = { [weak self] in self?.recentRevision = UUID() }
    }

    private static func write(_ method: String, _ path: String, body: Data? = nil,
                              userID: String, novelID: String, clientUpdatedAt: Int64) async throws -> ProgressWriteAcknowledgement {
        do {
            let receipt: ProgressWriteAcknowledgement = try await APIClient.shared.request(method, path, body: body, auth: true)
            if method != "DELETE" {
                try receipt.validate(userID: userID, novelID: novelID, clientUpdatedAt: clientUpdatedAt)
            }
            return receipt
        } catch APIError.http(let status, let message) where [400, 403, 404, 410, 422].contains(status) {
            throw ProgressSyncError.itemRejected(message ?? "这本作品暂时无法同步（HTTP \(status)）")
        }
    }

    var activeUserID: String? { outbox.activeUserID }
    var sessionID: UUID { outbox.sessionID }
    var pendingCount: Int { outbox.pendingCount }
    var pendingDeleteCount: Int { outbox.pendingDeleteCount }
    var lastSyncError: String? { outbox.lastSyncError }

    func pendingBody(for novelID: String) -> SaveProgressBody? {
        outbox.pendingBody(for: novelID)
    }

    func deletedAt(for novelID: String) -> Int64 {
        outbox.deletedAt(for: novelID)
    }

    func latestBody(for novelID: String) -> SaveProgressBody? {
        outbox.latestBody(for: novelID)
    }

    func rememberRemote(_ response: ProgressResponse, novelID: String, chapters: [ChapterMeta], pageMode: String) {
        if let deleted = response.tombstone, deleted.novelId == novelID {
            outbox.rememberRemoteDeletion(novelID: novelID, deletedAt: deleted.deletedAt)
        }
        if let progress = response.progress, progress.novelId == novelID {
            let chapter = chapters.first { $0.id == progress.chapterId }
            outbox.rememberRemote(SaveProgressBody(
                novelId: novelID, chapterId: progress.chapterId,
                chapterTitle: chapter?.title ?? "", chapterOrder: chapter?.order ?? 0,
                scrollPercent: progress.scrollPercent, pageMode: pageMode, clientUpdatedAt: progress.updatedAt
            ))
        }
    }

    enum DeleteOutcome { case deleted, retained, pending }

    /// 删除服务端阅读记录，并将删除操作放入同一个 outbox，避免旧进度在
    /// 网络恢复后把已删除记录重新创建。
    func delete(novelID: String) async -> DeleteOutcome {
        guard !novelID.isEmpty, let userID = activeUserID else { return .pending }
        let sessionID = outbox.sessionID
        outbox.discard(novelID: novelID)
        await flush()
        await outbox.waitForIdle()
        guard activeUserID == userID, outbox.sessionID == sessionID else { return .pending }
        guard outbox.pendingDelete(for: novelID) == nil else { return .pending }
        guard outbox.latestBody(for: novelID) == nil else { return .retained }
        LibraryWidgetStore.shared.invalidateReading(novelID: novelID)
        return .deleted
    }

    func activate(userID: String) {
        outbox.activate(userID: userID)
    }

    func deactivate() {
        outbox.deactivate()
    }

    func enqueue(_ body: SaveProgressBody, novel: Novel? = nil) {
        outbox.enqueue(body)
        guard let novel, novel.id == body.novelId, outbox.pendingBody(for: novel.id) == body,
              !novel.isRestricted || ContentAccessStore.shared.mode == "adult",
              let cache = ReaderSnapshot() else { return }
        let item = RecentItem(novelId: novel.id, chapterId: body.chapterId, novelTitle: novel.title,
                              chapterTitle: body.chapterTitle, chapterOrder: body.chapterOrder,
                              scrollPercent: body.scrollPercent, updatedAt: body.clientUpdatedAt,
                              contentRating: novel.contentRating)
        let version = novel.chapterCount > 0 ? novel.updatedAt : nil
        Task {
            guard cache.isCurrent else { return }
            await cache.recordReading(item, version: version)
            guard cache.isCurrent else { return }
            recentRevision = UUID()
        }
    }

    func flush() async {
        guard !OfflineReadingStore.shared.isOfflineSession, APIClient.shared.isAuthenticated else { return }
        await outbox.flush()
        LibraryWidgetStore.shared.refresh()
    }
}
