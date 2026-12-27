import SwiftUI
import CatslibraryCore
private struct MessageWatchedBook: Decodable, Identifiable {
    let novelId: String
    let title: String
    var enabled: Bool
    let checksEnabled: Bool
    var id: String { novelId }
}
private struct MessageWatchedBooks: Decodable { let items: [MessageWatchedBook]; let hasMore: Bool }
struct MessageBookSubscriptionsView: View {
    @Environment(AppState.self) private var appState
    var body: some View {
        MessageBookSubscriptionsContent()
            .id("\(appState.user?.id ?? "")|\(APIClient.shared.token ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.mode)")
    }
}
private struct MessageBookSubscriptionsContent: View {
    @Environment(AppState.self) private var appState
    @State private var items: [MessageWatchedBook] = []
    @State private var search = ""
    @State private var offset = 0
    @State private var more = false
    @State private var updatingID: String?
    @State private var failedBookID: String?
    @State private var updateError: String?
    @State private var requests = ListRequestGuard<Query>()
    @State private var displayedQuery: Query?
    @State private var error: String?
    private var scope: String { "\(appState.user?.id ?? "")|\(APIClient.shared.token ?? "")|\(ServerConfig.serverURL)|\(ContentAccessStore.shared.mode)" }
    private struct Query: Hashable {
        let scope: String
        let search: String
        let offset: Int
    }
    private var query: Query {
        Query(scope: scope, search: search.trimmingCharacters(in: .whitespacesAndNewlines), offset: offset)
    }
    private var busy: Bool { requests.isLoading || updatingID != nil }
    private var resultsCurrent: Bool { displayedQuery == query }
    private var canUseResults: Bool { resultsCurrent && !busy }
    var body: some View {
        AccountSettingsList {
            AccountSettingsHeading("书架追更提醒", detail: "仅订阅收藏的书。保存新章节后合并提醒；补录已有章节不通知。目录未知或更换书源时，首次检查只建立记录。")
                .padding(.bottom, 24)
                .readingSpaceEntrance(0)
            if requests.isLoading {
                AppLoadingState(items.isEmpty ? "正在读取收藏…" : "正在更新结果…",
                                placement: items.isEmpty ? .page : .inline, skeleton: .books)
            }
            if displayedQuery != nil && !resultsCurrent {
                Text("当前显示上次载入的收藏，检索成功后可继续操作。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let error {
                AccountSettingsNote(error, isError: true)
                Button { Task { await load() } } label: {
                    AccountSettingsActionLabel(title: "重试", symbol: "arrow.clockwise")
                }
                .disabled(busy)
            }
            ForEach(Array(items.enumerated()), id: \.element.id) { index, book in
                subscriptionRow(book)
                .padding(.vertical, 16)
                .overlay(alignment: .bottom) { ReadingSpace.profileLine.frame(height: 0.5).accessibilityHidden(true) }
                .modifier(MessageRowEntrance(index: index, identity: "\(displayedQuery?.search ?? "")|\(displayedQuery?.offset ?? 0)"))
                .opacity(resultsCurrent ? 1 : 0.5)
            }
            if items.isEmpty && resultsCurrent && !busy && error == nil { Text("没有找到收藏的书。").foregroundStyle(.secondary) }
            HStack {
                if offset > 0 {
                    Button { offset = max(0, offset - 30) } label: {
                        Text("上一页").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                }
                Spacer()
                if more {
                    Button { offset += 30 } label: {
                        Text("下一页").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                }
            }
            .frame(minHeight: AppLayout.minimumTouchTarget)
            .tint(AppTheme.primary)
            .disabled(!canUseResults)
        }
        .searchable(text: $search, prompt: "搜索我的收藏")
        .onChange(of: search) { _, _ in offset = 0 }
        .task(id: query) { await load(debounce: true) }
        .onDisappear { requests.invalidate() }
    }
    private func subscriptionRow(_ book: MessageWatchedBook) -> some View {
        let working = updatingID == book.id
        let failed = failedBookID == book.id
        let action = book.enabled ? "取消订阅" : "订阅更新"
        return AppAdaptiveRow(spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(book.title).font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                if !book.checksEnabled { Text("站点尚未开启定时检查").font(.caption).foregroundStyle(.secondary) }
                if failed, let updateError { AccountSettingsNote(updateError, isError: true) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { Task { await toggle(book) } } label: {
                HStack {
                    if working { AppActivityIndicator(tint: AppTheme.primary) }
                    Text(working ? "正在保存…" : (failed ? "重试" + action : (book.enabled ? "已订阅" : action)))
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                .contentShape(Rectangle())
            }
            .foregroundStyle(AppTheme.primary)
            .disabled(!canUseResults)
            .accessibilityLabel(working ? "正在保存《\(book.title)》更新提醒" :
                "\(failed ? "重试" : "")\(book.enabled ? "取消" : "开启")《\(book.title)》更新提醒")
            .accessibilityValue(book.enabled ? "已订阅" : "未订阅")
        }
    }

    private func load(debounce: Bool = false) async {
        let current = query
        let ticket = requests.begin(current)
        error = nil
        failedBookID = nil
        updateError = nil
        defer { requests.finish(ticket) }
        do {
            if debounce { try await Task.sleep(for: .milliseconds(250)) }
            try Task.checkCancellation()
            let result: MessageWatchedBooks = try await APIClient.shared.get("/api/notifications/watches?" + ReaderQuery.encode(["search": current.search, "offset": String(current.offset)]), auth: true)
            guard requests.accepts(ticket, query: query), !Task.isCancelled else { return }
            items = result.items
            more = result.hasMore
            displayedQuery = current
            requests.finish(ticket, succeeded: true)
        } catch {
            guard requests.accepts(ticket, query: query), !Task.isCancelled else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }

    private func toggle(_ book: MessageWatchedBook) async {
        guard canUseResults, items.contains(where: { $0.id == book.id && $0.enabled == book.enabled }) else { return }
        let current = query
        updatingID = book.id
        failedBookID = nil
        updateError = nil
        do {
            try await APIClient.shared.requestVoid("PUT", "/api/notifications/watches/" + ReaderMediaAPI.pathSegment(book.id), body: APIClient.shared.jsonBody(["enabled": !book.enabled]), auth: true)
            updatingID = nil
            guard current.scope == scope, !Task.isCancelled else { return }
            if let index = items.firstIndex(where: { $0.id == book.id }) {
                items[index].enabled = !book.enabled
            }
            await load()
        } catch {
            updatingID = nil
            guard current == query, !Task.isCancelled else { return }
            failedBookID = book.id
            updateError = AppCopy.friendlyError(error)
        }
    }
}
