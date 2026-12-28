import Foundation
import Observation
import CatslibraryCore

@Observable @MainActor
final class AdminAIAgentConversationModel {
    let sessionID: String
    let userID: String
    let api: AdminAgentAPI
    private let site: String
    var session: AIAgentSession
    var events: [AIAgentEvent] = []
    var artifacts: [AIAgentArtifact] = []
    var actions: [AIAgentAction] = []
    var pendingMemoryCount = 0
    private(set) var chapterPlan: AIAgentChapterPlan?
    private(set) var supportsChapterPlan = false
    private(set) var supportsPlanBranches = false
    private(set) var supportsPlanInputs = false
    private(set) var supportsManuscript = false
    private(set) var supportsInspirations = false
    private(set) var supportsFocusedRewrite = false
    private(set) var supportsOutline = false
    private(set) var supportsOutlineWorkflow = false
    private(set) var supportsStoryThreads = false
    private(set) var supportsWritingStudio = false
    private(set) var supportsWritingReferences = false
    private(set) var supportsCrossBook = false
    private(set) var projectReferences: [AIAgentWritingReference] = []
    private(set) var sessionReferences: [AIAgentWritingReference] = []
    var referenceSelection: AIAgentReferenceSelection? {
        guard supportsWritingReferences else { return nil }
        return localDraft.referenceSelection ?? AIAgentReferenceSelection(ids: sessionReferences.map(\.id), scope: sessionReferences.isEmpty ? "turn" : "session")
    }
    var selectedReferences: [AIAgentWritingReference] { localDraft.selectedReferences ?? sessionReferences }
    func selectReferences(_ references: [AIAgentWritingReference], scope: String, options: AIAgentReferenceSelection? = nil) {
        guard canChangeChapterPlan else { return }
        var choice = options ?? AIAgentReferenceSelection(ids: [], scope: scope)
        choice.ids = references.map(\.id)
        localDraft.referenceSelection = choice
        localDraft.selectedReferences = references
    }
    private func finishReferences(_ pending: AIAgentPendingMessage) {
        if localDraft.referenceSelection == pending.referenceSelection {
            localDraft.referenceSelection = nil
            localDraft.selectedReferences = nil
        }
    }
    var tasks: [String: AIAgentTask] = [:]
    var presets: [AIAgentPreset] = []
    var localDraft: AIAgentLocalDraft { didSet { persist() } }
    var selectedAction: AIAgentAction?
    var rewriteSelections: [String: AIAgentRewriteSelection] = [:]
    var hasEarlier = false
    var hasLoaded = false
    var isRefreshing = false
    var loadingEarlier = false
    var sending = false
    var working = false
    var loadError: String?
    var operationError: String?
    var messageError: String?
    var presetError: String?
    var streamErrors: [String: String] = [:]
    private(set) var loadingArtifacts: Set<String> = []
    private(set) var artifactErrors: [String: String] = [:]
    private var recovery: AIAgentRecovery?
    private var checkedRequestID: String?
    private var awaitingTaskID: String?
    @ObservationIgnored private var streams: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var streamIDs: [String: UUID] = [:]
    @ObservationIgnored private var monitoringID: UUID?
    @ObservationIgnored private var dataRevision = 0

    init(session: AIAgentSession, userID: String, token: String) {
        self.session = session
        sessionID = session.id
        self.userID = userID
        api = AdminAgentAPI(token: token)
        site = ServerConfig.shared.baseURL?.absoluteString ?? ""
        localDraft = AIAgentDraftStore().read(site: site, userID: userID, sessionID: session.id)
    }

    var isCurrentAccount: Bool { APIClient.shared.token == api.token }
    var activeTask: AIAgentTask? { tasks[awaitingTaskID ?? session.activeTaskId] }
    var replying: Bool { awaitingTaskID != nil || activeTask?.isRunning == true }
    var pendingActionCount: Int { actions.filter(\.canConfirm).count }
    var pendingReceiptChecked: Bool {
        guard let pending = localDraft.pending else { return false }
        return checkedRequestID == pending.requestId
    }
    var interruptedReply: AIAgentRecovery? {
        guard !replying, let activeTask, activeTask.id == recovery?.taskId,
              activeTask.status == "failed" || activeTask.status == "cancelled" else { return nil }
        return recovery
    }
    var composedInput: String {
        localDraft.quote?.composed(with: localDraft.input) ?? localDraft.input
    }

    var canSend: Bool {
        hasLoaded && isCurrentAccount && !sending && !working && !replying && localDraft.pending == nil
            && !localDraft.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && composedInput.utf16.count <= 8_000
    }
    var canChangeChapterPlan: Bool {
        supportsChapterPlan && isCurrentAccount && !sending && !working && !replying && localDraft.pending == nil
    }
    var liveReply: AIAgentTask? {
        guard let task = activeTask, task.status != "completed", task.progress != nil,
              !AIAgentEvent.containsPreview(events, task: task) else { return nil }
        return task
    }

    private func persist() {
        AIAgentDraftStore().save(localDraft, site: site, userID: userID, sessionID: sessionID)
    }

    func monitor() async {
        pause()
        localDraft = AIAgentDraftStore().read(site: site, userID: userID, sessionID: sessionID)
        let run = UUID()
        monitoringID = run
        defer { if monitoringID == run { pause() } }
        await refresh()
        await loadPresets()
        while !Task.isCancelled && isCurrentAccount && monitoringID == run {
            do { try await Task.sleep(nanoseconds: 12_000_000_000) } catch { return }
            guard monitoringID == run, !Task.isCancelled else { return }
            await refresh()
        }
    }

    func pause() {
        monitoringID = nil
        streams.values.forEach { $0.cancel() }
        streams.removeAll()
        streamIDs.removeAll()
    }

    func loadPresets() async {
        do {
            let value = try await api.presets()
            guard isCurrentAccount, !Task.isCancelled else { return }
            presets = value
            presetError = nil
        } catch {
            guard isCurrentAccount, !Task.isCancelled else { return }
            presetError = AppCopy.friendlyError(error)
        }
    }

    func refresh() async {
        guard isCurrentAccount, !isRefreshing, !Task.isCancelled else { return }
        isRefreshing = true
        let revision = dataRevision
        let requestID = sending ? nil : localDraft.pending?.requestId
        defer { isRefreshing = false }
        do {
            let value = try await api.detail(sessionID, requestID: requestID)
            let waiting = awaitingTaskID
            let acknowledged: AIAgentTask?
            if let waiting, value.activeTask?.id != waiting {
                acknowledged = try await api.task(waiting)
            } else { acknowledged = nil }
            guard isCurrentAccount, !Task.isCancelled, revision == dataRevision else { return }
            let oldIDs = Set(events.map(\.id))
            // A long absence may exceed the server's recent-event window. Reset its cursor rather than silently hide a gap.
            let separateWindow = value.hasEarlier && !events.isEmpty && !value.events.isEmpty
                && oldIDs.isDisjoint(with: value.events.map(\.id))
            if !hasLoaded || separateWindow { hasEarlier = value.hasEarlier }
            if value.session.updatedAt >= session.updatedAt { session = value.session }
            events = separateWindow ? value.events : AIAgentEvent.merged(events, value.events)
            if let task = value.activeTask { receive(task) }
            if let acknowledged { receive(acknowledged) }
            if let waiting = awaitingTaskID, value.activeTask?.id == waiting { awaitingTaskID = nil }
            recovery = value.recovery
            if let requestID, localDraft.pending?.requestId == requestID {
                checkedRequestID = requestID
                if value.confirmsDelivery(of: requestID) {
                    if let pending = localDraft.pending { finishReferences(pending) }
                    localDraft.pending = nil
                    messageError = nil
                }
            }
            // The session endpoint deliberately omits child task.result. Keep live previews separately.
            for artifact in value.artifacts { receive(artifact.task, snapshot: true) }
            let latestIDs = Set(value.artifacts.map(\.id))
            artifacts = value.artifacts + artifacts.filter { !latestIDs.contains($0.id) }
            actions = value.actions
            supportsChapterPlan = value.supportsChapterPlan
            supportsPlanBranches = value.chapterPlanBranchesAvailable == true
            supportsPlanInputs = value.planInputsAvailable == true
            supportsManuscript = value.manuscriptAvailable == true
            supportsInspirations = value.inspirationsAvailable == true
            supportsFocusedRewrite = value.focusedRewriteAvailable == true
            supportsOutline = value.outlineAvailable == true
            supportsOutlineWorkflow = value.outlineWorkflowAvailable == true
            supportsStoryThreads = value.storyThreadPlansAvailable == true
            supportsWritingStudio = value.writingStudioAvailable == true
            supportsWritingReferences = value.writingReferencesAvailable == true
            supportsCrossBook = value.crossBookAvailable == true
            projectReferences = value.projectReferences ?? []
            sessionReferences = value.writingReferences ?? []
            if !value.supportsChapterPlan {
                chapterPlan = nil
            } else if let plan = value.chapterPlan, plan.revision >= (chapterPlan?.revision ?? 0) {
                chapterPlan = plan
            }
            pendingMemoryCount = value.memories?.filter { $0.status == "pending" }.count ?? 0
            if let selected = selectedAction, let latest = actions.first(where: { $0.id == selected.id }) {
                selectedAction = latest
            }
            hasLoaded = true
            loadError = nil
            reconcileStreams()
        } catch {
            guard isCurrentAccount, !Task.isCancelled, revision == dataRevision else { return }
            loadError = AppCopy.friendlyError(error)
        }
    }

    private func receive(_ value: AIAgentTask, snapshot: Bool = false) {
        let previous = tasks[value.id]
        // A read started before completion must not resurrect a finished task.
        if previous?.isRunning == false && value.isRunning { return }
        var next = value.preservingNewerPreview(from: previous)
        if snapshot && next.result == nil && next.status != "completed" { next.result = previous?.result }
        if next.isRunning && next.activity == nil { next.activity = previous?.activity }
        tasks[next.id] = next
        if awaitingTaskID == next.id && !next.isRunning { awaitingTaskID = nil }
    }

    private func reconcileStreams() {
        guard monitoringID != nil, isCurrentAccount else { return }
        for (id, task) in tasks where !task.isRunning {
            streams.removeValue(forKey: id)?.cancel()
            streamIDs.removeValue(forKey: id)
            streamErrors.removeValue(forKey: id)
        }
        for task in tasks.values where task.isRunning && streams[task.id] == nil {
            let id = task.id
            let subscription = UUID()
            streamIDs[id] = subscription
            streams[id] = Task { [weak self] in
                await self?.watch(id, subscription: subscription)
            }
        }
    }

    private func watch(_ id: String, subscription: UUID) async {
        defer {
            if streamIDs[id] == subscription {
                streams.removeValue(forKey: id)
                streamIDs.removeValue(forKey: id)
            }
        }
        var failures = 0
        while !Task.isCancelled && isCurrentAccount && streamIDs[id] == subscription {
            do {
                for try await value in api.taskStream(id) {
                    guard !Task.isCancelled, isCurrentAccount, streamIDs[id] == subscription else { return }
                    let previous = tasks[id]
                    receive(value)
                    failures = 0
                    streamErrors.removeValue(forKey: id)
                    if !value.isRunning {
                        await refresh()
                        return
                    }
                    // Reading full history on every generated character stalls the SSE consumer.
                    // Only tool transitions and new rounds require an intermediate reconciliation.
                    let roundChanged = value.progress?.round != previous?.progress?.round
                    if (value.progress == nil && previous?.step != value.step) || roundChanged {
                        await refresh()
                    }
                }
            } catch {
                guard !Task.isCancelled, isCurrentAccount, streamIDs[id] == subscription else { return }
                streamErrors[id] = "连接中断，正在恢复任务进度"
                failures += 1
            }
            // Reconcile persisted status after a disconnect; never replay the generating POST.
            do {
                let value = try await api.task(id)
                guard !Task.isCancelled, isCurrentAccount, streamIDs[id] == subscription else { return }
                receive(value)
                if !value.isRunning { await refresh(); return }
            } catch {
                guard !Task.isCancelled, isCurrentAccount else { return }
                streamErrors[id] = AppCopy.friendlyError(error)
                if case APIError.http(let status, _) = error, [401, 403, 404].contains(status) { return }
            }
            do { try await Task.sleep(nanoseconds: UInt64(min(15, 2 + failures * 2)) * 1_000_000_000) }
            catch { return }
        }
    }

    func loadEarlier() async {
        guard !loadingEarlier, let first = events.first, hasEarlier else { return }
        loadingEarlier = true
        defer { loadingEarlier = false }
        do {
            let value = try await api.events(sessionID, before: first.id)
            guard isCurrentAccount, !Task.isCancelled, events.first?.id == first.id else { return }
            events = AIAgentEvent.merged(value.events, events)
            hasEarlier = value.hasEarlier
        } catch { report(error) }
    }

    func send(retry: Bool = false, onStaged: () -> Void) async {
        guard isCurrentAccount, !sending, !working else { return }
        guard !AppState.shared.pathUnavailable else {
            AppFeedbackCenter.shared.show("连接网络后可发送，草稿已保留", kind: .info)
            return
        }
        if retry {
            guard pendingReceiptChecked, !replying else { return }
        } else {
            guard canSend else { return }
            localDraft.pending = AIAgentPendingMessage(content: composedInput.trimmingCharacters(in: .whitespacesAndNewlines),
                                                       providerPresetId: localDraft.providerPresetId, reasoningMode: AgentReasoningPreference.current, referenceSelection: referenceSelection,
                                                       originalInput: localDraft.input, originalQuote: localDraft.quote)
            localDraft.input = ""
            localDraft.quote = nil
        }
        guard let pending = localDraft.pending else { return }
        onStaged()
        await deliver(pending)
    }

    func sendChapterPlan(confirmed plan: AIAgentChapterPlan? = nil, inputsVersion: String? = nil) async -> Bool {
        guard canChangeChapterPlan else { return false }
        guard referenceSelection?.target == nil else {
            messageError = "已指定正文，请先在写作参考中切换范围，再规划新章。"
            return false
        }
        let content: String
        let intent: AIAgentPendingMessage.ChapterPlanIntent
        if let plan {
            guard plan.revision == chapterPlan?.revision else {
                messageError = "章节计划已变化，请重新查看并确认。"
                return false
            }
            content = "我已确认章节计划第 \(plan.revision) 版《\(plan.input.title)》，请按这版计划生成一章草稿，暂不发布。"
            intent = .writing(revision: plan.revision)
        } else {
            content = chapterPlan == nil
                ? "请结合当前作品和我们的讨论，整理一张章节计划卡，包含章节目标、情节步骤、人物变化、结尾悬念和约束。先规划，暂不生成正文。"
                : "请查阅当前章节计划，结合已有讨论进一步完善，保存新的计划卡，暂不生成正文。"
            intent = .planning
        }
        let pending = AIAgentPendingMessage(content: content, providerPresetId: localDraft.providerPresetId, reasoningMode: AgentReasoningPreference.current,
                                            chapterPlanIntent: intent, referenceSelection: referenceSelection, planInputsVersion: inputsVersion)
        localDraft.pending = pending
        return await deliver(pending, newChapterPlanRequest: true)
    }

    func discussWorkflow(_ prompt: String) async -> Bool {
        guard canChangeChapterPlan else { return false }
        guard referenceSelection?.target == nil else {
            messageError = "已指定正文，请先在写作参考中切换范围，再规划新章。"
            return false
        }
        let pending = AIAgentPendingMessage(content: prompt, providerPresetId: localDraft.providerPresetId, reasoningMode: AgentReasoningPreference.current,
            chapterPlanIntent: .planning, referenceSelection: referenceSelection)
        localDraft.pending = pending
        return await deliver(pending, newChapterPlanRequest: true)
    }

    @discardableResult
    private func deliver(_ pending: AIAgentPendingMessage, newChapterPlanRequest: Bool = false) async -> Bool {
        sending = true
        checkedRequestID = nil
        dataRevision &+= 1
        messageError = nil
        defer { sending = false }
        do {
            let result = try await api.message(sessionID, pending: pending)
            guard isCurrentAccount else { return false }
            dataRevision &+= 1
            awaitingTaskID = result.taskId
            finishReferences(pending)
            localDraft.pending = nil
            await refresh()
            return true
        } catch {
            guard isCurrentAccount else { return false }
            if !(error is CancellationError) { messageError = AppCopy.friendlyError(error) }
            // A rejected first request can be corrected. An uncertain delivery keeps its original ID and intent.
            let rejected: Bool
            if newChapterPlanRequest, case APIError.http(let status, _) = error,
               (400..<500).contains(status), status != 408, status != 429 {
                localDraft.pending = nil
                rejected = true
            } else {
                rejected = false
            }
            sending = false
            await refresh()
            return !rejected
        }
    }

    func discardPending() {
        guard isCurrentAccount, !sending, localDraft.pending != nil else { return }
        localDraft.recoverPending()
        checkedRequestID = nil
        messageError = nil
    }

    func receiveChapterPlan(_ plan: AIAgentChapterPlan?) {
        guard isCurrentAccount, let plan, plan.revision > (chapterPlan?.revision ?? 0) else { return }
        dataRevision &+= 1
        chapterPlan = plan
    }

    func saveChapterPlan(_ input: AIAgentChapterPlanInput, expectedRevision: Int) async throws {
        guard canChangeChapterPlan, beginWork() else { throw CancellationError() }
        defer { working = false }
        let plan = try await api.saveChapterPlan(sessionID, input: input, expectedRevision: expectedRevision)
        guard isCurrentAccount else { throw CancellationError() }
        receiveChapterPlan(plan)
        await refresh()
        guard isCurrentAccount else { throw CancellationError() }
    }

    func changePlanBranch(_ change: AdminAgentAPI.PlanBranchChange) async throws -> AIAgentPlanBranches {
        guard supportsPlanBranches, canChangeChapterPlan, beginWork() else { throw CancellationError() }
        defer { working = false }
        let state = try await api.changePlanBranch(sessionID, change: change)
        guard isCurrentAccount else { throw CancellationError() }
        receiveChapterPlan(state.plan)
        await refresh()
        guard isCurrentAccount else { throw CancellationError() }
        return state
    }

    func applyOutlineChapter(_ index: Int, outlineRevision: Int, planRevision: Int) async throws {
        guard supportsOutline, canChangeChapterPlan, beginWork() else { throw CancellationError() }
        defer { working = false }
        let plan = try await api.applyOutlineChapter(sessionID, index: index, outlineRevision: outlineRevision, planRevision: planRevision)
        guard isCurrentAccount else { throw CancellationError() }
        receiveChapterPlan(plan)
        await refresh()
    }

    func resume(_ offer: AIAgentRecovery) async {
        guard offer.canResume, interruptedReply?.taskId == offer.taskId, localDraft.pending == nil,
              !sending, beginWork() else { return }
        defer { working = false }
        do {
            let result = try await api.resume(sessionID, taskID: offer.taskId, retryPlanning: offer.canRetryPlanning == true)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            awaitingTaskID = result.taskId
            await refresh()
        } catch {
            report(error)
            await refresh()
        }
    }

    func stop(_ taskID: String) async {
        guard beginWork() else { return }
        defer { working = false }
        do {
            try await api.stop(sessionID, taskID: taskID)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            await refresh()
        }
        catch { report(error) }
    }

    func refreshArtifact(_ id: String) async {
        guard isCurrentAccount, loadingArtifacts.insert(id).inserted else { return }
        let previous = artifacts.first { $0.id == id }
        artifactErrors.removeValue(forKey: id)
        defer { loadingArtifacts.remove(id) }
        do {
            let artifact = try await api.artifact(sessionID, taskID: id)
            guard isCurrentAccount, !Task.isCancelled else { return }
            let index = artifacts.firstIndex { $0.id == id }
            // The session may have delivered a newer copy while this request was in flight.
            if let index, artifacts[index] != previous { return }
            dataRevision &+= 1
            receive(artifact.task, snapshot: true)
            if let index { artifacts[index] = artifact }
            else { artifacts.append(artifact) }
            reconcileStreams()
        } catch {
            guard isCurrentAccount, !Task.isCancelled, !(error is CancellationError) else { return }
            artifactErrors[id] = AppCopy.friendlyError(error)
        }
    }

    func rewritePassage(_ passage: ManuscriptPassage, mode: String, instruction: String, requestID: String) async throws -> String {
        guard supportsManuscript, !replying, !sending, beginWork() else { throw CancellationError() }
        defer { working = false }
        let id = try await api.rewritePassage(sessionID, passage, mode: mode, instruction: instruction, requestID: requestID)
        guard isCurrentAccount else { throw CancellationError() }
        dataRevision &+= 1
        await refreshArtifact(id)
        await refresh()
        return id
    }

    func focusRewrite(_ id: String, selection: AIAgentRewriteSelection, index: Int, instruction: String, requestID: String) async throws -> String {
        guard supportsFocusedRewrite, beginWork() else { throw CancellationError() }
        defer { working = false }
        let taskID = try await api.focusRewrite(sessionID, taskID: id, selection: selection, changeIndex: index,
            instruction: instruction, requestID: requestID, providerPresetID: localDraft.providerPresetId)
        guard isCurrentAccount else { throw CancellationError() }
        dataRevision &+= 1
        await refreshArtifact(taskID)
        await refresh()
        return taskID
    }

    func openAction(_ id: String) async {
        guard beginWork() else { return }
        defer { working = false }
        do {
            let value = try await api.action(sessionID, actionID: id)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            selectedAction = value
        } catch { report(error) }
    }

    func prepare(_ kind: AIAgentActionKind, targetID: String, title: String = "", selection: AIAgentRewriteSelection? = nil) async {
        guard beginWork() else { return }
        defer { working = false }
        do {
            let value = try await api.prepare(sessionID, kind: kind, targetID: targetID, title: title, selection: selection)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            selectedAction = value
            await refresh()
        } catch { report(error) }
    }

    func confirm(_ action: AIAgentAction) async {
        guard action.canConfirm, beginWork() else { return }
        defer { working = false }
        do {
            let value = try await api.confirm(sessionID, actionID: action.id)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            selectedAction = value
            await refresh()
        } catch {
            // A timeout may have occurred after the write. Read its saved ID before offering another action.
            if let latest = try? await api.action(sessionID, actionID: action.id), isCurrentAccount {
                dataRevision &+= 1
                selectedAction = latest
            }
            report(error)
            await refresh()
        }
    }

    func reject(_ action: AIAgentAction) async {
        guard action.status == "pending", beginWork() else { return }
        defer { working = false }
        do {
            try await api.reject(sessionID, actionID: action.id)
            let value = try await api.action(sessionID, actionID: action.id)
            guard isCurrentAccount else { return }
            dataRevision &+= 1
            selectedAction = value
            await refresh()
        } catch { report(error) }
    }

    func continueChapter(_ action: AIAgentAction, revision: String, selectedIDs: [String], note: String) async throws -> AIAgentSession {
        guard beginWork() else { throw CancellationError() }
        defer { working = false }
        let next = try await api.continueChapter(sessionID, actionID: action.id, revision: revision, selectedIDs: selectedIDs, note: note)
        guard isCurrentAccount else { throw CancellationError() }
        return next
    }

    func saveSettings(brief: String, preferences: AIAgentPreferences, updatedAt: Int64, bookSettingsRevision: Int?) async throws {
        guard isCurrentAccount, !replying, !sending, !working else { throw CancellationError() }
        working = true
        dataRevision &+= 1
        defer { working = false }
        let value = try await api.save(sessionID, brief: brief, preferences: preferences, updatedAt: updatedAt,
                                       bookSettingsRevision: bookSettingsRevision)
        guard isCurrentAccount else { throw CancellationError() }
        dataRevision &+= 1
        session = value
    }

    private func beginWork() -> Bool {
        guard isCurrentAccount, !working else { return false }
        working = true
        dataRevision &+= 1
        operationError = nil
        return true
    }
    private func report(_ error: Error) {
        guard isCurrentAccount, !(error is CancellationError) else { return }
        operationError = AppCopy.friendlyError(error)
    }
}
