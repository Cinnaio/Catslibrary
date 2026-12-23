import SwiftUI
import CatslibraryCore

/// 仅保留侧栏展示字段。继续创作前必须重新读取对话，不能恢复上次的任务状态。
struct SavedBookSession: Codable, Identifiable {
    let id, title, novelTitle, anchorTitle: String
    let updatedAt: Int64

    init(_ value: AIAgentSession) {
        id = value.id
        title = value.title
        novelTitle = value.novelTitle
        anchorTitle = value.anchorTitle
        updatedAt = value.updatedAt
    }
}

struct SavedBookHistory: Codable {
    let rows: [SavedBookSession]
    let offset: Int

    static func key(_ novel: String) -> String {
        ReaderSnapshot.pageKey("creation-sessions", query: [novel], page: 0, after: nil)
    }
}

/// Separate namespaces keep selections stable while either list is refreshing.
enum CreationHistoryItem: Identifiable {
    case book(AIAgentSession)
    case saved(SavedBookSession)
    case library(LibrarySession, String)

    var id: String {
        switch self {
        case .book(let value): "book:" + value.id
        case .saved(let value): "book:" + value.id
        case .library(let value, _): "library:" + value.id
        }
    }
    var title: String {
        switch self {
        case .book(let value): value.title
        case .saved(let value): value.title
        case .library(let value, _): value.title
        }
    }
    var subtitle: String {
        switch self {
        case .book(let value): value.novelTitle
        case .saved(let value): value.novelTitle
        case .library(_, let context): context
        }
    }
    var updatedAt: Int64? {
        switch self {
        case .book(let value): value.updatedAt
        case .saved(let value): value.updatedAt
        case .library(let value, _): value.updatedAt
        }
    }
    var anchorTitle: String {
        if case .book(let value) = self { return value.anchorTitle }
        if case .saved(let value) = self { return value.anchorTitle }
        return ""
    }
}

/// Flat history sits behind the conversation surface rather than inside another card.
struct AdminAgentHistorySidebar: View {
    let isPresented: Bool
    let sessions: [CreationHistoryItem]
    let selectedSessionID: String?
    let currentNovelTitle: String
    let hasCurrentNovel: Bool
    @Binding var filterByBook: Bool
    @Binding var search: String
    let loading: Bool
    let hasMore: Bool
    let deleting: Bool
    let error: String?
    let deleteError: String?
    let onNewConversation: () -> Void
    let onProjects: () -> Void
    let projectsAvailable: Bool
    let onArchive: (() -> Void)?
    let onOpen: (CreationHistoryItem) -> Void
    let onDelete: (AIAgentSession) -> Void
    let onRefresh: () async -> Void
    let onLoadMore: () async -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isSearching = false
    @State private var loadingEarlier = false
    @State private var showsStatusBarBackdrop = false
    @FocusState private var searchFocused: Bool

    private var searchTerm: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var matches: [CreationHistoryItem] {
        guard !searchTerm.isEmpty else { return sessions }
        return sessions.filter {
            [$0.title, $0.subtitle, $0.anchorTitle].contains { $0.localizedCaseInsensitiveContains(searchTerm) }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            List {
                Group {
                    HStack {
                        Text("Cat’s Library")
                            .font(.system(.title2, design: .serif).weight(.semibold))
                            .foregroundStyle(ReadingSpace.ink)
                            .accessibilityAddTraits(.isHeader)
                        Spacer(minLength: 4)
                        if let onArchive {
                            Menu {
                                Button("历史收藏", systemImage: "archivebox", action: onArchive)
                            } label: {
                                Image(systemName: "ellipsis").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("更多历史资料")
                        }
                    }
                    .padding(.vertical, 6)

                    Button(action: onProjects) {
                        Label("创作项目", systemImage: "folder")
                            .font(.body)
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(ReadingSpace.ink)
                    .disabled(!projectsAvailable)

                    if isSearching || !search.isEmpty {
                        searchField
                    } else {
                        Button {
                            withAnimation(reduceMotion ? nil : AppMotion.state) { isSearching = true }
                        } label: {
                            Label("搜索对话", systemImage: "magnifyingglass")
                                .font(.body)
                                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(ReadingSpace.ink)
                        .accessibilityIdentifier("agent.history.search.open")
                    }
                    if hasCurrentNovel { scopeMenu }
                    if !searchTerm.isEmpty {
                        Text("仅搜索已载入的记录")
                            .font(.caption)
                            .foregroundStyle(ReadingSpace.profileMuted)
                    }

                    Text(searchTerm.isEmpty ? "最近对话" : "搜索结果")
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .padding(.top, 20)
                        .padding(.bottom, 6)
                        .accessibilityAddTraits(.isHeader)

                    if let error {
                        LoadErrorNotice(message: error, isLoading: loading) { Task { await onRefresh() } }
                    }
                    if let deleteError {
                        Text(deleteError).font(.footnote).foregroundStyle(AppTheme.danger).textSelection(.enabled)
                    }
                    if loading && !loadingEarlier && (sessions.isEmpty || error != nil) {
                        ProgressView(error == nil ? "正在读取对话…" : "正在重试…")
                            .font(.footnote)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                    if matches.isEmpty && (!loading || !sessions.isEmpty) && error == nil { emptyState }

                    ForEach(Array(matches.enumerated()), id: \.element.id) { index, session in
                        sessionButton(session)
                            .readingSpaceEntrance(index)
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                if case .book(let book) = session {
                                    Button("删除", systemImage: "trash", role: .destructive) { onDelete(book) }
                                        .disabled(deleting)
                                }
                            }
                            .contextMenu {
                                if case .book(let book) = session {
                                    Button("删除对话", systemImage: "trash", role: .destructive) { onDelete(book) }
                                        .disabled(deleting)
                                }
                            }
                    }
                    .id("\(filterByBook):\(searchTerm)")

                    if hasMore {
                        Button {
                            guard !loading, !loadingEarlier else { return }
                            loadingEarlier = true
                            Task {
                                defer { loadingEarlier = false }
                                await onLoadMore()
                            }
                        } label: {
                            HStack(spacing: 8) {
                                if loadingEarlier { ProgressView().controlSize(.small) }
                                Text(loadingEarlier ? "正在加载更早对话…" : "加载更早对话")
                            }
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .disabled(loading || loadingEarlier)
                    }
                }
                .listRowInsets(EdgeInsets(top: 2, leading: 24, bottom: 2, trailing: 20))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .contentMargins(.top, 8, for: .scrollContent)
            .contentMargins(.bottom, 16, for: .scrollContent)
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectHidden(true, for: .top)
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.contentOffset.y + scroll.contentInsets.top > 1
            } action: { _, isScrolled in
                showsStatusBarBackdrop = isScrolled
            }
            .refreshable { await onRefresh() }

            footer
                .padding(.horizontal, 24)
                .padding(.top, 12)
                .padding(.bottom, 16)
        }
        .frame(maxHeight: .infinity)
        .background(ReadingSpace.canvas)
        .overlay(alignment: .top) {
            if isPresented && showsStatusBarBackdrop {
                GeometryReader { geometry in
                    ReadingSpaceStatusBarBackdrop(topInset: geometry.safeAreaInsets.top, paper: ReadingSpace.canvas)
                        .offset(y: -geometry.safeAreaInsets.top)
                }
                .allowsHitTesting(false)
            }
        }
        .onChange(of: isSearching) { _, value in searchFocused = value && isPresented }
        .onChange(of: isPresented) { _, value in
            if !value { searchFocused = false }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("对话历史侧栏")
    }

    private var footer: some View {
        Button(action: onNewConversation) {
            Label("新建对话", systemImage: "plus")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ReadingSpace.onSummary)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .background(ReadingSpace.summary, in: Capsule())
        }
        .buttonStyle(ScaleButtonStyle())
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("agent.history.new")
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var scopeMenu: some View {
        Menu {
            Picker("对话范围", selection: $filterByBook) {
                Text("全部对话").tag(false)
                Text("当前作品").tag(true)
            }
        } label: {
            AppAdaptiveRow(spacing: 8) {
                HStack(spacing: 12) {
                    Image(systemName: "books.vertical").accessibilityHidden(true)
                    Text(filterByBook ? "当前作品" : "全部对话")
                    Image(systemName: "chevron.down")
                        .font(.caption2)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .accessibilityHidden(true)
                }
                .font(.body)
                .foregroundStyle(ReadingSpace.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                if filterByBook {
                    Text(currentNovelTitle)
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .appTextLineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("对话范围")
        .accessibilityValue(filterByBook ? "当前作品，\(currentNovelTitle)" : "全部对话")
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(searchTerm.isEmpty ? (filterByBook ? "这本书还没有对话" : "还没有对话") : "未找到匹配的对话")
                .font(.subheadline)
                .foregroundStyle(ReadingSpace.ink)
            Text(searchTerm.isEmpty ? "新建对话，开始一段创作。"
                 : (hasMore ? "可以加载更早的记录后继续查找。" : "试试其他标题、作品名或章节名。"))
                .font(.footnote)
                .foregroundStyle(ReadingSpace.profileMuted)
        }
        .padding(.vertical, 12)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityHidden(true)
            TextField("搜索已载入的对话", text: $search)
                .textFieldStyle(.roundedBorder)
                .font(.subheadline)
                .foregroundStyle(ReadingSpace.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($searchFocused)
                .accessibilityLabel("搜索已载入的对话")
                .accessibilityIdentifier("agent.history.search")
            Button("清除并收起搜索", systemImage: "xmark") {
                search = ""
                searchFocused = false
                withAnimation(reduceMotion ? nil : AppMotion.state) { isSearching = false }
            }
            .labelStyle(.iconOnly)
            .foregroundStyle(ReadingSpace.profileMuted)
            .frame(minWidth: 44, minHeight: 44)
            .buttonStyle(.plain)
        }
        .frame(minHeight: 48)
    }

    private func sessionButton(_ session: CreationHistoryItem) -> some View {
        let isSelected = selectedSessionID == session.id
        let updated = session.updatedAt.map { Date(timeIntervalSince1970: Double($0) / 1000) }
        return Button { onOpen(session) } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(session.title.isEmpty ? "新的对话" : session.title)
                    .font(.subheadline)
                    .foregroundStyle(ReadingSpace.ink)
                    .appTextLineLimit(1)
                if !filterByBook && !session.subtitle.isEmpty {
                    Text(session.subtitle)
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .appTextLineLimit(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(isSelected ? ReadingSpace.profileFill : Color.clear,
                        in: RoundedRectangle(cornerRadius: 10))
            .padding(.horizontal, -10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityValue(updated.map { "更新于 \($0.formatted(.dateTime.year().month().day()))" } ?? "")
        .accessibilityHint(session.anchorTitle.isEmpty ? "打开对话" : "续写起点：\(session.anchorTitle)")
        .accessibilityIdentifier("agent.history.session.\(session.id)")
    }
}
