import SwiftUI
import CatslibraryCore

struct SourceRankingResponse: Codable {
    struct Ranking: Codable, Identifiable {
        let id: String
        let sourceId: String
        let sourceName: String
        let label: String
        let refreshedAt: Int64?
    }

    let rankings: [Ranking]
    let selectedId: String?
    let entries: [SourceRankingEntry]

    var selected: Ranking? { rankings.first { $0.id == selectedId } }

    func preview(for rankingID: String? = nil) -> Self {
        let id = rankingID ?? selectedId
        return Self(rankings: rankings, selectedId: id, entries: id == selectedId ? Array(entries.prefix(3)) : [])
    }

    static func key(_ id: String?, preview: Bool) -> String {
        ReaderSnapshot.pageKey("ranking", query: [preview ? "preview" : "full", id ?? ""], page: 0, after: nil)
    }

    @MainActor
    static func load(rankingID: String? = nil, preview: Bool = false) async throws -> Self {
        var parameters: [String: String] = [:]
        parameters["ranking"] = rankingID
        if preview, rankingID != nil { parameters["preview"] = "1" }
        let query = parameters.isEmpty ? "" : "?" + ReaderQuery.encode(parameters)
        return try await APIClient.shared.getReader("/api/novels/source-rankings" + query, refresh: true, timeout: ReaderSnapshot.refreshTimeout)
    }
}

struct SourceRankingEntry: Codable, Hashable, Identifiable, Sendable {
    let rank: Int
    let title: String
    let author: String
    let novelId: String?
    let updatedAt: Int64?
    let sourceUrl: String?
    let description: String?
    let rankingId: String?
    let bookKey: String?
    let searchBookKey: String?

    var id: Int { rank }

    // 搜索详情使用的短期签名只保留在本次联网响应中。榜单的 bookKey 是公开 URL 的摘要。
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(rank, forKey: .rank)
        try values.encode(title, forKey: .title)
        try values.encode(author, forKey: .author)
        try values.encodeIfPresent(novelId, forKey: .novelId)
        try values.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try values.encodeIfPresent(sourceUrl, forKey: .sourceUrl)
        try values.encodeIfPresent(description, forKey: .description)
        try values.encodeIfPresent(rankingId, forKey: .rankingId)
        try values.encodeIfPresent(bookKey, forKey: .bookKey)
    }

    func resourcePath(_ resource: String) -> String? {
        if let searchBookKey {
            return "/api/novels/source-search/\(resource)?" + ReaderQuery.encode(["book": searchBookKey])
        }
        guard let rankingId, let bookKey else { return nil }
        return "/api/novels/source-rankings/\(resource)?" + ReaderQuery.encode(["ranking": rankingId, "book": bookKey])
    }
}

struct SourceRankingsPresentation: Identifiable {
    let id = UUID()
    let rankingID: String
    let entry: SourceRankingEntry?
    let revision: UUID
}

struct SourceRankingPreview: View {
    let response: SourceRankingResponse
    let open: (SourceRankingEntry?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button { open(nil) } label: {
                HStack(spacing: 10) {
                    Text("书源榜单")
                        .font(serifFont(.title3, .medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: AppLayout.minimumTouchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let ranking = response.selected {
                Text("\(ranking.sourceName) · \(ranking.label)")
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .padding(.bottom, 4)
            }
            ForEach(response.entries) { entry in
                Button { open(entry) } label: { SourceRankingRow(entry: entry, featured: entry.rank == 1) }
                    .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
            }
        }
    }
}

struct SourceRankingsView: View {
    let selectRanking: (String) -> Void
    let updatePreview: (SourceRankingResponse) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var path: [SourceRankingEntry]
    @State private var requestedID: String
    @State private var response: SourceRankingResponse?
    @State private var errorMessage: String?
    @State private var isLoading = true
    @State private var requestID: UUID?
    @State private var attempt = 0

    private struct Request: Equatable {
        let rankingID: String
        let attempt: Int
    }

    init(presentation: SourceRankingsPresentation, selectRanking: @escaping (String) -> Void,
         updatePreview: @escaping (SourceRankingResponse) -> Void) {
        self.selectRanking = selectRanking
        self.updatePreview = updatePreview
        _requestedID = State(initialValue: presentation.rankingID)
        _path = State(initialValue: presentation.entry.map { [$0] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            ReaderPanelPage {
                ReaderPanelHeading("书源榜单")
                if let response, !response.rankings.isEmpty {
                    rankingMenu(response.rankings)
                }
                rankingContent
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .navigationDestination(for: SourceRankingEntry.self) { entry in
                SourceRankingDetail(entry: entry) {
                    if !path.isEmpty { path.removeLast() }
                    attempt += 1
                }
            }
            .refreshable { await load() }
        }
        .task(id: Request(rankingID: requestedID, attempt: attempt)) { await load() }
    }

    private func rankingMenu(_ rankings: [SourceRankingResponse.Ranking]) -> some View {
        let sources = Dictionary(grouping: rankings, by: \.sourceId)
        let sourceIDs = rankings.map(\.sourceId).reduce(into: [String]()) { result, id in
            if !result.contains(id) { result.append(id) }
        }
        let selected = rankings.first { $0.id == requestedID }
        let title = selected.map { "\($0.sourceName) · \($0.label)" } ?? "选择书源和榜单"
        return Menu {
            ForEach(sourceIDs, id: \.self) { id in
                if let boards = sources[id], let source = boards.first {
                    Section(source.sourceName) {
                        if id == "fanqie" {
                            fanqieRankingOptions(boards)
                        } else {
                            ForEach(boards) { rankingOption($0) }
                        }
                    }
                }
            }
        } label: {
            Label(title, systemImage: "chevron.up.chevron.down")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AppTheme.primary)
                .frame(minHeight: AppLayout.minimumTouchTarget)
        }
        .accessibilityLabel(title)
        .accessibilityIdentifier("sourceRankings.selector")
        .accessibilityHint("切换书源或榜单")
    }

    private func fanqieRankingOptions(_ boards: [SourceRankingResponse.Ranking]) -> some View {
        let groups = Dictionary(grouping: boards) { board in
            let parts = board.label.components(separatedBy: " · ")
            return parts.count == 3 ? "\(parts[0]) · \(parts[2])" : ""
        }
        return ForEach(groups.keys.sorted(), id: \.self) { group in
            let rankings = groups[group, default: []]
            if group.isEmpty {
                ForEach(rankings) { rankingOption($0) }
            } else {
                Menu(group) {
                    ForEach(rankings) { board in
                        rankingOption(board, title: board.label.components(separatedBy: " · ").dropFirst().first)
                    }
                }
            }
        }
    }

    private func rankingOption(_ board: SourceRankingResponse.Ranking, title: String? = nil) -> some View {
        let isSelected = requestedID == board.id
        return Button {
            guard requestedID != board.id else { return }
            requestedID = board.id
            selectRanking(board.id)
            if let response { updatePreview(response.preview(for: board.id)) }
        } label: {
            if isSelected {
                Label(title ?? board.label, systemImage: "checkmark")
            } else {
                Text(title ?? board.label)
            }
        }
        .accessibilityLabel(board.label)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    @ViewBuilder
    private var rankingContent: some View {
        let selected = response?.selected
        let matches = requestedID == selected?.id
        if let errorMessage {
            LoadErrorNotice(message: errorMessage, isLoading: isLoading) { attempt += 1 }
        }
        if let response, let selected {
            VStack(alignment: .leading, spacing: 8) {
                rankingStatus(selected, showsLoading: isLoading && !matches)
                if response.entries.isEmpty {
                    ContentUnavailableView(
                        selected.refreshedAt == nil ? "榜单等待更新" : "暂无可展示的上榜作品",
                        systemImage: "list.number"
                    )
                    .frame(maxWidth: .infinity)
                    .opacity(matches ? 1 : 0.4)
                    .animation(reduceMotion ? nil : AppMotion.micro, value: matches)
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(response.entries.enumerated()), id: \.element.id) { index, entry in
                            NavigationLink(value: entry) { SourceRankingRow(entry: entry) }
                                .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
                                .readingSpaceEntrance(index)
                                .transition(.identity)
                        }
                    }
                    .id(selected.id)
                    .transition(.identity)
                    .opacity(matches ? 1 : 0.4)
                    .animation(reduceMotion ? nil : AppMotion.micro, value: matches)
                    .disabled(!matches)
                    .accessibilityHidden(!matches)
                }
            }
            .transition(.identity)
        } else if isLoading {
            AppLoadingState("正在读取榜单…", skeleton: .books)
        } else if errorMessage == nil {
            ContentUnavailableView(
                selected?.refreshedAt == nil && selected != nil ? "榜单等待更新" : "暂无可展示的上榜作品",
                systemImage: "list.number"
            )
            .frame(maxWidth: .infinity)
        }
    }

    private func rankingStatus(_ selected: SourceRankingResponse.Ranking, showsLoading: Bool) -> some View {
        ZStack(alignment: .leading) {
            if let time = selected.refreshedAt {
                Text("更新于 \(Date(timeIntervalSince1970: Double(time) / 1000).formatted(date: .abbreviated, time: .shortened))")
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .opacity(showsLoading ? 0 : 1)
                    .accessibilityHidden(showsLoading)
            }
            if showsLoading {
                AppLoadingState("正在读取榜单…", placement: .inline)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        .animation(reduceMotion ? nil : AppMotion.micro, value: showsLoading)
    }

    private func load() async {
        let id = requestedID
        let ticket = UUID()
        requestID = ticket
        isLoading = true
        errorMessage = nil
        defer { if requestID == ticket { isLoading = false } }
        let cache = ReaderSnapshot()
        let key = SourceRankingResponse.key(id, preview: false)
        @MainActor func current() -> Bool {
            !Task.isCancelled && ticket == requestID && id == requestedID && cache?.isCurrent != false
        }
        if response?.selectedId != id, let saved = await cache?.read(SourceRankingResponse.self, key: key),
           saved.selectedId == id, current() {
            response = saved
            updatePreview(saved.preview())
        }
        guard current() else { return }
        do {
            let result = try await SourceRankingResponse.load(rankingID: id)
            guard current() else { return }
            if result.selectedId == nil {
                await cache?.invalidateLibrary(key)
                await cache?.invalidateLibrary(SourceRankingResponse.key(id, preview: true))
                guard current() else { return }
                response = nil
                let fallback = try await SourceRankingResponse.load()
                guard current() else { return }
                updatePreview(fallback.preview())
                // 默认接口只返回前三项。切换 ID 后由 .task 重新请求完整榜单。
                if let next = fallback.selectedId, next != id {
                    selectRanking(next)
                    requestedID = next
                }
                return
            }
            guard result.selectedId == id else { throw APIError.invalidResponse }
            let changesBoard = response?.selectedId != result.selectedId
            withAnimation(changesBoard && !reduceMotion ? AppMotion.state : nil) {
                response = result
                isLoading = false
            }
            updatePreview(result.preview())
            await cache?.save(result, key: key)
            await cache?.save(result.preview(), key: SourceRankingResponse.key(id, preview: true))
        } catch {
            guard current() else { return }
            errorMessage = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                response = nil
                await cache?.invalidateLibrary(key)
                await cache?.invalidateLibrary(SourceRankingResponse.key(id, preview: true))
            }
        }
    }
}

struct SourceRankingRow: View {
    let entry: SourceRankingEntry
    var showsRank = true
    var featured = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let collectionStatus = entry.novelId == nil ? "未收录" : (showsRank ? "" : "已收录")
        let prominent = featured && dynamicTypeSize < .xxxLarge
        let coverSize = CGSize(width: 34, height: 48)
        HStack(alignment: .center, spacing: 10) {
            if showsRank {
                Text("\(entry.rank)")
                    .font((prominent ? Font.title2 : Font.footnote).weight(.semibold).monospacedDigit())
                    .foregroundStyle(entry.rank <= 3 ? AppTheme.primary : ReadingSpace.profileMuted)
                    .frame(minWidth: 24, alignment: .leading)
                    .accessibilityLabel("第 \(entry.rank) 名")
            }
            if let novelID = entry.novelId {
                NovelCoverView(novelID: novelID, updatedAt: entry.updatedAt ?? 0, size: coverSize)
            } else {
                SourceRankingCover(entry: entry, size: coverSize)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.title)
                    .font(serifFont(prominent ? .headline : .subheadline, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if !entry.author.isEmpty || !collectionStatus.isEmpty {
                    Text([entry.author, collectionStatus].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

private struct SourceRankingCover: View {
    let entry: SourceRankingEntry
    let size: CGSize

    private var url: URL? {
        guard ContentAccessStore.shared.mode == "adult",
              let path = entry.resourcePath("cover"), let base = ServerConfig.shared.baseURL else { return nil }
        return APIRequestURL.resolve(ContentPolicy.readerPath(path, mode: "adult"), relativeTo: base)
    }

    var body: some View {
        CachedAsyncImage(isCover: true, url: url, targetSize: size, showsRetry: false) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            ZStack {
                ReadingSpace.profileFill
                Image(systemName: "book.closed")
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityHidden(true)
    }
}

private struct SourceRankingBookInfo: Codable {
    struct Directory: Codable {
        struct Chapter: Codable {
            let title: String
            let `protected`: Bool
        }

        let count: Int
        let chapters: [Chapter]
    }

    let description: String
    let directory: Directory?
}

struct SourceRankingDetail: View {
    let entry: SourceRankingEntry
    let didImport: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .caption) private var chapterNumberWidth: CGFloat = 24
    @State private var novel: Novel?
    @State private var bookInfo: SourceRankingBookInfo?
    @State private var isLoadingInfo = false
    @State private var errorMessage: String?
    @State private var importItem: DiscoverNovel?
    @State private var attempt = 0
    @State private var showsAllChapters = false

    private enum SectionAnchor: Hashable { case synopsis, directory }

    private var description: String {
        let detail = bookInfo?.description.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return detail.isEmpty ? (entry.description ?? "").trimmingCharacters(in: .whitespacesAndNewlines) : detail
    }

    var body: some View {
        Group {
            if let novel {
                NovelDetailView(novel: novel)
            } else if entry.novelId != nil {
                ReaderPanelPage {
                    bookHeader
                    if let errorMessage {
                        LoadErrorNotice(message: errorMessage, isLoading: false) { attempt += 1 }
                    } else {
                        SourceRankingDetailLoading("正在打开作品…", showsSynopsis: true)
                    }
                }
            } else {
                uncollectedDetail
            }
        }
        .sheet(item: $importItem) { item in
            DiscoverDetailSheet(item: item, autoStart: false) { imported in
                importItem = nil
                if imported { didImport() }
            }
        }
        .task(id: attempt) { await load() }
    }

    private var uncollectedDetail: some View {
        ScrollViewReader { scroll in
            ReaderPanelPage {
                bookHeader
                if let errorMessage {
                    if entry.resourcePath("detail") == nil { ReaderPanelNote(errorMessage) }
                    else { LoadErrorNotice(message: errorMessage, isLoading: isLoadingInfo) { attempt += 1 } }
                }
                if !description.isEmpty || bookInfo != nil {
                    SourceRankingSynopsis(text: description) {
                        scroll.scrollTo(SectionAnchor.synopsis, anchor: .top)
                    }
                    .id(SectionAnchor.synopsis)
                }
                if let bookInfo {
                    directorySection(bookInfo.directory) {
                        scroll.scrollTo(SectionAnchor.directory, anchor: .top)
                    }
                    .id(SectionAnchor.directory)
                } else if errorMessage == nil, entry.resourcePath("detail") != nil {
                    let showsSynopsis = description.isEmpty
                    SourceRankingDetailLoading(
                        showsSynopsis ? "正在读取源站简介和目录…" : "正在读取源站目录…",
                        showsSynopsis: showsSynopsis
                    )
                }
            }
        }
    }

    private var bookHeader: some View {
        let layout = dynamicTypeSize >= .xxxLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 17))
        return layout {
            bookCover
                .shadow(color: AppTheme.cardShadow, radius: 7, y: 4)
            VStack(alignment: .leading, spacing: 8) {
                Text(entry.title)
                    .font(serifFont(.title2, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if !entry.author.isEmpty {
                    Text(entry.author)
                        .font(.subheadline)
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
                Text(entry.novelId == nil ? "未收录" : "已收录")
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
                if entry.novelId == nil, AppState.shared.user?.isAdmin == true,
                   ContentAccessStore.shared.mode == "adult", let url = entry.sourceUrl {
                    Button {
                        importItem = DiscoverNovel(bookId: nil, title: entry.title, author: entry.author,
                            coverUrl: nil, url: url, existing: false, description: description,
                            chapterCount: bookInfo?.directory?.count, status: nil, source: nil, sourceName: nil)
                    } label: {
                        Label("导入作品", systemImage: "square.and.arrow.down")
                            .font(.footnote.weight(.semibold))
                            .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(AppTheme.primary)
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ReadingSpace.profileFill.opacity(0.55), in: RoundedRectangle(cornerRadius: 18))
    }

    @ViewBuilder
    private var bookCover: some View {
        let size = CGSize(width: 88, height: 124)
        if let id = entry.novelId {
            NovelCoverView(novelID: id, updatedAt: entry.updatedAt ?? 0, size: size)
        } else {
            SourceRankingCover(entry: entry, size: size)
        }
    }

    private func directorySection(_ directory: SourceRankingBookInfo.Directory?, onCollapse: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            AppAdaptiveRow {
                Text("目录预览")
                    .font(serifFont(.title3, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .accessibilityAddTraits(.isHeader)
                if let directory, directory.count > 0 {
                    if dynamicTypeSize < .xxxLarge { Spacer(minLength: 0) }
                    Text("已识别 \(directory.count) 章")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            if let directory, !directory.chapters.isEmpty {
                let visibleChapters = directory.chapters.prefix(showsAllChapters ? directory.chapters.count : 5)
                VStack(spacing: 0) {
                    ForEach(Array(visibleChapters.enumerated()), id: \.offset) { index, chapter in
                        Rectangle()
                            .fill(ReadingSpace.profileLine)
                            .frame(height: 1)
                            .accessibilityHidden(true)
                        chapterRow(chapter, number: index + 1)
                    }
                }
                if directory.chapters.count > 5 {
                    SourceRankingDisclosure(title: showsAllChapters ? "收起目录" : "查看前 \(directory.chapters.count) 章",
                                            isExpanded: showsAllChapters) {
                        withAnimation(reduceMotion ? nil : AppMotion.structural) {
                            showsAllChapters.toggle()
                            if !showsAllChapters { onCollapse() }
                        }
                    }
                }
            } else if directory == nil {
                ReaderPanelNote("暂时无法读取源站目录。")
                Button(isLoadingInfo ? "正在读取目录…" : "重试读取目录") { attempt += 1 }
                    .font(.subheadline.weight(.medium))
                    .frame(minHeight: AppLayout.minimumTouchTarget)
                    .disabled(isLoadingInfo)
            } else {
                ReaderPanelNote("源站目录没有可显示的章节。")
            }
        }
    }

    private func chapterRow(_ chapter: SourceRankingBookInfo.Directory.Chapter, number: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(number)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(ReadingSpace.profileMuted)
                .frame(minWidth: chapterNumberWidth, alignment: .leading)
                .accessibilityLabel("第 \(number) 项")
            AppAdaptiveRow(spacing: 8) {
                Text(chapter.title.isEmpty ? "未命名章节" : chapter.title)
                    .font(serifFont(.subheadline))
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if chapter.protected {
                    if dynamicTypeSize < .xxxLarge { Spacer(minLength: 0) }
                    Label("受限", systemImage: "lock")
                        .font(.caption)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .fixedSize()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }

    private func load() async {
        errorMessage = nil
        let cache = ReaderSnapshot()
        let key = entry.novelId.map { "detail-" + $0 } ?? ("source-detail-" + (entry.sourceUrl ?? ""))
        @MainActor func current() -> Bool { !Task.isCancelled && cache?.isCurrent != false }
        do {
            if let id = entry.novelId {
                if let saved = await cache?.read(Novel.self, key: key), saved.id == id,
                   !saved.isRestricted || ContentAccessStore.shared.mode == "adult", current() {
                    // 作品详情页会自行刷新元数据。
                    novel = saved
                    return
                }
                guard current() else { return }
                let response: NovelResponse = try await APIClient.shared.getReader(
                    "/api/novels/\(ReaderMediaAPI.pathSegment(id))", refresh: true, timeout: ReaderSnapshot.refreshTimeout
                )
                guard current(), response.novel.id == id else { return }
                novel = response.novel
                await cache?.save(response.novel, key: key)
            } else if let url = entry.sourceUrl, !url.isEmpty {
                if let saved = await cache?.read(SourceRankingBookInfo.self, key: key), current() { bookInfo = saved }
                guard current() else { return }
                guard let path = entry.resourcePath("detail") else {
                    if bookInfo == nil { errorMessage = "本机暂无目录，请联网后重新搜索这本书。" }
                    return
                }
                isLoadingInfo = true
                defer { isLoadingInfo = false }
                let response: SourceRankingBookInfo = try await APIClient.shared.getReader(
                    path, refresh: true, timeout: ReaderSnapshot.refreshTimeout
                )
                guard current() else { return }
                if response.directory == nil, let directory = bookInfo?.directory {
                    bookInfo = SourceRankingBookInfo(description: response.description, directory: directory)
                    errorMessage = "目录更新失败，暂时显示本机记录。"
                } else {
                    bookInfo = response
                    await cache?.save(response, key: key)
                }
            }
        } catch {
            guard current() else { return }
            errorMessage = AppCopy.friendlyError(error)
            if ReaderSnapshot.deniesBook(error) {
                novel = nil
                bookInfo = nil
                await cache?.invalidateLibrary(key)
            }
        }
    }
}

private struct SourceRankingDetailLoading: View {
    private let title: String
    private let showsSynopsis: Bool
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 8

    init(_ title: String, showsSynopsis: Bool) {
        self.title = title
        self.showsSynopsis = showsSynopsis
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            AppLoadingState(title, placement: .inline)
            VStack(alignment: .leading, spacing: 12) {
                if showsSynopsis {
                    VStack(alignment: .leading, spacing: 10) {
                        line(maxWidth: 88)
                        line(maxWidth: .infinity)
                        line(maxWidth: 236)
                    }
                    .padding(.bottom, 12)
                }
                ForEach(0..<3) { row in
                    HStack(spacing: 12) {
                        line(maxWidth: 16)
                        line(maxWidth: row == 1 ? 152 : 220)
                    }
                    .padding(.vertical, 5)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityHidden(true)
        }
    }

    private func line(maxWidth: CGFloat) -> some View {
        Capsule()
            .fill(ReadingSpace.profileLine)
            .frame(maxWidth: maxWidth)
            .frame(height: lineHeight)
    }
}

private struct SourceRankingSynopsis: View {
    let text: String
    let onCollapse: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false
    @State private var fullHeight: CGFloat = 0
    @State private var previewHeight: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("作品简介")
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            if text.isEmpty {
                ReaderPanelNote("源站暂未提供简介。")
            } else {
                synopsisText
                    .lineLimit(isExpanded ? nil : 4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(alignment: .topLeading) {
                        if !isExpanded {
                            synopsisText
                                .fixedSize(horizontal: false, vertical: true)
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
                                .hidden()
                                .accessibilityHidden(true)
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                        if !isExpanded { previewHeight = $0 }
                    }
                if isExpanded || (previewHeight > 0 && fullHeight > previewHeight + 1) {
                    SourceRankingDisclosure(title: isExpanded ? "收起简介" : "展开简介", isExpanded: isExpanded) {
                        withAnimation(reduceMotion ? nil : AppMotion.structural) {
                            isExpanded.toggle()
                            if !isExpanded { onCollapse() }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var synopsisText: some View {
        Text(text)
            .font(.subheadline)
            .foregroundStyle(ReadingSpace.ink)
            .lineSpacing(6)
    }
}

private struct SourceRankingDisclosure: View {
    let title: String
    let isExpanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Text(title)
                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(AppTheme.primary)
            .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
