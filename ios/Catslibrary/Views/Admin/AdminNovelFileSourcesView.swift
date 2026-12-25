import SwiftUI

struct AdminNovelFileSourcesView: View {
    let novel: Novel
    var supportsBackup = true
    @State private var overview: NovelFileSources?
    @State private var draftModes: [String: String] = [:]
    @State private var busy = false
    @State private var error: String?
    @State private var notice: String?
    @State private var requestID = UUID()

    private var bindings: [NovelFileSources.Binding] { overview?.bindings.filter { $0.novelId == novel.id } ?? [] }

    var body: some View {
        AdminWorkspaceList {
            AdminWorkspaceHeading("附加文件与备用源", detail: novel.title)
            AccountSettingsNote("网页主来源先更新，备用源随后核对本地末章，只补齐连续的新章。")
            if let error { LoadErrorNotice(message: error, isLoading: busy) { Task { await load() } } }
            if let notice { AccountSettingsNote(notice) }
            if let overview {
                if bindings.isEmpty {
                    AccountSettingsNote("这本书尚未绑定附加文件。可在 Web 的「更新与来源 → 附加文件」中绑定蓝奏共享目录，再回到这里设置备用源。")
                }
                ForEach(Array(bindings.enumerated()), id: \.element.id) { index, binding in
                    if let source = overview.sources.first(where: { $0.id == binding.sourceId }) {
                        AdminWorkspaceSection(source.name) {
                            bindingContent(binding, source: source)
                        }
                        .readingSpaceEntrance(index)
                    }
                }
            } else if busy { AppLoadingState("正在读取附加文件…", skeleton: .rows) }
            AdminWorkspaceSection("来源管理") {
                AccountSettingsNote("新增绑定、共享目录设置与需要人工下载的文件，请在 Web 的小说管理中打开本书「更新与来源 → 附加文件」。")
                AdminWebLink(title: "在 Web 管理附加来源", path: "/admin/novels")
                NavigationLink("查看导入历史") { AdminImportHistoryView() }
            }
        }
        .disabled(busy)
        .refreshable { await load() }
        .task(id: ContentAccessStore.shared.accountRevision) {
            requestID = UUID(); busy = false; overview = nil; draftModes = [:]; error = nil; notice = nil
            await load()
        }
        .onDisappear { requestID = UUID() }
    }

    @ViewBuilder private func bindingContent(_ binding: NovelFileSources.Binding, source: NovelFileSources.Source) -> some View {
        let selectedMode = draftModes[binding.id] ?? binding.updateMode ?? "manual"
        AccountSettingsNote(source.enabled ? "共享目录每 \(source.intervalHours) 小时检查一次" : "共享目录的自动检查已暂停")
        if !source.error.isEmpty { AccountSettingsNote(source.error, isError: true) }
        LabeledContent("上次检查", value: source.checkedAt > 0 ? AdminFormat.dateTime(source.checkedAt) : "尚未检查")
        LabeledContent("下次检查", value: !source.enabled ? "已暂停" : source.nextCheckAt > 0 ? AdminFormat.dateTime(source.nextCheckAt) : "等待安排")
        Picker("文件更新方式", selection: Binding(
            get: { draftModes[binding.id] ?? binding.updateMode ?? "manual" },
            set: { draftModes[binding.id] = $0; notice = nil }
        )) {
            Text("手动确认").tag("manual")
            Text("自动生成预览").tag("preview")
            Text("自动追加尾章").tag("append")
            if supportsBackup || binding.updateMode == "backup" { Text("备用源补章").tag("backup") }
        }
        .disabled(binding.updateMode == nil || binding.updating == true)
        .accessibilityIdentifier("admin.updates.mode.\(binding.id)")
        if !supportsBackup { AccountSettingsNote("当前站点暂不支持主备补章，更新站点后可设置备用源。") }
        if selectedMode == "backup" {
            AccountSettingsNote("网页追更结束后检查文件，需要已配置网页主来源，并开启共享目录的定时检查。每本书只能设置一个自动追加或备用补章来源。")
        } else if selectedMode == "append" {
            AccountSettingsNote("只追加能接上本地末章的新章。保存时会暂停本书的网页自动追更。")
        } else if selectedMode == "preview" {
            AccountSettingsNote("目录检查后自动生成预览，确认前不会写入章节。")
        } else {
            AccountSettingsNote("手动选择文件并核对预览后再导入。")
        }
        if binding.updateMode == nil {
            AccountSettingsNote("当前站点暂不支持设置文件更新方式，请先更新站点。")
        } else {
            Button("保存更新方式") { Task { await save(binding.id, mode: selectedMode) } }
                .disabled(selectedMode == binding.updateMode || binding.updating == true)
                .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        }
        if binding.updating == true { ProgressView("正在核对文件…") }
        if let result = binding.updateResult {
            if let file = result.fileName, !file.isEmpty { Text(file).font(.footnote) }
            if let message = result.message, !message.isEmpty { AccountSettingsNote(message, isError: result.status == "failed") }
            if result.status == "review", let runID = result.runId {
                NavigationLink("核对导入预览") { AdminBookImportView(existingRunID: runID, expectedNovelID: novel.id) }
            }
        }
    }

    @MainActor private func load() async {
        guard !busy, let token = APIClient.shared.token else { return }
        let id = UUID(); requestID = id; busy = true
        defer { if requestID == id { busy = false } }
        do {
            let value: NovelFileSources = try await AdminAPI.parityRequest("GET", "/api/supplementary-sources", token: token)
            guard !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            overview = value; error = nil
        } catch {
            guard !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }

    @MainActor private func save(_ bindingID: String, mode: String) async {
        guard !busy, let token = APIClient.shared.token else { return }
        let id = UUID(); requestID = id; busy = true; notice = nil; error = nil
        defer { if requestID == id { busy = false } }
        do {
            let value: NovelFileSources = try await AdminAPI.parityRequest("PUT",
                "/api/supplementary-sources/bindings/\(ReaderMediaAPI.pathSegment(bindingID))/update-mode",
                body: ["mode": mode], token: token)
            guard !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            overview = value; draftModes.removeValue(forKey: bindingID); notice = "更新方式已保存"
        } catch {
            guard !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }
}
