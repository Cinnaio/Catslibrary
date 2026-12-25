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
    @State private var stateOwner: UUID?
    @State private var allowsPolling = false
    @State private var pendingJobID: String?

    private var running: Bool { updating || pendingJobID != nil || state?.isRunning == true }
    private var refreshContext: String { "\(ContentAccessStore.shared.accountRevision)-\(scenePhase)" }
    private var ownsState: Bool { stateOwner == ContentAccessStore.shared.accountRevision }

    var body: some View {
        Group {
            if appState.user?.isAdmin == true { content }
            else { ContentUnavailableView("需要管理员权限", systemImage: "lock.shield") }
        }
        .task(id: refreshContext) {
            guard !Task.isCancelled else { return }
            if !ownsState {
                stateOwner = ContentAccessStore.shared.accountRevision
                updateRequest = UUID(); updating = false
                state = nil; error = nil; notice = nil; pendingJobID = nil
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
                    .disabled(loading || running || !state.hasConfig)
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
                ProgressView("正在读取更新路径…")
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
            state = value; error = nil
            if let jobID = pendingJobID, value.result != "running" || value.jobId == jobID || value.paths?.contains(where: { $0.jobId == jobID }) == true {
                pendingJobID = nil
            }
        } catch {
            guard !Task.isCancelled, ownsState, loadRequest == id, APIClient.shared.token == token else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }

    @MainActor private func checkUpdates() async {
        guard ownsState, allowsPolling, !loading, !running, state?.hasConfig == true,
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
            self.error = AppCopy.friendlyError(error)
        }
    }
}

private struct ChapterOriginsView: View {
    private struct Page: Decodable {
        struct Item: Decodable, Identifiable {
            let id, title, origin: String
            let order: Int
            let savedAt: Int64?
        }
        let items: [Item]
        let hasMore: Bool
    }

    let novel: Novel
    @Environment(AppState.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var query = ""
    @State private var page = 0
    @State private var data: Page?
    @State private var loading = true
    @State private var error: String?
    @State private var request = UUID()
    @State private var owner: UUID?

    private var account: UUID { ContentAccessStore.shared.accountRevision }

    var body: some View {
        ScrollViewReader { scroll in
            origins
                .onChange(of: page) { _, _ in scroll.scrollTo("origins-heading", anchor: .top) }
        }
    }

    private var origins: some View {
        AdminWorkspaceList(maximumWidth: 760) {
            AgentPanelHeading("当前章节来源", detail: novel.title + " · 按目录倒序，改标题或顺序不改变正文来源。")
                .id("origins-heading")
            if loading { ProgressView("正在读取章节来源…") }
            if let error {
                LoadErrorNotice(message: error, isLoading: loading) { Task { await load() } }
            }
            if let data, !loading, owner == account, app.user?.isAdmin == true {
                if data.items.isEmpty { AccountSettingsNote("没有找到章节。") }
                ForEach(Array(data.items.enumerated()), id: \.element.id) { index, item in
                    HStack(alignment: .firstTextBaseline, spacing: 14) {
                        Text("\(item.order)").font(.subheadline.monospacedDigit()).foregroundStyle(ReadingSpace.profileMuted)
                        VStack(alignment: .leading, spacing: 6) {
                            Text(item.title).font(serifFont(.headline, .medium))
                            Text(item.origin).font(.subheadline).foregroundStyle(AppTheme.primary)
                            if let saved = item.savedAt {
                                Text(Date(timeIntervalSince1970: Double(saved) / 1000).formatted(date: .numeric, time: .shortened))
                                    .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .readingSpaceEntrance(index)
                }
            }
            if !loading && (page > 0 || data?.hasMore == true) {
                AppAdaptiveRow {
                    Button("上一页") { page -= 1 }.disabled(page == 0 || loading)
                    Text("第 \(page + 1) 页").frame(maxWidth: .infinity)
                    Button("下一页") { page += 1 }.disabled(data?.hasMore != true || loading)
                }.buttonStyle(.borderless)
            }
        }
        .searchable(text: $query, prompt: "章号或章名")
        .onChange(of: query) { _, _ in page = 0 }
        .animation(reduceMotion ? nil : AppMotion.state, value: data?.items.map(\.id))
        .task(id: [novel.id, account.uuidString, query, String(page)]) { await load() }
        .refreshable { await load() }
    }

    @MainActor private func load() async {
        let ticket = UUID()
        request = ticket
        let scope = account
        loading = true
        error = nil
        defer { if ticket == request { loading = false } }
        guard app.user?.isAdmin == true, let token = APIClient.shared.token else { data = nil; return }
        let params = ["action": "chapter-origins", "novelId": novel.id, "page": String(page), "q": query]
        do {
            if !query.isEmpty { try await Task.sleep(for: .milliseconds(250)) }
            let result: Page = try await AdminAPI.parityRequest("GET", "/api/scrape?" + HomeView.query(params), token: token)
            guard !Task.isCancelled, ticket == request, scope == account, token == APIClient.shared.token else { return }
            owner = scope
            data = result
        } catch {
            guard !Task.isCancelled, ticket == request, scope == account else { return }
            data = nil
            self.error = AppCopy.friendlyError(error)
        }
    }
}
