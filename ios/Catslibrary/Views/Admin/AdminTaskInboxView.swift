import SwiftUI

struct AdminTaskInboxView: View {
    let novelID: String?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var overview = AdminWorkspaceOverview()
    @State private var filter: AdminInboxFilter

    init(novelID: String? = nil, initialFilter: AdminInboxFilter = .all) {
        self.novelID = novelID
        _filter = State(initialValue: initialFilter)
    }

    private var visibleTasks: [AdminInboxItem] {
        overview.tasks.filter { (novelID == nil || $0.novelID == novelID) && filter.includes($0) }
    }

    var body: some View {
        AdminWorkspaceList {
            AdminWorkspaceHeading(novelID == nil ? "任务中心" : "本书任务")
            taskFilters
            if !overview.errors.isEmpty {
                LoadErrorNotice(message: overview.errors.joined(separator: "\n"), isLoading: overview.loading) {
                    Task { await overview.load() }
                }
            }
            AdminWorkspaceSection("近期任务") { taskResults }
            records
        }
        .refreshable { await overview.load(forceMetadata: true) }
        .task(id: "\(scenePhase)-\(ContentAccessStore.shared.accountRevision)") {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await overview.load()
                do { try await Task.sleep(nanoseconds: 8_000_000_000) } catch { return }
            }
        }
    }

    @ViewBuilder
    private var taskFilters: some View {
        let selection = Binding(get: { filter }, set: { value in
            withAnimation(reduceMotion ? nil : AppMotion.micro) { filter = value }
        })
        let picker = Picker("任务状态", selection: selection) {
            ForEach([AdminInboxFilter.all, .active, .attention]) { option in
                Text(option.rawValue).tag(option)
            }
        }
        if dynamicTypeSize >= .xxxLarge {
            picker.pickerStyle(.menu)
        } else {
            picker.pickerStyle(.segmented)
                .frame(minHeight: AppLayout.minimumTouchTarget)
        }
    }

    @ViewBuilder
    private var taskResults: some View {
        let tasks = visibleTasks
        if tasks.isEmpty {
            if overview.hasCompleteTaskSnapshot {
                ContentUnavailableView("没有匹配的近期任务", systemImage: "tray")
            } else if overview.loading || overview.errors.isEmpty {
                AppLoadingState("读取近期任务…", skeleton: .rows)
            }
        } else {
            ForEach(Array(tasks.enumerated()), id: \.element.id) { index, item in
                AdminInboxTaskLink(item: item, bookTitle: item.novelID.flatMap { overview.bookTitles[$0] })
                    .readingSpaceEntrance(index)
                    .transition(reduceMotion ? .identity : .opacity)
            }
        }
    }

    private var records: some View {
        AdminWorkspaceSection(novelID == nil ? "完整记录" : "继续查看") {
            NavigationLink { AdminAIGenerationsView(novelID: novelID, initialStatus: "draft") } label: {
                WorkspaceDirectoryEntry(title: novelID == nil ? "待处理草稿" : "本书待处理草稿")
            }
            if novelID != nil {
                NavigationLink { AdminTaskInboxView() } label: {
                    WorkspaceDirectoryEntry(title: "全部作品的任务")
                }
            } else {
                NavigationLink { AdminDownloadRecordsView() } label: {
                    WorkspaceDirectoryEntry(title: "下载记录")
                }
                NavigationLink { AdminAITasksView() } label: {
                    WorkspaceDirectoryEntry(title: "AI 任务")
                }
                NavigationLink { AdminJobsView() } label: {
                    WorkspaceDirectoryEntry(title: "抓取任务")
                }
            }
            AccountSettingsNote("近期任务汇总最近 100 项 AI 任务及服务端返回的抓取任务。")
        }
    }
}

struct AdminInboxTaskLink: View {
    let item: AdminInboxItem
    let bookTitle: String?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        NavigationLink {
            switch item {
            case .ai(let task): AdminAITasksView(taskID: task.id)
            case .scrape(let job): AdminJobsView(jobID: job.id)
            }
        } label: {
            taskRow
        }
        .accessibilityIdentifier("admin.inbox.\(item.id)")
    }

    private var statusLabel: String {
        switch item {
        case .ai: return AdminFormat.aiTaskStatus(item.status)
        case .scrape: return AdminFormat.jobStatus(item.status)
        }
    }

    private var statusColor: Color {
        if AdminInboxFilter.attention.includes(item) { return AppTheme.warning }
        if AdminInboxFilter.active.includes(item) { return AppTheme.primary }
        return ReadingSpace.profileMuted
    }

    private var taskRow: some View {
        let title = bookTitle.flatMap { $0.isEmpty ? nil : $0 }
        let detail = item.detail
        return VStack(alignment: .leading, spacing: 5) {
            Text(title ?? item.title)
                .font(title == nil ? .body : serifFont(.body, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .fixedSize(horizontal: false, vertical: true)
            AppAdaptiveRow(spacing: 10) {
                if title != nil {
                    Text(item.title)
                }
                Text(statusLabel)
                    .foregroundStyle(statusColor)
                if item.timestamp > 0 {
                    Text(AdminFormat.relativeTime(item.timestamp))
                        .frame(maxWidth: .infinity, alignment: dynamicTypeSize >= .xxxLarge ? .leading : .trailing)
                }
            }
            .font(.footnote)
            .foregroundStyle(ReadingSpace.profileMuted)
            .fixedSize(horizontal: false, vertical: true)
            if !detail.isEmpty {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .appTextLineLimit(2)
            }
        }
        .workspaceDirectoryRow()
    }
}
