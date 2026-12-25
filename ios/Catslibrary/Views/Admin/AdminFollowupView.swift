import SwiftUI

/// 只保留最近一次已核对的追更结果，不落盘，也不跨站点或登录会话复用。
@MainActor
struct FollowupSnapshot {
    let novelID: String
    private let site = ServerConfig.shared.baseURL
    private let account = ContentAccessStore.shared.accountRevision
    private let created = ContinuousClock.now
    private static var last: (key: FollowupSnapshot, value: NovelFollowup)?

    init(_ novelID: String) { self.novelID = novelID }

    var current: Bool {
        site == ServerConfig.shared.baseURL && account == ContentAccessStore.shared.accountRevision
            && AppState.shared.user?.isAdmin == true
    }

    var cached: NovelFollowup? {
        guard current, let last = Self.last, last.key.current, last.key.novelID == novelID,
              last.key.created.duration(to: .now) < .seconds(60) else { return nil }
        return last.value
    }

    func remember(_ value: NovelFollowup) {
        if current { Self.last = (FollowupSnapshot(novelID), value) }
    }

    func discard() {
        if Self.last?.key.novelID == novelID && Self.last?.key.current == true && current { Self.last = nil }
    }
}

struct AdminFollowupView: View {
    let novel: Novel
    @State private var state: NovelFollowup?
    @State private var owner: FollowupSnapshot?
    @State private var verified = false
    @State private var saving = false
    private var ownsState: Bool { owner?.current == true && owner?.novelID == novel.id }
    @State private var enabled = false
    @State private var hours = 6
    @State private var busy = false
    @State private var error: String?
    @State private var notice: String?
    @State private var requestID = UUID()

    var body: some View {
        AdminWorkspaceList {
            AdminWorkspaceHeading("追更设置", detail: novel.title)
            if ownsState, let error { LoadErrorNotice(message: error, isLoading: busy) { Task { await load(updateDraft: !verified) } } }
            if AppState.shared.user?.isAdmin != true {
                ContentUnavailableView("需要管理员权限", systemImage: "lock.shield")
            } else if ownsState, let state {
                Group {
                    Toggle("自动追更", isOn: $enabled)
                        .disabled((!state.hasConfig || !state.ongoing) && !enabled)
                        .accessibilityIdentifier("admin.followup.enabled")
                    Picker("检查频率", selection: $hours) {
                        ForEach([1, 3, 6, 12, 24], id: \.self) { Text("每 \($0) 小时").tag($0) }
                    }
                    if !state.hasConfig { Text("请先在抓取中心配置目录和正文选择器。").foregroundStyle(.secondary) }
                    if !state.ongoing { Text("已完结作品暂停自动检查，仍可手动更新。").foregroundStyle(.secondary) }
                    AccountSettingsNote("无新章节时逐步降低检查频率，失败后由服务端安排重试。")
                }
                .disabled(busy || !verified)
                AdminWorkspaceSection("最近检查") {
                    Text(state.message.isEmpty ? "尚未检查" : state.message)
                    LabeledContent("上次检查", value: state.checkedAt > 0 ? AdminFormat.dateTime(state.checkedAt) : "尚未检查")
                    LabeledContent("下次检查", value: nextCheckLabel(state))
                    LabeledContent("新增章节", value: String(state.addedCount))
                    if let job = state.jobId, !job.isEmpty {
                        NavigationLink("查看抓取任务") { AdminJobsView() }
                    }
                }
                Group {
                    Button { Task { await save() } } label: {
                        HStack { Text("保存追更设置"); if saving { ProgressView().controlSize(.small) } }
                    }
                        .disabled(!verified || busy)
                        .accessibilityIdentifier("admin.followup.save")
                    Button { Task { await load(updateDraft: !verified) } } label: {
                        HStack { Text("刷新检查状态"); if busy && verified && !saving { ProgressView().controlSize(.small) } }
                    }.disabled(busy)
                }
            } else if error == nil { AppLoadingState("正在读取追更设置…", skeleton: .followup) }
            if ownsState, let notice { Text(notice).foregroundStyle(AppTheme.success).accessibilityIdentifier("admin.followup.notice") }
        }
        .task(id: [ContentAccessStore.shared.accountRevision.uuidString, novel.id, ServerConfig.shared.baseURL?.absoluteString ?? "",
                   String(AppState.shared.user?.isAdmin == true)]) {
            guard !Task.isCancelled else { return }
            if !ownsState {
                requestID = UUID()
                owner = FollowupSnapshot(novel.id)
                state = owner?.cached
                enabled = state?.enabled ?? false
                hours = state?.intervalHours ?? 6
                busy = false; saving = false; verified = false; notice = nil; error = nil
            }
            await load(updateDraft: !verified)
        }
    }

    private func nextCheckLabel(_ state: NovelFollowup) -> String {
        if state.blockedReason == "source_unavailable" { return "书源未安装" }
        if state.blockedReason != nil { return "等待书源恢复" }
        return state.nextCheckAt > 0 ? AdminFormat.dateTime(state.nextCheckAt) : "尚未安排"
    }

    private func load(updateDraft: Bool) async {
        guard ownsState, !busy, let token = APIClient.shared.token else { return }
        let id = UUID(); requestID = id
        busy = true
        defer { if requestID == id { busy = false } }
        do {
            let response = try await AdminAPI.followup(novelID: novel.id, token: token)
            guard ownsState, !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            let hasEdits = state.map { enabled != $0.enabled || hours != $0.intervalHours } ?? false
            owner?.remember(response)
            verified = true
            state = response
            if updateDraft || !hasEdits { enabled = response.enabled; hours = response.intervalHours }
            error = nil
        } catch {
            guard ownsState, !Task.isCancelled, requestID == id, APIClient.shared.token == token else { return }
            if ReaderSnapshot.accessDenied(error) {
                state = nil; verified = false; owner?.discard()
            }
            self.error = AppCopy.friendlyError(error)
        }
    }

    private func save() async {
        guard ownsState, verified, !busy, let token = APIClient.shared.token else { return }
        let id = UUID(); requestID = id
        saving = true; busy = true; error = nil; notice = nil
        defer { if requestID == id { busy = false; saving = false } }
        do {
            let response = try await AdminAPI.saveFollowup(novelID: novel.id, enabled: enabled, hours: hours, token: token)
            guard ownsState, requestID == id, APIClient.shared.token == token else { return }
            owner?.remember(response)
            verified = true
            state = response; enabled = response.enabled; hours = response.intervalHours
            notice = "追更设置已保存"
        } catch {
            guard ownsState, requestID == id, APIClient.shared.token == token else { return }
            if ReaderSnapshot.accessDenied(error) {
                state = nil; verified = false; owner?.discard()
            }
            self.error = AppCopy.friendlyError(error)
        }
    }
}
