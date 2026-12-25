import SwiftUI

/// A book-scoped native view of the same update runs shown by the Web workspace.
struct AdminNovelUpdatesView: View {
    let novel: Novel
    @Environment(AppState.self) private var appState
    @Environment(\.scenePhase) private var scenePhase
    @State private var state: NovelFollowup?
    @State private var loading = false
    @State private var updating = false
    @State private var error: String?
    @State private var notice: String?
    @State private var loadRequest = UUID()
    @State private var updateRequest = UUID()
    @State private var stateOwner: FollowupSnapshot?
    @State private var verified = false
    @State private var allowsPolling = false
    @State private var pendingJobID: String?

    private var running: Bool { updating || pendingJobID != nil || state?.isRunning == true }
    private var refreshContext: [String] {
        [ContentAccessStore.shared.accountRevision.uuidString, novel.id, ServerConfig.shared.baseURL?.absoluteString ?? "",
         String(describing: scenePhase), String(appState.user?.isAdmin == true)]
    }
    private var ownsState: Bool { stateOwner?.current == true && stateOwner?.novelID == novel.id }

    var body: some View {
        Group {
            if appState.user?.isAdmin == true { content }
            else { ContentUnavailableView("需要管理员权限", systemImage: "lock.shield") }
        }
        .task(id: refreshContext) {
            guard !Task.isCancelled else { return }
            if !ownsState {
                stateOwner = FollowupSnapshot(novel.id)
                verified = false
                updateRequest = UUID(); updating = false
                state = stateOwner?.cached; error = nil; notice = nil; pendingJobID = nil
            }
            loadRequest = UUID(); loading = false
            allowsPolling = scenePhase == .active
            guard allowsPolling else { return }
            await load()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(running ? 4 : 20)) }
                catch { return }
                await load()
            }
        }
        .onDisappear {
            allowsPolling = false
            loadRequest = UUID(); loading = false
            updateRequest = UUID(); updating = false
        }
    }

    private var content: some View {
        AdminWorkspaceList {
            AdminWorkspaceHeading("更新与来源", detail: novel.title)
            if ownsState, let error { LoadErrorNotice(message: error, isLoading: loading) { Task { await load() } } }
            if ownsState, let state {
                AdminWorkspaceSection("本书来源") {
                    sourceSummary(state)
                    NavigationLink { AdminFollowupView(novel: novel) } label: {
                        AdminWorkspaceEntry("追更设置", systemImage: "clock.arrow.circlepath")
                    }
                    NavigationLink { AdminNovelFileSourcesView(novel: novel, supportsBackup: state.paths != nil) } label: {
                        AdminWorkspaceEntry("附加文件与备用源", systemImage: "doc.on.doc")
                    }
                    Button { Task { await checkUpdates() } } label: {
                        AdminWorkspaceEntry(running ? "正在检查更新…" : "检查并更新章节",
                                            systemImage: "arrow.triangle.2.circlepath", isWorking: running)
                    }
                    .disabled(!verified || loading || running || !state.hasConfig)
                    .accessibilityIdentifier("admin.updates.check")
                    if !state.hasConfig {
                        AccountSettingsNote("请先在抓取中心配置网页目录与正文，再检查主备来源更新。")
                    }
                    if let notice { AccountSettingsNote(notice) }
                }
                AdminWorkspaceSection("更新路径") {
                    if state.hasChapterOrigins == true {
                        NavigationLink {
                            ChapterOriginsView(novel: novel)
                        } label: {
                            AdminWorkspaceEntry("当前章节来源", systemImage: "list.bullet.rectangle",
                                                detail: "逐章查看当前正文的写入渠道和时间")
                        }
                        .accessibilityIdentifier("admin.updates.origins")
                    } else {
                        AccountSettingsNote("站点升级后可查看每章当前正文的来源。")
                    }
                }
                AdminWorkspaceSection("更新记录") {
                    if let paths = state.paths {
                        if let latest = paths.first {
                            pathRun(latest).readingSpaceEntrance()
                            if paths.count > 1 {
                                DisclosureGroup("更早的更新 · \(paths.count - 1) 次") {
                                    ForEach(Array(paths.dropFirst().enumerated()), id: \.element.id) { index, path in
                                        pathRun(path).padding(.top, 16).readingSpaceEntrance(index)
                                    }
                                }
                            }
                        } else {
                            AccountSettingsNote((state.backupLabel ?? "").isEmpty
                                ? "尚无主备更新记录。在「附加文件与备用源」中设置备用源后，下一次检查会显示实际更新路径。"
                                : "尚无更新记录。下一次检查会先更新网页，再由蓝奏备用源核对并补齐连续的新章。")
                        }
                    } else {
                        AccountSettingsNote("当前站点尚未提供更新路径。更新站点后，可在这里查看网页、备用源和书库的入库明细。")
                    }
                    if !state.message.isEmpty { AccountSettingsNote(state.message) }
                    if let jobID = pendingJobID ?? state.jobId, !jobID.isEmpty {
                        NavigationLink("查看最近网页任务") { AdminJobsView(jobID: jobID) }
                    }
                }
            } else if loading || !ownsState {
                AppLoadingState("正在读取更新路径…", skeleton: .stats)
            }
        }
        .refreshable { await load() }
    }

    private func sourceSummary(_ state: NovelFollowup) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            sourceRow("网页主来源", symbol: "globe",
                      detail: URL(string: state.sourceUrl ?? "")?.host ?? (state.hasConfig ? "已配置网页来源" : "尚未配置"))
            sourceRow("蓝奏备用源", symbol: "doc.on.doc",
                      detail: state.paths == nil ? "当前站点暂不支持" : (state.backupLabel.flatMap { $0.isEmpty ? nil : $0 } ?? "尚未设置"))
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func sourceRow(_ title: String, symbol: String, detail: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: AppLayout.rowIconSpacing) {
            AppRowIcon(symbol).foregroundStyle(ReadingSpace.profileMuted)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).fontWeight(.medium)
                Text(detail).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }

    private func pathRun(_ path: NovelFollowupPath) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(AdminFormat.dateTime(path.startedAt))
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted).padding(.bottom, 18)
            pathStep("网页主来源", symbol: "globe", last: false) {
                Text(path.primary.label).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                Text(path.primary.statusLabel).font(.subheadline.weight(.medium))
                if !path.primary.message.isEmpty && ["partial", "failed"].contains(path.primary.status) {
                    AccountSettingsNote(path.primary.message, isError: path.primary.status == "failed")
                }
                chapterList(path.primary.chapters, count: path.primary.addedCount)
                if path.taskAvailable {
                    NavigationLink("查看网页任务") { AdminJobsView(jobID: path.jobId) }
                        .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                }
            }
            pathStep("蓝奏备用源", symbol: "doc.on.doc", last: false) {
                Text(path.backup.label).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                Text(path.backupStatusLabel).font(.subheadline.weight(.medium))
                if let file = path.backup.fileName, !file.isEmpty { Text(file).font(.footnote) }
                if let message = path.backup.message, !message.isEmpty {
                    AccountSettingsNote(message, isError: path.backup.status == "failed")
                }
                chapterList(path.backup.chapters, count: path.backup.addedCount)
                if let previewID = path.backup.previewId, !previewID.isEmpty {
                    NavigationLink("核对导入预览") {
                        AdminBookImportView(existingRunID: previewID, expectedNovelID: novel.id)
                    }
                    .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                } else if path.backup.needsReview {
                    NavigationLink("前往附加文件") { AdminNovelFileSourcesView(novel: novel) }
                        .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                }
            }
            pathStep("书库", symbol: "books.vertical", last: true) {
                Text(path.libraryStatusLabel).font(.subheadline.weight(.medium))
                if path.backup.needsReview { AccountSettingsNote("还有章节或文件需要人工核对。") }
                if path.backup.status == "rolled-back" { AccountSettingsNote("备用源本批次已撤回，不计入本次入库章节。") }
                NavigationLink("查看本书章节") { AdminChaptersView(initialNovel: novel) }
                    .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            }
        }
        .buttonStyle(.borderless)
        .tint(AppTheme.primary)
        .accessibilityIdentifier("admin.updates.path.\(path.jobId)")
    }

    private func pathStep<Content: View>(_ title: String, symbol: String, last: Bool,
                                         @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 14) {
            AppRowIcon(symbol)
                .foregroundStyle(AppTheme.primary)
                .frame(width: 32, height: 32)
                .background(AppTheme.primary.opacity(0.08), in: Circle())
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(serifFont(.headline, .medium)).accessibilityAddTraits(.isHeader)
                content()
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.bottom, last ? 0 : 24)
        .background(alignment: .topLeading) {
            if !last {
                Rectangle().fill(ReadingSpace.profileMuted.opacity(0.25))
                    .frame(width: 1).padding(.leading, 15.5).padding(.top, 38).padding(.bottom, 6)
                    .accessibilityHidden(true)
            }
        }
    }

    @ViewBuilder private func chapterList(_ chapters: [NovelFollowupPath.Chapter], count: Int) -> some View {
        if !chapters.isEmpty {
            DisclosureGroup("查看入库章节 · \(count) 章") {
                ForEach(Array(chapters.enumerated()), id: \.offset) { index, chapter in
                    Text("\(chapter.order) · \(chapter.title)")
                        .font(.footnote).padding(.vertical, 6).readingSpaceEntrance(index)
                }
                if count > chapters.count {
                    AccountSettingsNote("这里显示前 \(chapters.count) 章，完整记录见网页任务或导入历史。")
                }
            }
        }
    }

    @MainActor private func load() async {
        guard ownsState, allowsPolling, !loading, !updating,
              let token = APIClient.shared.token, appState.user?.isAdmin == true else { return }
        let id = UUID(); loadRequest = id; loading = true
        defer { if loadRequest == id { loading = false } }
        do {
            let value = try await AdminAPI.followup(novelID: novel.id, token: token)
            guard !Task.isCancelled, ownsState, loadRequest == id, APIClient.shared.token == token else { return }
            stateOwner?.remember(value)
            verified = true
            state = value; error = nil
            if let jobID = pendingJobID, value.result != "running" || value.jobId == jobID || value.paths?.contains(where: { $0.jobId == jobID }) == true {
                pendingJobID = nil
            }
        } catch {
            guard !Task.isCancelled, ownsState, loadRequest == id, APIClient.shared.token == token else { return }
            if ReaderSnapshot.accessDenied(error) { state = nil; verified = false; stateOwner?.discard() }
            self.error = AppCopy.friendlyError(error)
        }
    }

    @MainActor private func checkUpdates() async {
        guard ownsState, verified, allowsPolling, !loading, !running, state?.hasConfig == true,
              let token = APIClient.shared.token, appState.user?.isAdmin == true else { return }
        let id = UUID(); updateRequest = id; updating = true; error = nil; notice = nil
        defer { if updateRequest == id { updating = false } }
        do {
            let value: AdminJobActionResponse = try await AdminAPI.parityRequest("POST", "/api/scrape",
                body: ["action": "update", "novelId": novel.id], token: token)
            guard !Task.isCancelled, ownsState, updateRequest == id, APIClient.shared.token == token else { return }
            pendingJobID = value.jobId
            notice = value.message.flatMap { $0.isEmpty ? nil : $0 } ?? "更新已提交，路径将自动刷新。"
            updating = false
            await load()
        } catch {
            guard !Task.isCancelled, ownsState, updateRequest == id, APIClient.shared.token == token else { return }
            if ReaderSnapshot.accessDenied(error) { state = nil; verified = false; stateOwner?.discard() }
            self.error = AppCopy.friendlyError(error)
        }
    }
}

private struct ChapterOriginsView: View {
    private struct Item: Decodable, Identifiable {
        let id, title: String
        let order: Int
        let savedAt: Int64?
        let origin: String? // 旧站点逐章返回来源
    }

    private struct SourceRun: Decodable, Identifiable {
        let origin, kind: String
        var chapters: [Item]
        var id: String { chapters.first?.id ?? origin }
        var symbol: String {
            switch origin.components(separatedBy: " · ").first {
            case "网页抓取", "网页来源（推断）": return "globe"
            case "蓝奏备用源", "蓝奏附加源": return "icloud"
            case "手动编辑", "手动新增": return "pencil"
            case "AI 发布", "AI 改写": return "sparkles"
            case "来源未记录": return "questionmark.circle"
            default: return "doc.text"
            }
        }

        var range: String {
            guard let first = chapters.first, let last = chapters.last else { return "" }
            return chapters.count == 1 ? "第 \(first.order) 章" : "第 \(first.order) 至 \(last.order) 章 · \(chapters.count) 章"
        }
    }

    private struct Page: Decodable {
        let groups: [SourceRun]?
        let items: [Item]
        let hasMore: Bool
    }

    private struct Directory {
        let runs: [SourceRun]
        let total: Int
        let known: Int
        let unknown: Int
        let complete: Bool

        init(_ runs: [SourceRun], complete: Bool = true) {
            self.runs = runs
            self.complete = complete
            total = runs.reduce(0) { $0 + $1.chapters.count }
            known = runs.filter { $0.kind == "known" }.reduce(0) { $0 + $1.chapters.count }
            unknown = runs.filter { $0.kind == "unknown" }.reduce(0) { $0 + $1.chapters.count }
        }

        func matching(_ term: String) -> [SourceRun] {
            guard !term.isEmpty else { return runs }
            return runs.compactMap { run in
                let hits = run.chapters.filter { String($0.order) == term || $0.title.localizedCaseInsensitiveContains(term) }
                return hits.isEmpty ? nil : SourceRun(origin: run.origin, kind: run.kind, chapters: hits)
            }
        }
    }

    let novel: Novel
    @Environment(AppState.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var term = ""
    @State private var bySource = false
    @State private var expanded: Set<String> = []
    @State private var directory: Directory?
    @State private var limit = 20
    @State private var loading = true
    @State private var showingHelp = false
    @State private var error: String?
    @State private var request = UUID()
    @State private var owner: UUID?
    private var account: UUID { ContentAccessStore.shared.accountRevision }
    private var visible: Directory? { owner == account && app.user?.isAdmin == true ? directory : nil }
    private var input: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        ScrollViewReader { scroll in
            AdminWorkspaceList(maximumWidth: 760) {
                AgentPanelHeading("当前章节来源", detail: novel.title).id("origins-heading")
                if let data = visible { controls(data) }
                if let data = visible {
                    results(data.matching(term))
                        .opacity(input == term || reduceMotion ? 1 : 0.55)
                        .animation(reduceMotion ? nil : AppMotion.state, value: input == term)
                    if !data.complete && loading {
                        AppLoadingState("正在读取其余章节…", placement: .inline).frame(maxWidth: .infinity)
                    }
                } else if loading {
                    AppLoadingState("正在读取章节来源…", skeleton: .rows)
                        .frame(maxWidth: .infinity, minHeight: 220)
                        .transition(.identity)
                }
                if let error {
                    LoadErrorNotice(message: error, isLoading: loading) { Task { await load() } }
                }
            }
            .onChange(of: bySource) { _, _ in
                limit = 20
                scroll.scrollTo("origins-heading", anchor: .top)
            }
            .task(id: query) {
                if !input.isEmpty {
                    do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
                }
                guard !Task.isCancelled else { return }
                expanded.removeAll()
                term = input
                limit = 20
                scroll.scrollTo("origins-heading", anchor: .top)
            }
        }
        .searchable(text: $query, prompt: "章号或章名")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { showingHelp = true } label: { AppNavigationIcon("来源说明", systemName: "info.circle") }
            }
        }
        .alert("章节来源如何判定", isPresented: $showingHelp) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text("来源取决于最后写入当前正文的渠道。只核对正文、修改标题或调整顺序不会改变来源。时间为正文保存时间。\n\n旧章节仅有网页链接时标为推断，未记录来源的章节只显示章名和序号。按来源查看时，仅合并目录中相邻且来源一致的章节。")
        }
        .task(id: account) { await load() }
        .refreshable { await load() }
    }

    @ViewBuilder private func controls(_ data: Directory) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(data.complete ? "共 \(data.total) 章 · 已记录 \(data.known) 章" : "已读取 \(data.total) 章")
                .font(.subheadline.monospacedDigit())
            if data.unknown > 0 { Text("\(data.unknown) 章未保留来源记录，列表中省略来源行。") }
            let inferred = data.total - data.known - data.unknown
            if inferred > 0 { Text("另有 \(inferred) 章根据历史链接推断。") }
        }
        .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
        let picker = Picker("查看方式", selection: $bySource) {
            Text("按章节").tag(false)
            Text("按来源").tag(true)
        }
        if typeSize.isAccessibilitySize { picker.pickerStyle(.menu) }
        else { picker.pickerStyle(.segmented) }
    }

    @ViewBuilder private func results(_ runs: [SourceRun]) -> some View {
        let total = runs.reduce(0) { $0 + $1.chapters.count }
        if total == 0 {
            if visible?.complete == true {
                AccountSettingsNote(term.isEmpty ? "还没有章节。" : "没有找到匹配的章节。")
            }
        } else if bySource {
            ForEach(Array(runs.enumerated()), id: \.element.id) { index, run in
                DisclosureGroup(isExpanded: Binding(get: { expanded.contains(run.id) }, set: { open in
                    if open { expanded.insert(run.id) } else { expanded.remove(run.id) }
                })) {
                    ForEach(Array(run.chapters.enumerated()), id: \.element.id) { offset, item in
                        chapter(item, source: run, showOrigin: false).readingSpaceEntrance(offset)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        sourceLabel(run)
                        Text(term.isEmpty ? run.range : "匹配 \(run.chapters.count) 章")
                            .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                    }.frame(minHeight: 44)
                }
                .readingSpaceEntrance(index)
            }
        } else {
            let rows = runs.lazy.flatMap { run in run.chapters.lazy.map { (item: $0, source: run) } }
            ForEach(Array(rows.prefix(limit).enumerated()), id: \.element.item.id) { index, row in
                chapter(row.item, source: row.source, showOrigin: true)
                    .readingSpaceEntrance(index % 20)
                    .onAppear {
                        if index >= limit - 5 && limit < total { limit += 20 }
                    }
            }
            if limit >= total && visible?.complete == true {
                Text(term.isEmpty ? "已显示全部 \(total) 章" : "共找到 \(total) 章")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private func sourceLabel(_ run: SourceRun) -> some View {
        Label(run.origin, systemImage: run.symbol)
            .font(.subheadline)
            .foregroundStyle(run.kind == "known" ? AppTheme.primary : ReadingSpace.profileMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func chapter(_ item: Item, source: SourceRun, showOrigin: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 14) {
            Text("\(item.order)").font(.subheadline.monospacedDigit()).foregroundStyle(ReadingSpace.profileMuted)
            VStack(alignment: .leading, spacing: 6) {
                Text(item.title).font(serifFont(.headline, .medium))
                if showOrigin && source.kind != "unknown" { sourceLabel(source) }
                if let saved = item.savedAt, !showOrigin || source.kind != "unknown" {
                    Text(Date(timeIntervalSince1970: Double(saved) / 1000).formatted(date: .numeric, time: .shortened))
                        .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @MainActor private func load() async {
        let ticket = UUID()
        request = ticket
        let scope = account
        loading = true
        error = nil
        defer { if ticket == request { loading = false } }
        guard app.user?.isAdmin == true, let token = APIClient.shared.token else { directory = nil; return }
        do {
            var runs: [SourceRun] = []
            var page = 0
            var seen = Set<String>()
            repeat {
                let params = ["action": "chapter-origins", "novelId": novel.id, "view": "directory", "page": String(page)]
                let result: Page = try await AdminAPI.parityRequest("GET", "/api/scrape?" + HomeView.query(params), token: token)
                guard !Task.isCancelled, request == ticket, scope == account, token == APIClient.shared.token else { return }
                if let groups = result.groups { runs = groups; break }
                // 兼容只支持分页的站点。先还原目录，再按搜索词筛选。
                for item in result.items {
                    guard seen.insert(item.id).inserted else { throw APIError.invalidResponse }
                    let label = item.origin ?? "来源未记录"
                    if runs.last?.origin == label {
                        runs[runs.count - 1].chapters.append(item)
                    } else {
                        let kind = label == "来源未记录" ? "unknown" : label.contains("（推断）") ? "inferred" : "known"
                        runs.append(SourceRun(origin: label, kind: kind, chapters: [item]))
                    }
                }
                if !result.hasMore { break }
                guard !result.items.isEmpty else { throw APIError.invalidResponse }
                if page == 0 && visible == nil {
                    owner = scope
                    directory = Directory(runs, complete: false)
                }
                page += 1
            } while true
            // 已显示的末行不会再次触发 onAppear，刷新或旧站点补齐时接上下一批。
            if let previous = visible, previous.total <= limit { limit = max(20, previous.total + 20) }
            owner = scope
            directory = Directory(runs)
        } catch {
            guard !Task.isCancelled, request == ticket, scope == account, token == APIClient.shared.token else { return }
            if ReaderSnapshot.accessDenied(error) { directory = nil }
            self.error = AppCopy.friendlyError(error)
        }
    }
}
