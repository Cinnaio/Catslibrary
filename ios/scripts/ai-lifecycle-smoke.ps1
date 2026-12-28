$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot

function Read-Utf8 {
    param([string]$Path)
    [System.IO.File]::ReadAllText($Path, [System.Text.UTF8Encoding]::new($false))
}

$writing = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AdminAIWritingView.swift")
$cover = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AdminAICoverView.swift")
$conversation = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AdminAIAgentConversationView.swift")
$layout = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AgentPanelLayout.swift")
$scrolling = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/ConversationScrolling.swift")
$geometry = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/ConversationMaterial.swift")
$workspace = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AdminAIAgentView.swift")
$libraryChat = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/LibraryChatView.swift")
$taskCoordinator = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Services/AdminAITaskCoordinator.swift")
$adminApi = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Networking/AdminAPI.swift")
$apiClient = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Networking/APIClient.swift")
$failures = [System.Collections.Generic.List[string]]::new()

function Require-LifecyclePattern {
    param(
        [string]$Name,
        [bool]$Condition
    )

    if (-not $Condition) {
        $failures.Add($Name)
    }
}

# Native writing now consumes completed analysis reports; the old profile POST
# workflow lives outside this screen. Verify the current task recovery contract.
Require-LifecyclePattern "writing screen resumes tasks after becoming active" (
    $writing -match '(?s)private func refreshAfterBecomingActive\(\) async.*?await resumeWritingTask\(\)' -and
    $writing -match '(?s)onChange\(of: scenePhase\).*?phase == \.active.*?refreshAfterBecomingActive'
)
Require-LifecyclePattern "writing screen only tears down polling in the background" (
    $writing -match 'else if phase == \.background' -and
    $writing -notmatch 'else \{\s*pollTask\?\.cancel\(\)'
)
Require-LifecyclePattern "task recovery is bounded and excludes duplicate resumption" (
    $writing.Contains('guard pollTask == nil, !isResumingWritingTask else') -and
    $writing.Contains('recoveryAttempts: 5') -and
    $writing.Contains('pollWritingTask(task.id)')
)
Require-LifecyclePattern "writing drafts survive leaving the page and backgrounding" (
    $writing -match '(?s)\.onDisappear.*?saveInputDraft\(\)' -and
    $writing -match '(?s)phase == \.background.*?saveInputDraft\(\)'
)
Require-LifecyclePattern "transient writing resume errors do not become failure alerts" (
    $writing.Contains('isTransientTaskError(error)') -and
    $writing.Contains('taskStatusText = "')
)
Require-LifecyclePattern "transient cover resume errors do not become failure alerts" (
    $cover.Contains('isTransientTaskError(error)') -and
    $cover.Contains('taskStatusText = "')
)
Require-LifecyclePattern "task resume retries transient status reads" (
    $taskCoordinator.Contains('private func isTransient(_ error: Error)') -and
    $taskCoordinator.Contains('private func retryDelay(for attempt: Int)') -and
    $taskCoordinator -match 'for attempt in 0\.\.<attempts'
)
Require-LifecyclePattern "both modes share the conversation surface, navigation and scroll owner" (
    $conversation.Contains('mode: .book(title:') -and
    $libraryChat.Contains('mode: .library(title:') -and
    $layout.Contains('struct ConversationPage<') -and
    $layout.Contains('.background(ReadingSpace.profilePaper.ignoresSafeArea(.container))') -and
    $layout.Contains('.readingSpaceNavigation(title: mode.title') -and
    $layout.Contains('.defaultScrollAnchor(.top, for: .alignment)') -and
    $layout -match 'transcript\s*\.overlay\(alignment: \.bottom\) \{ latestControl \}\s*\.safeAreaBar\(edge: \.bottom, spacing: 0\) \{\s*composer\(\)' -and
    $layout.Contains('skeleton: .conversation') -and
    $layout.Contains('ConversationScrolling(latest: $latest, following: $followsBottom') -and
    $scrolling.Contains('.scrollPosition($position)') -and
    $scrolling.Contains('position.scrollTo(edge: .bottom)') -and
    $scrolling.Contains('geometry.conversationEnd') -and
    $scrolling.Contains('observe(context.geometry.conversationEnd,') -and
    $geometry.Contains('container: Double(containerSize.height)') -and
    $geometry.Contains('topInset: Double(contentInsets.top)') -and
    $layout.Contains('latest.showsLatest(following: followsBottom)') -and
    $scrolling.Contains('latest.needsJump') -and
    $layout.Contains('latest.beginJump()') -and
    $scrolling.Contains('latest.retryIfNeeded()') -and
    $scrolling.Contains('latest.jump == .idle') -and
    $scrolling.Contains('!paused, following, phase == .idle') -and
    -not $layout.Contains('proxy.scrollTo("agent-bottom"') -and
    $layout.Contains('ConversationQuoteBar(quote: $quote, focus: $focus)') -and
    $layout.Contains('text: $input') -and
    -not $workspace.Contains('usesWorkspaceSurface')
)
# The source-preview sheet has its own scroll view. Only the transcript delegates to ConversationPage.
$libraryMode = ($libraryChat -split 'private struct LibraryLaunchView:', 2)[0]
foreach ($mode in @($conversation, $libraryMode)) {
    Require-LifecyclePattern "mode delegates scrolling, composer and overlay pauses to the shared page" (
        $mode.Contains('ConversationPage(') -and
        $mode.Contains('ConversationComposer(') -and
        $mode.Contains('readingOverlay: readingOverlay') -and
        $mode.Contains('followsBottom: $followsBottom') -and
        $mode -match '(?s)private var readingOverlay: Bool \{[^}]*toolsPresented[^}]*material != nil' -and
        -not $mode.Contains('.onScrollGeometryChange(') -and
        -not $mode.Contains('proxy.scrollTo(')
    )
}
Require-LifecyclePattern "composer reference and studio panels pause transcript following" (
    $conversation.Contains('historyPresented || panel != nil') -and
    $conversation.Contains('showWritingReferences: { panel = .writingReferences }') -and
    $conversation.Contains('showWritingStudio: { panel = .writingStudio }') -and
    $conversation.Contains('Button("写作参考") { select(.references) }') -and
    $conversation.Contains('case .references, .lookup, .passage:') -and
    $conversation.Contains('systemImage: "square.and.pencil", action: showWritingStudio') -and
    $libraryChat.Contains('showingNotebook || referenceSeed != nil') -and
    $libraryChat.Contains('editingPlan || picking') -and
    $workspace.Contains('.sheet(isPresented: $showHomeSearch)') -and
    $workspace.Contains('LibrarySearchView(token: token, message: draft)')
)
Require-LifecyclePattern "home uses an inline draft and sends only on explicit action" (
    $workspace -match '(?s)private var creationHome:.*?if isTabRoot \{\s*homeWritingArea' -and
    $workspace.Contains('AgentMessageField(placeholder: "聊聊你的想法…", text: input, minimumLines: 2)') -and
    $workspace.Contains('LibraryReferenceRows(message: draft, inputFocus: $homeFocus)') -and
    $workspace.Contains('Button { openLibrary(nil, sendOnOpen: true) }') -and
    -not $workspace.Contains('if isTabRoot { homeComposer }')
)
Require-LifecyclePattern "child sheets keep their presenting tools or book picker until a confirmed action" (
    $layout.Contains('.sheet(isPresented: $toolsPresented) { tools() }') -and
    $layout.Contains('.sheet(item: $destination, onDismiss:') -and
    $layout.Contains('if applied {') -and
    $conversation.Contains('ConversationTools(destination: $destination)') -and
    $conversation.Contains('onApply: applied') -and
    $libraryChat.Contains('ConversationTools(destination: $destination)') -and
    $libraryChat.Contains('.sheet(isPresented: $toolNotebook') -and
    $libraryChat.Contains('if linkedResult != nil { choosingTarget = false }') -and
    $workspace.Contains('.sheet(isPresented: $showAttachments)') -and
    $workspace.Contains('dismissOnSelect: !isTabRoot') -and
    $workspace.Contains('if created != nil { showPicker = false }')
)
Require-LifecyclePattern "creation tab owns a single native conversation destination" (
    $workspace.Contains('.navigationDestination(isPresented: inConversation)') -and
    $workspace.Contains('workspace(embeddedChat: true)') -and
    $workspace.Contains('get: { destination != nil }') -and
    $workspace.Contains('.toolbarVisibility(.hidden, for: .tabBar)') -and
    $workspace.Contains('sessions: historyItems') -and
    $workspace.Contains('BookConversationMode(session: session') -and
    $workspace.Contains('LibraryConversationMode(message: draft') -and
    $workspace.Contains('case .book(let session):') -and
    $workspace.Contains('case .library(let draft, let notebook):') -and
    -not $workspace.Contains('.sheet(isPresented: $showLibrary)')
)
Require-LifecyclePattern "first send stages a bubble before networking and reconciles its receipt" (
    $workspace.Contains('guard draft.stageMessage()') -and
    $workspace.Contains('creationHome.transition(.opacity)') -and
    $libraryMode.Contains('ConversationBubble(text: outgoing.text)') -and
    $libraryMode.Contains('message.pending?.taskID = receipt.taskId') -and
    $libraryMode.Contains('$0.requestId == outgoing.id') -and
    $libraryMode.Contains('if outgoing.taskID != nil { await read(); return }') -and
    -not $libraryMode.Contains('AgentConversationWelcomeView(') -and
    $libraryMode.Contains('LibraryLiveText(live: message.live') -and
    $libraryMode.Contains('for try await event in api.taskStream(id)') -and
    $libraryMode.Contains('ConversationStreamText(preview: live.text)') -and
    $conversation.Contains('ConversationStreamText(preview: progress.preview') -and
    $conversation.Contains('ConversationProgress(step: task.step, reasoningCharacters:')
)
Require-LifecyclePattern "send releases keyboard focus before networking and the preview starts visible" (
    $libraryMode -match '(?s)private func deliver\(\) async.*?inputFocus = nil\s+followsBottom = true\s+message.busy = true' -and
    $conversation -match 'func didStageMessage\(\) \{\s+inputFocus = nil\s+followsBottom = true' -and
    $conversation.Contains('await model.send { didStageMessage() }') -and
    ($libraryMode + $conversation) -notmatch 'ConversationStreamText\([^\n]+\)\s*\.readingSpaceEntrance\('
)
Require-LifecyclePattern "transcript bounds automatic scrolling until the reader returns to latest" (
    $libraryMode.Contains('!message.live.hasPreview') -and
    $conversation.Contains('waitingForReply:') -and
    $scrolling.Contains('replyWindow.measureWaitingRow(') -and
    $scrolling.Contains('replyWindow.limit(') -and
    $scrolling.Contains('replyWindow.resumeLatest()') -and
    $scrolling.Contains('position.scrollTo(y: CGFloat(top))')
)
Require-LifecyclePattern "library draft follows first send into its own session" (
    $workspace.Contains('libraryDrafts[session.id] = draft') -and
    $workspace.Contains('libraryDrafts[""] === draft') -and
    $libraryChat.Contains('input: Binding(get: { message.input }, set: { value in') -and
    $libraryChat.Contains('message.input = value') -and
    $libraryChat.Contains('quote: $message.quote, focus: $inputFocus') -and
    $libraryChat.Contains('ForEach($message.selection)') -and
    $libraryChat.Contains('message.current = created') -and
    $libraryChat.Contains('didCreate(created)')
)

# Profile model calls can exceed the generic CRUD timeout; the client must make
# that budget explicit instead of turning a still-running server operation into
# the screenshot's -1001 failure.
Require-LifecyclePattern "API client accepts a per-request timeout" (
    $apiClient -match 'timeout: TimeInterval = 30' -and
    $apiClient -match 'req\.timeoutInterval = max\(1, timeout\)'
)
Require-LifecyclePattern "AI profile POSTs use the long model timeout" (
    $adminApi -match 'private static func postAiProfile[\s\S]*?timeout: 420'
)
Require-LifecyclePattern "URLSession resource budget covers the long model request" (
    $apiClient -match 'config\.timeoutIntervalForResource = 420'
)

$sidebar = Read-Utf8 (Join-Path $projectRoot "Catslibrary/Views/Admin/AdminAgentHistorySidebar.swift")
$historyActions = [regex]::Match($sidebar, '(?s)sessionButton\(session\)(.*?)\.id\(').Groups[1].Value
Require-LifecyclePattern "all history rows offer swipe and long-press deletion with confirmation" (
    $historyActions.Contains('.swipeActions(edge: .trailing, allowsFullSwipe: false)') -and
    $historyActions.Contains('.contextMenu') -and
    ([regex]::Matches($historyActions, 'onDelete\(session\)').Count -eq 2) -and
    $historyActions -notmatch 'if case|switch session' -and
    $workspace.Contains('presenting: deleteTarget') -and
    $workspace.Contains('session.deletionMessage') -and
    $workspace.Contains('try await api.removeLibrarySession(source.id)') -and
    $workspace.Contains('guard detail.session.id == row.id') -and
    $workspace.Contains('try await api.remove(session.id)')
)

if ($failures.Count -gt 0) {
    throw "AI lifecycle smoke failed:`n - $($failures -join "`n - ")"
}

Write-Output "AI lifecycle smoke passed (background recovery, draft preservation, and model timeout budget)."
