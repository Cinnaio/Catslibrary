import SwiftUI
import Network

@MainActor
enum LocalLibrary {
    static func monitor(_ app: AppState) async {
        let monitor = NWPathMonitor()
        let changes = AsyncStream<Bool> { stream in
            monitor.pathUpdateHandler = { stream.yield($0.status == .satisfied) }
            monitor.start(queue: DispatchQueue(label: "catslibrary.offline.reconnect"))
            stream.onTermination = { _ in monitor.cancel() }
        }
        var previous: Bool?
        for await online in changes {
            guard !Task.isCancelled else { return }
            if online && (previous == false || (previous == nil && app.sessionRestoreFailed)) {
                await app.refreshConnection()
            } else if !online && previous == true && app.user != nil {
                AppFeedbackCenter.shared.show("当前离线，已显示本地内容", kind: .info)
            }
            previous = online
        }
    }

    /// 目录快照只提供候选项。合并单章缓存与下载后，逐章核实正文仍在当前账号的磁盘中。
    static func readableChapters(_ candidates: [ChapterMeta], novelID: String, account: String) async -> [ChapterMeta] {
        var ids = Set<String>()
        var available: [ChapterMeta] = []
        for chapter in candidates where chapter.novelId == novelID && ids.insert(chapter.id).inserted {
            guard !Task.isCancelled else { return [] }
            if await APIClient.shared.hasCachedChapter(id: chapter.id, userID: account) { available.append(chapter) }
        }
        return available.sorted { $0.order < $1.order }
    }

    static func merge(recent: [Novel], saved: [Novel]) -> [Novel] {
        var seen = Set<String>()
        let metadata = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let blocked = Set((recent + saved).filter(\.isRestricted).map(\.id))
        return (recent + saved).compactMap { book in
            guard !blocked.contains(book.id), seen.insert(book.id).inserted else { return nil }
            return metadata[book.id] ?? book
        }
    }
}
