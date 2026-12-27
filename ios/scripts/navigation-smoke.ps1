$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot

function Read-Utf8 {
    param([string]$Path)
    [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

$homeView = Read-Utf8 (Join-Path $projectRoot 'Catslibrary/Views/HomeView.swift')
$bookshelfView = Read-Utf8 (Join-Path $projectRoot 'Catslibrary/Views/BookshelfView.swift')
$detailView = Read-Utf8 (Join-Path $projectRoot 'Catslibrary/Views/NovelDetailView.swift')
$adminSourcesView = Read-Utf8 (Join-Path $projectRoot 'Catslibrary/Views/Admin/AdminScrapeSourcesView.swift')

$rootView = Get-Content (Join-Path $projectRoot "Catslibrary/Views/RootView.swift") -Raw
$windowLayout = Get-Content (Join-Path $projectRoot "Catslibrary/Theme/ReadingSpaceWindowLayout.swift") -Raw

$failures = [System.Collections.Generic.List[string]]::new()

function Require-NavigationPattern {
    param(
        [string]$Name,
        [bool]$Condition
    )

    if (-not $Condition) {
        $failures.Add($Name)
    }
}

# Rotation and window resizing must not replace the navigation tree on any device.
Require-NavigationPattern 'homepage stack row has a direct NovelDetailView destination' (
    $homeView -match 'NavigationStack\(path: \$navigationPath\)[\s\S]*?navigationDestination\(for: HomeRoute\.self\)[\s\S]*?case \.novel\(let novel\):[\s\S]*?NovelDetailView'
)
Require-NavigationPattern 'homepage stack row has no trailing NavigationLink indicator' (
    $homeView -notmatch 'private func novelRow[\s\S]*?NavigationLink'
)
Require-NavigationPattern 'homepage stack row navigates through its path' (
    $homeView -match 'private func novelRow[\s\S]*?navigationPath\.append\(\.novel\(novel\)\)'
)
Require-NavigationPattern 'homepage uses a paper heading and compact native navigation' (
    $homeView -match '(?s)Text\("\u53d1\u73b0"\).*?serifFont\(\.largeTitle' -and
    $homeView -match 'navigationBarTitleDisplayMode\(\.inline\)'
)
Require-NavigationPattern 'homepage removes the promotional header copy' (
    $homeView -notmatch '\u4e66\u6d77\u91cc\uff0c\u9047\u89c1\u597d\u6545\u4e8b'
)
Require-NavigationPattern 'continue reading hero omits a redundant chapter title' (
    $homeView -match '(?s)private func continueReadingChapterTitle.*?normalizedTitle.*?normalizedOrder' -and
    $homeView -match '(?s)if let chapterTitle = continueReadingChapterTitle\(item\).*?Text\(chapterTitle\)' -and
    $homeView -notmatch '(?s)private func continueReadingHero.*?Text\(item\.chapterTitle\)'
)
Require-NavigationPattern 'homepage content clears the floating tab bar' (
    $homeView -match '(?s)\.safeAreaInset\(edge: \.bottom, spacing: 0\)\s*\{\s*Color\.clear\s*\.frame\(height: 24\)\s*\}'
)
Require-NavigationPattern 'homepage catalog rows align with the content edge' (
    $homeView -match '(?s)else \{\s*LazyVStack\(alignment: \.leading, spacing: 0\)'
)
Require-NavigationPattern "homepage section headers keep breathing room" (
    $homeView -match '(?s)continueReadingHero\(recentReading\)\s*\.padding\(\.bottom, 24\)' -and
    $homeView -match '(?s)sectionHeader\(catalogTitle, trailing:.*?\.padding\(\.bottom, 16\)'
)
Require-NavigationPattern 'homepage keeps one native pull-to-refresh indicator' (
    $homeView -match '\.refreshable \{[\s\S]*?await reload\(\)[\s\S]*?await loadReadingContext\(\)[\s\S]*?\}' -and
    $homeView -notmatch '\.toolbar[\s\S]*?isLoading && !novels\.isEmpty[\s\S]*?ProgressView'
)
Require-NavigationPattern 'discovery and bookshelf retain one path across width classes' (
    $homeView -notmatch 'NavigationSplitView|usesStackNavigation|selectedReaderLaunch' -and
    $bookshelfView -notmatch 'NavigationSplitView|phoneBookshelf|horizontalSizeClass' -and
    $bookshelfView -match '(?s)private var adaptiveBookshelf.*?NavigationStack\(path: \$navigationPath\).*?\.navigationDestination\(for: BookshelfRoute\.self\)'
)
Require-NavigationPattern 'bookshelf buttons append selected books on every device' (
    $bookshelfView -match '(?s)private func recentLink.*?Button \{.*?navigationPath\.append\(route\)' -and
    $bookshelfView -match '(?s)private func favoriteLink.*?Button \{.*?navigationPath\.append\(route\)'
)
Require-NavigationPattern 'bookshelf cover grids use a lazy scroll surface with individual items instead of shared list rows' (
    $bookshelfView -match '(?s)private func bookshelfContent.*?if usesAdaptiveCoverGrid \{\s*ScrollView' -and
    $windowLayout -match '(?s)struct ReadingSpaceCoverGrid.*?LazyVGrid.*?ForEach\(Array\(items\.enumerated\(\)\), id: \\.element\.id\)' -and
    $bookshelfView -notmatch 'ReadingSpaceCoverRows|phoneCoverRows'
)
Require-NavigationPattern 'iPhone favorites use two cover columns while recent and editing retain native rows' (
    $bookshelfView -match 'showsCoverGrid && \(ReadingSpaceWindowLayout\.usesIPadLayout \|\| showsFavorites\)' -and
    $bookshelfView -match '(?s)let columns = ReadingSpaceWindowLayout\.usesIPadLayout\s*\? ReadingSpaceWindowLayout\.coverColumns\(for: geometry\.size\.width\) : 2' -and
    $bookshelfView -match 'dynamicTypeSize < \.xxxLarge && !editMode\.isEditing'
)
Require-NavigationPattern 'iPad bottom tabs restore the real window size class for all four pages' (
    $rootView -match 'usesIPadLayout \? \.compact : windowSizeClass' -and
    ([regex]::Matches($rootView, '\.environment\(\\.horizontalSizeClass, windowSizeClass\)').Count -eq 4)
)
Require-NavigationPattern 'iPad discovery and bookshelf search live inside their content bounds' (
    $homeView -match '(?s)private var searchHeader.*?ReadingSpaceSearchField.*?\.padding\(\.horizontal, 22\).*?\.frame\(maxWidth: 760\)' -and
    $bookshelfView -match '(?s)private func bookshelfRows.*?ReadingSpaceSearchField' -and
    $bookshelfView -match '(?s)private func searchableBookshelfContent.*?if ReadingSpaceWindowLayout\.usesIPadLayout.*?else \{.*?\.searchable'
)
Require-NavigationPattern 'reader entry links own a direct ReaderView destination' (
    $detailView -notmatch 'NavigationLink\(value: ReaderLaunch' -and
    $detailView -match 'NavigationLink[\s\S]*?ReaderView'
)
Require-NavigationPattern 'source management exposes account actions for available sources' (
    $adminSourcesView -match 'AdminAPI\.scrapeSourceCapabilities\(' -and
    $adminSourcesView -match '(?s)ForEach\(sources\).*?if source\.account.*?selectedAccount = source' -and
    $adminSourcesView -match '\.sheet\(item: \$selectedAccount\)[\s\S]*?SourceAccountSheet\(source: source\)'
)
Require-NavigationPattern 'downloaded detail entries keep offline mode in routing and search' (
    $detailView -match '(?s)BookSearchView\(.*?offline: offline \? offlineStore : nil.*?offlineOnly: offline' -and
    $detailView -match '(?s)private func openReader\(.*?offlineOnly: isShowingOffline' -and
    $detailView -match '(?s)DetailReaderDestination: View.*?offlineOnly: request\.offlineOnly' -and
    ([regex]::Matches($detailView, '(?s)NavigationLink\s*\{\s*ReaderView\([^)]*offlineOnly: isShowingOffline').Count -eq 2)
)
Require-NavigationPattern 'confirmed progress refreshes home and bookshelf without clearing catalog rows' (
    $homeView.Contains('ReaderProgressStore.shared.recentRevision') -and
    $homeView.Contains('.task(id: recentRefreshScope)') -and
    $homeView.Contains('.disabled(displayedQuery != catalogQuery)') -and
    $bookshelfView.Contains('.onChange(of: ReaderProgressStore.shared.recentRevision)') -and
    $bookshelfView -match '(?s)\.task\(id: currentRecent\?\.id\).*?await prepareRecent\(' -and
    [regex]::Match($bookshelfView, '(?s)private func fetchPage\b.*?(?=private func refreshRecent)').Value -notmatch 'await RecentReadingPresentation\.prepare'
)
Require-NavigationPattern 'a late bookshelf read cannot overwrite a detail favorite mutation' (
    $detailView -match '(?s)private func setBookshelf\b.*?bookshelfReadID = UUID\(\).*?bookshelfBusy = true' -and
    $detailView -match '(?s)private func loadBookshelf\b.*?guard !bookshelfBusy.*?let result: BookshelfResponse.*?bookshelfReadID == ticket.*?let status = result\.favorites\.contains.*?bookshelfStatus = status'
)
Require-NavigationPattern 'novel detail keeps synopsis expansion available when text is truncated' (
    $detailView -match 'synopsisFullHeight > synopsisCollapsedHeight \+ 1' -and
    $detailView -match '(?s)private func synopsisContent.*?\.lineLimit\(4\).*?synopsisCollapsedHeight = height' -and
    $detailView -match '(?s)\.frame\(height: synopsisVisibleHeight\(progress\), alignment: \.topLeading\).*?synopsisFullHeight = height.*?\.clipped\(\)' -and
    $detailView.Contains('synopsisCollapsedHeight + progress * (synopsisFullHeight - synopsisCollapsedHeight)') -and
    $detailView -notmatch 'lineLimit\(expandDescription \?' -and
    $detailView -match '(?s)private var synopsisText.*?Text\(currentNovel\.description\)'
)
Require-NavigationPattern 'synopsis collapses inline and returns before shrinking the directory' (
    $detailView.Contains('SynopsisPreview(text: currentNovel.description') -and
    $detailView -match '(?s)private func synopsisBlock.*?synopsisContent\(progress:.*?if canExpandSynopsis && !isSelectingOffline.*?collapseButton\(proxy\)' -and
    $detailView -match '(?s)private func collapseButton.*?proxy.scrollTo\(SynopsisAnchor.synopsis, anchor: .top\).*?completion:.*?expandDescription = false' -and
    $detailView -notmatch 'synopsisTransition|TimelineView\(' -and
    $detailView.Contains('animateChapterEntrance = false') -and
    $detailView.Contains('enabled: animateChapterEntrance')
)
Require-NavigationPattern 'directory actions move into the native toolbar without a second pinned header' (
    !$detailView.Contains('pinnedViews: [.sectionHeaders]') -and
    $detailView.Contains('geometry.frame(in: .named(DetailSpace.viewport)).midY - topInset') -and
    $detailView.Contains('.accessibilityHidden(directoryInToolbar)') -and
    $detailView -match '(?s)if directoryInToolbar \{\s*ToolbarItem\(placement: \.principal\).*?Text\(directoryCount\)' -and
    $detailView -match '(?s)ToolbarItemGroup.*?if directoryInToolbar.*?if !isSelectingOffline.*?toggleChapterOrder.*?showChapterSearch = true.*?Menu.*?bookActions\(inMenu: true\).*?bookActions\(inMenu: false\)'
)
Require-NavigationPattern 'only the synopsis interpolates height and chapter rows retain their own sorting animation' (
    $detailView -match '(?s)private struct SynopsisReveal.*?View, Animatable.*?content\(min\(1, max\(0, animatableData\)\)\).*?\.transaction \{ \$0.animation = nil \}' -and
    $detailView -match '(?s)SynopsisReveal\(animatableData: expandDescription \? 1 : 0\).*?synopsisContent\(progress: progress\).*?collapseHeight \* progress.*?\.animation\(reduceMotion \? nil : .*?value: expandDescription\)' -and
    $detailView -match '(?s)chapterDirectory\s*\.clipped\(\)\s*\.transaction\(value: expandDescription\).*?transaction.animation = nil.*?transaction.disablesAnimations = true' -and
    $detailView -notmatch 'withAnimation[^\n]*\{\s*expandDescription =' -and
    $detailView.Contains('.opacity(progress == 0 ? 1 : 0)') -and
    $detailView.Contains('.onChange(of: chaptersDescending) { animateChapterEntrance = true }')
)
Require-NavigationPattern 'novel detail reserves space for reading or selection actions' (
    $detailView -match '(?s)\.safeAreaInset\(edge: \.bottom, spacing: 0\)\s*\{\s*bottomBar' -and
    $detailView -match '(?s)private func bottomBar.*?if isSelectingOffline \{\s*offlineSelectionBar\s*(?:\.transition\(selectionModeTransition\)\s*)?\} else \{\s*readingBar' -and
    $detailView -match '(?s)private var readButton.*?NavigationLink\s*\{\s*ReaderView'
)
Require-NavigationPattern 'novel detail retains download actions in its sheet' (
    $detailView -match '(?s)\.sheet\(isPresented: \$showOfflineOptions\)\s*\{\s*offlineDownloadSheet' -and
    $detailView -match '(?s)private var offlineDownloadSheet.*?startAllDownload\(\).*?enterOfflineSelection\(\)' -and
    $detailView -match '(?s)private var offlineSelectionBar.*?startSelectedDownload\(\).*?\.disabled\(selectedDownloadChapters\.isEmpty \|\| offlineStore\.isBatchDownloading\)'
)

$admin = Join-Path $projectRoot 'Catslibrary/Views/Admin'
$agent = Read-Utf8 (Join-Path $admin 'AdminAIAgentView.swift')
$graph = Read-Utf8 (Join-Path $admin 'StoryGraphDetailView.swift')
$plan = Read-Utf8 (Join-Path $admin 'AgentChapterPlanSheet.swift')
$studio = Read-Utf8 (Join-Path $admin 'AgentWritingStudioView.swift')
$versions = Read-Utf8 (Join-Path $projectRoot 'Catslibrary/Views/ChapterHistoryView.swift')
$references = Read-Utf8 (Join-Path $admin 'AgentWritingReferencesView.swift')
$material = Read-Utf8 (Join-Path $admin 'ConversationMaterial.swift')
$notebook = Read-Utf8 (Join-Path $admin 'LibraryNotebookView.swift')

Require-NavigationPattern 'linked discussion pushes above the book and keeps its draft' (
    $agent.Contains('.navigationDestination(isPresented: discussionPresented)') -and
    $agent.Contains('returnToBook: fromBook ? { discussion = nil } : nil') -and
    $agent -match '(?s)openDiscussion: \{ sourceID in.*?openDiscussion\(source\).*?\.navigationDestination\(isPresented: discussionPresented\)' -and
    $agent -notmatch '(?s)openDiscussion: \{ sourceID in(?:(?!\.navigationDestination).)*openLibrary\(source\)' -and
    $agent.Contains('if discussion === draft { openLibrary(source) }')
)
Require-NavigationPattern 'graph preserves linked detail history' (
    $graph.Contains('NavigationStack(path: $path)') -and $graph.Contains('path.append($0)') -and
    $graph.Contains('.interactiveDismissDisabled(!path.isEmpty)')
)
Require-NavigationPattern 'direct outline closes to chat and nested pages keep their parent' (
    $plan -match 'if showOutline\s*\{\s*Button\("关闭"\) \{ dismiss\(\) \}' -and
    $plan.Contains('.sheet(item: $subpage') -and $studio.Contains('.sheet(isPresented: $assembling)') -and
    $versions.Contains('.sheet(item: $opened)') -and $plan.Contains('.accessibilityAction(.escape) { leaveDetail() }') -and
    $studio.Contains('.accessibilityAction(.escape) { leaveAssembly() }')
)
Require-NavigationPattern 'direct source skips reference list until selection and protects edits' (
    $references.Contains('source(directSource)') -and $references.Contains('reviewingSource = true') -and
    $references.Contains('.navigationDestination(item: $route)') -and
    $references.Contains('.navigationBarBackButtonHidden(busy || detailChanged)') -and
    $references.Contains('.accessibilityAction(.escape) { closeReferences() }') -and
    $references.Contains('.accessibilityAction(.escape) { leaveDetail() }') -and
    $material.Contains('.accessibilityAction(.escape) { cancel() }') -and
    $notebook.Contains('.accessibilityAction(.escape) { leaveEditor() }')
)

if ($failures.Count -gt 0) {
    $details = $failures -join ([Environment]::NewLine + ' - ')
    throw ('Navigation smoke failed:' + [Environment]::NewLine + ' - ' + $details)
}

Write-Output 'Navigation smoke passed (homepage, bookshelf, reader, and creation).'
