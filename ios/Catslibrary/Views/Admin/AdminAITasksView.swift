import SwiftUI
import CatslibraryCore

/// AI 任务：任务列表（过滤 / 取消 / 重试 / 删除记录）。
struct AdminAITasksView: View {
    @State private var focusedTaskID: String?
    init(taskID: String? = nil) { _focusedTaskID = State(initialValue: taskID) }
    @State private var requests = ListRequestGuard<[String]>()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tasks: [AiTaskInfo] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var statusFilter = "all"
    @State private var pageOffset = 0
    @State private var totalTasks = 0
    @State private var loadedQuery: [String] = []
    private let pageSize = 50
    @State private var busyId: String?
    @State private var actionError: String?
    @State private var pendingDelete: AiTaskInfo?
    @State private var pendingDangerousOperation: AdminDangerousOperation?

    @State private var counts: [String: Int] = [:]
    @State private var supportsSearch = false
    @State private var showsSearch = false
    @State private var collapsedTitle = false
    @State private var retriedTaskID: String?
    @State private var searchText = ""
    @FocusState private var searchFocused: Bool
    @Environment(\.dismiss) private var dismiss
    private let filters = ["all", "running", "queued", "completed", "failed", "cancelled"]

    var body: some View {
        ScrollViewReader { proxy in
            AdminWorkspaceList {
                if focusedTaskID == nil {
                    AdminWorkspaceHeading("AI 任务", detail: summary).id("top")
                    Section {
                        results
                        pagination
                    } header: {
                        filtersBar
                    }
                } else {
                    results
                }
            }
            .onChange(of: taskQuery) { _, _ in
                if focusedTaskID == nil { proxy.scrollTo("top", anchor: .top) }
            }
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.contentOffset.y + scroll.contentInsets.top > 64
            } action: { _, collapsed in
                collapsedTitle = collapsed
            }
        }
        .navigationDestination(item: $retriedTaskID) { id in
            AdminAITasksView(taskID: id)
        }
        .toolbar {
            if collapsedTitle {
                ToolbarItem(placement: .principal) {
                    Text(focusedTaskID == nil ? "AI 任务" : "任务详情").font(serifFont(.headline, .medium))
                }
            }
            if focusedTaskID == nil && supportsSearch {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showsSearch.toggle()
                        if !showsSearch { searchText = "" }
                    } label: {
                        AppNavigationIcon(showsSearch ? "收起搜索" : "搜索任务", systemName: showsSearch ? "xmark" : "magnifyingglass")
                    }
                }
            }
            if let task = tasks.first, focusedTaskID == task.id {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu { actions(task) } label: {
                        AppNavigationIcon("任务操作", systemName: "ellipsis")
                    }
                    .disabled(busyId != nil)
                }
            }
        }
        .refreshable { await load() }
        .onChange(of: statusFilter) { _, _ in pageOffset = 0 }
        .onChange(of: searchText) { _, _ in pageOffset = 0 }
        .task(id: taskQuery + [String(describing: scenePhase)]) {
            guard scenePhase == .active else { return }
            if !search.isEmpty && loadedQuery.last != search {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            }
            await monitorTasks()
        }
        .alert("操作失败", isPresented: errorAlertBinding) {
            Button("好", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
        .confirmationDialog(
            "删除 AI 任务",
            isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("删除记录", role: .destructive) {
                guard let task = pendingDelete else { return }
                pendingDelete = nil
                Task { await delete(task) }
            }
            Button("取消", role: .cancel) { pendingDelete = nil }
        } message: {
            Text("删除后任务记录不可恢复。")
        }
        .adminDangerousOperationConfirmation($pendingDangerousOperation) { operation in
            guard operation.action == .terminateAITask,
                  let taskID = operation.targetIDs.first else { return }
            Task { await cancel(taskID: taskID, operationID: operation.operationID) }
        }
    }

    private var search: String { searchText.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var taskQuery: [String] { [focusedTaskID ?? "", statusFilter, String(pageOffset), search] }
    private var isTransitioning: Bool { !tasks.isEmpty && loadedQuery != taskQuery }

    private var summary: String {
        guard !loadedQuery.isEmpty else { return "" }
        let total = counts["all"] ?? totalTasks
        let active = counts["running"] ?? 0
        return (search.isEmpty ? "共 \(total) 个任务" : "找到 \(total) 个任务")
            + (active > 0 ? " · \(active) 个运行中" : "")
    }

    private var filtersBar: some View {
        VStack(spacing: 4) {
            if showsSearch {
                TextField("搜索输入、作品或任务类型", text: $searchText)
                    .focused($searchFocused)
                    .onAppear { searchFocused = true }
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12)
                    .frame(minHeight: AppLayout.minimumTouchTarget)
                    .background(AppTheme.controlFill, in: RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius))
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 18) {
                    ForEach(filters, id: \.self) { key in
                        let selected = key == statusFilter
                        Button {
                            statusFilter = key
                        } label: {
                            Text(key == "all" ? "全部" : AdminFormat.aiTaskStatus(key))
                                .font(.subheadline.weight(selected ? .semibold : .regular))
                                .foregroundStyle(selected ? AppTheme.primary : ReadingSpace.profileMuted)
                                .frame(minWidth: 44, minHeight: 44)
                                .overlay(alignment: .bottom) {
                                    if selected { Capsule().fill(AppTheme.primary).frame(height: 2) }
                                }
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityValue(counts[key].map { "\($0) 个任务" } ?? "")
                    }
                }
            }
        }
        .font(.body)
        .textCase(nil)
        .padding(.vertical, 4)
        .background(ReadingSpace.profilePaper)
    }

    @ViewBuilder private var pagination: some View {
        if totalTasks > pageSize || pageOffset > 0 {
            AppAdaptiveRow {
                Button("上一页") { pageOffset = max(0, pageOffset - pageSize) }
                    .disabled(pageOffset == 0)
                Spacer()
                Text("第 \(pageOffset / pageSize + 1) / \(max(1, (totalTasks + pageSize - 1) / pageSize)) 页")
                    .foregroundStyle(ReadingSpace.profileMuted)
                Spacer()
                Button("下一页") { pageOffset += pageSize }
                    .disabled(pageOffset + pageSize >= totalTasks)
            }
            .buttonStyle(ReaderPanelInlineButtonStyle())
            .disabled(isLoading || isTransitioning)
            .frame(minHeight: AppLayout.minimumTouchTarget)
        }
    }

    @ViewBuilder private var results: some View {
        if let errorMessage, !tasks.isEmpty {
            LoadErrorNotice(message: errorMessage, isLoading: isLoading) { Task { await load() } }
        }
        if isTransitioning {
            Text(errorMessage == nil ? "正在更新，以下为上一次的任务" : "更新失败，以下为上一次的任务")
                .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
        }
        if tasks.isEmpty {
            if let errorMessage {
                ContentUnavailableView {
                    Label("加载失败", systemImage: "wifi.slash")
                } description: { Text(errorMessage) } actions: {
                    Button("重试") { Task { await load() } }
                }
            } else if isLoading || loadedQuery != taskQuery {
                AppLoadingState("加载中…", skeleton: .rows).frame(minHeight: 160)
            } else {
                ContentUnavailableView(search.isEmpty ? "暂无任务" : "没有匹配的任务", systemImage: "tray")
            }
        } else if focusedTaskID != nil {
            if let task = tasks.first, focusedTaskID == task.id {
                detail(task)
            } else {
                AppLoadingState("加载中…", skeleton: .rows)
            }
        } else {
            ForEach(groups, id: \.title) { group in
                Text(group.title)
                    .font(serifFont(.title3, .medium))
                    .padding(.top, 8)
                    .accessibilityAddTraits(.isHeader)
                ForEach(Array(group.items.enumerated()), id: \.element.id) { index, task in
                    taskRow(task)
                        .readingSpaceEntrance(index)
                        .transition(reduceMotion ? .identity : .opacity)
                }
            }
            .opacity(isTransitioning ? 0.45 : 1)
            .disabled(isTransitioning)
        }
    }

    private struct TaskGroup {
        let title: String
        let items: [AiTaskInfo]
    }

    private var groups: [TaskGroup] {
        var titles = ["正在进行", "排队中", "需要关注"]
        var buckets: [String: [AiTaskInfo]] = [:]
        for task in tasks {
            let title: String
            switch task.status {
            case "running": title = "正在进行"
            case "queued": title = "排队中"
            case "failed": title = "需要关注"
            default:
                if let date = task.creationDate {
                    if Calendar.current.isDateInToday(date) { title = "今天" }
                    else if Calendar.current.isDateInYesterday(date) { title = "昨天" }
                    else { title = date.formatted(date: .abbreviated, time: .omitted) }
                } else { title = "更早" }
            }
            if !titles.contains(title) { titles.append(title) }
            buckets[title, default: []].append(task)
        }
        return titles.compactMap { title in
            buckets[title].map { TaskGroup(title: title, items: $0) }
        }
    }

    private func taskRow(_ task: AiTaskInfo) -> some View {
        HStack(spacing: 10) {
            NavigationLink {
                AdminAITasksView(taskID: task.id)
            } label: {
                TaskSummary(task: task)
            }
            if busyId == task.id {
                AdminInlineProgress()
            } else if task.status == "failed" && task.canRetry {
                Button("重试") { Task { await retry(task) } }
                    .buttonStyle(.borderless)
                    .frame(minWidth: 44, minHeight: 44)
                    .disabled(busyId != nil)
            }
        }
        .contextMenu { actions(task).disabled(busyId != nil) }
        .swipeActions(allowsFullSwipe: false) { actions(task, swipe: true).disabled(busyId != nil) }
    }

    @ViewBuilder private func actions(_ task: AiTaskInfo, swipe: Bool = false) -> some View {
        if task.isRunning {
            Button("取消任务", systemImage: "stop.circle") { requestCancel(task) }
        } else {
            if task.canRetry {
                Button("重试", systemImage: "arrow.clockwise") { Task { await retry(task) } }
            }
            if swipe {
                Button("删除记录", systemImage: "trash") { pendingDelete = task }.tint(AppTheme.danger)
            } else {
                Button("删除记录", systemImage: "trash", role: .destructive) { pendingDelete = task }
            }
        }
    }

    @ViewBuilder private func detail(_ task: AiTaskInfo) -> some View {
        VStack(spacing: 10) {
            Image(systemName: task.symbol).font(.title).foregroundStyle(task.tint)
            Text(task.kindLabel).font(serifFont(.title, .medium))
            Text(task.statusLabel).foregroundStyle(task.tint).font(.subheadline)
            if task.status == "running" { TaskLiveProgress(task: task) }
            if busyId == task.id { AdminInlineProgress() }
        }
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        if let error = task.error, !error.isEmpty {
            Text(error).foregroundStyle(AppTheme.danger).textSelection(.enabled)
            if task.canRetry {
                Button("重试任务") { Task { await retry(task) } }.disabled(busyId != nil)
            }
        }
        if let novelID = task.novelId, !novelID.isEmpty {
            NavigationLink(task.book.isEmpty ? "管理关联作品" : task.book) {
                AdminNovelWorkspaceLoader(novelID: novelID)
            }
        }
        if let prompt = task.prompt, !prompt.isEmpty {
            AdminWorkspaceSection("任务输入") { TaskText(text: prompt) }
        }
        if let result = task.output {
            AdminWorkspaceSection("生成结果") { TaskText(text: result) }
        }
        if ["continue", "write_chapter", "write_outline"].contains(task.kind ?? "") {
            NavigationLink("查看本次草稿与发布", destination: AdminAIGenerationsView(taskID: task.id))
                .accessibilityIdentifier("admin.task.results.\(task.id)")
        }
        if let reportURL = analysisReportURL(task) {
            Link("查看分析报告与核对记录", destination: reportURL)
        }
        if task.creationDate != nil {
            AdminWorkspaceSection("执行记录") {
                TaskHistory(task: task)
            }
        }
        DisclosureGroup("任务信息") {
            LabeledContent("任务 ID", value: task.id)
            if let batch = task.batchId, !batch.isEmpty { LabeledContent("批次 ID", value: batch) }
            if let current = task.current, let total = task.total, total > 0 {
                LabeledContent("进度", value: "\(current) / \(total)")
            }
            if !task.stepLabel.isEmpty { Text(task.stepLabel) }
        }
        .textSelection(.enabled)
        .font(.subheadline)
    }

    // MARK: - 数据

    private func analysisReportURL(_ task: AiTaskInfo) -> URL? {
        guard ["novel_analysis", "novel_analysis_review"].contains(task.kind ?? ""),
              let novelID = task.novelId, !novelID.isEmpty,
              let base = ServerConfig.shared.baseURL else { return nil }
        var components = URLComponents(url: base.appendingPathComponent("admin/ai"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "sub", value: "writing"), URLQueryItem(name: "view", value: "analysis"),
                                 URLQueryItem(name: "novel", value: novelID)]
        if let data = task.params?.data(using: .utf8),
           let params = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let reportID = params["reportId"] as? String, !reportID.isEmpty {
            components?.queryItems?.append(URLQueryItem(name: "report", value: reportID))
        }
        return components?.url
    }

    private func monitorTasks() async {
        await load()
        while !Task.isCancelled {
            let interval: UInt64 = tasks.contains(where: { $0.isRunning })
                ? 2_000_000_000
                : 15_000_000_000
            try? await Task.sleep(nanoseconds: interval)
            guard !Task.isCancelled else { return }
            await load()
        }
    }

    private func load() async {
        let query = taskQuery
        let ticket = requests.begin(query)
        isLoading = true
        defer {
            if requests.accepts(ticket, query: taskQuery) {
                requests.finish(ticket)
                isLoading = false
            }
        }
        do {
            let r: AiTasksResponse
            if let focusedTaskID {
                let detail = try await AdminAPI.aiTask(id: focusedTaskID, includeReply: true)
                r = AiTasksResponse(items: [detail.task], total: 1, limit: 1, offset: 0)
            } else {
                r = try await AdminAPI.aiTasks(status: query[1], limit: pageSize, offset: Int(query[2]) ?? 0,
                    search: search, matchingKinds: search.isEmpty ? [] : AdminFormat.aiTaskKinds.compactMap {
                        $0.value.localizedCaseInsensitiveContains(search) ? $0.key : nil
                    }.sorted(), activeFirst: true)
            }
            guard !Task.isCancelled, requests.accepts(ticket, query: taskQuery) else { return }
            if focusedTaskID == nil {
                supportsSearch = r.supportsSearch == true
                if !supportsSearch && !search.isEmpty {
                    showsSearch = false
                    searchText = ""
                    return
                }
                counts = r.counts ?? [:]
                if r.items.isEmpty && pageOffset > 0 {
                    pageOffset = max(0, pageOffset - pageSize)
                    return
                }
            }
            let changesQuery = loadedQuery != query || tasks.map(\.status) != r.items.map(\.status)
            withAnimation(changesQuery && !reduceMotion ? AppMotion.micro : nil) {
                tasks = r.items
                totalTasks = r.total ?? r.items.count
                loadedQuery = query
            }
            AdminAITaskCoordinator.shared.reconcile(tasks)
            errorMessage = nil
        } catch {
            guard !Task.isCancelled, requests.accepts(ticket, query: taskQuery) else { return }
            errorMessage = AppCopy.friendlyError(error)
        }
    }

    private func requestCancel(_ task: AiTaskInfo) {
        guard busyId == nil else { return }
        pendingDangerousOperation = AdminDangerousOperation(
            action: .terminateAITask,
            kind: .terminate,
            targetIDs: [task.id],
            title: "取消 AI 任务",
            message: "将终止“\(AdminFormat.aiTaskKind(task.kind ?? ""))”任务。任务可能已经产生部分用量，取消后不能继续。",
            confirmLabel: "确认取消任务"
        )
    }

    private func cancel(taskID: String, operationID: String) async {
        guard busyId == nil else { return }
        busyId = taskID
        defer { busyId = nil }
        do {
            try await AdminAPI.cancelAiTask(id: taskID, operationID: operationID)
            AdminAITaskCoordinator.shared.finish(taskID: taskID)
            await load()
        } catch {
            actionError = AppCopy.friendlyError(error)
        }
    }

    private func retry(_ task: AiTaskInfo) async {
        guard busyId == nil else { return }
        busyId = task.id
        defer { busyId = nil }
        do {
            let launch = try await AdminAITaskCoordinator.shared.start(
                key: AdminAITaskCoordinator.OperationKey.retry(taskID: task.id),
                kind: task.kind ?? "retry",
                resourceID: task.novelId,
                requestPayloadJSON: task.params,
                requestFingerprint: task.params
            ) { clientRequestID in
                let result = try await AdminAPI.retryAiTask(
                    id: task.id,
                    clientRequestID: clientRequestID
                )
                return result.taskId
            }
            if focusedTaskID != nil {
                focusedTaskID = launch.taskID
            } else {
                retriedTaskID = launch.taskID
            }
        } catch {
            actionError = AppCopy.friendlyError(error)
        }
    }

    private func delete(_ task: AiTaskInfo) async {
        guard busyId == nil else { return }
        busyId = task.id
        defer { busyId = nil }
        do {
            try await AdminAPI.deleteAiTask(id: task.id)
            AdminAITaskCoordinator.shared.finish(taskID: task.id)
            tasks.removeAll { $0.id == task.id }
            totalTasks = max(0, totalTasks - 1)
            if focusedTaskID == task.id {
                dismiss()
                return
            }
            if tasks.isEmpty && pageOffset > 0 {
                pageOffset = max(0, pageOffset - pageSize)
            } else {
                await load()
            }
        } catch {
            actionError = AppCopy.friendlyError(error)
        }
    }

    private var errorAlertBinding: Binding<Bool> {
        Binding(
            get: { actionError != nil },
            set: { if !$0 { actionError = nil } }
        )
    }
}

private extension AiTaskInfo {
    var kindLabel: String { AdminFormat.aiTaskKind(kind ?? "") }
    var statusLabel: String { AdminFormat.aiTaskStatus(status ?? "") }
    var book: String { novelTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }
    var creationDate: Date? { date(createdAt) }

    func date(_ value: Int64?) -> Date? {
        guard let value, value > 0 else { return nil }
        return Date(timeIntervalSince1970: Double(value) / 1000)
    }

    var canRetry: Bool {
        guard status == "failed" || status == "cancelled", let kind,
              ["continue", "write_chapter", "write_outline", "rewrite_selection", "cover",
               "cover_prompt", "plot_state", "relationship_profile"].contains(kind),
              let data = params?.data(using: .utf8),
              let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        if ["continue", "write_chapter", "write_outline"].contains(kind),
           body["analysisContextVersion"] as? Int != 2 { return false }
        guard kind == "continue" else { return true }
        guard let snapshot = body["continuationSnapshot"] as? [String: Any],
              let anchor = snapshot["anchor"] as? [String: Any],
              let chapter = anchor["chapterId"] as? String, !chapter.isEmpty else { return false }
        return snapshot["version"] as? Int == 2 && snapshot["contextPolicyVersion"] as? Int == 2
            && snapshot["context"] is String && snapshot["analysisReferences"] is [Any]
    }

    var output: String? {
        if let reply, !reply.isEmpty { return reply }
        guard status == "completed", let data = result?.data(using: .utf8),
              let fields = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        for key in ["suggestion", "text", "content", "reply", "prompt"] {
            if let value = fields[key] as? String, !value.isEmpty { return value }
        }
        return nil
    }

    var stepLabel: String {
        let value = step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return value.hasPrefix("正在生成封面（prompt：") ? "正在调用图像模型" : value
    }

    var symbol: String {
        switch status {
        case "completed": return "checkmark"
        case "queued": return "clock"
        case "running": return "sparkles"
        case "failed": return "exclamationmark.circle"
        case "cancelled": return "minus.circle"
        default: return "circle"
        }
    }

    var tint: Color {
        switch status {
        case "completed": return AppTheme.success
        case "running": return AppTheme.primary
        case "failed": return AppTheme.danger
        default: return ReadingSpace.profileMuted
        }
    }

    func elapsed(until end: Date?) -> String? {
        guard let start = creationDate, let end, end >= start else { return nil }
        let seconds = Int(end.timeIntervalSince(start).rounded(.down))
        if seconds < 60 { return "\(seconds) 秒" }
        if seconds < 3600 { return "\(seconds / 60) 分 \(seconds % 60) 秒" }
        return "\(seconds / 3600) 小时 \(seconds % 3600 / 60) 分"
    }
}

private struct TaskSummary: View {
    let task: AiTaskInfo

    var body: some View {
        let running = task.status == "running"
        let prompt = task.prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let title = prompt.isEmpty ? task.kindLabel : prompt
        let metadata = [
            title == task.kindLabel ? nil : task.kindLabel,
            task.book.isEmpty ? nil : "《\(task.book)》",
            task.status == "cancelled" ? task.statusLabel : nil,
            task.elapsed(until: task.date(task.finishedAt))
        ].compactMap { $0 }.joined(separator: " · ")
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: task.symbol)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(task.tint)
                .frame(width: 18)
                .accessibilityLabel(task.statusLabel)
            VStack(alignment: .leading, spacing: 6) {
                AppAdaptiveRow {
                    Text(title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .appTextLineLimit(running ? 2 : 1)
                    Spacer(minLength: 0)
                    if let date = task.creationDate {
                        Text(date, style: .time)
                            .font(.caption.monospacedDigit())
                            .fixedSize()
                    }
                }
                if !metadata.isEmpty {
                    Text(metadata).font(.footnote).appTextLineLimit(2)
                }
                if running {
                    TaskLiveProgress(task: task)
                } else if task.status == "failed" {
                    Text(task.error.flatMap { $0.isEmpty ? nil : $0 } ?? "任务失败")
                        .font(.footnote).foregroundStyle(AppTheme.danger).appTextLineLimit(2)
                }
            }
            .foregroundStyle(ReadingSpace.profileMuted)
        }
        .padding(running ? 14 : 0)
        .padding(.vertical, running ? 0 : 6)
        .background {
            if running {
                RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius, style: .continuous)
                    .fill(AppTheme.surface)
                    .shadow(color: AppTheme.cardShadow, radius: 5, y: 2)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

private struct TaskLiveProgress: View {
    let task: AiTaskInfo

    private var fraction: Double? {
        guard let current = task.current, let total = task.total, total > 0, current >= 0 else { return nil }
        return min(1, Double(current) / Double(total))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            AdminAIProgressBar(fraction: fraction, isRunning: true)
            AppAdaptiveRow {
                Text(task.stepLabel.isEmpty ? "正在处理…" : task.stepLabel).appTextLineLimit(2)
                Spacer(minLength: 0)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    if let elapsed = task.elapsed(until: context.date) {
                        Text("已用 \(elapsed)").monospacedDigit()
                    }
                }
                if let fraction {
                    Text(fraction, format: .percent.precision(.fractionLength(0))).foregroundStyle(AppTheme.primary)
                }
            }
            .font(.caption)
            .foregroundStyle(ReadingSpace.profileMuted)
        }
    }
}

private struct TaskText: View {
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(text).textSelection(.enabled).lineSpacing(4)
            HStack {
                Spacer()
                Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                ShareLink(item: text) { Label("分享", systemImage: "square.and.arrow.up") }
            }
            .font(.footnote)
            .buttonStyle(.borderless)
            .frame(minHeight: AppLayout.minimumTouchTarget)
        }
        .padding(14)
        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius))
    }
}

private struct TaskHistory: View {
    let task: AiTaskInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let start = task.creationDate {
                let finish = task.date(task.finishedAt)
                let update = task.date(task.updatedAt)
                let showUpdate = update.map { $0 > start && $0 < (finish ?? .distantFuture) } ?? false
                event("创建任务", date: start, continues: showUpdate || finish != nil)
                if showUpdate, let update {
                    event("最近更新", date: update, continues: finish != nil)
                }
                if let finish {
                    event(task.statusLabel, date: finish, continues: false)
                }
            }
        }
    }

    private func event(_ title: String, date: Date, continues: Bool) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 0) {
                Circle().fill(AppTheme.primary).frame(width: 7, height: 7)
                if continues { Rectangle().fill(AppTheme.border).frame(width: 1) }
            }
            .padding(.top, 6)
            .accessibilityHidden(true)
            AppAdaptiveRow {
                Text(title)
                Spacer()
                Text(date.formatted(date: .abbreviated, time: .standard))
                    .monospacedDigit().foregroundStyle(ReadingSpace.profileMuted)
            }
            .padding(.bottom, continues ? 18 : 0)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }
}
