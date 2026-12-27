import SwiftUI
import CatslibraryCore

struct LibraryMessage: Codable, Identifiable {
    let id: String
    let kind: String
    let title: String
    let body: String
    let createdAt: Double
    var readAt: Double?
}
struct LibraryMessagePage: Codable {
    var items: [LibraryMessage]
    var unread: Int
    let hasMore: Bool

    mutating func confirmRead(id: String?, onlyUnread: Bool, at time: Double) {
        let changed = items.indices.filter { (id == nil || items[$0].id == id) && items[$0].readAt == nil }
        for index in changed { items[index].readAt = time }
        if onlyUnread { items.removeAll { $0.readAt != nil } }
        unread = id == nil ? 0 : max(0, unread - changed.count)
    }

    static func key(_ onlyUnread: Bool) -> String { onlyUnread ? "inbox-unread" : "inbox-all" }
    static let badge = "inbox-count"

    static func invalidate(_ cache: ReaderSnapshot?) async {
        for key in [key(false), key(true), badge] { await cache?.invalidateLibrary(key) }
    }
}

private struct SavedMessageText: Codable {
    let item: LibraryMessage
    let text: String
}
private struct LibraryMessageDetail: Decodable {
    let item: LibraryMessage
    let text: String
    let href: String
    let linkLabel: String
    let novelId: String
    let taskId: String
}
private struct MessageRead: Encodable {
    var id: String? = nil
    var all: Bool? = nil

    @MainActor func send() async throws {
        guard let token = APIClient.shared.token else { throw APIError.unauthorized }
        let _: EmptyResponse = try await APIClient.shared.request(
            "POST", "/api/notifications/read", body: JSONEncoder().encode(self), auth: true,
            expectedToken: token, timeout: ReaderSnapshot.refreshTimeout
        )
    }
}

struct MessageCenterView: View {
    @Environment(AppState.self) private var appState
    var body: some View {
        MessageInboxView().id("\(appState.user?.id ?? "")|\(APIClient.shared.token ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.revision)")
    }
}
private struct MessageInboxView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var items: [LibraryMessage] = []
    @State private var unread = 0
    @State private var onlyUnread = false
    @State private var hasMore = false
    @State private var requests = ListRequestGuard<Query>()
    @State private var displayedQuery: Query?
    @State private var isUpdating = false
    private enum Operation { case refresh, more, markAll }
    @State private var failedOperation: Operation = .refresh
    @State private var retryingList = false
    @State private var paginationRequest = false
    private var loadingMore: Bool { requests.isLoading && paginationRequest }
    @State private var error: String?
    private var scope: String { "\(APIClient.shared.token ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.revision)" }
    private struct Query: Hashable {
        let scope: String
        let onlyUnread: Bool
    }
    private var query: Query { Query(scope: scope, onlyUnread: onlyUnread) }
    private var busy: Bool { requests.isLoading || isUpdating }
    private var resultsCurrent: Bool { displayedQuery == query }
    private var canUseResults: Bool { resultsCurrent && !isUpdating }
    var body: some View {
        AccountSettingsList {
            AccountSettingsHeading("消息中心", detail: "评论回复、追更与任务进展，都收在这里。")
                .padding(.bottom, 24)
                .readingSpaceEntrance(0)
            Section {
                Picker("消息筛选", selection: $onlyUnread) { Text("全部").tag(false); Text("未读 \(unread)").tag(true) }.accessibleSegmentedPicker().disabled(isUpdating).padding(.bottom, 12).accessibilityIdentifier("messages.filter")
                NavigationLink { MessageSettingsView() } label: {
                    AccountSettingsActionLabel(title: "通知设置", symbol: "bell.badge")
                }
                .padding(.bottom, 16)
                .accessibilityIdentifier("messages.settings.entry")
            }
            if requests.isLoading && !loadingMore && (!resultsCurrent || items.isEmpty || retryingList) {
                AppLoadingState(items.isEmpty ? "正在读取消息…" : "正在更新消息…",
                                placement: items.isEmpty ? .page : .inline, skeleton: .rows)
            }
            if !items.isEmpty && !resultsCurrent {
                Text("当前显示上次载入的消息，筛选成功后可继续操作。")
                    .font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("messages.stale")
            }
            if let error, failedOperation != .more {
                retryNotice(error)
            }
            Section {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    NavigationLink {
                        MessageDetailView(id: item.id) { await confirmedRead(id: item.id) }
                    } label: {
                        HStack(alignment: .top, spacing: 12) {
                            Circle().fill(item.readAt == nil ? AppTheme.primary : .clear).frame(width: 7, height: 7).padding(.top, 7)
                            VStack(alignment: .leading, spacing: 8) {
                                Text(item.title).font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                                if !item.body.isEmpty { Text(item.body).foregroundStyle(.secondary) }
                                Text(Date(timeIntervalSince1970: item.createdAt / 1000), format: .dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical, 16)
                            .overlay(alignment: .bottom) {
                                ReadingSpace.profileLine.frame(height: 0.5).accessibilityHidden(true)
                            }
                    }.accessibilityLabel("\(item.readAt == nil ? "未读，" : "")\(item.title)，\(item.body)")
                        .modifier(MessageRowEntrance(index: index, identity: String(displayedQuery?.onlyUnread ?? false)))
                        .opacity(resultsCurrent ? 1 : 0.5)
                        .disabled(!canUseResults)
                        .accessibilityIdentifier("messages.row.\(item.id)")
                }
                if items.isEmpty && resultsCurrent && !busy && error == nil && !hasMore {
                    Text(onlyUnread ? "暂时没有未读消息。" : "这里会收下新的评论回复和任务结果。")
                        .foregroundStyle(.secondary)
                }
                if let error, failedOperation == .more {
                    retryNotice(error)
                } else if hasMore {
                    Button { Task { await load(more: true) } } label: {
                        AccountSettingsActionLabel(title: loadingMore ? "正在加载更多…" : "加载更多",
                                                   symbol: "arrow.down", isWorking: loadingMore)
                    }
                    .disabled(!canUseResults || busy).accessibilityIdentifier("messages.more")
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { Task { await markAll() } } label: {
                    if isUpdating { AppActivityIndicator(tint: AppTheme.primary) }
                    else { Text("全部已读") }
                }
                .accessibilityLabel(isUpdating ? "正在标为全部已读" : "全部已读")
                .disabled(busy || !resultsCurrent || unread == 0)
            }
        }
        .refreshable { await load() }
        .task(id: query) {
            // 返回未读列表后再移除已读行，避免在详情页内销毁所属的 NavigationLink。
            if onlyUnread && resultsCurrent { items.removeAll { $0.readAt != nil } }
            await load()
        }
        .onChange(of: scenePhase) { _, value in if value == .active { Task { await load() } } }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: onlyUnread)
        .onDisappear { requests.invalidate() }
    }
    @ViewBuilder private func retryNotice(_ message: String) -> some View {
        AccountSettingsNote(message, isError: true)
        Button {
            let operation = failedOperation
            Task {
                switch operation {
                case .markAll: await markAll()
                case .more: await load(more: true)
                case .refresh: await load()
                }
            }
        } label: {
            AccountSettingsActionLabel(title: failedOperation == .markAll ? "重试全部已读" :
                                        (failedOperation == .more ? "重试加载更多" : "重试"), symbol: "arrow.clockwise")
        }
        .disabled(busy).accessibilityIdentifier("messages.retry")
    }

    private func load(more: Bool = false) async {
        guard !isUpdating else { return }
        let current = query
        let cache = ReaderSnapshot()
        let key = LibraryMessagePage.key(current.onlyUnread)
        let ticket: ListRequestGuard<Query>.Ticket
        if more {
            guard canUseResults, hasMore, let next = requests.beginNext(current) else { return }
            ticket = next
        } else {
            ticket = requests.begin(current)
        }
        retryingList = !more && error != nil
        error = nil
        paginationRequest = more
        defer { requests.finish(ticket) }
        @MainActor func active() -> Bool {
            requests.isLatest(ticket, query: query) && !Task.isCancelled && cache?.isCurrent != false
        }
        if !more, !resultsCurrent, let saved = await cache?.read(LibraryMessagePage.self, key: key) {
            guard active(), requests.accepts(ticket, query: query) else { return }
            display(saved, for: current)
            requests.finish(ticket, succeeded: true)
        }
        guard active() else { return }
        let target = !more && resultsCurrent ? items.count : 0
        var rows: [LibraryMessage] = more ? items : []
        var seen = Set(rows.map(\.id))
        do {
            var updated: LibraryMessagePage
            repeat {
                var parameters = ["unread": current.onlyUnread ? "1" : "0"]
                if let last = rows.last {
                    parameters["before"] = String(Int64(last.createdAt))
                    parameters["beforeId"] = last.id
                }
                let result: LibraryMessagePage = try await APIClient.shared.getReader(
                    "/api/notifications?" + ReaderQuery.encode(parameters), auth: true, timeout: ReaderSnapshot.refreshTimeout
                )
                guard active() else { return }
                let incoming = result.items.filter { seen.insert($0.id).inserted }
                rows += incoming
                updated = LibraryMessagePage(items: rows, unread: result.unread, hasMore: result.hasMore && !incoming.isEmpty)
            } while updated.hasMore && rows.count < target
            display(updated, for: current)
            requests.finish(ticket, succeeded: true)
            await cache?.save(updated, key: key)
            await cache?.save(updated.unread, key: LibraryMessagePage.badge)
        } catch {
            guard active() else { return }
            failedOperation = more && !ReaderSnapshot.accessDenied(error) ? .more : .refresh
            self.error = AppCopy.friendlyError(error)
            if ReaderSnapshot.accessDenied(error) {
                items = []; unread = 0; hasMore = false; displayedQuery = nil
                await LibraryMessagePage.invalidate(cache)
            }
        }
    }

    private func display(_ page: LibraryMessagePage, for current: Query) {
        items = page.items
        unread = page.unread
        hasMore = page.hasMore
        displayedQuery = current
    }

    private func confirmedRead(id: String?) async {
        if let id, !items.contains(where: { $0.id == id && $0.readAt == nil }) { return }
        requests.invalidate()
        error = nil
        var page = LibraryMessagePage(items: items, unread: unread, hasMore: hasMore)
        page.confirmRead(id: id, onlyUnread: id == nil && displayedQuery?.onlyUnread == true,
                         at: Date().timeIntervalSince1970 * 1000)
        items = page.items
        unread = page.unread
        if id == nil && displayedQuery?.onlyUnread == true { hasMore = false }
        await ReaderSnapshot()?.confirmMessagesRead(id: id, count: unread)
    }

    private func markAll() async {
        guard !busy, resultsCurrent, unread > 0 else { return }
        let owner = scope
        requests.invalidate()
        error = nil
        isUpdating = true
        do {
            try await MessageRead(all: true).send()
            guard owner == scope else { isUpdating = false; return }
            await confirmedRead(id: nil)
            isUpdating = false
            if owner == scope, !Task.isCancelled { await load() }
        } catch {
            isUpdating = false
            guard owner == scope, !Task.isCancelled else { return }
            failedOperation = ReaderSnapshot.accessDenied(error) ? .refresh : .markAll
            self.error = AppCopy.friendlyError(error)
            if ReaderSnapshot.accessDenied(error) {
                requests.invalidate()
                items = []; unread = 0; hasMore = false; displayedQuery = nil
                await LibraryMessagePage.invalidate(ReaderSnapshot())
            }
        }
    }
}
struct MessageRowEntrance: ViewModifier {
    let index: Int
    let identity: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false
    func body(content: Content) -> some View {
        content.opacity(reduceMotion || appeared ? 1 : 0).offset(y: reduceMotion || appeared ? 0 : 4)
            .task(id: identity) {
                guard !reduceMotion else { appeared = true; return }
                appeared = false
                withAnimation(AppMotion.micro.delay(min(Double(index) * 0.018, 0.18))) { appeared = true }
            }
    }
}
private struct MessageDetailView: View {
    let id: String
    let onRead: () async -> Void
    @Environment(AppState.self) private var appState
    @State private var detail: LibraryMessageDetail?
    @State private var saved: SavedMessageText?
    @State private var detailRevision: UUID?
    @State private var error: String?
    @State private var retry = 0
    private var scope: String { "\(appState.user?.id ?? "")|\(APIClient.shared.token ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.revision)|\(retry)" }
    var body: some View {
        AccountSettingsPage {
            if detailRevision == ContentAccessStore.shared.revision, let detail {
                AccountSettingsHeading(detail.item.title, detail: detail.item.body)
                Text(detail.text).foregroundStyle(ReadingSpace.ink).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if !detail.taskId.isEmpty {
                    NavigationLink { AdminAITasksView(taskID: detail.taskId) } label: {
                        AccountSettingsActionLabel(title: "查看任务详情", symbol: "list.bullet.rectangle")
                    }
                }
                if !detail.href.isEmpty {
                    AdminWebLink(title: detail.linkLabel + "（网页）", path: detail.href)
                        .frame(minHeight: AppLayout.minimumTouchTarget)
                }
            } else if detailRevision == ContentAccessStore.shared.revision, let saved {
                AccountSettingsHeading(saved.item.title, detail: saved.item.body)
                Text(saved.text).foregroundStyle(ReadingSpace.ink).textSelection(.enabled)
                Text("本机记录").font(.caption).foregroundStyle(.secondary)
            } else {
                AccountSettingsHeading("消息详情")
                if error == nil { AppLoadingState("正在读取消息详情…", skeleton: .text) }
            }
            if let error {
                AccountSettingsNote(error, isError: true)
                Button { retry += 1 } label: {
                    AccountSettingsActionLabel(title: "重试", symbol: "arrow.clockwise")
                }
            }
        }.task(id: scope) {
            let owner = scope
            if detailRevision != ContentAccessStore.shared.revision {
                saved = nil
                detail = nil
                detailRevision = ContentAccessStore.shared.revision
            }
            error = nil
            let cache = ReaderSnapshot()
            let key = "message-detail-" + id
            @MainActor func active() -> Bool { owner == scope && !Task.isCancelled && cache?.isCurrent != false }
            if let local = await cache?.read(SavedMessageText.self, key: key), local.item.id == id, active() {
                saved = local
            }
            guard active() else { return }
            do {
                let result: LibraryMessageDetail = try await APIClient.shared.getReader(
                    "/api/notifications/" + ReaderMediaAPI.pathSegment(id), auth: true, timeout: ReaderSnapshot.refreshTimeout
                )
                guard active() else { return }
                guard result.item.id == id else { throw APIError.invalidResponse }
                detail = result
                if result.item.kind != "task" {
                    await cache?.save(SavedMessageText(item: result.item, text: result.text), key: key)
                }
                guard active() else { return }
                if result.item.readAt == nil { try await MessageRead(id: id).send() }
                if owner == scope, cache?.isCurrent != false { await onRead() }
            } catch {
                guard active() else { return }
                self.error = AppCopy.friendlyError(error)
                if ReaderSnapshot.deniesBook(error) {
                    saved = nil
                    detail = nil
                    await cache?.invalidateLibrary(key)
                    await LibraryMessagePage.invalidate(cache)
                }
            }
        }
    }
}

struct MessageCenterEntry<RowLabel: View>: View {
    @ViewBuilder let label: (Int) -> RowLabel
    @Environment(AppState.self) private var appState
    @Environment(\.scenePhase) private var scenePhase
    @State private var unread = 0
    @State private var unreadScope: String?
    @State private var refreshID = UUID()
    private var scope: String { "\(appState.user?.id ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.revision)" }
    var body: some View {
        NavigationLink(value: ProfileRoute.messages) { label(unreadScope == scope ? unread : 0) }
            .accessibilityIdentifier("messages.entry")
            .task(id: scope) { await refresh() }
            .onChange(of: scenePhase) { _, value in
                if value == .active { Task { await refresh() } }
            }
    }
    private func refresh() async {
        guard appState.user != nil else { return }
        let owner = scope
        let ticket = UUID()
        refreshID = ticket
        let cache = ReaderSnapshot()
        @MainActor func active() -> Bool {
            owner == scope && refreshID == ticket && !Task.isCancelled && cache?.isCurrent != false
        }
        if let count = await cache?.read(Int.self, key: LibraryMessagePage.badge), active() {
            unread = count
            unreadScope = owner
        }
        guard active() else { return }
        do {
            let page: LibraryMessagePage = try await APIClient.shared.getReader(
                "/api/notifications?unread=1", auth: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard active() else { return }
            unread = page.unread
            unreadScope = owner
            await cache?.save(unread, key: LibraryMessagePage.badge)
        } catch {
            if active(), ReaderSnapshot.accessDenied(error) {
                unread = 0
                await LibraryMessagePage.invalidate(cache)
            }
        }
    }
}
