#if DEBUG && targetEnvironment(simulator)
import Foundation
import SwiftUI
import UIKit
import CatslibraryCore

enum VisualAudit {
    static var enabled: Bool { ProcessInfo.processInfo.environment["CATSLIBRARY_UI_AUDIT"] == "1" }
    static var scenario: String { ProcessInfo.processInfo.environment["CATSLIBRARY_UI_SCENARIO"] ?? "normal" }
    static var userID: String { ProcessInfo.processInfo.environment["CATSLIBRARY_UI_ACCOUNT"] ?? "audit-reader" }
    static var appearance: ColorScheme? {
        guard enabled else { return nil }
        return ProcessInfo.processInfo.environment["CATSLIBRARY_UI_APPEARANCE"] == "dark" ? .dark : .light
    }
    static let timestamp: Int64 = 1_788_739_200_000
    static var chapterContent: String {
        if scenario == "thought-anchor" {
            return "新插入的开场。\n她把信纸  展开，字迹仍然清晰。\n后面的故事继续。"
        }
        return Array(repeating: "山路从窗前蜿蜒而过，清晨的风翻动了桌上的书页。她把信纸展开，字迹仍然清晰，仿佛写信的人刚刚离开。远处响起钟声，新的一天开始了。", count: 18).joined(separator: "\n\n")
    }

    static var user: User {
        User(id: userID, username: "reader", displayName: "林间读者", role: scenario == "reader-role" ? "reader" : "admin", status: "active",
             createdAt: timestamp, updatedAt: timestamp, lastLoginAt: timestamp,
             bio: "读到一段喜欢的文字，就多停留一会儿。", avatarUrl: nil)
    }

    @MainActor static func seedLocalHome() async {
        guard let cache = ReaderSnapshot(), let book = books.first, let chapter = chapters(for: book.id).first else { return }
        await cache.save(AppState.ProfileSummary(user), key: "profile-summary")
        let item = RecentItem(novelId: book.id, chapterId: chapter.id, novelTitle: book.title,
                              chapterTitle: chapter.title, chapterOrder: 1, scrollPercent: 0.42, updatedAt: timestamp)
        await cache.save(RecentSnapshot(BookshelfResponse(favorites: [], recent: [item], thoughts: [])),
                         key: ReaderSnapshot.recentKey)
    }

    static func configure(_ configuration: URLSessionConfiguration) {
        if enabled { configuration.protocolClasses = [VisualAuditProtocol.self] }
    }

    static var books: [Novel] {
        (1...(scenario == "bookshelf-many" ? 51 : (scenario == "ipad-bookshelf" ? 8 : 4))).map { index in
            Novel(
                id: "audit-book-\(index)",
                title: index <= 4 ? ["山中来信", "长街灯火里的旧日时光", "海边书店", "春山可望"][index - 1] : "书架作品\(index)",
                author: index <= 4 ? ["林溪", "陈雨", "周清", "江宁"][index - 1] : "测试作者",
                description: "山里的邮局，每周只送一次信。林溪回到故乡后，在旧书架里发现了一封没有寄出的信。\n\n她沿着信上的地址，走过村口的小桥和开满白花的院子。那些以为早已忘记的往事，也随着脚步一点一点清晰起来。\n\n这是一段关于书信、归途与重逢的故事。",
                coverUrl: "", categories: ["文学", "故事"], status: "ongoing", sourceUrl: "",
                chapterCount: 12, remoteChapterCount: 12, updateCheckedAt: timestamp,
                createdAt: timestamp, updatedAt: timestamp
            )
        }
    }

    static func chapters(for novelID: String) -> [ChapterMeta] {
        let bookTitle = books.first { $0.id == novelID }?.title ?? "作品"
        return (1...12).map { order in
            ChapterMeta(id: "\(novelID)-chapter-\(order)", novelId: novelID,
                        title: scenario == "ipad-bookshelf" ? "\(bookTitle) · 第 \(order) 章" : "第 \(order) 章 \(order == 1 ? "一封没有寄出的信" : "山路上的回声")",
                        order: order, wordCount: 1860, sourceUrl: "", createdAt: timestamp)
        }
    }

    static func imageData(avatar: Bool) -> Data {
        let size = avatar ? CGSize(width: 144, height: 144) : CGSize(width: 240, height: 336)
        return UIGraphicsImageRenderer(size: size).jpegData(withCompressionQuality: 0.85) { context in
            (avatar ? UIColor.systemTeal : UIColor(red: 0.85, green: 0.91, blue: 0.85, alpha: 1)).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let title = avatar ? "林" : "山中\n来信"
            let font = UIFont(name: "SongtiSC-Bold", size: avatar ? 68 : 48) ?? .systemFont(ofSize: 48)
            (title as NSString).draw(in: CGRect(x: 40, y: avatar ? 26 : 62, width: 165, height: 150), withAttributes: [
                .font: font, .foregroundColor: UIColor(red: 0.12, green: 0.27, blue: 0.22, alpha: 1),
            ])
            if !avatar {
                ("林溪 著" as NSString).draw(at: CGPoint(x: 42, y: 260), withAttributes: [
                    .font: UIFont.systemFont(ofSize: 15), .foregroundColor: UIColor.darkGray,
                ])
            }
        }
    }

    static var workspaceTask: [String: Any] {
        ["id": "audit-workspace-task", "novelId": "audit-book-4", "kind": "write_chapter", "status": "completed",
         "current": 1, "total": 1, "step": "草稿已生成", "createdAt": timestamp, "updatedAt": timestamp]
    }

    static var workspaceGeneration: [String: Any] {
        ["id": "audit-workspace-draft", "novelId": "audit-book-4", "novelTitle": "春山可望", "kind": "write_chapter",
         "status": "draft", "chapterTitle": "新的来信", "result": "她推开门，看见一封新的来信。", "createdAt": timestamp]
    }
}

private final class VisualAuditProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var currentUser = VisualAudit.user
    private static var removedRecent = false
    private static var catalogRequests = 0
    private static var discoverySafeCatalogRequested = false
    private static var discoveryChapterOpened = false
    private static var warmResumeProgress: [String: Any]?
    private static var refreshFailureServed = false
    private static var restoreRequests = 0
    private static var mediaRequests = 0
    private static var bookmark: [String: Any]?
    private static var bookmarkRefreshRequests = 0
    private static var thoughtRefreshRequests = 0
    private static var otherSessionRemoved = false
    private static var followupEnabled = false
    private static var followupHours = 6
    private static var discoverCapabilityRequests = 0
    private static var importApplied = false
    private static var importTargetID: String?
    private static var messageInboxLoaded = false
    private static var messageFilterFailureServed = false
    private static var messageSettings: [String: Any] = [
        "replies": true, "tasks": true, "preview": false,
        "quietEnabled": false, "quietStart": "22:00", "quietEnd": "08:00",
        "timeZone": "Asia/Shanghai", "revision": 1,
    ]
    private static var backupRequests = 0

    private static var followupFixture: [String: Any] {
        ["enabled": followupEnabled, "intervalHours": followupHours, "nextCheckAt": 0, "checkedAt": VisualAudit.timestamp,
         "result": "idle", "message": "目录已检查", "addedCount": 0, "hasConfig": true, "ongoing": true, "jobId": ""]
    }
    private static var importFixture: [String: Any] {
        var result: [String: Any] = ["runId": "audit-import", "book": ["title": "山中来信", "author": "林溪"], "candidates": [], "targetNovelId": NSNull(),
         "metadataDiff": [], "chapters": [
            ["id": "chapter-new", "status": "new", "incomingTitle": "导入的新章节", "incomingContent": "新章节正文", "reason": "新章节", "selected": true],
            ["id": "chapter-conflict", "status": "conflict", "incomingTitle": "重复章节", "incomingContent": "冲突正文", "reason": "发现多个同名章节", "selected": false],
         ], "summary": ["newCount": 1, "changedCount": 0, "unchangedCount": 0, "conflictCount": 1], "warnings": ["冲突章节不会导入"]]
        if VisualAudit.scenario == "admin-import-ambiguous" {
            result["candidates"] = [
                ["novel": ["id": "audit-book-1", "title": "山中来信", "author": "林溪"], "matchReason": "title-author"],
                ["novel": ["id": "audit-book-2", "title": "山中来信", "author": "陈雨"], "matchReason": "title"],
            ]
            result["targetNovelId"] = importTargetID.map { $0 as Any } ?? NSNull()
        }
        return result
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        if VisualAudit.scenario == "offline-home" {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        Self.lock.lock()
        defer { Self.lock.unlock() }
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func queryValue(_ name: String) -> String? { query.first { $0.name == name }?.value }
        let payload = Self.requestBody(request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        var status = 200
        var body: Any = ["success": true]
        var image: Data?
        var responseDelay: TimeInterval = 0
        switch (method, path) {
        case (_, let path) where path.hasPrefix("/api/cover/"):
            if VisualAudit.scenario == "discovery-motion" { responseDelay = 2.4 }
            image = VisualAudit.imageData(avatar: false)
        case (_, let path) where path.hasPrefix("/api/avatar/"):
            image = VisualAudit.imageData(avatar: true)
        case ("GET", "/api/notifications"):
            let unreadOnly = queryValue("unread") == "1"
            if !unreadOnly { Self.messageInboxLoaded = true }
            if VisualAudit.scenario == "messages-filter-failure", unreadOnly,
               Self.messageInboxLoaded, !Self.messageFilterFailureServed {
                Self.messageFilterFailureServed = true
                status = 503
                body = ["error": "消息筛选暂时不可用，请重试"]
            } else {
                let item: [String: Any] = [
                    "id": unreadOnly ? "audit-unread" : "audit-read", "kind": "reply",
                    "title": unreadOnly ? "待阅读消息" : "已读消息样本", "body": "这是一条测试回复。",
                    "createdAt": VisualAudit.timestamp, "readAt": unreadOnly ? (NSNull() as Any) : (VisualAudit.timestamp as Any),
                ]
                body = ["items": [item], "unread": 2, "hasMore": !unreadOnly]
            }
        case ("GET", "/api/notifications/settings"):
            body = ["settings": Self.messageSettings, "devices": [], "pushConfigured": false]
        case ("PUT", "/api/notifications/settings"):
            Self.messageSettings.merge(payload) { _, submitted in submitted }
            body = ["settings": Self.messageSettings]
        case ("GET", "/api/notifications/watches"):
            body = ["items": [["novelId": "audit-book-1", "title": "山中来信", "enabled": false, "checksEnabled": true]], "hasMore": false]
        case ("GET", let messagePath) where messagePath.hasPrefix("/api/notifications/"):
            body = ["item": ["id": "audit-unread", "kind": "reply", "title": "待阅读消息", "body": "测试回复",
                             "createdAt": VisualAudit.timestamp, "readAt": NSNull()],
                    "text": "测试消息正文。", "href": "", "linkLabel": "", "novelId": "", "taskId": ""]
        case ("GET", "/api/auth/register-status"):
            body = ["mode": "open"]
        case ("GET", "/api/auth/passkeys/config"):
            body = ["enabled": false, "registrationEnabled": true, "configured": false, "rpName": "Cat’s Library"]
        case ("GET", "/api/auth/me"):
            Self.restoreRequests += 1
            if VisualAudit.scenario == "restore-expired" {
                status = 401
                body = ["error": "登录已过期"]
            } else if VisualAudit.scenario == "restore-error", Self.restoreRequests <= 2 {
                status = 503
                body = ["error": "暂时无法恢复会话"]
            } else {
                body = ["user": Self.json(Self.currentUser)]
            }
        case ("POST", "/api/auth/login"), ("POST", "/api/auth/register"):
            body = ["user": Self.json(Self.currentUser), "token": "audit-token"]
        case ("PUT", "/api/auth/me"):
            let old = Self.currentUser
            Self.currentUser = User(id: old.id, username: old.username,
                displayName: payload["displayName"] as? String ?? old.displayName,
                role: old.role, status: old.status, createdAt: old.createdAt,
                updatedAt: old.updatedAt + 1, lastLoginAt: old.lastLoginAt,
                bio: payload["bio"] as? String ?? old.bio, avatarUrl: nil)
            body = ["user": Self.json(Self.currentUser)]
        case ("POST", "/api/auth/change-password"):
            if payload["currentPassword"] as? String != "current-password" {
                status = 401
                body = ["error": "当前密码不正确"]
            } else {
                body = ["user": Self.json(Self.currentUser), "token": "audit-new-token"]
            }
        case ("PUT", "/api/auth/avatar"), ("DELETE", "/api/auth/avatar"):
            body = ["user": Self.json(Self.currentUser)]
        case ("GET", "/api/auth/reader-settings"):
            body = ["settings": [:], "updatedAt": [:], "device": queryValue("device") ?? "ios"]
        case ("GET", "/api/content-policy/status") where VisualAudit.scenario == "discovery-motion":
            responseDelay = 0.65
            body = ["adultContentEnabled": true, "turnstileConfigured": true, "contentMode": "adult",
                    "sessionAuthorized": true, "expiresIn": 3600]
        case ("GET", "/api/content-policy/status") where VisualAudit.scenario == "discovery-motion-slow-access":
            responseDelay = 15
            status = 503
            body = ["error": "暂时无法确认阅读权限"]
        case ("GET", "/api/auth/sessions"):
            var sessions: [[String: Any]] = [["id": "audit-current", "deviceName": "iOS", "createdAt": VisualAudit.timestamp, "expiresAt": VisualAudit.timestamp + 86_400_000, "current": true]]
            if !Self.otherSessionRemoved {
                sessions.append(["id": "audit-web", "deviceName": "Web 浏览器", "createdAt": VisualAudit.timestamp, "expiresAt": VisualAudit.timestamp + 86_400_000, "current": false])
            }
            body = ["sessions": sessions]
        case ("DELETE", "/api/auth/sessions"):
            Self.otherSessionRemoved = true
        case ("POST", "/api/auth/logout-all"):
            break
        case ("GET", "/api/bookmarks"):
            body = ["bookmarks": Self.bookmark.map { [$0] } ?? []]
            if VisualAudit.scenario == "library-refresh" {
                Self.bookmarkRefreshRequests += 1
                if Self.bookmarkRefreshRequests == 3 {
                    responseDelay = 2
                    status = 503
                    body = ["error": "书签刷新暂时失败"]
                } else {
                    let chapter = VisualAudit.chapters(for: "audit-book-1")[0]
                    let bookmark: [String: Any] = ["id": "audit-bookmark", "novelId": "audit-book-1", "novelTitle": "山中来信",
                        "chapterId": chapter.id, "chapterTitle": chapter.title, "chapterOrder": chapter.order,
                        "note": "刷新时仍然保留的书签", "timestamp": VisualAudit.timestamp]
                    body = ["bookmarks": [bookmark]]
                }
            }
        case ("POST", "/api/bookmarks"):
            let novelID = payload["novelId"] as? String ?? "audit-book-1"
            let chapterID = payload["chapterId"] as? String ?? "audit-book-1-chapter-1"
            let chapter = VisualAudit.chapters(for: novelID).first { $0.id == chapterID }!
            Self.bookmark = ["id": "audit-bookmark", "novelId": novelID, "novelTitle": "山中来信", "chapterId": chapterID,
                             "chapterTitle": chapter.title, "chapterOrder": chapter.order, "note": payload["note"] as? String ?? "", "timestamp": VisualAudit.timestamp]
            body = ["bookmark": Self.bookmark!]
        case ("DELETE", "/api/bookmarks"):
            Self.bookmark = nil
        case ("GET", "/api/ai/status"):
            let enabled = VisualAudit.scenario == "parity"
            body = ["configured": enabled, "features": ["recap": enabled, "catchup": enabled],
                    "quota": ["used": 0, "limit": 10, "resetAt": VisualAudit.timestamp], "catchupStaleDays": 7]
        case ("GET", "/api/ai/recap"):
            body = ["recap": "", "cached": false]
        case ("POST", "/api/ai/recap"):
            if payload["chapterId"] as? String == "audit-book-1-chapter-1" {
                body = ["recap": "她沿着旧信上的地址回到山里，找到了那间多年未开的邮局。", "cached": false]
            } else {
                status = 400
                body = ["error": "前情提要必须读取上一章"]
            }
        case ("POST", "/api/ai/catchup"):
            body = ["recap": "她沿着旧信上的地址回到山里，找到了那间多年未开的邮局。", "cached": false]
        case ("GET", "/api/ai/settings"):
            body = ["settings": ["recapEnabled": true, "dailyQuota": 10]]
        case ("GET", "/api/admin/novel-index"):
            let books = VisualAudit.scenario == "admin-workspace" ? Array(VisualAudit.books.prefix(1)) : VisualAudit.books
            body = ["novels": books.map(Self.json), "capped": VisualAudit.scenario == "admin-workspace"]
        case ("GET", "/api/ai/tasks"):
            let items = VisualAudit.scenario == "admin-workspace" ? [VisualAudit.workspaceTask] : []
            body = ["items": items, "total": items.count]
        case ("GET", let path) where path.hasPrefix("/api/ai/tasks/") && path.hasSuffix("/generations"):
            body = ["items": [VisualAudit.workspaceGeneration], "linkage": "exact"]
        case ("GET", let path) where path.hasPrefix("/api/ai/tasks/"):
            body = ["task": VisualAudit.workspaceTask]
        case ("GET", "/api/ai/generations"):
            let matches = queryValue("novelId") == nil || queryValue("novelId") == "audit-book-4"
            let items = VisualAudit.scenario == "admin-workspace" && matches ? [VisualAudit.workspaceGeneration] : []
            body = ["items": items, "total": items.count, "limit": 50, "offset": 0,
                    "novelId": queryValue("novelId").map { $0 as Any } ?? NSNull()] as [String: Any]
        case ("GET", let path) where path.hasPrefix("/api/ai/generations/"):
            body = ["item": VisualAudit.workspaceGeneration]
        case ("GET", let path) where path.hasPrefix("/api/ai/writing/"):
            body = [:] as [String: Any]
        case ("GET", "/api/novels"):
            Self.catalogRequests += 1
            let search = queryValue("search") ?? ""
            if VisualAudit.scenario == "refresh-error", !search.isEmpty, !Self.refreshFailureServed {
                Self.refreshFailureServed = true
                status = 503
                body = ["error": "暂时无法刷新书单"]
            } else {
                var books = search.isEmpty ? VisualAudit.books : VisualAudit.books.filter { $0.title.contains(search) }
                var categories = ["文学", "故事"]
                if VisualAudit.scenario.hasPrefix("discovery-motion") {
                    if queryValue("contentMode") == "safe" {
                        Self.discoverySafeCatalogRequested = true
                        books = Array(books.prefix(1))
                    }
                    if Self.discoverySafeCatalogRequested { categories.insert("启动期间请求了安全书库", at: 0) }
                }
                if let filter = queryValue("status"), !filter.isEmpty { books = books.filter { $0.status == filter } }
                if queryValue("sort") == "title" { books.sort { $0.title < $1.title } }
                body = ["novels": books.map(Self.json), "total": books.count, "page": 1,
                        "limit": 20, "totalPages": 1, "hasMore": false, "availableCategories": categories]
            }
        case ("GET", "/api/novels/source-rankings") where ["discovery-source-rankings", "discovery-motion"].contains(VisualAudit.scenario):
            if VisualAudit.scenario == "discovery-motion" { responseDelay = 1.2 }
            let boards = [
                ("po18:po18-dayvisit", "po18", "PO18", "日点击榜", "默认榜示例作品"),
                ("fanqie:fanqie-0-2-267", "fanqie", "番茄小说", "女频 · 现言脑洞 · 阅读榜", "番茄阅读榜示例作品"),
                ("fanqie:fanqie-0-1-1139", "fanqie", "番茄小说", "女频 · 古风世情 · 新书榜", "番茄新书榜示例作品"),
            ]
            let selected = queryValue("ranking").flatMap { id in boards.first { $0.0 == id } } ?? boards[0]
            let rankings: [[String: Any]] = boards.map {
                ["id": $0.0, "sourceId": $0.1, "sourceName": $0.2, "label": $0.3, "refreshedAt": VisualAudit.timestamp]
            }
            let entries: [[String: Any]] = [["rank": 1, "title": selected.4, "author": "林溪", "novelId": VisualAudit.books[0].id]]
            body = ["rankings": rankings, "selectedId": selected.0, "entries": entries]
        case ("GET", "/api/novels/source-search/sources"):
            let sources = VisualAudit.scenario == "discovery-source-search"
                ? [["id": "fixture", "name": "示例书源"]] : []
            body = ["sources": sources]
        case ("GET", "/api/novels/source-search"):
            let matches = VisualAudit.scenario == "discovery-source-search" && queryValue("source") == "fixture"
                && queryValue("q") == "audit" && queryValue("type") == "title" && queryValue("page") == "1"
            let entries: [[String: Any]] = matches ? [[
                "rank": 1, "title": "书源搜索示例作品", "author": "林溪", "novelId": VisualAudit.books[0].id,
            ]] : []
            body = ["entries": entries, "hasMore": false]
        case ("GET", let path) where path.hasPrefix("/api/novels/"):
            body = ["novel": Self.json(VisualAudit.books.first { path.hasSuffix($0.id) } ?? VisualAudit.books[0])]
        case ("GET", "/api/chapters"):
            body = ["chapters": VisualAudit.chapters(for: queryValue("novelId") ?? VisualAudit.books[0].id).map(Self.json)]
        case ("GET", "/api/chapters/search"):
            let novelID = queryValue("novelId") ?? ""
            let query = queryValue("q") ?? ""
            if VisualAudit.books.contains(where: { $0.id == novelID }) {
                let chapters = VisualAudit.chapters(for: novelID)
                let matches = BookTextSearch.ranges(in: VisualAudit.chapterContent, query: query)
                let items: [[String: Any]] = matches.isEmpty ? [] : chapters.map { chapter in
                    ["chapterId": chapter.id, "chapterTitle": chapter.title, "chapterOrder": chapter.order,
                     "snippet": String(VisualAudit.chapterContent.prefix(160)), "matchCount": matches.count]
                }
                body = ["novelId": novelID, "query": query, "items": items,
                        "scanned": chapters.count, "nextCursor": NSNull()]
            } else {
                status = 404
                body = ["error": "作品不存在"]
            }
        case ("GET", let path) where path.hasSuffix("/illustrations"):
            let chapterID = path.components(separatedBy: "/")[3]
            // Match real decoded chapter IDs; a %255F/%252D URL must fail instead of being hidden by the fixture.
            guard VisualAudit.books.flatMap({ VisualAudit.chapters(for: $0.id) }).contains(where: { $0.id == chapterID }) else {
                let response = HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil,
                                               headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data("{\"error\":\"章节不存在\"}".utf8))
                client?.urlProtocolDidFinishLoading(self)
                return
            }
            let items: [[String: Any]] = VisualAudit.scenario.hasPrefix("media") ? [[
                "id": "audit-illustration", "chapterId": chapterID, "assetId": "audit-asset",
                "width": 600, "height": 400, "caption": "山路与清晨", "size": "full",
                "chapterRevision": "audit-revision", "version": 1, "order": 1, "deleted": false,
                "anchor": ["position": "start", "paragraphIndex": 0, "paragraphText": "", "paragraphHash": "",
                           "previousText": "", "nextText": "", "sourceIndex": 0, "sourceHash": ""],
            ]] : []
            body = ["illustrations": items, "chapterRevision": "audit-revision", "contentHash": IllustrationAnchor.contentHash(VisualAudit.chapterContent)]
        case ("GET", let path) where path.contains("/illustrations/") && path.hasSuffix("/image"):
            Self.mediaRequests += 1
            if VisualAudit.scenario == "media-retry", Self.mediaRequests == 1 {
                status = 503
                body = ["error": "图片暂时无法加载"]
            } else {
                image = VisualAudit.imageData(avatar: false)
            }
        case ("GET", let path) where path.hasPrefix("/api/thoughts/image/"):
            image = VisualAudit.imageData(avatar: false)
        case ("GET", let path) where path.hasPrefix("/api/chapters/"):
            if VisualAudit.scenario == "discovery-motion" { Self.discoveryChapterOpened = true }
            let chapter = VisualAudit.books.flatMap { VisualAudit.chapters(for: $0.id) }.first { path.hasSuffix($0.id) }!
            body = ["chapter": Self.json(ChapterFull(
                id: chapter.id, novelId: chapter.novelId, title: chapter.title, order: chapter.order,
                wordCount: chapter.wordCount, sourceUrl: "", createdAt: VisualAudit.timestamp,
                content: VisualAudit.chapterContent
            ))]
        case ("GET", "/api/bookshelf"):
            let book = VisualAudit.books[0]
            let offset = Int(queryValue("offset") ?? "0") ?? 0
            let limit = Int(queryValue("limit") ?? "50") ?? 50
            var favorites = ["bookshelf-many", "ipad-bookshelf"].contains(VisualAudit.scenario) ? VisualAudit.books : []
            if let id = queryValue("novelId"), !id.isEmpty { favorites = favorites.filter { $0.id == id } }
            if let search = queryValue("search"), !search.isEmpty {
                favorites = favorites.filter { $0.title.localizedStandardContains(search) || $0.author.localizedStandardContains(search) }
            }
            if queryValue("reading") == "started" { favorites = [] }
            if queryValue("sort") == "title" { favorites.sort { $0.title < $1.title } }
            let favoriteCount = favorites.count
            let favoriteItems: [[String: Any]] = favorites.dropFirst(offset).prefix(limit).map { item in
                var favorite: [String: Any] = ["novelId": item.id, "title": item.title, "author": item.author, "description": item.description,
                 "status": item.status, "chapterCount": item.chapterCount, "remoteChapterCount": item.remoteChapterCount,
                 "novelUpdatedAt": item.updatedAt]
                if VisualAudit.scenario == "ipad-bookshelf", item.id == "audit-book-2" {
                    favorite["chapterId"] = "\(item.id)-chapter-3"
                    favorite["chapterTitle"] = "\(item.title) · 第 3 章"
                    favorite["chapterOrder"] = 3
                    favorite["scrollPercent"] = 0.2
                }
                return favorite
            }
            let recentBooks = VisualAudit.scenario == "ipad-bookshelf" ? VisualAudit.books : [book]
            let recentItems: [[String: Any]] = recentBooks.enumerated().map { index, item in
                let order = index + 1
                let percent: Double
                let updatedAt: Int64
                if VisualAudit.scenario == "discovery-motion" {
                    percent = Self.discoveryChapterOpened ? 0.20 : 0.10
                    updatedAt = VisualAudit.timestamp
                } else if VisualAudit.scenario == "reader-warm-resume" {
                    percent = Self.warmResumeProgress?["scrollPercent"] as? Double ?? 0.10
                    updatedAt = Self.warmResumeProgress?["updatedAt"] as? Int64 ?? VisualAudit.timestamp
                } else {
                    percent = VisualAudit.scenario.hasPrefix("reader-resume") ? 0.10 : 0.42
                    updatedAt = VisualAudit.timestamp
                }
                return ["novelId": item.id, "chapterId": "\(item.id)-chapter-\(order)", "novelTitle": item.title,
                        "chapterTitle": VisualAudit.chapters(for: item.id)[index].title, "chapterOrder": order,
                        "scrollPercent": percent, "updatedAt": updatedAt]
            }
            let thoughtCount = ["parity", "library-refresh"].contains(VisualAudit.scenario) ? 51 : 0
            let thoughts: [[String: Any]] = (offset..<min(offset + 50, max(offset, thoughtCount))).map { index in
                ["id": "library-thought-\(index)", "novelId": book.id, "chapterId": "\(book.id)-chapter-1",
                 "novelTitle": book.title, "chapterTitle": "第一章", "selectedText": "山路从窗前蜿蜒而过",
                 "thoughtText": "我的阅读想法 \(index + 1)", "createdAt": VisualAudit.timestamp]
            }
            body = [
                "favorites": favoriteItems,
                "recent": VisualAudit.scenario == "empty" || Self.removedRecent ? [] : recentItems,
                "thoughts": thoughts,
                "totals": ["favorites": favoriteCount, "thoughts": thoughtCount],
            ] as [String: Any]
            if VisualAudit.scenario == "library-refresh", queryValue("limit") == "50", offset == 0 {
                Self.thoughtRefreshRequests += 1
                if Self.thoughtRefreshRequests == 2 {
                    responseDelay = 2
                    status = 503
                    body = ["error": "想法刷新暂时失败"]
                }
            }
        case ("GET", "/api/scrape") where queryValue("action") == "source-capabilities":
            Self.discoverCapabilityRequests += 1
            switch VisualAudit.scenario {
            case "admin-discover-retry" where Self.discoverCapabilityRequests == 1:
                status = 503
                body = ["error": "书源暂时无法读取"]
            case "admin-discover-ranking", "admin-discover-retry":
                let rankings = [
                    ["id": "fixture-week", "label": "本周榜单", "listUrl": "https://ranking.example/rank/index", "rankingKind": "popular", "rankingType": "week"],
                    ["id": "fixture-month", "label": "本月榜单", "listUrl": "https://ranking.example/rank/index", "rankingKind": "popular", "rankingType": "month"],
                ]
                let source: [String: Any] = ["id": "fixture", "name": "示例书源", "search": false, "account": false, "rankings": rankings]
                body = ["sources": [source]]
            default:
                body = ["sources": []]
            }
        case ("POST", "/api/scrape") where payload["action"] as? String == "discover":
            if payload["listUrl"] as? String == "https://ranking.example/rank/index",
               payload["rankingKind"] as? String == "popular",
               let period = payload["rankingType"] as? String, ["week", "month"].contains(period) {
                let novel = [
                    "title": period == "week" ? "周榜示例作品" : "月榜示例作品", "url": "https://ranking.example/books/\(period)",
                ]
                body = ["site": "示例书源", "total": 1, "totalPages": 1, "novels": [novel]] as [String: Any]
            } else {
                status = 400
                body = ["error": "缺少榜单周期"]
            }
        case ("GET", "/api/scrape") where queryValue("action") == "followup":
            body = Self.followupFixture
        case ("POST", "/api/scrape") where payload["action"] as? String == "followup-save":
            if let hours = payload["intervalHours"] as? Int, [1, 3, 6, 12, 24].contains(hours),
               let enabled = payload["enabled"] as? Bool, payload["novelId"] as? String == "audit-book-1" {
                Self.followupEnabled = enabled; Self.followupHours = hours; body = Self.followupFixture
            } else { status = 400; body = ["error": "无效追更参数"] }
        case ("GET", "/api/scrape") where queryValue("action") == "proxy-logs":
            body = ["logs": [["id": 1, "timestamp": VisualAudit.timestamp, "scope": "scrape", "method": "GET",
                              "target": "https://example.com/catalog", "proxySource": "none", "durationMs": 120, "status": 200, "ok": true]]]
        case ("GET", "/api/scrape") where queryValue("action") == "jobs":
            body = ["jobs": []]
        case ("GET", "/api/download-logs"):
            body = ["logs": [["id": "audit-download", "type": "novel", "targetId": "audit-book-1",
                              "targetTitle": "山中来信下载记录", "itemCount": 12, "createdAt": VisualAudit.timestamp]]]
        case ("GET", "/api/ai/audit/users"):
            body = ["users": [], "total": 0]
        case ("GET", "/api/ai/audit/trend"):
            body = ["trend": [], "days": Int(queryValue("days") ?? "30") ?? 30]
        case ("GET", "/api/ai/audit/calls"):
            let from = Double(queryValue("from") ?? "0") ?? 0
            let days = Int(((Date().timeIntervalSince1970 * 1000 - from) / 86_400_000).rounded())
            if [7, 30, 90].contains(days) {
                body = ["calls": [["id": "range-call", "username": "近\(days)天调用", "createdAt": VisualAudit.timestamp]], "total": 1]
            } else { status = 400; body = ["error": "调用明细缺少时间范围"] }
        case ("GET", "/api/admin/operations"):
            let start = Int(queryValue("offset") ?? "0") ?? 0
            let end = min(start + 50, 51)
            let records: [[String: Any]] = start < end ? (start..<end).map { index in
                ["id": "operation-\(index)", "operationId": "audit-operation-\(index)", "actorUsername": "reader",
                 "actorDisplayName": "林间读者", "action": "测试操作 \(index + 1)", "targetCount": 1,
                 "status": "completed", "responseStatus": 200, "replayCount": 0, "error": "", "createdAt": VisualAudit.timestamp]
            } : []
            body = ["operations": records, "total": 51]
        case ("GET", "/api/admin/site-settings/branding"):
            body = ["name": "Cat’s Library", "tagline": "安静阅读", "homeTitle": "Cat’s Library书库", "description": "站点信息审查数据",
                    "logoUrl": "/images/logo.png", "faviconUrl": "/images/logo.png"]
        case ("GET", "/api/admin/site-settings/turnstile"):
            body = ["siteKey": "audit-site-key", "hostnames": ["catrr.uk"], "secretSet": true, "configured": true,
                    "encryptionReady": true, "secretReadable": true, "sources": ["siteKey": "environment", "secret": "environment", "hostnames": "database"]]
        case ("GET", "/api/admin/backups/overview"):
            Self.backupRequests += 1
            if VisualAudit.scenario == "admin-backup-retry", Self.backupRequests == 1 {
                status = 503; body = ["error": "备份状态暂时无法读取"]
            } else {
                body = ["policy": ["enabled": true, "schedule": "daily", "time": "03:00", "timezone": "Asia/Shanghai", "nextRunAt": VisualAudit.timestamp],
                        "capabilities": ["encryption": true, "dump": true, "restore": true, "transfer": false, "rehearsal": false],
                        "targets": [], "maintenance": false,
                        "tasks": [["id": "backup-task", "kind": "backup", "state": "failed", "stage": "上传副本",
                                   "error": "远端存储连接超时", "createdAt": VisualAudit.timestamp]]] as [String: Any]
            }
        case ("GET", "/api/admin/backups/versions"):
            body = ["items": [["id": "backup-version", "createdAt": VisualAudit.timestamp, "state": "partial", "size": 1024,
                               "note": "审查备份", "copies": [["targetId": "remote", "name": "远端", "state": "failed", "error": "远端存储连接超时"]]]], "total": 1]
        case ("GET", "/api/admin/backups/logs"):
            body = ["items": [["id": 1, "taskId": "backup-task", "level": "error", "message": "远端存储连接超时", "createdAt": VisualAudit.timestamp]], "total": 1]
        case ("POST", "/api/book-import/preview"):
            body = Self.importFixture
        case ("POST", "/api/book-import/audit-import/target"):
            Self.importTargetID = payload["targetNovelId"] as? String
            body = Self.importFixture
        case ("POST", "/api/book-import/audit-import/commit"):
            if payload["selectedChapterIds"] as? [String] == ["chapter-new"],
               payload["metadataMode"] as? String == "replace",
               request.value(forHTTPHeaderField: "Idempotency-Key")?.isEmpty == false {
                Self.importApplied = true
                body = ["novelId": "audit-book-1", "created": 1, "updated": 0, "skipped": 1, "conflicts": []] as [String: Any]
            } else { status = 400; body = ["error": "导入选择或幂等键无效"] }
        case ("GET", "/api/book-import/history"):
            body = ["items": [["runId": "audit-import", "novelId": "audit-book-1", "novelTitle": "山中来信",
                               "sourceLabel": "example.com", "sourceUrl": "https://example.com/book", "status": Self.importApplied ? "applied" : "preview",
                               "createdAt": VisualAudit.timestamp, "created": Self.importApplied ? 1 : 0, "updated": 0, "conflicts": 1]], "total": 1]
        case ("GET", "/api/progress"):
            if VisualAudit.scenario == "reader-warm-resume" {
                body = ["progress": Self.warmResumeProgress ?? ["novelId": "audit-book-1", "chapterId": "audit-book-1-chapter-1",
                                                                "scrollPercent": 0.10, "updatedAt": VisualAudit.timestamp]]
            } else if VisualAudit.scenario == "reader-resume" {
                responseDelay = 1.8
                body = ["progress": ["novelId": "audit-book-1", "chapterId": "audit-book-1-chapter-1", "scrollPercent": 0.10,
                                     "updatedAt": VisualAudit.timestamp]]
            } else if VisualAudit.scenario == "reader-resume-progress-unavailable" {
                status = 503
                body = ["error": "暂时无法读取进度"]
            } else if VisualAudit.scenario == "parity" {
                body = ["progress": ["novelId": "audit-book-1", "chapterId": "audit-book-1-chapter-2", "scrollPercent": 0.42,
                                     "updatedAt": Int64(Date().addingTimeInterval(-30 * 86_400).timeIntervalSince1970 * 1000)]]
            } else { body = ["progress": NSNull()] }
        case ("POST", "/api/progress") where VisualAudit.scenario == "reader-warm-resume":
            if let novelId = payload["novelId"] as? String, let chapterId = payload["chapterId"] as? String,
               let scrollPercent = payload["scrollPercent"] as? Double, let updatedAt = payload["clientUpdatedAt"] as? Int64 {
                Self.warmResumeProgress = ["novelId": novelId, "chapterId": chapterId,
                                           "scrollPercent": scrollPercent, "updatedAt": updatedAt]
                body = ["success": true, "acknowledged": ["userId": VisualAudit.userID, "novelId": novelId, "clientUpdatedAt": updatedAt]]
            } else {
                status = 400
            }
        case ("DELETE", "/api/progress"):
            Self.removedRecent = true
        case ("GET", "/api/source-thoughts") where VisualAudit.scenario == "thought-source-header":
            let count = 24
            if queryValue("action") == "comments" {
                let items: [[String: Any]] = (1...count).map { index in
                    ["id": "audit-source-thought-\(index)", "displayName": "来源读者", "avatarUrl": "",
                     "text": "来源想法 \(index)", "createdAt": VisualAudit.timestamp,
                     "likeCount": 0, "replyCount": 0, "images": [String]()]
                }
                body = ["items": items, "total": count, "cursor": "", "hasMore": false]
            } else {
                let paragraph = VisualAudit.chapterContent.components(separatedBy: "\n\n")[0]
                body = ["available": true, "source": ["id": "fanqie", "label": "番茄小说"],
                        "paragraphs": [["paragraphIndex": 0, "paragraphHash": IllustrationAnchor.contentHash(paragraph), "count": count]],
                        "unmatchedCount": 0]
            }
        case ("GET", "/api/thoughts"):
            let chapterID = queryValue("chapterId") ?? ""
            var thoughts: [[String: Any]] = VisualAudit.scenario.hasPrefix("media") ? [[
                "id": "audit-thought", "novelId": "audit-book-1", "chapterId": chapterID,
                "paragraphIndex": 0, "paragraphHash": "", "selectedText": "山路从窗前蜿蜒而过",
                "thoughtText": "来自 Web 的图片想法", "displayName": "林间读者", "status": "visible",
                "reportCount": 0, "createdAt": VisualAudit.timestamp, "updatedAt": VisualAudit.timestamp,
                "userId": VisualAudit.userID, "avatarUrl": "", "imageUrl": "/api/thoughts/image/audit-thought",
            ]] : []
            if VisualAudit.scenario == "thought-anchor" {
                thoughts = [["id": "moved-thought", "novelId": "audit-book-1", "chapterId": chapterID,
                             "paragraphIndex": 0, "paragraphHash": IllustrationAnchor.contentHash("她把信纸  展开，字迹仍然清晰。"),
                             "selectedText": "信纸 展开", "thoughtText": "挂在原引用上的想法", "displayName": "林间读者", "status": "visible",
                             "reportCount": 0, "createdAt": VisualAudit.timestamp, "updatedAt": VisualAudit.timestamp,
                             "userId": VisualAudit.userID, "avatarUrl": ""]]
            }
            body = ["thoughts": thoughts, "counts": [:], "chapterId": chapterID, "total": thoughts.count] as [String: Any]
        case ("POST", "/api/progress"), ("PUT", "/api/auth/reader-settings"), ("POST", "/api/auth/logout"):
            break
        default:
            status = 404
            body = ["error": "此审查场景没有对应数据"]
        }
        let data = image ?? (try! JSONSerialization.data(withJSONObject: body))
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": image == nil ? "application/json" : "image/jpeg"])!
        let deliver = { [weak self] in
            guard let self else { return }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        }
        if responseDelay > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + responseDelay) { deliver() }
        } else {
            deliver()
        }
    }

    private static func json<T: Encodable>(_ value: T) -> Any {
        try! JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
    }

    private static func requestBody(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }
}
#endif
