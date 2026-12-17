import SwiftUI
import CatslibraryCore

struct SourceSearchOptions: Codable {
    struct Source: Codable, Identifiable, Sendable {
        let id: String
        let name: String
    }

    let sources: [Source]

    @MainActor
    static func load() async throws -> Self {
        try await APIClient.shared.getReader("/api/novels/source-search/sources", auth: true, refresh: true, timeout: ReaderSnapshot.refreshTimeout)
    }
}

struct SourceSearchBookPresentation: Identifiable {
    let id = UUID()
    let entry: SourceRankingEntry
    let revision: UUID
}

struct SourceSearchResults: View {
    let sources: [SourceSearchOptions.Source]
    let query: String
    let submission: UUID?
    let onSubmit: () -> Void
    let openBook: (SourceRankingEntry) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var sourceID = ""
    @State private var searchType: SearchType = .title
    @State private var run: SearchRun?
    @State private var sections: [String: SectionResults] = [:]

    private enum SearchType: String, CaseIterable, Sendable {
        case title, author
        var label: String { self == .title ? "书名" : "作者" }
    }

    private struct SearchRun: Equatable, Sendable {
        let id = UUID()
        let query: String
        let type: SearchType
        let sourceID: String
        let sources: [String]
        let revision: UUID
    }

    private struct Page: Codable, Sendable {
        let entries: [SourceRankingEntry]
        let hasMore: Bool
    }

    private struct SectionResults {
        var entries: [SourceRankingEntry] = []
        var page = 0
        var hasMore = false
        var isLoading = false
        var error: String?
        var retryAt: Date?
        var request = UUID()
        var savedOnly = false
    }

    private var selectedSources: [SourceSearchOptions.Source] {
        sources.filter { sourceID.isEmpty || $0.id == sourceID }
    }

    private var sourceName: String {
        sources.first { $0.id == sourceID }?.name ?? "全部书源"
    }

    private var activeRun: SearchRun? {
        guard let run, run.query == query, run.type == searchType, run.sourceID == sourceID,
              run.revision == ContentAccessStore.shared.revision else { return nil }
        return run
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            searchOptions
            if let activeRun {
                ForEach(selectedSources) { source in
                    resultSection(source, run: activeRun)
                        .id("\(activeRun.id):\(source.id)")
                }
            } else if query.isEmpty {
                ReaderPanelHeading("从书源查找", detail: "输入\(searchType.label)后，按搜索键或点「搜索书源」。")
                    .padding(.top, 12)
            } else if query.utf16.count > 100 {
                ReaderPanelNote("搜索词最多 100 个字符。")
            } else {
                Button("搜索书源", systemImage: "magnifyingglass", action: submit)
                    .buttonStyle(ReaderPanelButtonStyle(prominent: true, usesThemeColor: true))
                    .accessibilityIdentifier("discovery.source.submit")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: query) { _, _ in
            if activeRun == nil { clearSearch() }
        }
        .onChange(of: sourceID) { _, _ in clearSearch() }
        .onChange(of: searchType) { _, _ in clearSearch() }
        .onChange(of: ContentAccessStore.shared.revision) { _, _ in clearSearch() }
        .onChange(of: sources.map(\.id)) { _, ids in
            if !sourceID.isEmpty && !ids.contains(sourceID) { sourceID = "" }
            clearSearch()
        }
        .onChange(of: submission) { _, _ in submit() }
        .task(id: activeRun) {
            guard let run = activeRun else { return }
            await loadInitial(run)
        }
    }

    private var searchOptions: some View {
        AppAdaptiveRow(spacing: 8) {
            Menu {
                Picker("搜索来源", selection: $sourceID) {
                    Text("全部书源").tag("")
                    ForEach(sources) { source in Text(source.name).tag(source.id) }
                }
                .pickerStyle(.inline)
            } label: {
                optionLabel(sourceName, symbol: "globe")
            }
            .accessibilityLabel("搜索来源")
            .accessibilityValue(sourceName)
            .accessibilityIdentifier("discovery.source.provider")

            Menu {
                Picker("搜索方式", selection: $searchType) {
                    ForEach(SearchType.allCases, id: \.self) { type in
                        Text("按\(type.label)").tag(type)
                    }
                }
                .pickerStyle(.inline)
            } label: {
                optionLabel("按\(searchType.label)", symbol: "text.magnifyingglass")
            }
            .accessibilityLabel("搜索方式")
            .accessibilityValue("按\(searchType.label)")
        }
        .buttonStyle(.plain)
    }

    private func optionLabel(_ title: String, symbol: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityHidden(true)
            Text(title)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Image(systemName: "chevron.down")
                .font(.caption2.weight(.medium))
                .foregroundStyle(ReadingSpace.profileMuted)
                .accessibilityHidden(true)
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(ReadingSpace.ink)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
    }

    private func resultSection(_ source: SourceSearchOptions.Source, run: SearchRun) -> some View {
        let result = sections[source.id] ?? SectionResults(isLoading: true)
        return VStack(alignment: .leading, spacing: 8) {
            Text(source.name)
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            ForEach(Array(result.entries.enumerated()), id: \.offset) { index, entry in
                Button { openBook(entry) } label: { SourceRankingRow(entry: entry, showsRank: false) }
                    .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
                    .readingSpaceEntrance(index)
                    .transition(.identity)
            }
            if result.savedOnly {
                ReaderPanelNote("正在显示本机记录，可重新搜索以更新。")
            }
            Group {
                if result.isLoading {
                    AppLoadingState(result.page == 0 ? "正在搜索…" : "正在加载更多…", placement: .inline)
                } else if let retryAt = result.retryAt {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let seconds = Int(ceil(retryAt.timeIntervalSince(context.date)))
                        if seconds > 0 {
                            ReaderPanelNote("书源暂时受限，\(seconds) 秒后可重试")
                        } else {
                            Button("重新搜索") {
                                if result.savedOnly { submit() } else { loadNext(source.id, run: run) }
                            }
                                .frame(minHeight: AppLayout.minimumTouchTarget)
                        }
                    }
                } else if let error = result.error {
                    LoadErrorNotice(message: error, isLoading: false) { loadNext(source.id, run: run) }
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        if result.entries.isEmpty { ReaderPanelNote("这页没有可显示的作品。") }
                        if result.hasMore {
                            Button("加载更多") { loadNext(source.id, run: run) }
                                .font(.subheadline.weight(.medium))
                                .frame(minHeight: AppLayout.minimumTouchTarget)
                                .tint(AppTheme.primary)
                        } else if !result.entries.isEmpty {
                            Color.clear.frame(height: AppLayout.minimumTouchTarget).accessibilityHidden(true)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .transition(.identity)
        }
        .padding(.bottom, 10)
    }

    private func clearSearch() {
        run = nil
        sections = [:]
    }

    private func submit() {
        guard !query.isEmpty, query.utf16.count <= 100, !selectedSources.isEmpty else { return }
        let ids = selectedSources.map(\.id)
        sections = Dictionary(uniqueKeysWithValues: ids.map { ($0, SectionResults(isLoading: true)) })
        run = SearchRun(query: query, type: searchType, sourceID: sourceID, sources: ids, revision: ContentAccessStore.shared.revision)
        onSubmit()
    }

    private func loadInitial(_ run: SearchRun) async {
        await withTaskGroup(of: Void.self) { group in
            for source in run.sources where sections[source]?.page == 0 && sections[source]?.isLoading == true {
                group.addTask { await loadPage(source, run: run, page: 1) }
            }
        }
    }

    private func loadNext(_ source: String, run: SearchRun) {
        guard run == activeRun, var section = sections[source], !section.isLoading else { return }
        let page = section.page + 1
        section.isLoading = true
        section.error = nil
        section.request = UUID()
        withAnimation(reduceMotion ? nil : AppMotion.state) { sections[source] = section }
        Task { await loadPage(source, run: run, page: page) }
    }

    private func loadPage(_ source: String, run: SearchRun, page: Int) async {
        guard run == activeRun, let before = sections[source] else { return }
        let cache = ReaderSnapshot()
        let key = ReaderSnapshot.pageKey("source-search", query: [source, run.type.rawValue, run.query],
                                         page: page, after: before.entries.last.map { $0.novelId ?? $0.sourceUrl ?? "" })
        @MainActor func current() -> Bool {
            !Task.isCancelled && run == activeRun && sections[source]?.request == before.request && cache?.isCurrent != false
        }
        let saved = await cache?.read(Page.self, key: key)
        guard current() else { return }
        if let saved { apply(.success(saved), source: source, page: page, before: before, cached: true) }
        let query = ReaderQuery.encode(["source": source, "q": run.query, "type": run.type.rawValue, "page": String(page)])
        do {
            let response: Page = try await APIClient.shared.getReader(
                "/api/novels/source-search?" + query, auth: true, refresh: true, timeout: ReaderSnapshot.refreshTimeout
            )
            guard current() else { return }
            apply(.success(response), source: source, page: page, before: before)
            await cache?.save(response, key: key)
        } catch {
            guard current() else { return }
            if ReaderSnapshot.deniesBook(error) {
                apply(.failure(error), source: source, page: 1, before: SectionResults())
                await cache?.invalidateLibrary(key)
            } else if saved == nil {
                apply(.failure(error), source: source, page: page, before: before)
            } else if let cooldown = error as? SourceSearchCooldown {
                sections[source]?.retryAt = cooldown.until
            }
        }
    }

    private func apply(_ result: Result<Page, Error>, source: String, page: Int,
                       before: SectionResults, cached: Bool = false) {
        var section = before
        section.savedOnly = cached || before.savedOnly
        section.isLoading = false
        section.retryAt = nil
        switch result {
        case .success(let response):
            var seen = Set(section.entries.compactMap { $0.novelId ?? $0.sourceUrl })
            for entry in response.entries {
                guard let id = entry.novelId ?? entry.sourceUrl, seen.insert(id).inserted else { continue }
                section.entries.append(entry)
            }
            section.page = page
            section.hasMore = response.hasMore
            section.error = nil
        case .failure(let error):
            section.retryAt = (error as? SourceSearchCooldown)?.until
            section.error = AppCopy.friendlyError(error)
        }
        withAnimation(reduceMotion ? nil : AppMotion.state) {
            sections[source] = section
        }
    }
}
