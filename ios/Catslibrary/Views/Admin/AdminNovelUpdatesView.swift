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
